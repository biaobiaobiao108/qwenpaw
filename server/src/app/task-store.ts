// Port of app/task_store.py: persistent background-task records in
// WORKING_DIR/background_tasks.json with atomic writes, a
// cross-process lock file, corrupt-store quarantine, a 2000-record
// trim and 7-day terminal retention. Only `state` is the persisted
// lifecycle field; `status` is a computed compatibility projection.
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { TaskArtifacts } from "./task-artifacts.ts";

export const STATE_RUNNING = "running";
export const STATE_COMPLETED = "completed";
export const STATE_FAILED = "failed";
export const STATE_CANCELLED = "cancelled";
export const STATE_TIMED_OUT = "timed_out";

export const TERMINAL_STATES = new Set([
  STATE_COMPLETED,
  STATE_FAILED,
  STATE_CANCELLED,
  STATE_TIMED_OUT,
]);
export const ALL_STATES = new Set([STATE_RUNNING, ...TERMINAL_STATES]);

export const MAX_TASK_PAGE_SIZE = 200;
const MAX_TASKS = 2000;
const TERMINAL_TTL_SECONDS = 7 * 24 * 3600;
const FILE_LOCK_TIMEOUT_MS = 30000;

export type TaskRecord = Record<string, unknown> & {
  task_id?: string;
  state?: string;
  created_at?: number;
};

const TASK_VIEW_FIELDS = [
  "task_id",
  "client_request_id",
  "parent_task_id",
  "root_task_id",
  "depth",
  "title",
  "metadata",
  "state",
  "result_summary",
  "error",
  "artifacts",
  "timeout_s",
  "created_at",
  "started_at",
  "finished_at",
  "cancel_requested_at",
  "notified_at",
] as const;

function pythonJsonIndent2Sorted(value: unknown, level = 0): string {
  const pad = "  ".repeat(level + 1);
  const closePad = "  ".repeat(level);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const items = value.map(
      (item) => `${pad}${pythonJsonIndent2Sorted(item, level + 1)}`,
    );
    return `[\n${items.join(",\n")}\n${closePad}]`;
  }
  if (typeof value === "object" && value !== null) {
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec).sort();
    if (keys.length === 0) return "{}";
    const items = keys.map(
      (k) =>
        `${pad}${JSON.stringify(k)}: ${pythonJsonIndent2Sorted(rec[k], level + 1)}`,
    );
    return `{\n${items.join(",\n")}\n${closePad}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function sortKey(item: TaskRecord): [number, string] {
  return [Number(item["created_at"]) || 0, String(item["task_id"] ?? "")];
}

function compareSortKey(a: TaskRecord, b: TaskRecord): number {
  const [ca, ta] = sortKey(a);
  const [cb, tb] = sortKey(b);
  if (ca !== cb) return ca - cb;
  return ta < tb ? -1 : ta > tb ? 1 : 0;
}

export function newTaskRecord(args: {
  taskId: string;
  callerSessionId?: string | null;
  callerAgentId?: string | null;
  callerUserId?: string | null;
  callerChannel?: string | null;
  targetSessionId?: string | null;
  targetChatId?: string | null;
  targetAgentId?: string | null;
  title?: string;
  parentTaskId?: string | null;
  rootTaskId?: string | null;
  depth?: number;
  clientRequestId?: string | null;
  metadata?: Record<string, unknown> | null;
  timeoutS?: number | null;
  state?: string;
}): TaskRecord {
  const now = Date.now() / 1000;
  const state = args.state ?? STATE_RUNNING;
  return {
    task_id: args.taskId,
    client_request_id: args.clientRequestId ?? null,
    parent_task_id: args.parentTaskId ?? null,
    root_task_id: args.rootTaskId ?? args.parentTaskId ?? args.taskId,
    depth: args.depth ?? 0,
    caller_session_id: args.callerSessionId ?? null,
    caller_agent_id: args.callerAgentId ?? null,
    caller_user_id: args.callerUserId ?? null,
    caller_channel: args.callerChannel ?? null,
    target_session_id: args.targetSessionId ?? null,
    target_chat_id: args.targetChatId ?? null,
    target_agent_id: args.targetAgentId ?? null,
    title: args.title ?? "",
    metadata: { ...(args.metadata ?? {}) },
    state,
    result: null,
    result_summary: null,
    error: null,
    artifacts: [],
    timeout_s: args.timeoutS ?? null,
    created_at: now,
    started_at: state === STATE_RUNNING ? now : null,
    finished_at: state === STATE_RUNNING ? null : now,
    cancel_requested_at: null,
    notified_at: null,
  };
}

export function legacyStatus(record: TaskRecord): string {
  return record["state"] === STATE_RUNNING ? STATE_RUNNING : "finished";
}

export function taskView(
  record: TaskRecord,
  opts: { includeStatus?: boolean; includeResult?: boolean } = {},
): Record<string, unknown> {
  const view: Record<string, unknown> = {};
  for (const field of TASK_VIEW_FIELDS) view[field] = record[field] ?? null;
  const metadata = view["metadata"];
  view["metadata"] =
    typeof metadata === "object" &&
    metadata !== null &&
    !Array.isArray(metadata)
      ? { ...(metadata as Record<string, unknown>) }
      : {};
  view["artifacts"] = Array.isArray(view["artifacts"])
    ? [...(view["artifacts"] as unknown[])]
    : [];
  if (opts.includeStatus !== false) view["status"] = legacyStatus(record);
  if (opts.includeResult) view["result"] = record["result"] ?? null;
  return view;
}

export function summarizeResult(result: unknown, limit = 280): string | null {
  if (typeof result !== "object" || result === null || Array.isArray(result))
    return null;
  const rec = result as Record<string, unknown>;
  let text: string;
  if (rec["status"] === "failed") {
    const error =
      typeof rec["error"] === "object" && rec["error"] !== null
        ? (rec["error"] as Record<string, unknown>)
        : null;
    const message = error?.["message"];
    text = String(message ?? "Task failed");
  } else {
    text = "";
    const output = rec["output"];
    const last =
      Array.isArray(output) && output.length > 0
        ? (output[output.length - 1] as Record<string, unknown>)
        : null;
    if (last && Array.isArray(last["content"])) {
      const parts: string[] = [];
      for (const item of last["content"] as unknown[]) {
        if (
          typeof item === "object" &&
          item !== null &&
          (item as Record<string, unknown>)["type"] === "text"
        ) {
          parts.push(String((item as Record<string, unknown>)["text"] ?? ""));
        }
      }
      text = parts.join("\n").trim();
    }
    text = text || "Task completed";
  }
  if (text.length <= limit) return text;
  return `${text.slice(0, limit - 3)}...`;
}

function encodeCursor(item: TaskRecord): string {
  const payload = JSON.stringify({
    created_at: Number(item["created_at"]) || 0,
    task_id: String(item["task_id"] ?? ""),
  });
  return Buffer.from(payload, "utf8").toString("base64url").replace(/=+$/, "");
}

function decodeCursor(cursor: string): { createdAt: number; taskId: string } {
  try {
    const padded = cursor + "=".repeat((4 - (cursor.length % 4)) % 4);
    const data = JSON.parse(
      Buffer.from(padded, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    return {
      createdAt: Number(data["created_at"]),
      taskId: String(data["task_id"]),
    };
  } catch {
    throw new Error("invalid task cursor");
  }
}

export class BackgroundTaskStore {
  readonly tasksPath: string;
  readonly artifacts: TaskArtifacts;
  private tail: Promise<void> = Promise.resolve();

  constructor(workingDir: string) {
    this.tasksPath = join(workingDir, "background_tasks.json");
    this.artifacts = new TaskArtifacts(workingDir);
  }

  private lockPath(): string {
    return `${this.tasksPath}.lock`;
  }

  private async withFileLock<T>(fn: () => Promise<T> | T): Promise<T> {
    mkdirSync(join(this.tasksPath, ".."), { recursive: true });
    const lockPath = this.lockPath();
    const deadline = Date.now() + FILE_LOCK_TIMEOUT_MS;
    for (;;) {
      try {
        writeFileSync(lockPath, "", { flag: "wx" });
        break;
      } catch {
        if (Date.now() > deadline) {
          throw new Error(`timed out acquiring task store lock: ${lockPath}`);
        }
        await Bun.sleep(10);
      }
    }
    try {
      return await fn();
    } finally {
      try {
        unlinkSync(lockPath);
      } catch {
        void 0;
      }
    }
  }

  private async mutate<T>(
    mutator: (tasks: TaskRecord[]) => T,
    afterSave?: (saved: TaskRecord[], result: T) => void,
  ): Promise<T> {
    const run = this.tail.then(async () => {
      return this.withFileLock(() => {
        const tasks = this.loadTasksLocked();
        const result = mutator(tasks);
        const saved = this.trim(tasks);
        this.saveTasks(saved);
        afterSave?.(saved, result);
        return result;
      });
    });
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private moveCorruptAside(reason: string): void {
    const stamp = new Date()
      .toISOString()
      .replace(/[-:]/g, "")
      .replace(/\..*$/, "")
      .replace("T", "-");
    let quarantine = join(
      join(this.tasksPath, ".."),
      `background_tasks.json.corrupt-${stamp}`,
    );
    let counter = 1;
    while (existsSync(quarantine)) {
      quarantine = join(
        join(this.tasksPath, ".."),
        `background_tasks.json.corrupt-${stamp}-${counter}`,
      );
      counter += 1;
    }
    try {
      renameSync(this.tasksPath, quarantine);
    } catch (exc) {
      const code = (exc as { code?: string }).code;
      if (code !== "ENOENT") {
        console.warn(
          `Failed to quarantine corrupt background task store ${this.tasksPath}: ${exc instanceof Error ? exc.message : String(exc)} (${reason})`,
        );
        return;
      }
      return;
    }
    console.warn(
      `Quarantined corrupt background task store ${this.tasksPath} as ${quarantine}: ${reason}`,
    );
  }

  private loadTasksLocked(): TaskRecord[] {
    if (!existsSync(this.tasksPath)) return [];
    try {
      const data = JSON.parse(readFileSync(this.tasksPath, "utf8")) as unknown;
      if (!Array.isArray(data)) {
        console.warn(`Background task store ${this.tasksPath} is not a list`);
        this.moveCorruptAside("top-level value is not a list");
        return [];
      }
      return data.filter(
        (item): item is TaskRecord =>
          typeof item === "object" && item !== null && !Array.isArray(item),
      );
    } catch (exc) {
      if (exc instanceof SyntaxError) {
        console.warn(
          `Failed to load background tasks from ${this.tasksPath}: ${(exc as Error).message}`,
        );
        this.moveCorruptAside(`invalid JSON: ${(exc as Error).message}`);
        return [];
      }
      console.warn(
        `Failed to load background tasks from ${this.tasksPath}: ${exc instanceof Error ? exc.message : String(exc)}`,
      );
      return [];
    }
  }

  private loadTasks(): TaskRecord[] {
    if (!existsSync(this.tasksPath)) return [];
    try {
      const data = JSON.parse(readFileSync(this.tasksPath, "utf8")) as unknown;
      if (!Array.isArray(data)) {
        console.warn(`Background task store ${this.tasksPath} is not a list`);
        return [];
      }
      return data.filter(
        (item): item is TaskRecord =>
          typeof item === "object" && item !== null && !Array.isArray(item),
      );
    } catch (exc) {
      if (exc instanceof SyntaxError) {
        console.warn(
          `Failed to load background tasks from ${this.tasksPath}: ${(exc as Error).message}`,
        );
        void this.withFileLock(() => {
          const again = this.loadTasksLocked();
          void again;
        }).catch(() => undefined);
        return [];
      }
      console.warn(
        `Failed to load background tasks from ${this.tasksPath}: ${exc instanceof Error ? exc.message : String(exc)}`,
      );
      return [];
    }
  }

  private saveTasks(tasks: TaskRecord[]): void {
    const dir = join(this.tasksPath, "..");
    mkdirSync(dir, { recursive: true });
    const tmp = `${this.tasksPath}.tmp-${process.pid}-${Math.floor(Math.random() * 1e9)}`;
    writeFileSync(tmp, pythonJsonIndent2Sorted(tasks), {
      encoding: "utf8",
      mode: 0o600,
    });
    renameSync(tmp, this.tasksPath);
  }

  private trim(tasks: TaskRecord[]): TaskRecord[] {
    if (tasks.length <= MAX_TASKS) return tasks;
    const ordered = [...tasks].sort((a, b) => compareSortKey(b, a));
    const terminal = ordered.filter((item) =>
      TERMINAL_STATES.has(String(item["state"])),
    );
    const active = ordered.filter(
      (item) => !TERMINAL_STATES.has(String(item["state"])),
    );
    const keep = [
      ...active,
      ...terminal.slice(0, Math.max(MAX_TASKS - active.length, 0)),
    ];
    return [...keep].sort((a, b) => compareSortKey(b, a));
  }

  async createTask(
    record: TaskRecord,
  ): Promise<{ record: TaskRecord; created: boolean }> {
    const taskId = String(record["task_id"] ?? "");
    if (!taskId) throw new Error("task_id is required");
    const callerSessionId = record["caller_session_id"];
    const clientRequestId = record["client_request_id"];
    return this.mutate((tasks) => {
      if (clientRequestId) {
        for (const item of tasks) {
          if (
            item["caller_session_id"] === callerSessionId &&
            item["client_request_id"] === clientRequestId
          ) {
            return { record: item, created: false };
          }
        }
      }
      for (const item of tasks) {
        if (item["task_id"] === taskId) {
          throw new Error(`duplicate task_id: ${taskId}`);
        }
      }
      tasks.unshift(record);
      return { record, created: true };
    });
  }

  async getTask(taskId: string): Promise<TaskRecord | null> {
    for (const item of this.loadTasks()) {
      if (item["task_id"] === taskId) return item;
    }
    return null;
  }

  async getTasks(taskIds: Iterable<string>): Promise<Map<string, TaskRecord>> {
    const wanted = new Set([...taskIds].map(String));
    const out = new Map<string, TaskRecord>();
    if (wanted.size === 0) return out;
    for (const item of this.loadTasks()) {
      const id = String(item["task_id"] ?? "");
      if (wanted.has(id)) out.set(id, item);
    }
    return out;
  }

  async updateTask(
    taskId: string,
    fields: Record<string, unknown>,
  ): Promise<TaskRecord | null> {
    if ("state" in fields) {
      throw new Error("use transition_task for state changes");
    }
    if ("task_id" in fields) {
      throw new Error("task_id is immutable");
    }
    return this.mutate((tasks) => {
      for (const item of tasks) {
        if (item["task_id"] === taskId) {
          Object.assign(item, fields);
          return item;
        }
      }
      return null;
    });
  }

  async transitionTask(
    taskId: string,
    args: {
      toState: string;
      expectedState?: string;
      fields?: Record<string, unknown>;
    },
  ): Promise<{ record: TaskRecord | null; changed: boolean }> {
    if (!TERMINAL_STATES.has(args.toState)) {
      throw new Error(`not a terminal state: ${args.toState}`);
    }
    const fields = args.fields ?? {};
    if ("state" in fields || "task_id" in fields) {
      throw new Error("state and task_id are managed by transition_task");
    }
    const expected = args.expectedState ?? STATE_RUNNING;
    return this.mutate((tasks) => {
      for (const item of tasks) {
        if (item["task_id"] !== taskId) continue;
        if (item["state"] !== expected) return { record: item, changed: false };
        item["state"] = args.toState;
        item["finished_at"] = Date.now() / 1000;
        Object.assign(item, fields);
        return { record: item, changed: true };
      }
      return { record: null, changed: false };
    });
  }

  async listTasks(
    args: {
      callerSessionId?: string | null;
      state?: string | null;
      parentTaskId?: string | null;
      rootTaskId?: string | null;
      limit?: number;
      cursor?: string | null;
    } = {},
  ): Promise<{ tasks: TaskRecord[]; nextCursor: string | null }> {
    let tasks = this.loadTasks();
    if (args.callerSessionId) {
      tasks = tasks.filter(
        (t) => t["caller_session_id"] === args.callerSessionId,
      );
    }
    if (args.state) tasks = tasks.filter((t) => t["state"] === args.state);
    if (args.parentTaskId) {
      tasks = tasks.filter((t) => t["parent_task_id"] === args.parentTaskId);
    }
    if (args.rootTaskId) {
      tasks = tasks.filter((t) => t["root_task_id"] === args.rootTaskId);
    }
    tasks.sort((a, b) => compareSortKey(b, a));
    if (args.cursor) {
      const cursorKey = decodeCursor(args.cursor);
      tasks = tasks.filter((item) => {
        const [created, tid] = sortKey(item);
        if (created !== cursorKey.createdAt)
          return created < cursorKey.createdAt;
        return tid < cursorKey.taskId;
      });
    }
    const pageSize = Math.max(
      0,
      Math.min(Math.trunc(args.limit ?? 50), MAX_TASK_PAGE_SIZE),
    );
    const page = tasks.slice(0, pageSize);
    const nextCursor =
      pageSize > 0 && tasks.length > pageSize && page.length > 0
        ? encodeCursor(page[page.length - 1] as TaskRecord)
        : null;
    return { tasks: page, nextCursor };
  }

  async findByClientRequest(
    callerSessionId: string | null,
    clientRequestId: string,
  ): Promise<TaskRecord | null> {
    if (!clientRequestId) return null;
    for (const item of this.loadTasks()) {
      if (
        item["client_request_id"] === clientRequestId &&
        item["caller_session_id"] === callerSessionId
      ) {
        return item;
      }
    }
    return null;
  }

  async listNotifiable(
    args: { callerSessionId?: string | null; limit?: number } = {},
  ): Promise<TaskRecord[]> {
    const pending = this.loadTasks().filter(
      (t) =>
        TERMINAL_STATES.has(String(t["state"])) &&
        !t["notified_at"] &&
        t["caller_session_id"] &&
        t["caller_agent_id"] &&
        (!args.callerSessionId ||
          t["caller_session_id"] === args.callerSessionId),
    );
    pending.sort((a, b) => compareSortKey(b, a));
    return pending.slice(
      0,
      Math.max(0, Math.min(Math.trunc(args.limit ?? 500), MAX_TASKS)),
    );
  }

  async markNotified(taskId: string, when?: number | null): Promise<boolean> {
    return this.mutate((tasks) => {
      for (const item of tasks) {
        if (item["task_id"] !== taskId) continue;
        if (!TERMINAL_STATES.has(String(item["state"]))) return false;
        if (item["notified_at"]) return false;
        item["notified_at"] = when ?? Date.now() / 1000;
        return true;
      }
      return false;
    });
  }

  async releaseNotification(taskId: string): Promise<boolean> {
    const updated = await this.updateTask(taskId, { notified_at: null });
    return updated !== null;
  }

  async reconcileRunning(reason = "process restarted"): Promise<number> {
    const now = Date.now() / 1000;
    return this.mutate((tasks) => {
      let changed = 0;
      for (const item of tasks) {
        if (item["state"] !== STATE_RUNNING) continue;
        item["state"] = STATE_FAILED;
        item["finished_at"] = now;
        item["error"] = { message: reason };
        item["result"] = {
          status: "failed",
          error: { message: reason },
        };
        item["result_summary"] = reason;
        changed += 1;
      }
      return changed;
    });
  }

  async purgeExpired(ttlSeconds = TERMINAL_TTL_SECONDS): Promise<number> {
    const cutoff = Date.now() / 1000 - ttlSeconds;
    const removed = await this.mutate(
      (tasks) => {
        const removedItems = tasks.filter((item) => {
          if (!TERMINAL_STATES.has(String(item["state"]))) return false;
          const finished =
            Number(item["finished_at"]) || Number(item["created_at"]) || 0;
          return finished < cutoff;
        });
        if (removedItems.length > 0) {
          const dropped = new Set(removedItems);
          const kept = tasks.filter((item) => !dropped.has(item));
          tasks.length = 0;
          tasks.push(...kept);
        }
        return removedItems;
      },
      (saved, removedItems) => {
        if (removedItems.length === 0) return;
        for (const item of removedItems) {
          this.artifacts.deleteTaskArtifactsSync(String(item["task_id"] ?? ""));
        }
        this.artifacts.cleanupOrphansSync(
          new Set(saved.map((t) => String(t["task_id"] ?? ""))),
        );
      },
    );
    return removed.length;
  }
}
