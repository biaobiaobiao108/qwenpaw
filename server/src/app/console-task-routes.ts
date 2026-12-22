// Port of the background-task half of app/routers/console.py:
// POST /console/chat/task, GET task detail/events/artifacts,
// GET /console/chat/tasks, POST wait and cancel. Execution runs
// through WorkspaceStreamQuery; the run also occupies the console
// hub for the chat so foreground sends conflict exactly as with
// Python TaskTracker. Fork worktree finalization is skipped (fork
// support is not ported); project-dir persistence waits for the
// ContextVars hook.
import { ChatsStore } from "../chats/store.ts";
import { pythonJsonDumps } from "../runtime/schemas.ts";
import type { RuntimeRequestLike } from "../runtime/runtime.ts";
import {
  jsonResponse as json,
  readJsonBody,
  resolveAgent,
} from "./feature-routes.ts";
import { ConsoleRunHub, sseResponse, type ConsoleRun } from "./console-chat.ts";
import {
  getOrCreateChat,
  extractPayload,
  markFinished,
  placeholderName,
  touchChat,
  type ExtractedPayload,
} from "./console-chat-routes.ts";
import type { WorkspaceStreamQuery } from "./stream-query.ts";
import {
  BackgroundTaskStore,
  STATE_CANCELLED,
  STATE_COMPLETED,
  STATE_FAILED,
  STATE_TIMED_OUT,
  TERMINAL_STATES,
  ALL_STATES,
  MAX_TASK_PAGE_SIZE,
  newTaskRecord,
  summarizeResult,
  taskView,
  type TaskRecord,
} from "./task-store.ts";
import { TaskRuntimeRegistry, type RunningTaskEntry } from "./task-runtime.ts";
import { parsePositiveTimeoutSeconds } from "../agents/tools/agent-api.ts";

export const DEFAULT_STREAM_TASK_TIMEOUT_SECONDS = 3600;

const MAX_TASK_TITLE_CHARS = 200;
const MAX_CLIENT_REQUEST_ID_CHARS = 200;
const MAX_METADATA_BYTES = 16 * 1024;
const MAX_METADATA_KEYS = 64;
const MAX_METADATA_DEPTH = 3;
const WAIT_MODES = new Set(["all", "any"]);
const WAIT_MAX_TASKS = 100;
const WAIT_MAX_SECONDS = 60;
const CANCEL_POLICIES = new Set(["abandon", "request_cancel", "terminate"]);
const CANCEL_RUNNER_WAIT_MS = 5000;
const TASK_EVENT_POLL_MS = 250;
const TASK_EVENT_HEARTBEAT_MS = 15000;

export interface ConsoleTaskDeps {
  workingDir?: string;
  hub?: ConsoleRunHub;
  streamQueryFor?: (
    agentId: string,
    workspaceDir: string,
  ) => WorkspaceStreamQuery;
  store?: BackgroundTaskStore;
  runtime?: TaskRuntimeRegistry;
}

export class TaskHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "TaskHttpError";
    this.status = status;
  }
}

function detail(message: string, status: number): Response {
  return json({ detail: message }, status);
}

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : {};
}

function validateTaskMetadata(raw: unknown): JsonRecord {
  if (raw === null || raw === undefined) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new TaskHttpError(400, "metadata must be a JSON object");
  }
  let encoded: string;
  try {
    encoded = pythonJsonDumps(raw);
  } catch {
    throw new TaskHttpError(400, "metadata must be JSON-serializable");
  }
  if (Buffer.byteLength(encoded, "utf8") > MAX_METADATA_BYTES) {
    throw new TaskHttpError(
      400,
      `metadata exceeds ${MAX_METADATA_BYTES} bytes`,
    );
  }
  let keys = 0;
  const walk = (value: unknown, depth: number): void => {
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      if (depth > MAX_METADATA_DEPTH) {
        throw new TaskHttpError(
          400,
          `metadata depth exceeds ${MAX_METADATA_DEPTH}`,
        );
      }
      keys += Object.keys(value as JsonRecord).length;
      if (keys > MAX_METADATA_KEYS) {
        throw new TaskHttpError(
          400,
          `metadata exceeds ${MAX_METADATA_KEYS} keys`,
        );
      }
      for (const nested of Object.values(value as JsonRecord)) {
        walk(nested, depth + 1);
      }
    } else if (Array.isArray(value)) {
      for (const nested of value) walk(nested, depth);
    }
  };
  walk(raw, 1);
  return raw as JsonRecord;
}

function validateTaskIdField(name: string, raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string") {
    throw new TaskHttpError(400, `${name} must be a string`);
  }
  const value = raw.trim();
  if (value.includes("\r") || value.includes("\n")) {
    throw new TaskHttpError(400, `${name} must not contain newlines`);
  }
  if (Array.from(value).length > MAX_CLIENT_REQUEST_ID_CHARS) {
    throw new TaskHttpError(
      400,
      `${name} exceeds ${MAX_CLIENT_REQUEST_ID_CHARS} characters`,
    );
  }
  return value || null;
}

function taskTitle(name: string): string {
  return Array.from(String(name ?? "").trim())
    .slice(0, MAX_TASK_TITLE_CHARS)
    .join("");
}

function resolveStreamTaskTimeout(raw: unknown): number {
  if (raw === null || raw === undefined) {
    return DEFAULT_STREAM_TASK_TIMEOUT_SECONDS;
  }
  try {
    return parsePositiveTimeoutSeconds(raw, { fieldName: "timeout" });
  } catch (exc) {
    throw new TaskHttpError(
      400,
      exc instanceof Error ? exc.message : String(exc),
    );
  }
}

async function resolveLineage(
  store: BackgroundTaskStore,
  parentTaskId: string | null,
  callerSessionId: string,
): Promise<{ rootTaskId: string | null; depth: number }> {
  if (!parentTaskId) return { rootTaskId: null, depth: 0 };
  const parent = await store.getTask(parentTaskId);
  if (parent === null) {
    throw new TaskHttpError(404, `Parent task not found: ${parentTaskId}`);
  }
  if (parent["caller_session_id"] !== callerSessionId) {
    throw new TaskHttpError(403, "Parent task belongs to another session");
  }
  if (TERMINAL_STATES.has(String(parent["state"]))) {
    throw new TaskHttpError(
      409,
      `Parent task is already ${String(parent["state"])}: ${parentTaskId}`,
    );
  }
  return {
    rootTaskId:
      (typeof parent["root_task_id"] === "string" && parent["root_task_id"]) ||
      parentTaskId,
    depth: Number(parent["depth"] ?? 0) + 1,
  };
}

async function finishBackgroundTask(
  store: BackgroundTaskStore,
  taskId: string,
  toState: string,
  result: JsonRecord | null,
): Promise<boolean> {
  try {
    const prepared = await store.artifacts.prepareResult(taskId, result);
    const { changed } = await store.transitionTask(taskId, {
      toState,
      fields: {
        result: prepared.inline,
        artifacts: prepared.artifacts,
        result_summary: summarizeResult(result),
        error: asRecord(result)["error"] ?? null,
      },
    });
    return changed;
  } catch (exc) {
    console.error(
      `Failed to persist terminal state for task ${taskId}: ${exc instanceof Error ? exc.message : String(exc)}`,
    );
    const fallbackState = toState === STATE_COMPLETED ? STATE_FAILED : toState;
    const fallbackResult: JsonRecord =
      toState === STATE_COMPLETED
        ? {
            status: "failed",
            error: {
              message: `Failed to persist task result: ${exc instanceof Error ? exc.message : String(exc)}`,
            },
          }
        : typeof result === "object" && result !== null
          ? result
          : {
              status: "failed",
              error: {
                message: exc instanceof Error ? exc.message : String(exc),
              },
            };
    try {
      const { changed } = await store.transitionTask(taskId, {
        toState: fallbackState,
        fields: {
          result: fallbackResult,
          result_summary: summarizeResult(fallbackResult),
          error: asRecord(fallbackResult)["error"] ?? null,
        },
      });
      return changed;
    } catch (fallbackExc) {
      console.error(
        `Failed to persist fallback terminal state for task ${taskId}: ${fallbackExc instanceof Error ? fallbackExc.message : String(fallbackExc)}`,
      );
      return false;
    }
  }
}

async function collectDescendants(
  store: BackgroundTaskStore,
  taskId: string,
): Promise<TaskRecord[]> {
  const descendants: TaskRecord[] = [];
  const frontier = [taskId];
  while (frontier.length > 0) {
    const parent = frontier.pop() as string;
    let cursor: string | null = null;
    for (;;) {
      const page = await store.listTasks({
        parentTaskId: parent,
        limit: MAX_TASK_PAGE_SIZE,
        cursor,
      });
      for (const record of page.tasks) {
        descendants.push(record);
        frontier.push(String(record["task_id"] ?? ""));
      }
      cursor = page.nextCursor;
      if (!cursor) break;
    }
  }
  return descendants.filter((item) => Boolean(item["task_id"]));
}

async function cancelTaskRecord(
  deps: Required<Pick<ConsoleTaskDeps, "store" | "runtime">>,
  taskId: string,
  args: { reason: string; wait: boolean; cancelReason?: string },
): Promise<{ record: TaskRecord | null; changed: boolean }> {
  const result: JsonRecord = {
    status: "failed",
    error: { message: args.reason },
  };
  const { record, changed } = await deps.store.transitionTask(taskId, {
    toState: STATE_CANCELLED,
    fields: {
      result,
      result_summary: summarizeResult(result),
      error: result["error"],
      cancel_requested_at: Date.now() / 1000,
    },
  });
  if (changed) {
    const entry = deps.runtime.get(taskId);
    if (entry) {
      entry.cancelReason = args.cancelReason ?? "user";
      entry.abort();
      if (args.wait) {
        const done = await Promise.race([
          entry.done.then(() => "done" as const),
          Bun.sleep(CANCEL_RUNNER_WAIT_MS).then(() => "pending" as const),
        ]);
        if (done === "pending") {
          console.warn(
            `Task ${taskId} did not stop within ${CANCEL_RUNNER_WAIT_MS / 1000}s after cancel`,
          );
        }
      }
    }
  }
  return { record, changed };
}

async function cancelDescendants(
  deps: Required<Pick<ConsoleTaskDeps, "store" | "runtime">>,
  taskId: string,
  args: { reason: string; wait: boolean; cancelReason?: string },
): Promise<TaskRecord[]> {
  const cancelled: TaskRecord[] = [];
  for (const child of await collectDescendants(deps.store, taskId)) {
    const childId = String(child["task_id"]);
    const { record, changed } = await cancelTaskRecord(deps, childId, args);
    if (changed && record !== null) cancelled.push(record);
  }
  return cancelled;
}

interface RunHandle {
  entry: RunningTaskEntry;
  abort: () => void;
}

function startTaskRun(args: {
  deps: Required<ConsoleTaskDeps>;
  hubRun: ConsoleRun;
  taskId: string;
  agentId: string;
  workspaceDir: string;
  chatsStore: ChatsStore;
  chatId: string;
  sessionId: string;
  payload: ExtractedPayload;
  body: JsonRecord;
  effectiveTimeout: number;
}): RunHandle {
  const { deps, hubRun, taskId } = args;
  let abortResolve: () => void = () => undefined;
  const abortPromise = new Promise<void>((resolve) => {
    abortResolve = resolve;
  });
  let resolveDone: () => void = () => undefined;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  let timedOut = false;
  let abortedByCancel = false;
  const abort = () => {
    abortedByCancel = true;
    abortResolve();
  };
  const entry: RunningTaskEntry = {
    taskId,
    callerSessionId: args.sessionId,
    targetSessionId: args.sessionId,
    targetChatId: args.chatId,
    targetAgentId: args.agentId,
    parentTaskId: null,
    cancelReason: null,
    abort,
    done,
  };
  deps.runtime.register(entry);
  const guard = setTimeout(() => {
    timedOut = true;
    entry.cancelReason = "task_timeout";
    abort();
  }, args.effectiveTimeout * 1000);

  const run = async () => {
    let lastResponse: JsonRecord | null = null;
    let heldCompleted: JsonRecord | null = null;
    let failure: unknown = null;
    let cancelled = false;
    const query = deps.streamQueryFor!(args.agentId, args.workspaceDir);
    const request: RuntimeRequestLike = {
      session_id: args.sessionId,
      user_id: args.payload.senderId,
      channel: args.payload.channelId,
      input: (args.body["input"] as RuntimeRequestLike["input"]) ?? [],
      request_context: {
        ...args.payload.requestContext,
        _background_task_id: taskId,
      },
      ...(args.payload.rootSessionId
        ? { root_session_id: args.payload.rootSessionId }
        : {}),
      ...(args.payload.modelSlotOverride !== null &&
      args.payload.modelSlotOverride !== undefined
        ? { model_slot_override: args.payload.modelSlotOverride }
        : {}),
    };
    const iterator = query.streamQuery(request)[Symbol.asyncIterator]();
    try {
      for (;;) {
        const raced = await Promise.race([
          iterator.next(),
          abortPromise.then(() => "aborted" as const),
        ]);
        if (raced === "aborted") {
          cancelled = true;
          await iterator.return?.(undefined);
          break;
        }
        const next = raced as IteratorResult<unknown>;
        if (next.done) break;
        const item = next.value as JsonRecord;
        const isTurnUsage =
          typeof item === "object" &&
          item !== null &&
          (item as JsonRecord)["type"] === "turn_usage";
        if (!isTurnUsage) lastResponse = item;
        if (
          (item as JsonRecord)["object"] === "response" &&
          (item as JsonRecord)["status"] === "completed"
        ) {
          heldCompleted = item;
          continue;
        }
        deps.hub!.emit(hubRun, `data: ${pythonJsonDumps(item)}\n\n`);
      }
    } catch (exc) {
      failure = exc;
    }
    clearTimeout(guard);
    if (heldCompleted !== null && !cancelled && failure === null) {
      deps.hub!.emit(hubRun, `data: ${pythonJsonDumps(heldCompleted)}\n\n`);
      const result: JsonRecord = {
        status: "completed",
        session_id: args.sessionId,
        ...lastResponse,
      };
      const changed = await finishBackgroundTask(
        deps.store!,
        taskId,
        STATE_COMPLETED,
        result,
      );
      void changed;
      await markFinished(args.chatsStore, args.chatId).catch(() => undefined);
    } else if (cancelled || failure !== null) {
      const error: JsonRecord = timedOut
        ? {
            message: `Task timed out after ${args.effectiveTimeout}s`,
            code: "timeout",
          }
        : failure !== null &&
            !(failure instanceof Error && failure.name === "AbortError")
          ? {
              message:
                failure instanceof Error ? failure.message : String(failure),
            }
          : { message: "Task cancelled" };
      const terminalState = timedOut
        ? STATE_TIMED_OUT
        : cancelled
          ? STATE_CANCELLED
          : STATE_FAILED;
      const changed = await finishBackgroundTask(
        deps.store!,
        taskId,
        terminalState,
        {
          status: "failed",
          error,
        },
      );
      if (timedOut && changed) {
        await cancelDescendants(
          deps as Required<Pick<ConsoleTaskDeps, "store" | "runtime">>,
          taskId,
          {
            reason: "Parent task timed out",
            wait: false,
            cancelReason: "task_timeout",
          },
        );
      }
      void abortedByCancel;
    }
    deps.runtime.unregister(taskId);
    deps.hub!.finish(hubRun);
    resolveDone();
  };
  void run();
  return { entry, abort };
}

export function createConsoleTaskDeps(args: {
  workingDir: string;
  hub: ConsoleRunHub;
  streamQueryFor: NonNullable<ConsoleTaskDeps["streamQueryFor"]>;
}): Required<ConsoleTaskDeps> {
  return {
    workingDir: args.workingDir,
    hub: args.hub,
    streamQueryFor: args.streamQueryFor,
    store: new BackgroundTaskStore(args.workingDir),
    runtime: new TaskRuntimeRegistry(),
  };
}

function sseFrame(event: string, payload: unknown): string {
  return `event: ${event}\ndata: ${pythonJsonDumps(payload)}\n\n`;
}

export async function handleConsoleTaskRoute(
  req: Request,
  deps: ConsoleTaskDeps,
  pathname: string,
): Promise<Response | null> {
  if (!pathname.startsWith("/api/console/chat/task")) return null;
  if (
    !deps.workingDir ||
    !deps.hub ||
    !deps.streamQueryFor ||
    !deps.store ||
    !deps.runtime
  ) {
    return detail("MultiAgentManager not initialized", 500);
  }
  const storeDeps = deps as Required<ConsoleTaskDeps>;
  const store = storeDeps.store;
  const url = new URL(req.url);
  const rest = pathname.slice("/api/console".length);

  try {
    // POST /chat/tasks/wait + GET /chat/tasks (exact segments first)
    if (rest === "/chat/tasks/wait" && req.method === "POST") {
      const body = asRecord(await readJsonBody(req));
      const callerSessionId = body["caller_session_id"];
      const taskIds = body["task_ids"];
      const mode = typeof body["mode"] === "string" ? body["mode"] : "all";
      const timeout =
        typeof body["timeout"] === "number" ? body["timeout"] : 30;
      if (typeof callerSessionId !== "string") {
        return detail("caller_session_id is required", 422);
      }
      if (!Array.isArray(taskIds)) {
        return detail("task_ids is required", 422);
      }
      if (!WAIT_MODES.has(mode)) {
        return detail(`Unknown wait mode: ${mode}`, 400);
      }
      if (taskIds.length < 1 || taskIds.length > WAIT_MAX_TASKS) {
        return detail(
          `task_ids must contain between 1 and ${WAIT_MAX_TASKS} ids`,
          400,
        );
      }
      if (taskIds.some((id) => typeof id !== "string" || !id.trim())) {
        return detail("task_ids must not contain empty ids", 400);
      }
      if (
        !Number.isFinite(timeout) ||
        timeout < 0 ||
        timeout > WAIT_MAX_SECONDS
      ) {
        return detail(
          `timeout must be a number between 0 and ${WAIT_MAX_SECONDS} seconds`,
          400,
        );
      }
      const result = await waitForTasks(
        store,
        taskIds.map(String),
        callerSessionId,
        mode,
        timeout,
      );
      return json(result);
    }

    if (rest === "/chat/tasks" && req.method === "GET") {
      const callerSessionId = url.searchParams.get("caller_session_id");
      if (!callerSessionId) {
        return detail("caller_session_id is required", 422);
      }
      const state = url.searchParams.get("state");
      if (state !== null && !ALL_STATES.has(state)) {
        return detail(`Unknown task state: ${state}`, 400);
      }
      const limitRaw = url.searchParams.get("limit") ?? "50";
      const limit = Number(limitRaw);
      if (!Number.isInteger(limit)) {
        return detail("limit must be an integer", 422);
      }
      if (limit < 0 || limit > MAX_TASK_PAGE_SIZE) {
        return detail(`limit must be between 0 and ${MAX_TASK_PAGE_SIZE}`, 400);
      }
      const page = await store.listTasks({
        callerSessionId,
        state,
        parentTaskId: url.searchParams.get("parent_task_id"),
        rootTaskId: url.searchParams.get("root_task_id"),
        limit,
        cursor: url.searchParams.get("cursor"),
      });
      return json({
        tasks: page.tasks.map((record) =>
          taskView(record, { includeStatus: false }),
        ),
        next_cursor: page.nextCursor,
      });
    }

    const taskMatch = rest.match(
      /^\/chat\/task\/([^/]+)(\/(events|artifacts\/([^/]+)|cancel))?$/,
    );

    if (rest === "/chat/task" && req.method === "POST") {
      const body = asRecord(await readJsonBody(req));
      return await submitTask(req, storeDeps, body);
    }

    if (!taskMatch) return null;
    const taskId = decodeURIComponent(taskMatch[1] as string);
    const action = taskMatch[3];

    if (action === undefined && req.method === "GET") {
      const record = await store.getTask(taskId);
      if (record === null) {
        return detail(`Task not found: ${taskId}`, 404);
      }
      const caller = url.searchParams.get("caller_session_id");
      if (caller && record["caller_session_id"] !== caller) {
        return detail("Task belongs to another session", 403);
      }
      const view = taskView(record, { includeStatus: true });
      if (
        TERMINAL_STATES.has(String(record["state"])) &&
        record["result"] !== null &&
        record["result"] !== undefined
      ) {
        view["result"] = record["result"];
      }
      return json(view);
    }

    if (action === "events" && req.method === "GET") {
      const caller = url.searchParams.get("caller_session_id");
      if (!caller) return detail("caller_session_id is required", 422);
      const record = await store.getTask(taskId);
      if (record === null) {
        return detail(`Task not found: ${taskId}`, 404);
      }
      if (record["caller_session_id"] !== caller) {
        return detail("Task belongs to another session", 403);
      }
      const events = (async function* () {
        let lastState: string | null = null;
        let lastEmit = Date.now();
        for (;;) {
          if (req.signal.aborted) return;
          const current = await store.getTask(taskId);
          if (current === null) {
            yield sseFrame("error", { detail: `Task not found: ${taskId}` });
            return;
          }
          const state = String(current["state"] ?? "");
          if (state !== lastState) {
            lastState = state;
            lastEmit = Date.now();
            yield sseFrame(
              "state",
              taskView(current, { includeStatus: false }),
            );
            if (TERMINAL_STATES.has(state)) {
              yield sseFrame("end", { task_id: taskId, state });
              return;
            }
          } else if (Date.now() - lastEmit >= TASK_EVENT_HEARTBEAT_MS) {
            lastEmit = Date.now();
            yield ": ping\n\n";
          }
          await Bun.sleep(TASK_EVENT_POLL_MS);
        }
      })();
      return sseResponse(events);
    }

    if (action?.startsWith("artifacts/") && req.method === "GET") {
      const name = decodeURIComponent(taskMatch[4] as string);
      const record = await store.getTask(taskId);
      if (record === null) {
        return detail(`Task not found: ${taskId}`, 404);
      }
      const caller = url.searchParams.get("caller_session_id");
      if (caller && record["caller_session_id"] !== caller) {
        return detail("Task belongs to another session", 403);
      }
      const artifacts = Array.isArray(record["artifacts"])
        ? record["artifacts"]
        : [];
      const allowed = new Set(
        artifacts
          .filter(
            (item): item is JsonRecord =>
              typeof item === "object" && item !== null && !Array.isArray(item),
          )
          .map((item) => item["name"]),
      );
      if (!allowed.has(name)) {
        return detail(`Artifact not found: ${name}`, 404);
      }
      let data: Buffer;
      try {
        data = store.artifacts.readArtifact(taskId, name);
      } catch {
        return detail(`Artifact not found: ${name}`, 404);
      }
      return new Response(new Uint8Array(data), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "Content-Disposition": `attachment; filename="${name}"`,
        },
      });
    }

    if (action === "cancel" && req.method === "POST") {
      const caller = url.searchParams.get("caller_session_id");
      if (!caller) return detail("caller_session_id is required", 422);
      const cascade = url.searchParams.get("cascade") ?? "request_cancel";
      if (!CANCEL_POLICIES.has(cascade)) {
        return detail(`Unknown cascade policy: ${cascade}`, 400);
      }
      const record = await store.getTask(taskId);
      if (record === null) {
        return detail(`Task not found: ${taskId}`, 404);
      }
      if (record["caller_session_id"] !== caller) {
        return detail("Task belongs to another session", 403);
      }
      const wait = cascade === "terminate";
      const { record: current, changed } = await cancelTaskRecord(
        storeDeps,
        taskId,
        { reason: "Task cancelled", wait, cancelReason: "user" },
      );
      let descendants: Array<Record<string, unknown>> = [];
      if (cascade === "request_cancel" || cascade === "terminate") {
        const cancelled = await cancelDescendants(storeDeps, taskId, {
          reason: "Parent task cancelled",
          wait,
          cancelReason: "user",
        });
        descendants = cancelled.map((item) => ({
          task_id: item["task_id"] ?? null,
          state: item["state"] ?? null,
        }));
      }
      return json({
        task_id: taskId,
        state: (current ?? record)["state"] ?? null,
        cancelled: changed,
        cascade,
        descendants,
      });
    }

    return null;
  } catch (exc) {
    if (exc instanceof TaskHttpError) {
      return detail(exc.message, exc.status);
    }
    throw exc;
  }
}

async function ownedTaskRecords(
  store: BackgroundTaskStore,
  taskIds: string[],
  callerSessionId: string,
): Promise<TaskRecord[]> {
  const unique: string[] = [];
  for (const id of taskIds) {
    if (!unique.includes(id)) unique.push(id);
  }
  const records = await store.getTasks(unique);
  const ordered: TaskRecord[] = [];
  for (const taskId of unique) {
    const record = records.get(taskId);
    if (!record) {
      throw new TaskHttpError(404, `Task not found: ${taskId}`);
    }
    if (record["caller_session_id"] !== callerSessionId) {
      throw new TaskHttpError(403, "Task belongs to another session");
    }
    ordered.push(record);
  }
  return ordered;
}

async function waitForTasks(
  store: BackgroundTaskStore,
  taskIds: string[],
  callerSessionId: string,
  mode: string,
  timeout: number,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeout * 1000;
  for (;;) {
    const records = await ownedTaskRecords(store, taskIds, callerSessionId);
    const terminal = records.map((r) =>
      TERMINAL_STATES.has(String(r["state"])),
    );
    const satisfied =
      mode === "all" ? terminal.every(Boolean) : terminal.some(Boolean);
    const remaining = deadline - Date.now();
    if (satisfied || remaining <= 0) {
      return {
        mode,
        satisfied,
        timed_out: !satisfied,
        tasks: records.map((record) =>
          taskView(record, { includeStatus: false }),
        ),
      };
    }
    await Bun.sleep(Math.min(250, remaining));
  }
}

async function submitTask(
  req: Request,
  deps: Required<ConsoleTaskDeps>,
  body: JsonRecord,
): Promise<Response> {
  const resolved = await resolveAgent(req, deps.workingDir);
  if (resolved instanceof Response) return resolved;
  const agentId = resolved.agentId;
  const workspaceDir = resolved.profile.workspace_dir;
  const effectiveTimeout = resolveStreamTaskTimeout(body["timeout"] ?? null);
  const taskId = `task-${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const payload = extractPayload(body);
  const sessionId = payload.sessionId;
  const metadata = validateTaskMetadata(body["metadata"] ?? null);
  const clientRequestId = validateTaskIdField(
    "client_request_id",
    body["client_request_id"] ?? null,
  );
  const parentTaskId = validateTaskIdField(
    "parent_task_id",
    body["parent_task_id"] ?? null,
  );
  const callerSessionId =
    validateTaskIdField(
      "caller_session_id",
      body["caller_session_id"] ?? null,
    ) ?? sessionId;
  const callerAgentId =
    validateTaskIdField("caller_agent_id", body["caller_agent_id"] ?? null) ??
    agentId;
  const callerUserId =
    validateTaskIdField("caller_user_id", body["caller_user_id"] ?? null) ??
    payload.senderId;
  const callerChannel =
    validateTaskIdField("caller_channel", body["caller_channel"] ?? null) ??
    payload.channelId;
  const lineage = await resolveLineage(
    deps.store,
    parentTaskId,
    callerSessionId,
  );

  if (clientRequestId) {
    const existing = await deps.store.findByClientRequest(
      callerSessionId,
      clientRequestId,
    );
    if (existing !== null) {
      return json({
        task_id: existing["task_id"],
        timeout: (existing["timeout_s"] as number | null) || effectiveTimeout,
        deduplicated: true,
      });
    }
  }

  const chatsStore = new ChatsStore(workspaceDir);
  const { name } = placeholderName(payload.contentParts);
  const chat = await getOrCreateChat(chatsStore, payload, name);
  await touchChat(chatsStore, chat);

  if (deps.hub.isRunning(chat.id)) {
    return detail(
      "A task is already running for this chat. Wait for it to finish or use a different session_id.",
      409,
    );
  }

  const record = newTaskRecord({
    taskId,
    clientRequestId,
    parentTaskId,
    rootTaskId: lineage.rootTaskId,
    depth: lineage.depth,
    callerSessionId,
    callerAgentId,
    callerUserId,
    callerChannel,
    targetSessionId: sessionId,
    targetChatId: chat.id,
    targetAgentId: agentId,
    title: taskTitle(name),
    metadata,
    timeoutS: effectiveTimeout,
  });
  const hubRun = deps.hub.start(chat.id);
  let created;
  try {
    created = await deps.store.createTask(record);
  } catch (error) {
    deps.hub.finish(hubRun);
    throw error;
  }
  if (!created.created) {
    deps.hub.finish(hubRun);
    return json({
      task_id: created.record["task_id"],
      timeout:
        (created.record["timeout_s"] as number | null) || effectiveTimeout,
      deduplicated: true,
    });
  }

  startTaskRun({
    deps,
    hubRun,
    taskId,
    agentId,
    workspaceDir,
    chatsStore,
    chatId: chat.id,
    sessionId,
    payload,
    body,
    effectiveTimeout,
  });
  return json({ task_id: taskId, timeout: effectiveTimeout });
}
