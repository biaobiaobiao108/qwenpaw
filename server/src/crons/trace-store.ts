// Port of app/inbox_trace_store.py. The trace directory is
// injected (Python uses WORKING_DIR/inbox_traces) and writes are
// atomic with sorted keys like Python's write_json_atomic.
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object")
    return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`).join(",")}}`;
}

export function toJsonable(value: unknown): unknown {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  )
    return value;
  if (Array.isArray(value)) return value.map(toJsonable);
  if (typeof value === "object") {
    const rec = value as Record<string, unknown>;
    if (typeof rec["model_dump"] === "function") {
      return toJsonable(
        (rec["model_dump"] as (mode?: string) => unknown).call(value, "json"),
      );
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) out[String(k)] = toJsonable(v);
    return out;
  }
  return { repr: String(value) };
}

export interface TracePayload {
  run_id: string;
  created_at: number;
  completed_at: number | null;
  status: string;
  meta: Record<string, unknown>;
  events: Array<{ at: number | null; event: unknown }>;
  error?: string;
}

export class InboxTraceStore {
  private readonly traceDir: string;
  private lockTail: Promise<unknown> = Promise.resolve();

  constructor(traceDir: string) {
    this.traceDir = traceDir;
  }

  private withLock<T>(fn: () => T): Promise<T> {
    const run = this.lockTail.then(fn, fn);
    this.lockTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private tracePath(runId: string): string {
    return join(this.traceDir, `${runId}.json`);
  }

  private readTraceSync(runId: string): TracePayload {
    const path = this.tracePath(runId);
    if (!existsSync(path)) {
      return {
        run_id: runId,
        created_at: Date.now() / 1000,
        completed_at: null,
        status: "running",
        meta: {},
        events: [],
      };
    }
    const data = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (data === null || typeof data !== "object" || Array.isArray(data)) {
      throw new Error("invalid trace file");
    }
    const payload = data as TracePayload;
    if (!Array.isArray(payload.events)) payload.events = [];
    return payload;
  }

  private writeTraceSync(runId: string, payload: TracePayload): void {
    mkdirSync(this.traceDir, { recursive: true });
    const path = this.tracePath(runId);
    const tmp = `${path}.${process.pid}.${createHash("sha1").update(stableStringify(payload)).digest("hex").slice(0, 8)}.tmp`;
    writeFileSync(tmp, stableStringify(payload), "utf8");
    renameSync(tmp, path);
  }

  async createTrace(
    runId: string,
    meta: Record<string, unknown> = {},
  ): Promise<void> {
    await this.withLock(() => {
      this.writeTraceSync(runId, {
        run_id: runId,
        created_at: Date.now() / 1000,
        completed_at: null,
        status: "running",
        meta: (toJsonable(meta) as Record<string, unknown>) ?? {},
        events: [],
      });
    });
  }

  async appendTraceEvents(
    runId: string,
    events: Array<Record<string, unknown>>,
  ): Promise<void> {
    if (!events.length) return;
    const normalized: Array<{ at: number | null; event: unknown }> = [];
    for (const item of events) {
      if (item === null || typeof item !== "object") continue;
      normalized.push({
        at: (item["at"] as number | null | undefined) ?? Date.now() / 1000,
        event: toJsonable(item["event"]),
      });
    }
    if (!normalized.length) return;
    await this.withLock(() => {
      const payload = this.readTraceSync(runId);
      payload.events = [...payload.events, ...normalized];
      this.writeTraceSync(runId, payload);
    });
  }

  async finalizeTrace(
    runId: string,
    status: string,
    error?: string | null,
  ): Promise<void> {
    await this.withLock(() => {
      const payload = this.readTraceSync(runId);
      payload.status = status;
      payload.completed_at = Date.now() / 1000;
      if (error !== null && error !== undefined) payload.error = error;
      this.writeTraceSync(runId, payload);
    });
  }

  async getTrace(runId: string): Promise<TracePayload | null> {
    if (!existsSync(this.tracePath(runId))) return null;
    return this.withLock(() => this.readTraceSync(runId));
  }

  async deleteTrace(runId: string): Promise<boolean> {
    if (!runId) return false;
    return this.withLock(() => {
      const path = this.tracePath(runId);
      if (!existsSync(path)) return false;
      unlinkSync(path);
      return true;
    });
  }
}

export function flattenSessionMessages(
  content: unknown,
): Array<Record<string, unknown>> {
  if (!Array.isArray(content)) return [];
  const messages: Array<Record<string, unknown>> = [];
  for (const item of content) {
    if (item !== null && typeof item === "object" && !Array.isArray(item)) {
      messages.push(item as Record<string, unknown>);
      continue;
    }
    if (
      Array.isArray(item) &&
      item.length &&
      item[0] !== null &&
      typeof item[0] === "object"
    ) {
      messages.push(item[0] as Record<string, unknown>);
    }
  }
  return messages;
}

export function parseSessionTimestamp(value: unknown): number | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const raw = value.trim();
  const parsed = Date.parse(raw);
  if (!Number.isNaN(parsed) && /[T/-]/.test(raw)) return parsed / 1000;
  const m = /^(\d{4})-(\d{2})-(\d{2})[ ](\d{2}):(\d{2}):(\d{2})(\.\d+)?$/.exec(
    raw,
  );
  if (m) {
    const t = Date.parse(
      `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${m[7] ?? ""}`,
    );
    return Number.isNaN(t) ? null : t / 1000;
  }
  return null;
}

export interface SessionStateRunnerLike {
  session?: {
    getSessionStateDict(
      sessionId: string,
      userId: string,
      channel: string,
      opts?: { allowNotExist?: boolean },
    ): Promise<Record<string, unknown>>;
  } | null;
}

export async function readSessionMessages(args: {
  runner: SessionStateRunnerLike;
  sessionId: string;
  userId: string;
  channel: string;
}): Promise<Array<Record<string, unknown>>> {
  const session = args.runner.session;
  if (!session) return [];
  let state: Record<string, unknown>;
  try {
    state = await session.getSessionStateDict(
      args.sessionId,
      args.userId,
      args.channel,
      { allowNotExist: true },
    );
  } catch {
    return [];
  }
  const agent = state["agent"] as Record<string, unknown> | undefined;
  const agentState = agent?.["state"] as Record<string, unknown> | undefined;
  return flattenSessionMessages(agentState?.["context"]);
}

export async function appendTraceFromSessionDelta(args: {
  store: InboxTraceStore;
  runId: string;
  runner: SessionStateRunnerLike;
  sessionId: string;
  userId: string;
  channel: string;
  baselineCount: number;
}): Promise<Array<Record<string, unknown>>> {
  const messages = await readSessionMessages(args);
  const baseline = Math.max(args.baselineCount, 0);
  const delta = messages.slice(baseline);
  await args.store.appendTraceEvents(
    args.runId,
    delta.map((msg) => ({
      at: parseSessionTimestamp(msg["created_at"] ?? msg["timestamp"]),
      event: msg,
    })),
  );
  return delta;
}
