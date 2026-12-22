// Port of the core of app/routers/console.py POST /console/chat and
// POST /console/chat/stop. Python routes through the console channel
// (stream_one: headline-stream shaping, turn-usage SSE, reply
// notifications) and TaskTracker (background runs, subscriber queues,
// lineage tasks); the TS hub here reproduces the run/subscribe/
// reconnect/stop surface and serializes wire items as SSE. Headline
// shaping and turn-usage SSE stay pending with the console channel
// port; task lineage and title generation are seams (title gen is
// skipped until its model-backed implementation lands).
import { sep } from "node:path";
import { ChatsStore } from "../chats/store.ts";
import { nowIso, truncateName, type ChatSpec } from "../chats/models.ts";
import { defaultGroupId } from "../chats/store.ts";
import { pythonJsonDumps } from "../runtime/schemas.ts";
import type { RuntimeRequestLike } from "../runtime/runtime.ts";
import {
  jsonResponse as json,
  readJsonBody,
  resolveAgent,
} from "./feature-routes.ts";
import { ConsoleRunHub, sseResponse, type ConsoleRun } from "./console-chat.ts";
import type { WorkspaceStreamQuery } from "./stream-query.ts";

export interface ConsoleChatDeps {
  workingDir?: string;
  hub?: ConsoleRunHub;
  streamQueryFor?: (
    agentId: string,
    workspaceDir: string,
  ) => WorkspaceStreamQuery;
  generateTitle?: (args: {
    workspaceDir: string;
    chatId: string;
    userMessage: string;
    placeholderName: string;
  }) => Promise<void>;
}

function detail(message: string, status: number): Response {
  return json({ detail: message }, status);
}

export interface ExtractedPayload {
  channelId: string;
  senderId: string;
  sessionId: string;
  contentParts: unknown[];
  messageMetadata: Record<string, unknown> | null;
  requestContext: Record<string, unknown>;
  modelSlotOverride: unknown;
  rootSessionId: string | null;
  isReconnect: boolean;
}

export function extractPayload(
  body: Record<string, unknown>,
): ExtractedPayload {
  const channelId =
    typeof body["channel"] === "string" && body["channel"]
      ? String(body["channel"])
      : "console";
  const senderId =
    typeof body["user_id"] === "string" && body["user_id"]
      ? String(body["user_id"])
      : "default";
  const sessionId =
    typeof body["session_id"] === "string" && body["session_id"]
      ? String(body["session_id"])
      : "default";
  const input = Array.isArray(body["input"]) ? body["input"] : [];
  let contentParts: unknown[] = [];
  let messageMetadata: Record<string, unknown> | null = null;
  for (const part of input) {
    if (typeof part !== "object" || part === null) continue;
    const rec = part as Record<string, unknown>;
    if (Array.isArray(rec["content"])) {
      contentParts = [...contentParts, ...rec["content"]];
      if (
        typeof rec["metadata"] === "object" &&
        rec["metadata"] !== null &&
        !Array.isArray(rec["metadata"])
      ) {
        messageMetadata = rec["metadata"] as Record<string, unknown>;
      }
    }
  }
  const rc =
    typeof body["request_context"] === "object" &&
    body["request_context"] !== null &&
    !Array.isArray(body["request_context"])
      ? (body["request_context"] as Record<string, unknown>)
      : {};
  return {
    channelId,
    senderId,
    sessionId,
    contentParts,
    messageMetadata,
    requestContext: rc,
    modelSlotOverride: body["model_slot_override"] ?? null,
    rootSessionId:
      typeof body["root_session_id"] === "string" &&
      String(body["root_session_id"]).trim()
        ? String(body["root_session_id"]).trim()
        : null,
    isReconnect: body["reconnect"] === true,
  };
}

export function placeholderName(contentParts: unknown[]): {
  name: string;
  firstText: string;
} {
  if (contentParts.length === 0) return { name: "New Chat", firstText: "" };
  const first = contentParts[0];
  if (!first) return { name: "Media Message", firstText: "" };
  let text = "";
  if (typeof first === "string") text = first;
  else if (typeof first === "object") {
    const t = (first as Record<string, unknown>)["text"];
    if (typeof t === "string") text = t;
  }
  if (!text) return { name: "Media Message", firstText: "" };
  return { name: text, firstText: text };
}

export async function getOrCreateChat(
  store: ChatsStore,
  payload: ExtractedPayload,
  name: string,
): Promise<ChatSpec> {
  const existing = store
    .load()
    .chats.find(
      (c) =>
        c.session_id === payload.sessionId &&
        c.user_id === payload.senderId &&
        c.channel === payload.channelId,
    );
  if (existing) return existing;
  const chatId = crypto.randomUUID();
  let storageId: string = chatId;
  const resolvedDb = store.resolveSessionDatabasePath(
    payload.sessionId,
    payload.senderId,
    payload.channelId,
  );
  if (resolvedDb) {
    storageId = resolvedDb.split(sep).pop()!.replace(/\.db$/, "");
  }
  const subagent = payload.requestContext["_spawn_subagent"] === true;
  const now = nowIso();
  const chat: ChatSpec = {
    id: chatId,
    storage_id: storageId,
    name: truncateName(name),
    session_id: payload.sessionId,
    user_id: payload.senderId,
    channel: payload.channelId,
    created_at: now,
    updated_at: now,
    last_finished_at: null,
    meta: {},
    status: "idle",
    pinned: false,
    archived_at: null,
    source: subagent ? "subagent" : "chat",
    group_id: defaultGroupId(subagent ? "subagent" : "chat"),
    parent_session_id: subagent
      ? String(payload.requestContext["parent_session_id"] ?? "") || null
      : null,
    root_session_id:
      payload.rootSessionId ??
      (subagent
        ? String(payload.requestContext["root_session_id"] ?? "") || null
        : null),
    parent_chat_id: null,
    fork_name_root_id: null,
    fork_turn_id: null,
    fork_turn_seq: null,
  };
  chat.archived = false;
  await store.upsertChatAsync(chat);
  return chat;
}

export async function touchChat(
  store: ChatsStore,
  chat: ChatSpec,
): Promise<void> {
  const data = store.load();
  const idx = data.chats.findIndex((c) => c.id === chat.id);
  if (idx < 0) return;
  const existing = data.chats[idx] as ChatSpec;
  const now = nowIso();
  if (now > existing.updated_at) {
    existing.updated_at = now;
    data.chats[idx] = existing;
    await store.save(data);
  }
}

export async function markFinished(
  store: ChatsStore,
  chatId: string,
): Promise<void> {
  const data = store.load();
  const idx = data.chats.findIndex((c) => c.id === chatId);
  if (idx < 0) return;
  const existing = data.chats[idx] as ChatSpec;
  const now = nowIso();
  if (existing.last_finished_at !== null && existing.last_finished_at >= now)
    return;
  existing.last_finished_at = now;
  if (now > existing.updated_at) existing.updated_at = now;
  data.chats[idx] = existing;
  await store.save(data);
}

function isResponseItem(
  item: unknown,
  status?: string,
): item is Record<string, unknown> {
  if (typeof item !== "object" || item === null) return false;
  const rec = item as Record<string, unknown>;
  return (
    rec["object"] === "response" &&
    (status === undefined || rec["status"] === status)
  );
}

async function runProducer(
  hub: ConsoleRunHub,
  run: ConsoleRun,
  deps: ConsoleChatDeps,
  agentId: string,
  workspaceDir: string,
  store: ChatsStore,
  chat: ChatSpec,
  payload: ExtractedPayload,
  body: Record<string, unknown>,
): Promise<void> {
  const streamQuery = deps.streamQueryFor!(agentId, workspaceDir);
  const request: RuntimeRequestLike = {
    session_id: chat.session_id,
    user_id: payload.senderId,
    channel: payload.channelId,
    input: (body["input"] as RuntimeRequestLike["input"]) ?? [],
    request_context: { ...payload.requestContext },
    ...(payload.rootSessionId
      ? { root_session_id: payload.rootSessionId }
      : {}),
    ...(payload.modelSlotOverride !== null &&
    payload.modelSlotOverride !== undefined
      ? { model_slot_override: payload.modelSlotOverride }
      : {}),
  };
  let heldCompleted: Record<string, unknown> | null = null;
  let terminalSeen = false;
  let failure: unknown = null;
  const iterator = streamQuery.streamQuery(request)[Symbol.asyncIterator]();
  const abortPromise = new Promise<"aborted">((resolve) => {
    run.abortListeners.add(() => resolve("aborted"));
  });
  try {
    for (;;) {
      if (run.aborted) break;
      const nextP = iterator.next();
      const raced = await Promise.race([
        nextP,
        abortPromise.then(() => "aborted" as const),
      ]);
      if (raced === "aborted") {
        await iterator.return?.(undefined);
        break;
      }
      const next = raced as IteratorResult<unknown>;
      if (next.done) break;
      const item = next.value;
      if (isResponseItem(item, "completed")) {
        heldCompleted = item;
        terminalSeen = true;
        continue;
      }
      if (isResponseItem(item)) terminalSeen = true;
      hub.emit(run, `data: ${pythonJsonDumps(item)}\n\n`);
    }
  } catch (exc) {
    failure = exc;
  } finally {
    // The run marker must be released even if emitting the terminal
    // item or persisting the finish time fails; otherwise every
    // later send to this chat is rejected with 409 forever.
    try {
      if (heldCompleted !== null) {
        hub.emit(run, `data: ${pythonJsonDumps(heldCompleted)}\n\n`);
      } else if (!terminalSeen && !run.aborted) {
        const message =
          failure instanceof Error
            ? failure.message
            : failure !== null
              ? String(failure)
              : "An error occurred while processing.";
        hub.emit(
          run,
          `data: ${pythonJsonDumps({
            object: "response",
            session_id: chat.session_id,
            status: "failed",
            error: { code: "sdk_error", message },
          })}\n\n`,
        );
      }
      if (heldCompleted !== null) {
        await markFinished(store, chat.id).catch(() => undefined);
      }
    } finally {
      hub.finish(run);
    }
  }
}

export async function handleConsoleChatRoute(
  req: Request,
  deps: ConsoleChatDeps,
  pathname: string,
): Promise<Response | null> {
  if (pathname !== "/api/console/chat" && pathname !== "/api/console/chat/stop")
    return null;
  if (!deps.workingDir || !deps.hub || !deps.streamQueryFor) {
    return detail("MultiAgentManager not initialized", 500);
  }
  const hub = deps.hub;
  const url = new URL(req.url);

  if (pathname === "/api/console/chat/stop") {
    if (req.method !== "POST") return null;
    const chatId = url.searchParams.get("chat_id") ?? "";
    if (!chatId) return detail("chat_id is required", 422);
    const resolved = await resolveAgent(req, deps.workingDir);
    if (resolved instanceof Response) return resolved;
    const store = new ChatsStore(resolved.profile.workspace_dir);
    let chat = store.getChat(chatId);
    if (chat === null) {
      chat =
        store
          .load()
          .chats.find(
            (c) => c.session_id === chatId && c.channel === "console",
          ) ?? null;
    }
    const stopped = chat !== null ? hub.stop(chat.id) : hub.stop(chatId);
    return json({ stopped });
  }

  if (req.method !== "POST") return null;
  const body = (await readJsonBody(req)) as Record<string, unknown>;
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return detail("Chat input is empty", 400);
  }
  const payload = extractPayload(body);
  if (!payload.isReconnect && payload.contentParts.length === 0) {
    return detail("Chat input is empty", 400);
  }
  const resolved = await resolveAgent(req, deps.workingDir);
  if (resolved instanceof Response) return resolved;
  const workspaceDir = resolved.profile.workspace_dir;
  const store = new ChatsStore(workspaceDir);
  const { name, firstText } = placeholderName(payload.contentParts);
  const chat = await getOrCreateChat(store, payload, name);

  if (payload.isReconnect) {
    const run = hub.get(chat.id);
    if (!run || run.finished) {
      return sseResponse([] as string[]);
    }
    return sseResponse(hub.subscribe(run));
  }

  if (hub.isRunning(chat.id)) {
    return detail(
      "A task is already running for this chat. Wait for it to finish or use a different session_id.",
      409,
    );
  }
  await touchChat(store, chat);
  // Web UI placeholder rename: first turn on a fresh placeholder chat
  // adopts the placeholder name (Python patches when the stored name
  // still equals the console placeholder metadata).
  const metaPlaceholder = chat.meta["console_placeholder_name"];
  if (
    firstText &&
    !chat.last_finished_at &&
    typeof metaPlaceholder === "string" &&
    metaPlaceholder === chat.name &&
    chat.name !== name
  ) {
    const data = store.load();
    const idx = data.chats.findIndex((c) => c.id === chat.id);
    if (idx >= 0) {
      (data.chats[idx] as ChatSpec).name = truncateName(name);
      await store.save(data);
    }
  }

  const run = hub.start(chat.id);
  void runProducer(
    hub,
    run,
    deps,
    resolved.agentId,
    workspaceDir,
    store,
    chat,
    payload,
    body,
  );
  if (firstText && deps.generateTitle) {
    void deps
      .generateTitle({
        workspaceDir,
        chatId: chat.id,
        userMessage: firstText,
        placeholderName: name,
      })
      .catch(() => undefined);
  }
  return sseResponse(hub.subscribe(run));
}
