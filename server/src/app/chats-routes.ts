import { canTitle, titleChat, type GenerateTitle } from "./chat-title.ts";
import { existsSync, statSync, unlinkSync } from "node:fs";
import { join, sep } from "node:path";
import { Database } from "bun:sqlite";
import { expandHome } from "../config/agent-config.ts";
import {
  isAppOwnedChat,
  isArchived,
  isSessionSource,
  nowIso,
  sessionStorageIdentity,
  truncateName,
  MAX_BATCH_SIZE,
  type ChatGroup,
  type ChatSpec,
  type SessionSource,
} from "../chats/models.ts";
import type { SteerControl } from "../runtime/steer.ts";
import type { MessageDump } from "../chats/transcript-blocks.ts";
import type { SteerReceipt } from "../chats/transcript-store.ts";
import {
  ChatsStore,
  defaultGroupId,
  getTranscriptPage,
  getUserMessagePage,
  getUserMessageText,
  orderedGroups,
  readCurrentUsage,
  TranscriptPageBudgetError,
  type HistoryPage,
  type TranscriptCursor,
} from "../chats/store.ts";
import type { TranscriptCatalog } from "../chats/transcript-catalog.ts";
import {
  jsonResponse as json,
  profilesOf,
  readJsonBody,
  resolveAgent,
  rootConfig,
} from "./feature-routes.ts";
import {
  dirKey,
  normalizeDirEntries,
  normalizeProjectDir,
  sessionProjectDirsRawFromMeta,
  MAX_PROJECT_DIRS,
} from "./project-dir.ts";
import type { ProviderStore } from "../providers/store.ts";
import { findModel } from "./providers-routes.ts";
import { sessionModel, thinkingView } from "../services/session-thinking.ts";
import { forgetToolDiscoverySessionBySessionId } from "../agentscope/tool-search.ts";
import {
  parseThinkingPreference,
  preferenceToWire,
  type ThinkingPreference,
} from "../providers/thinking.ts";
export interface SteerIdentity {
  agentId: string;
  sessionId: string;
  userId: string;
  channel: string;
}
export interface ChatsRouteDeps {
  generateTitle?: GenerateTitle;
  workingDir?: string;
  providerStore?: ProviderStore;
  chatStatusFor?: (
    agentId: string,
    chatId: string,
    sessionId?: string,
  ) => "idle" | "running";
  transcriptCatalogFor?: (
    agentId: string,
    workspaceDir: string,
  ) => TranscriptCatalog | null;
  steerControlFor?:
    ((identity: SteerIdentity) => SteerControl | null) | undefined;
}
function detail(message: string, status: number): Response {
  return json({ detail: message }, status);
}
function withStatus(
  deps: ChatsRouteDeps,
  agentId: string,
  chat: ChatSpec,
): ChatSpec {
  const status =
    deps.chatStatusFor?.(agentId, chat.id, chat.session_id) ?? "idle";
  return { ...chat, status };
}
function encodeB64(raw: Uint8Array): string {
  return Buffer.from(raw).toString("base64url");
}
function packU64(values: number[]): Uint8Array {
  const out = new Uint8Array(values.length * 8);
  const view = new DataView(out.buffer);
  values.forEach((v, i) => {
    view.setBigUint64(i * 8, BigInt(v), false);
  });
  return out;
}
function unpackU64(raw: Uint8Array): number[] {
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const out: number[] = [];
  for (let i = 0; i < raw.byteLength / 8; i++) {
    out.push(Number(view.getBigUint64(i * 8, false)));
  }
  return out;
}
function encodeCursor(cursor: TranscriptCursor | null): string | null {
  if (!cursor) return null;
  if (cursor.snapshotTurnSeq === null || cursor.snapshotEventSeq === null)
    throw new Error("history cursor is missing its snapshot");
  return encodeB64(
    packU64([
      cursor.snapshotTurnSeq,
      cursor.turnSeq,
      cursor.ordinal,
      cursor.contentBefore,
      cursor.textBefore,
      cursor.snapshotEventSeq,
    ]),
  );
}
function decodeCursor(value: string | null): TranscriptCursor | null {
  if (value === null) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1)
    throw new Error("invalid history cursor");
  const raw = Buffer.from(value, "base64url");
  if (raw.byteLength !== 48) throw new Error("invalid history cursor");
  const [snapshot, turnSeq, ordinal, contentBefore, textBefore, eventSeq] =
    unpackU64(raw) as [number, number, number, number, number, number];
  if (snapshot < 1 || turnSeq < 1 || turnSeq > snapshot + 1)
    throw new Error("invalid history cursor");
  return {
    turnSeq,
    ordinal,
    contentBefore,
    textBefore,
    snapshotTurnSeq: snapshot,
    snapshotEventSeq: eventSeq,
  };
}
function encodeSnapshot(page: HistoryPage): string {
  return encodeB64(packU64([page.snapshotTurnSeq, page.snapshotEventSeq]));
}
function isInvalidCursorError(exc: unknown): boolean {
  return (
    exc instanceof Error &&
    (exc.message === "invalid history cursor" ||
      exc.message === "history boundary message not found" ||
      exc.message === "history boundaries are mutually exclusive")
  );
}
function boolParam(
  url: URL,
  name: string,
  fallback: boolean | null,
): boolean | null {
  const raw = url.searchParams.get(name);
  if (raw === null) return fallback;
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  return fallback;
}
interface AgentChats {
  agentId: string;
  store: ChatsStore;
  workspaceDir: string;
  profile: Record<string, unknown>;
}
async function agentChats(
  req: Request,
  workingDir: string,
): Promise<AgentChats | Response> {
  const resolved = await resolveAgent(req, workingDir);
  if (resolved instanceof Response) return resolved;
  const workspaceDir =
    typeof resolved.profile.workspace_dir === "string"
      ? expandHome(resolved.profile.workspace_dir)
      : "";
  return {
    agentId: resolved.agentId,
    store: new ChatsStore(workspaceDir),
    workspaceDir,
    profile: resolved.profile as unknown as Record<string, unknown>,
  };
}
function historyMeta(page: HistoryPage | null): Record<string, unknown> {
  if (!page)
    return {
      has_more: false,
      next_before: null,
      snapshot: null,
      migration_pending: false,
    };
  return {
    has_more: page.hasMore,
    next_before: encodeCursor(page.nextBefore),
    snapshot: encodeSnapshot(page),
    migration_pending: false,
  };
}
function pyStrRepr(value: string): string {
  // Python repr() quote choice: single quotes unless the string
  // contains a single quote and no double quote.
  if (value.includes("'") && !value.includes('"'))
    return `"` + value.replace(/\\/g, "\\\\") + `"`;
  return "'" + value.replace(/\\/g, "\\\\").replace(/'/g, "\\'") + "'";
}
function steerScope(agentId: string, chat: ChatSpec): string | null {
  if (chat.channel !== "console") return null;
  const [sessionId, userId, channel] = sessionStorageIdentity(
    chat.session_id,
    chat.user_id,
    chat.channel,
  );
  const identity = `(${pyStrRepr(sessionId)}, ${pyStrRepr(userId)}, ${pyStrRepr(channel)})`;
  return `${agentId}:${identity}`;
}
function steerIdentity(agentId: string, chat: ChatSpec): SteerIdentity {
  const [sessionId, userId, channel] = sessionStorageIdentity(
    chat.session_id,
    chat.user_id,
    chat.channel,
  );
  return { agentId, sessionId, userId, channel };
}
function steerControl(
  deps: ChatsRouteDeps,
  agentId: string,
  chat: ChatSpec,
): SteerControl | null {
  return deps.steerControlFor?.(steerIdentity(agentId, chat)) ?? null;
}
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object")
    return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(",")}}`;
}
interface SteerStatusRead {
  control: SteerControl | null;
  receipts: SteerReceipt[];
}
function readSteerStatus(
  deps: ChatsRouteDeps,
  agentId: string,
  workspaceDir: string,
  chat: ChatSpec,
  turnIdParam: string | null,
): SteerStatusRead {
  const catalog = deps.transcriptCatalogFor?.(agentId, workspaceDir) ?? null;
  const listLatest = (turnId: string | null): SteerReceipt[] => {
    if (!catalog) return [];
    try {
      return catalog.listSteers({
        session_id: chat.session_id,
        user_id: chat.user_id,
        channel: chat.channel,
        turn_id: turnId,
        latest: true,
        include_messages: true,
      });
    } catch {
      return [];
    }
  };
  let control = steerControl(deps, agentId, chat);
  let receipts = listLatest(turnIdParam ?? control?.turnId ?? null);
  // Recover only turns observed before a new invocation can start.
  control = steerControl(deps, agentId, chat);
  const abandoned = [
    ...new Set(
      receipts
        .filter(
          (r) =>
            r.status === "accepted" &&
            (control === null || r.turn_id !== control.turnId),
        )
        .map((r) => r.turn_id),
    ),
  ];
  if (abandoned.length > 0 && catalog) {
    try {
      for (const lostTurn of abandoned) {
        catalog.failSteers({
          session_id: chat.session_id,
          user_id: chat.user_id,
          channel: chat.channel,
          turn_id: lostTurn,
          reason: "invocation_lost",
        });
      }
      receipts = listLatest(turnIdParam ?? control?.turnId ?? null);
    } catch {
      receipts = [];
    }
  }
  return { control, receipts };
}
function historySteer(
  deps: ChatsRouteDeps,
  agentId: string,
  workspaceDir: string,
  chat: ChatSpec,
  messages: unknown[],
): Record<string, unknown> | null | Response {
  if (chat.channel !== "console") return null;
  try {
    const { control, receipts } = readSteerStatus(
      deps,
      agentId,
      workspaceDir,
      chat,
      null,
    );
    const catalog = deps.transcriptCatalogFor?.(agentId, workspaceDir) ?? null;
    let byTurn: Record<string, unknown> = {};
    if (catalog && messages.length > 0) {
      try {
        byTurn = catalog.historySteers({
          session_id: chat.session_id,
          user_id: chat.user_id,
          channel: chat.channel,
          messages: messages as MessageDump[],
        });
      } catch (exc) {
        const message = exc instanceof Error ? exc.message : String(exc);
        if (!message.includes("does not exist")) throw exc;
      }
    }
    const statusNeedsSync =
      control !== null || receipts.some((r) => r.status === "accepted");
    const anyAccepted = Object.values(byTurn).some(
      (value) =>
        Array.isArray(value) &&
        value.some(
          (r) =>
            r !== null &&
            typeof r === "object" &&
            (r as Record<string, unknown>)["status"] === "accepted",
        ),
    );
    return {
      active_turn_id: control?.turnId ?? null,
      needs_sync: statusNeedsSync || anyAccepted,
      receipts_by_turn: byTurn,
    };
  } catch {
    return detail("Conversation receipts unavailable", 503);
  }
}
function readPage(
  store: ChatsStore,
  chat: ChatSpec,
  opts: {
    before?: TranscriptCursor | null;
    afterMessageId?: string | null;
    beforeMessageId?: string | null;
    limit?: number;
    maxBytes?: number;
    maxContentBlocks?: number;
  },
): HistoryPage | null {
  const dbPath = store.transcriptDbPathForChat(chat);
  if (!dbPath) return null;
  return getTranscriptPage(
    dbPath,
    {
      sessionId: chat.session_id,
      userId: chat.user_id,
      channel: chat.channel,
    },
    opts,
  );
}
function contextState(
  store: ChatsStore,
  chat: ChatSpec,
): { generation: number; usage: Record<string, unknown> | null } | null {
  const dbPath = store.transcriptDbPathForChat(chat);
  if (!dbPath) return null;
  try {
    return readCurrentUsage(dbPath, {
      sessionId: chat.session_id,
      userId: chat.user_id,
      channel: chat.channel,
    });
  } catch {
    return null;
  }
}
function deleteChatData(
  store: ChatsStore,
  removed: ChatSpec[],
  retainedIdentities: Set<string>,
): void {
  const identityOf = (c: ChatSpec) =>
    c.session_id +
    "\u0000" +
    (c.user_id || c.session_id) +
    "\u0000" +
    c.channel;
  const storageIds = new Set<string>();
  for (const chat of removed) {
    if (retainedIdentities.has(identityOf(chat))) continue;
    forgetToolDiscoverySessionBySessionId(chat.session_id);
    storageIds.add(chat.storage_id);
    const dbPath = store.transcriptDbPathForChat(chat);
    if (dbPath) {
      const stem = dbPath.split(sep).pop()!.replace(/\.db$/, "");
      storageIds.add(stem);
      for (const suffix of ["", "-wal", "-shm"]) {
        try {
          unlinkSync(dbPath + suffix);
        } catch {
          void 0;
        }
      }
    }
  }
  const catalog = store.catalogPath();
  if (existsSync(catalog) && storageIds.size > 0) {
    let db: Database | null = null;
    try {
      db = new Database(catalog);
      const hasTable = db
        .query(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='transcript_files'",
        )
        .get();
      if (hasTable) {
        for (const storageId of storageIds) {
          db.query("DELETE FROM transcript_files WHERE storage_id = ?").run(
            storageId,
          );
        }
      }
    } catch (exc) {
      console.error("Failed to remove transcript catalog rows: " + String(exc));
    } finally {
      db?.close();
    }
  }
}
// Validate and mutate the same snapshot under the workspace write queue.
async function editChats(
  store: ChatsStore,
  edit: (data: ReturnType<ChatsStore["load"]>) => Response,
): Promise<Response> {
  let result!: Response;
  await store.update((data) => {
    result = edit(data);
    return result.ok;
  });
  return result;
}
async function performDelete(
  store: ChatsStore,
  chatIds: string[],
): Promise<boolean> {
  let targets: ChatSpec[] = [];
  let retainedIdentities = new Set<string>();
  await store.update((data) => {
    targets = data.chats.filter((c) => chatIds.includes(c.id));
    if (targets.length === 0) return false;
    const removedIds = new Set(targets.map((c) => c.id));
    const retained = data.chats.filter((c) => !removedIds.has(c.id));
    const identityOf = (c: ChatSpec) =>
      c.session_id +
      "\u0000" +
      (c.user_id || c.session_id) +
      "\u0000" +
      c.channel;
    retainedIdentities = new Set(retained.map(identityOf));
    data.chats = retained;
    return true;
  });
  if (!targets.length) return false;
  deleteChatData(store, targets, retainedIdentities);
  return true;
}
function projectDirsResponse(
  ctx: AgentChats,
  chat: ChatSpec,
): Record<string, unknown> {
  const profile = ctx.profile;
  const agentDirs = normalizeDirEntries(profile.project_dirs);
  const agentProjectDir =
    agentDirs[0]?.path ??
    (typeof profile.project_dir === "string" && profile.project_dir
      ? normalizeProjectDir(profile.project_dir)
      : null);
  const rawSession = sessionProjectDirsRawFromMeta(chat.meta);
  let entries: Array<{ path: string; label: string | null }> = [];
  let source = "workspace_fallback";
  if (rawSession !== null) {
    entries = normalizeDirEntries(rawSession).map((e) => ({
      path: e.path,
      label: e.label ?? null,
    }));
    source = "session";
  } else if (agentDirs.length > 0) {
    entries = agentDirs.map((e) => ({
      path: e.path,
      label: e.label ?? null,
    }));
    source = "agent";
  }
  const workspaceKey = dirKey(ctx.workspaceDir);
  const views = entries.map((entry, index) => {
    let nearest: string | null = null;
    for (let i = 0; i < entries.length; i++) {
      if (i === index) continue;
      const anc = entries[i]!.path;
      const child = entry.path;
      if (
        child !== anc &&
        (child + sep).startsWith(anc.endsWith(sep) ? anc : anc + sep)
      ) {
        if (nearest === null || anc.length > nearest.length) nearest = anc;
      }
    }
    return {
      path: entry.path,
      label: entry.label,
      exists: existsSync(entry.path) && safeIsDir(entry.path),
      nested_with: nearest,
      is_workspace: dirKey(entry.path) === workspaceKey,
    };
  });
  return {
    project_dirs: views,
    source,
    agent_project_dir: agentProjectDir,
  };
}
function safeIsDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
export async function handleChatsRoute(
  req: Request,
  deps: ChatsRouteDeps,
  pathname: string,
): Promise<Response | null> {
  const workingDir = deps.workingDir;
  if (!workingDir) return null;
  if (!pathname.startsWith("/api/chats")) return null;
  const rest = pathname.slice("/api/chats".length);
  const method = req.method;
  const url = new URL(req.url);
  if (rest === "/resolve" && method === "GET") {
    const chatId = url.searchParams.get("chat_id") ?? "";
    if (!chatId) return detail("chat_id is required", 422);
    const currentAgentId = url.searchParams.get("current_agent_id");
    const root = await rootConfig(workingDir);
    const exact: Array<{ agent_id: string; chat: ChatSpec }> = [];
    const alias: Array<{ agent_id: string; chat: ChatSpec }> = [];
    for (const [agentId, profileRef] of Object.entries(profilesOf(root))) {
      if (profileRef.enabled === false) continue;
      if (typeof profileRef.workspace_dir !== "string") continue;
      const workspaceDir = expandHome(profileRef.workspace_dir);
      const agentJson = join(workspaceDir, "agent.json");
      let available = true;
      if (existsSync(agentJson)) {
        try {
          const doc = JSON.parse(await Bun.file(agentJson).text()) as Record<
            string,
            unknown
          >;
          const templateId =
            typeof doc.template_id === "string" ? doc.template_id : "";
          available = !templateId.startsWith("pawapp:");
        } catch {
          available = true;
        }
      }
      if (!available) continue;
      const store = new ChatsStore(workspaceDir);
      let chats: ChatSpec[];
      try {
        chats = store.load().chats;
      } catch {
        continue;
      }
      for (const chat of chats) {
        if (isAppOwnedChat(chat)) continue;
        if (chat.id === chatId) exact.push({ agent_id: agentId, chat });
        else if (currentAgentId === agentId && chat.session_id === chatId) {
          alias.push({ agent_id: agentId, chat });
        }
      }
    }
    const matches = exact.length > 0 ? exact : alias;
    if (matches.length === 0) return detail("Chat not found: " + chatId, 404);
    if (matches.length > 1)
      return detail("Chat reference is ambiguous: " + chatId, 409);
    return json(matches[0]);
  }
  const ctx = await agentChats(req, workingDir);
  if (ctx instanceof Response) return ctx;
  const store = ctx.store;
  if (rest === "/actions/auto-title") {
    if (method === "GET")
      return json(
        store
          .load()
          .chats.filter(canTitle)
          .map((c) => c.id),
      );
    if (method === "POST") {
      if (!deps.generateTitle)
        return detail("Title generation unavailable", 503);
      const body = await readJsonBody(req);
      if (typeof body.chat_id !== "string")
        return detail("chat_id is required", 422);
      try {
        return json({
          updated: await titleChat(store, body.chat_id, deps.generateTitle),
        });
      } catch {
        return detail("Title generation failed", 502);
      }
    }
  }
  if (rest === "" && method === "GET") {
    const userId = url.searchParams.get("user_id");
    const channel = url.searchParams.get("channel");
    const archived = boolParam(url, "archived", null);
    const includeAppOwned = boolParam(url, "include_app_owned", true);
    let chats = store.load().chats;
    if (userId !== null) chats = chats.filter((c) => c.user_id === userId);
    if (channel !== null) chats = chats.filter((c) => c.channel === channel);
    if (archived !== null)
      chats = chats.filter((c) => isArchived(c) === archived);
    if (!includeAppOwned) chats = chats.filter((c) => !isAppOwnedChat(c));
    return json(chats.map((c) => withStatus(deps, ctx.agentId, c)));
  }
  if (rest === "" && method === "POST") {
    const body = (await req.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!body || typeof body !== "object" || Array.isArray(body))
      return detail("Invalid chat payload", 422);
    const sessionId =
      typeof body.session_id === "string" ? body.session_id : "";
    const userId = typeof body.user_id === "string" ? body.user_id : "";
    const channel =
      typeof body.channel === "string" && body.channel
        ? body.channel
        : "console";
    if (!sessionId) return detail("session_id is required", 422);
    const data = store.load();
    const existing = data.chats.find(
      (c) =>
        c.session_id === sessionId &&
        c.user_id === userId &&
        c.channel === channel,
    );
    if (existing) return json(withStatus(deps, ctx.agentId, existing));
    const source: SessionSource = isSessionSource(body.source)
      ? body.source
      : "chat";
    const groupId =
      typeof body.group_id === "string" && body.group_id
        ? body.group_id
        : defaultGroupId(source);
    if (!data.groups.some((g) => g.id === groupId))
      return detail("Unknown chat group: " + groupId, 400);
    const chatId = crypto.randomUUID();
    let storageId: string = chatId;
    const resolvedDb = store.resolveSessionDatabasePath(
      sessionId,
      userId,
      channel,
    );
    if (resolvedDb) {
      const stem = resolvedDb.split(sep).pop()!.replace(/\.db$/, "");
      storageId = stem;
    }
    const now = nowIso();
    const chat: ChatSpec = {
      id: chatId,
      storage_id: storageId,
      name: truncateName(
        typeof body.name === "string" && body.name ? body.name : "New Chat",
      ),
      session_id: sessionId,
      user_id: userId,
      channel,
      created_at: now,
      updated_at: now,
      last_finished_at: null,
      meta:
        typeof body.meta === "object" &&
        body.meta !== null &&
        !Array.isArray(body.meta)
          ? (body.meta as Record<string, unknown>)
          : {},
      status: "idle",
      pinned: body.pinned === true,
      archived_at: null,
      source,
      group_id: groupId,
      parent_session_id:
        typeof body.parent_session_id === "string"
          ? body.parent_session_id
          : null,
      root_session_id:
        typeof body.root_session_id === "string" ? body.root_session_id : null,
      parent_chat_id:
        typeof body.parent_chat_id === "string" ? body.parent_chat_id : null,
      fork_name_root_id: null,
      fork_turn_id: null,
      fork_turn_seq: null,
    };
    chat.archived = false;
    await store.upsertChatAsync(chat);
    return json(withStatus(deps, ctx.agentId, chat));
  }
  if (rest === "/groups" && method === "GET") {
    return json(orderedGroups(store.load().groups));
  }
  if (rest === "/groups" && method === "POST") {
    const body = await readJsonBody(req);
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (
      typeof body.name !== "string" ||
      body.name.length < 1 ||
      body.name.length > 64
    )
      return detail("Invalid group name", 422);
    if (!name) return detail("Group name cannot be empty", 400);
    return editChats(store, (data) => {
      const nextOrder =
        data.groups.reduce((m, g) => Math.max(m, g.order), -1) + 1;
      const group: ChatGroup = {
        id: crypto.randomUUID(),
        name,
        order: nextOrder,
        kind: "custom",
        source: null,
        pinned: false,
      };
      data.groups.push(group);

      return json(group);
    });
  }
  if (rest === "/groups/order" && method === "PUT") {
    const body = await readJsonBody(req);
    const ids = Array.isArray(body.group_ids)
      ? body.group_ids.filter((v): v is string => typeof v === "string")
      : [];
    if (
      !Array.isArray(body.group_ids) ||
      ids.length !== body.group_ids.length ||
      ids.length < 2
    )
      return detail("Invalid group order", 422);
    return editChats(store, (data) => {
      const current = new Map(data.groups.map((g) => [g.id, g]));
      if (new Set(ids).size !== ids.length)
        return detail("Group order contains duplicate IDs", 400);
      if (ids.length !== current.size || ids.some((id) => !current.has(id))) {
        return detail("Group order must contain every group ID", 400);
      }
      const fixedIds = orderedGroups(data.groups)
        .filter((g) => g.kind === "cron" || g.kind === "subagents")
        .map((g) => g.id);
      const tail = ids.slice(ids.length - fixedIds.length);
      if (JSON.stringify(tail) !== JSON.stringify(fixedIds))
        return detail("Source groups must remain at the end", 400);
      data.groups = ids.map((id, i) => ({ ...current.get(id)!, order: i }));

      return json(orderedGroups(data.groups));
    });
  }
  const groupMatch = rest.match(/^\/groups\/([^/]+)$/);
  if (groupMatch && method === "PUT") {
    const groupId = decodeURIComponent(groupMatch[1]!);
    const body = await readJsonBody(req);
    const hasName = body.name !== undefined && body.name !== null;
    const hasPinned = body.pinned !== undefined && body.pinned !== null;
    if (!hasName && !hasPinned)
      return detail("At least one group field must be provided", 422);
    if (
      hasName &&
      (typeof body.name !== "string" ||
        body.name.length < 1 ||
        body.name.length > 64)
    ) {
      return detail("Invalid group name", 422);
    }
    return editChats(store, (data) => {
      const index = data.groups.findIndex((g) => g.id === groupId);
      if (index < 0) return detail("Chat group not found", 404);
      const group = data.groups[index]!;
      if (group.kind === "cron" || group.kind === "subagents")
        return detail("Source groups cannot be changed", 400);
      const updated: ChatGroup = { ...group };
      if (hasName) {
        const name = (body.name as string).trim();
        if (!name) return detail("Group name cannot be empty", 400);
        updated.name = name;
      }
      if (hasPinned) updated.pinned = body.pinned === true;
      data.groups[index] = updated;

      return json(updated);
    });
  }
  if (groupMatch && method === "DELETE") {
    const groupId = decodeURIComponent(groupMatch[1]!);
    return editChats(store, (data) => {
      const target = data.groups.find((g) => g.id === groupId);
      if (!target) return detail("Chat group not found", 404);
      if (target.kind !== "custom")
        return detail("Built-in chat groups cannot be deleted", 409);
      data.groups = data.groups.filter((g) => g.id !== groupId);
      data.chats = data.chats.map((c) =>
        c.group_id === groupId
          ? { ...c, group_id: defaultGroupId(c.source) }
          : c,
      );
      const sorted = [...data.groups].sort((a, b) => a.order - b.order);
      sorted.forEach((g, i) => {
        g.order = i;
      });

      return json({ success: true, group_id: groupId });
    });
  }
  if (rest === "/batch-delete" && method === "POST") {
    const body = (await req.json().catch(() => null)) as unknown;
    const ids = Array.isArray(body)
      ? body.filter((v): v is string => typeof v === "string")
      : [];
    const deleted = await performDelete(store, ids);
    return json({ deleted });
  }
  if (
    (rest === "/actions/batch-archive" ||
      rest === "/actions/batch-unarchive") &&
    method === "POST"
  ) {
    const body = await readJsonBody(req);
    const ids = Array.isArray(body.chat_ids)
      ? body.chat_ids.filter((v): v is string => typeof v === "string")
      : [];
    if (!Array.isArray(body.chat_ids) || ids.length !== body.chat_ids.length)
      return detail("Invalid chat_ids", 422);
    if (ids.length > MAX_BATCH_SIZE)
      return detail("Batch size limit exceeded", 422);
    const archive = rest.endsWith("batch-archive");
    return editChats(store, (data) => {
      const succeeded: string[] = [];
      const failed: Array<{
        chat_id: string;
        reason: string;
        message: string;
      }> = [];
      for (const chatId of ids) {
        const index = data.chats.findIndex((c) => c.id === chatId);
        if (index < 0) {
          failed.push({
            chat_id: chatId,
            reason: "not_found",
            message: "Chat not found: " + chatId,
          });
          continue;
        }
        const chat = data.chats[index]!;
        if (archive) {
          const status =
            deps.chatStatusFor?.(ctx.agentId, chatId, chat?.session_id) ??
            "idle";
          if (status === "running") {
            failed.push({
              chat_id: chatId,
              reason: "in_progress",
              message: "Chat is running",
            });
            continue;
          }
          if (!isArchived(chat)) {
            const updated = { ...chat, archived_at: nowIso() };
            updated.archived = true;
            data.chats[index] = updated;
          }
        } else if (isArchived(chat)) {
          const updated = { ...chat, archived_at: null };
          updated.archived = false;
          data.chats[index] = updated;
        }
        succeeded.push(chatId);
      }

      return json({ succeeded, failed });
    });
  }
  if (rest === "/thinking-default" && method === "GET") {
    const providerIdParam = url.searchParams.get("provider_id");
    const modelParam = url.searchParams.get("model");
    const selected =
      providerIdParam && modelParam
        ? { provider_id: providerIdParam, model: modelParam }
        : null;
    return json(
      thinkingView({
        profile: ctx.profile,
        modelOverride: selected,
        deps: { providerStore: deps.providerStore, findModel },
      }),
    );
  }
  const chatMatch = rest.match(/^\/([^/]+)$/);
  const subMatch = rest.match(/^\/([^/]+)\/(.+)$/);
  if (subMatch) {
    const chatId = decodeURIComponent(subMatch[1]!);
    const sub = subMatch[2]!;
    const chat = store.getChat(chatId);
    if (sub === "status" && method === "GET") {
      return json({
        status:
          deps.chatStatusFor?.(ctx.agentId, chatId, chat?.session_id) ?? "idle",
      });
    }
    if (sub === "fork-capability" && method === "GET") {
      if (!chat || isAppOwnedChat(chat)) return detail("Chat not found", 404);
      const turnId = url.searchParams.get("turn_id") ?? "";
      const catalog =
        deps.transcriptCatalogFor?.(ctx.agentId, ctx.workspaceDir) ?? null;
      let available = false;
      if (catalog !== null) {
        try {
          available = catalog.canForkTurn({
            session_id: chat.session_id,
            user_id: chat.user_id,
            channel: chat.channel,
            turn_id: turnId,
          });
        } catch {
          available = false;
        }
      }
      return json({
        can_fork: available,
        reason: available ? null : "Incomplete turn boundary",
      });
    }
    if (sub === "fork" && method === "POST") {
      if (!chat || isAppOwnedChat(chat)) return detail("Chat not found", 404);
      const catalog =
        deps.transcriptCatalogFor?.(ctx.agentId, ctx.workspaceDir) ?? null;
      if (catalog === null)
        return detail("Conversation storage is not available", 503);
      const body = await readJsonBody(req);
      const turnId = typeof body.turn_id === "string" ? body.turn_id : "";
      if (!turnId) return detail("turn_id is required", 422);
      const childId = crypto.randomUUID();
      const now = nowIso();
      const meta = { ...chat.meta };
      delete meta["deletion_pending"];
      const child: ChatSpec = {
        id: childId,
        storage_id: childId,
        name: chat.name,
        session_id: `fork-${crypto.randomUUID()}`,
        user_id: chat.user_id,
        channel: chat.channel,
        created_at: now,
        updated_at: now,
        last_finished_at: null,
        meta,
        status: "idle",
        pinned: false,
        archived_at: null,
        source: chat.source,
        group_id: chat.group_id,
        parent_session_id: null,
        root_session_id: null,
        parent_chat_id: chat.id,
        fork_name_root_id: null,
        fork_turn_id: turnId,
        fork_turn_seq: null,
      };
      child.archived = false;
      let turnSeq: number;
      try {
        turnSeq = catalog.forkAtTurn({
          source_session_id: chat.session_id,
          source_user_id: chat.user_id,
          source_channel: chat.channel,
          source_chat_id: chat.id,
          turn_id: turnId,
          target_session_id: child.session_id,
          target_user_id: child.user_id,
          target_channel: child.channel,
          target_storage_id: child.storage_id,
          native_context: false,
        });
      } catch (exc) {
        const message = exc instanceof Error ? exc.message : String(exc);
        if (
          message === "source transcript session not found" ||
          message === "fork turn not found"
        ) {
          return detail(message, 404);
        }
        return detail(message, 409);
      }
      child.fork_turn_seq = turnSeq;
      await store.upsertChatAsync(child);
      return json(withStatus(deps, ctx.agentId, child));
    }
    if (sub === "steer" && method === "GET") {
      if (!chat || isAppOwnedChat(chat)) return detail("Chat not found", 404);
      const { control, receipts } = readSteerStatus(
        deps,
        ctx.agentId,
        ctx.workspaceDir,
        chat,
        url.searchParams.get("turn_id"),
      );
      return json({
        scope: steerScope(ctx.agentId, chat),
        turn_id: control?.turnId ?? null,
        needs_sync:
          control !== null || receipts.some((r) => r.status === "accepted"),
        can_steer: control !== null && !control.unavailable,
        reason: control ? control.unavailable : "no_active_turn",
        receipts,
      });
    }
    if (sub === "steer" && method === "POST") {
      if (!chat || isAppOwnedChat(chat)) return detail("Chat not found", 404);
      const body = await readJsonBody(req);
      const turnId = body.turn_id;
      const clientMessageId = body.client_message_id;
      const content = body.content;
      if (
        typeof turnId !== "string" ||
        turnId.length < 1 ||
        turnId.length > 256
      )
        return detail("Invalid turn_id", 422);
      if (
        typeof clientMessageId !== "string" ||
        clientMessageId.length < 1 ||
        clientMessageId.length > 128
      )
        return detail("Invalid client_message_id", 422);
      if (
        !Array.isArray(content) ||
        content.length < 1 ||
        content.length > 32 ||
        content.some(
          (part) =>
            part === null || typeof part !== "object" || Array.isArray(part),
        )
      )
        return detail("Invalid content", 422);
      const catalog =
        deps.transcriptCatalogFor?.(ctx.agentId, ctx.workspaceDir) ?? null;
      let receipts: SteerReceipt[] = [];
      if (catalog) {
        try {
          receipts = catalog.listSteers({
            session_id: chat.session_id,
            user_id: chat.user_id,
            channel: chat.channel,
            turn_id: turnId,
            latest: false,
            include_messages: true,
          });
        } catch {
          receipts = [];
        }
      }
      for (const receipt of receipts) {
        if (receipt.client_message_id === clientMessageId) {
          if (
            receipt.turn_id !== turnId ||
            canonicalJson(receipt.content) !== canonicalJson(content)
          )
            return detail("idempotency_conflict", 409);
          return json(receipt);
        }
      }
      const control = steerControl(deps, ctx.agentId, chat);
      if (control === null || control.turnId !== turnId)
        return detail("no_active_turn", 409);
      try {
        const receipt = await control.accept(
          clientMessageId,
          content as Array<Record<string, unknown>>,
        );
        return json(receipt);
      } catch (exc) {
        const message = exc instanceof Error ? exc.message : String(exc);
        return detail(message, 409);
      }
    }
    if (sub === "thinking") {
      if (!chat) return detail("Chat not found", 404);
      const viewDeps = { providerStore: deps.providerStore, findModel };
      if (method === "GET") {
        return json(
          thinkingView({
            profile: ctx.profile,
            modelOverride: sessionModel(chat.meta),
            meta: chat.meta,
            deps: viewDeps,
          }),
        );
      }
      if (method === "PUT") {
        const body = await readJsonBody(req);
        const preference = parseThinkingPreference(body);
        if (preference === null) {
          return detail("Invalid thinking preference", 422);
        }
        const view = thinkingView({
          profile: ctx.profile,
          override: preference,
          modelOverride: sessionModel(chat.meta),
          deps: viewDeps,
        });
        const modelKeyParam = url.searchParams.get("model_key");
        if (modelKeyParam !== null && modelKeyParam !== view["model_key"]) {
          return detail("Session model changed; reload its settings", 409);
        }
        if (preference.level !== "inherit" && view["reason"] !== null) {
          return detail("Thinking setting is invalid for this model", 422);
        }
        const updated = await setSessionThinking(
          store,
          chat,
          preference,
          String(view["model_key"] ?? ""),
        );
        if (!updated) return detail("Chat not found", 404);
        return json(
          thinkingView({
            profile: ctx.profile,
            modelOverride: sessionModel(updated.meta),
            meta: updated.meta,
            deps: viewDeps,
          }),
        );
      }
      return null;
    }
    if (sub === "model" && method === "PUT") {
      if (!chat) return detail("Chat not found", 404);
      const raw = await req.json().catch(() => null);
      const model =
        raw === null || raw === undefined
          ? null
          : typeof raw === "object" && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : null;
      const slot =
        model &&
        typeof model["provider_id"] === "string" &&
        typeof model["model"] === "string"
          ? { provider_id: model["provider_id"], model: model["model"] }
          : null;
      if (model !== null && slot === null) {
        return detail("Invalid model slot", 422);
      }
      const view = thinkingView({
        profile: ctx.profile,
        modelOverride: slot,
        deps: { providerStore: deps.providerStore, findModel },
      });
      if (
        slot !== null &&
        (view["provider_id"] !== slot.provider_id ||
          view["model"] !== slot.model)
      ) {
        return detail("Model provider is unavailable", 422);
      }
      const updated = await setSessionModel(store, chat, slot);
      if (!updated) return detail("Chat not found", 404);
      return json(
        thinkingView({
          profile: ctx.profile,
          modelOverride: sessionModel(updated.meta),
          meta: updated.meta,
          deps: { providerStore: deps.providerStore, findModel },
        }),
      );
    }
    if (!chat) return detail("Chat not found: " + chatId, 404);
    if ((sub === "archive" || sub === "unarchive") && method === "POST") {
      return editChats(store, (data) => {
        const current = data.chats.find((c) => c.id === chatId);
        if (!current) return detail("Chat not found", 404);
        const archive = sub === "archive";
        if (
          archive &&
          deps.chatStatusFor?.(ctx.agentId, chatId, current.session_id) ===
            "running"
        )
          return detail("Chat is currently in progress, cannot archive", 409);
        if (isArchived(current) !== archive) {
          current.archived_at = archive ? nowIso() : null;
          current.archived = archive;
        }
        return json(withStatus(deps, ctx.agentId, current));
      });
    }
    if (sub === "project-dir" || sub === "project-dirs") {
      const singular = sub === "project-dir";
      if (singular) {
        if (method === "GET") {
          const view = projectDirsResponse(ctx, chat);
          const dirs = view.project_dirs as Array<Record<string, unknown>>;
          const fallback = ctx.workspaceDir;
          const first = dirs[0];
          return json({
            project_dir: first ? first.path : fallback,
            source: view.source,
            agent_project_dir: view.agent_project_dir,
            exists: first ? first.exists : safeIsDir(fallback),
          });
        }
        if (method === "PUT") {
          const body = await readJsonBody(req);
          const raw =
            typeof body.project_dir === "string" ? body.project_dir : "";
          const target = raw ? normalizeProjectDir(raw) : "";
          if (!target || !safeIsDir(target))
            return detail("Project directory is unavailable: " + raw, 400);
          const updated = await setSessionProjectDirs(store, chat, [
            { path: target, label: null },
          ]);
          if (!updated) return detail("Chat not found: " + chatId, 404);
          const view = projectDirsResponse(ctx, updated);
          const dirs = view.project_dirs as Array<Record<string, unknown>>;
          const first = dirs[0];
          return json({
            project_dir: first ? first.path : target,
            source: view.source,
            agent_project_dir: view.agent_project_dir,
            exists: first ? first.exists : safeIsDir(target),
          });
        }
        if (method === "DELETE") {
          const updated = await setSessionProjectDirs(store, chat, null);
          if (!updated) return detail("Chat not found: " + chatId, 404);
          const view = projectDirsResponse(ctx, updated);
          const dirs = view.project_dirs as Array<Record<string, unknown>>;
          const first = dirs[0];
          return json({
            project_dir: first ? first.path : ctx.workspaceDir,
            source: view.source,
            agent_project_dir: view.agent_project_dir,
            exists: first ? first.exists : safeIsDir(ctx.workspaceDir),
          });
        }
        return null;
      }
      if (method === "GET") return json(projectDirsResponse(ctx, chat));
      if (method === "PUT") {
        const body = await readJsonBody(req);
        const rawList = Array.isArray(body.project_dirs)
          ? body.project_dirs
          : [];
        if (rawList.length === 0)
          return detail(
            "project_dirs must contain at least one valid entry",
            422,
          );
        if (rawList.length > MAX_PROJECT_DIRS)
          return detail(
            "Too many project dirs (max " + MAX_PROJECT_DIRS + ")",
            422,
          );
        const entries = normalizeDirEntries(rawList);
        if (entries.length === 0)
          return detail(
            "project_dirs must contain at least one valid entry",
            422,
          );
        const missing = entries.find((e) => !safeIsDir(e.path));
        if (missing) return detail("Not a directory: " + missing.path, 422);
        const stored = entries.map((e) => ({
          path: e.path,
          label: e.label ?? null,
        }));
        const updated = await setSessionProjectDirs(store, chat, stored);
        if (!updated) return detail("Chat not found: " + chatId, 404);
        return json(projectDirsResponse(ctx, updated));
      }
      if (method === "DELETE") {
        const updated = await setSessionProjectDirs(store, chat, null);
        if (!updated) return detail("Chat not found: " + chatId, 404);
        return json(projectDirsResponse(ctx, updated));
      }
      return null;
    }
    if (sub === "messages" && method === "GET") {
      const includeAppOwned = boolParam(url, "include_app_owned", true);
      if (!includeAppOwned && isAppOwnedChat(chat))
        return detail("Chat not found: " + chatId, 404);
      const limitRaw = Number(url.searchParams.get("limit") ?? "5");
      const limit =
        Number.isInteger(limitRaw) && limitRaw >= 1 && limitRaw <= 100
          ? limitRaw
          : 5;
      const maxBytesRaw = Number(
        url.searchParams.get("max_bytes") ?? String(2 * 1024 * 1024),
      );
      const maxBytes =
        Number.isInteger(maxBytesRaw) &&
        maxBytesRaw >= 2048 &&
        maxBytesRaw <= 4 * 1024 * 1024
          ? maxBytesRaw
          : 2 * 1024 * 1024;
      let page: HistoryPage | null;
      try {
        page = readPage(store, chat, {
          before: decodeCursor(url.searchParams.get("before")),
          afterMessageId: url.searchParams.get("after_message_id"),
          beforeMessageId: url.searchParams.get("before_message_id"),
          limit,
          maxBytes,
          maxContentBlocks: 40,
        });
      } catch (exc) {
        if (exc instanceof TranscriptPageBudgetError)
          return detail("History page byte limit is too small", 400);
        if (isInvalidCursorError(exc))
          return detail("Invalid history cursor", 400);
        console.error("Failed to read chat history: " + String(exc));
        return detail("Conversation history unavailable", 503);
      }
      const pageSteer = historySteer(
        deps,
        ctx.agentId,
        ctx.workspaceDir,
        chat,
        page?.messages ?? [],
      );
      if (pageSteer instanceof Response) return pageSteer;
      if (!page) {
        return json({
          has_more: false,
          next_before: null,
          snapshot: null,
          migration_pending: false,
          steer_scope: steerScope(ctx.agentId, chat),
          steer: pageSteer,
          turn_fork_capabilities: {},
          messages: [],
        });
      }
      return json({
        ...historyMeta(page),
        steer_scope: steerScope(ctx.agentId, chat),
        steer: pageSteer,
        turn_fork_capabilities: {},
        messages: page.messages,
      });
    }
    if (sub === "user-messages" && method === "GET") {
      const includeAppOwned = boolParam(url, "include_app_owned", false);
      if (!includeAppOwned && isAppOwnedChat(chat))
        return detail("Chat not found: " + chatId, 404);
      const limitRaw = Number(url.searchParams.get("limit") ?? "200");
      const limit =
        Number.isInteger(limitRaw) && limitRaw >= 1 && limitRaw <= 1000
          ? limitRaw
          : 200;
      const dbPath = store.transcriptDbPathForChat(chat);
      if (!dbPath) {
        return json({
          has_more: false,
          next_before: null,
          snapshot: null,
          migration_pending: false,
          items: [],
          total: 0,
        });
      }
      let page;
      try {
        page = getUserMessagePage(
          dbPath,
          {
            sessionId: chat.session_id,
            userId: chat.user_id,
            channel: chat.channel,
          },
          { before: decodeCursor(url.searchParams.get("before")), limit },
        );
      } catch (exc) {
        if (isInvalidCursorError(exc))
          return detail("Invalid history cursor", 400);
        console.error("Failed to read user messages: " + String(exc));
        return detail("Conversation history unavailable", 503);
      }
      if (!page) {
        return json({
          has_more: false,
          next_before: null,
          snapshot: null,
          migration_pending: false,
          items: [],
          total: 0,
        });
      }
      return json({
        has_more: page.hasMore,
        next_before: encodeCursor(page.nextBefore),
        snapshot: encodeB64(
          packU64([page.snapshotTurnSeq, page.snapshotEventSeq]),
        ),
        migration_pending: false,
        items: page.items.map((item) => ({
          message_id: item.message_id,
          client_message_id: item.client_message_id,
          preview: item.preview,
          created_at: item.created_at,
          anchor: encodeCursor(item.anchor) ?? "",
        })),
        total: page.total,
      });
    }
    if (sub.startsWith("user-messages/") && method === "GET") {
      if (isAppOwnedChat(chat)) return detail("Chat not found", 404);
      const messageId = decodeURIComponent(sub.slice("user-messages/".length));
      const dbPath = store.transcriptDbPathForChat(chat);
      let text: string | null = null;
      if (dbPath) {
        try {
          text = getUserMessageText(
            dbPath,
            {
              sessionId: chat.session_id,
              userId: chat.user_id,
              channel: chat.channel,
            },
            messageId,
          );
        } catch (exc) {
          console.error("Failed to read user message: " + String(exc));
          return detail("History temporarily unavailable", 503);
        }
      }
      if (text === null) return detail("Message not found", 404);
      return json({ text });
    }
    return null;
  }
  if (chatMatch && method === "GET") {
    const chatId = decodeURIComponent(chatMatch[1]!);
    const includeAppOwned = boolParam(url, "include_app_owned", true);
    const chat = store.getChat(chatId);
    if (!chat) return detail("Chat not found: " + chatId, 404);
    if (!includeAppOwned && isAppOwnedChat(chat))
      return detail("Chat not found: " + chatId, 404);
    const fullHistory = boolParam(url, "full_history", true) ?? true;
    const status =
      deps.chatStatusFor?.(ctx.agentId, chatId, chat?.session_id) ?? "idle";
    const usage = contextState(store, chat);
    const context_state = usage
      ? { generation: usage.generation, usage: usage.usage }
      : null;
    let page: HistoryPage | null;
    try {
      page = readPage(store, chat, {
        limit: fullHistory ? 100 : 5,
        maxBytes: fullHistory ? Number.MAX_SAFE_INTEGER : 2 * 1024 * 1024,
        maxContentBlocks: fullHistory ? Number.MAX_SAFE_INTEGER : 40,
      });
    } catch (exc) {
      console.error("Failed to read chat history: " + String(exc));
      return detail("Conversation history unavailable", 503);
    }
    if (!page) {
      return json({
        messages: [],
        status,
        steer_scope: null,
        steer: null,
        turn_fork_capabilities: {},
        history: {
          has_more: false,
          next_before: null,
          snapshot: null,
          migration_pending: false,
        },
        context_state,
      });
    }
    if (fullHistory) {
      const messages = [...page.messages];
      let current = page;
      while (current.hasMore) {
        let older: HistoryPage | null;
        try {
          older = readPage(store, chat, {
            before: current.nextBefore,
            limit: 100,
            maxBytes: Number.MAX_SAFE_INTEGER,
            maxContentBlocks: Number.MAX_SAFE_INTEGER,
          });
        } catch {
          return detail("Conversation history unavailable", 503);
        }
        if (!older) return detail("Conversation history unavailable", 503);
        messages.unshift(...older.messages);
        current = older;
      }
      const completeSteer = historySteer(
        deps,
        ctx.agentId,
        ctx.workspaceDir,
        chat,
        messages,
      );
      if (completeSteer instanceof Response) return completeSteer;
      return json({
        messages,
        status,
        steer_scope: steerScope(ctx.agentId, chat),
        steer: completeSteer,
        turn_fork_capabilities: {},
        history: {
          has_more: false,
          next_before: null,
          snapshot: null,
          migration_pending: false,
        },
        context_state,
      });
    }
    const chatSteer = historySteer(
      deps,
      ctx.agentId,
      ctx.workspaceDir,
      chat,
      page.messages,
    );
    if (chatSteer instanceof Response) return chatSteer;
    return json({
      messages: page.messages,
      status,
      steer_scope: steerScope(ctx.agentId, chat),
      steer: chatSteer,
      turn_fork_capabilities: {},
      history: historyMeta(page),
      context_state,
    });
  }
  if (chatMatch && method === "PUT") {
    const chatId = decodeURIComponent(chatMatch[1]!);
    const body = await readJsonBody(req);
    for (const key of Object.keys(body)) {
      if (key !== "name" && key !== "pinned" && key !== "group_id") {
        return detail("Unexpected field: " + key, 422);
      }
    }
    return editChats(store, (data) => {
      const chat = data.chats.find((c) => c.id === chatId);
      if (!chat) return detail("Chat not found: " + chatId, 404);
      const updated = chat;

      if (body.name !== undefined && body.name !== null) {
        if (typeof body.name !== "string")
          return detail("name must be a string", 422);
        const name = truncateName(body.name);
        if (name !== chat.name) {
          updated.name = name;
          delete updated.meta.console_placeholder_name;
          updated.fork_name_root_id = chat.id;
        }
      }
      if (body.pinned !== undefined && body.pinned !== null) {
        if (typeof body.pinned !== "boolean")
          return detail("pinned must be a boolean", 422);
        updated.pinned = body.pinned;
      }
      if (body.group_id !== undefined && body.group_id !== null) {
        if (typeof body.group_id !== "string")
          return detail("group_id must be a string", 422);

        if (!data.groups.some((g) => g.id === body.group_id))
          return detail("Unknown chat group: " + body.group_id, 400);
        updated.group_id = body.group_id;
      }
      const onlyGroup =
        body.name === undefined &&
        body.pinned === undefined &&
        body.group_id !== undefined;
      if (!onlyGroup) {
        updated.updated_at = nowIso();
      }

      return json(withStatus(deps, ctx.agentId, updated));
    });
  }
  if (chatMatch && method === "DELETE") {
    const chatId = decodeURIComponent(chatMatch[1]!);
    const deleted = await performDelete(store, [chatId]);
    if (!deleted) return detail("Chat not found: " + chatId, 404);
    return json({ deleted: true });
  }
  return null;
}
async function setSessionModel(
  store: ChatsStore,
  chat: ChatSpec,
  model: { provider_id: string; model: string } | null,
): Promise<ChatSpec> {
  return store.updateExisting(chat.id, (current) => {
    const meta: Record<string, unknown> = { ...current.meta };
    const runtime: Record<string, unknown> = {
      ...((meta.runtime_context as Record<string, unknown>) ?? {}),
    };
    if (model === null) {
      delete runtime.model;
      delete runtime.thinking;
    } else {
      runtime.model = model;
    }
    meta.runtime_context = runtime;
    current.meta = meta;
    current.updated_at = nowIso();
  });
}

async function setSessionThinking(
  store: ChatsStore,
  chat: ChatSpec,
  preference: ThinkingPreference,
  modelKey: string,
): Promise<ChatSpec> {
  return store.updateExisting(chat.id, (current) => {
    const meta: Record<string, unknown> = { ...current.meta };
    const runtime: Record<string, unknown> = {
      ...((meta.runtime_context as Record<string, unknown>) ?? {}),
    };
    const settings: Record<string, unknown> = {
      ...((runtime.thinking as Record<string, unknown>) ?? {}),
    };
    if (preference.level === "inherit") delete settings[modelKey];
    else settings[modelKey] = preferenceToWire(preference);
    runtime.thinking = settings;
    if (Object.keys(runtime).length > 0) meta.runtime_context = runtime;
    else delete meta.runtime_context;
    current.meta = meta;
    current.updated_at = nowIso();
  });
}

async function setSessionProjectDirs(
  store: ChatsStore,
  chat: ChatSpec,
  projectDirs: Array<{ path: string; label: string | null }> | null,
): Promise<ChatSpec | null> {
  return store.updateExisting(chat.id, (current) => {
    const meta: Record<string, unknown> = { ...current.meta };
    const runtime: Record<string, unknown> = {
      ...((meta.runtime_context as Record<string, unknown>) ?? {}),
    };
    if (projectDirs && projectDirs.length > 0)
      runtime.project_dirs = projectDirs;
    else delete runtime.project_dirs;
    delete runtime.project_dir;
    delete runtime.project_name;
    if (Object.keys(runtime).length > 0) meta.runtime_context = runtime;
    else delete meta.runtime_context;
    current.meta = meta;
    current.updated_at = nowIso();
  });
}
