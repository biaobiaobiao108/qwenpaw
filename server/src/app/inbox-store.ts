// Port of app/inbox_store.py. The file path is injected (Python uses
// WORKING_DIR/inbox_events.json); writes are atomic with sorted keys
// and 2-space indent like Python's write_json_atomic(sort_keys=True).
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { NotificationStore } from "./notification-store.ts";

export const INBOX_MAX_EVENTS = 5000;

export interface InboxEvent {
  id: string;
  agent_id: string;
  source_type: string;
  source_id: string;
  event_type: string;
  status: string;
  severity: string;
  title: string;
  body: string;
  payload: Record<string, unknown>;
  read: boolean;
  created_at: number;
  [key: string]: unknown;
}

export interface AppendInboxEventArgs {
  agentId?: string | null;
  sourceType: string;
  sourceId?: string | null;
  eventType: string;
  status: string;
  severity?: string | undefined;
  title: string;
  body: string;
  payload?: Record<string, unknown> | null | undefined;
}

function escapeAsciiJson(text: string): string {
  // Python json.dumps defaults to ensure_ascii=True.
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) out += text[i];
    else out += "\\u" + code.toString(16).padStart(4, "0");
  }
  return out;
}

function stringifySortedIndent2(value: unknown, depth = 0): string {
  if (value === null || typeof value !== "object")
    return value === undefined
      ? "null"
      : escapeAsciiJson(JSON.stringify(value) ?? "null");
  const pad = "  ".repeat(depth + 1);
  const padEnd = "  ".repeat(depth);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const items = value.map(
      (item) => `${pad}${stringifySortedIndent2(item, depth + 1)}`,
    );
    return `[\n${items.join(",\n")}\n${padEnd}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.length === 0) return "{}";
  const items = keys.map(
    (key) =>
      `${pad}${escapeAsciiJson(JSON.stringify(key))}: ${stringifySortedIndent2(record[key], depth + 1)}`,
  );
  return `{\n${items.join(",\n")}\n${padEnd}}`;
}

export class InboxStore {
  private readonly path: string;
  private readonly notifications: NotificationStore;
  private lockTail: Promise<unknown> = Promise.resolve();
  // Parsed-events cache keyed by (mtimeMs, size). The badge poll hits
  // queryEvents every 15s; without this each hit re-reads and re-parses
  // up to 5000 events (~2.5MB, ~4ms sync). Writes go through
  // saveEvents, which refreshes the entry; external writes change the
  // key. loadEvents returns a clone so callers may mutate freely.
  private cache: { key: string; events: InboxEvent[] } | null = null;

  constructor(path: string, notifications: NotificationStore) {
    this.path = path;
    this.notifications = notifications;
  }

  static atWorkingDir(
    workingDir: string,
    notifications: NotificationStore,
  ): InboxStore {
    return new InboxStore(join(workingDir, "inbox_events.json"), notifications);
  }

  private withLock<T>(fn: () => T): Promise<T> {
    const run = this.lockTail.then(fn, fn);
    this.lockTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private fileKey(): string | null {
    try {
      const st = statSync(this.path);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return null;
    }
  }

  private loadEvents(): InboxEvent[] {
    const key = this.fileKey();
    if (key !== null && this.cache && this.cache.key === key) {
      return structuredClone(this.cache.events);
    }
    if (!existsSync(this.path)) return [];
    try {
      const data = JSON.parse(readFileSync(this.path, "utf8")) as unknown;
      if (!Array.isArray(data)) return [];
      const events = data.filter(
        (item): item is InboxEvent =>
          item !== null && typeof item === "object" && !Array.isArray(item),
      );
      if (key !== null) {
        this.cache = { key, events: structuredClone(events) };
      }
      return events;
    } catch (exc) {
      // Corrupted or unreadable inbox file: treat as empty; the next
      // append atomically replaces it with a valid payload.
      console.warn(
        `Failed to load inbox events from ${this.path}: ${exc instanceof Error ? exc.message : String(exc)}`,
      );
      return [];
    }
  }

  private saveEvents(events: InboxEvent[]): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp-${process.pid}`;
    writeFileSync(tmp, stringifySortedIndent2(events), "utf8");
    renameSync(tmp, this.path);
    const key = this.fileKey();
    this.cache = key !== null ? { key, events: structuredClone(events) } : null;
  }

  async appendEvent(args: AppendInboxEventArgs): Promise<InboxEvent> {
    const event: InboxEvent = {
      id: crypto.randomUUID(),
      agent_id: args.agentId || "default",
      source_type: args.sourceType,
      source_id: args.sourceId || "",
      event_type: args.eventType,
      status: args.status,
      severity: args.severity ?? "info",
      title: args.title,
      body: args.body,
      payload: args.payload ?? {},
      read: false,
      created_at: Date.now() / 1000,
    };
    await this.withLock(() => {
      const events = this.loadEvents();
      events.unshift(event);
      events.length = Math.min(events.length, INBOX_MAX_EVENTS);
      this.saveEvents(events);
    });
    this.notifications.publishInbox(event);
    return event;
  }

  async listEvents(
    args: {
      limit?: number;
      offset?: number;
      sourceType?: string | null;
      status?: string | null;
      agentId?: string | null;
      unreadOnly?: boolean;
    } = {},
  ): Promise<InboxEvent[]> {
    let events = await this.withLock(() => this.loadEvents());
    if (args.sourceType)
      events = events.filter((e) => e.source_type === args.sourceType);
    if (args.status) events = events.filter((e) => e.status === args.status);
    if (args.agentId)
      events = events.filter((e) => e.agent_id === args.agentId);
    if (args.unreadOnly) events = events.filter((e) => !e.read);
    const limit = args.limit ?? 50;
    const offset = args.offset ?? 0;
    return events.slice(offset, offset + Math.max(limit, 0));
  }

  async queryEvents(
    args: {
      limit?: number;
      offset?: number;
      sourceTypes?: Set<string> | null;
      status?: string | null;
      agentId?: string | null;
      unreadOnly?: boolean;
      eventId?: string | null;
    } = {},
  ): Promise<[InboxEvent[], number, number]> {
    let events = await this.withLock(() => this.loadEvents());
    if (args.eventId) events = events.filter((e) => e.id === args.eventId);
    if (args.sourceTypes && args.sourceTypes.size > 0)
      events = events.filter((e) => args.sourceTypes!.has(e.source_type));
    if (args.status) events = events.filter((e) => e.status === args.status);
    if (args.agentId)
      events = events.filter((e) => e.agent_id === args.agentId);
    const unreadCount = events.filter((e) => !e.read).length;
    if (args.unreadOnly) events = events.filter((e) => !e.read);
    const total = events.length;
    const limit = args.limit ?? 50;
    const offset = args.offset ?? 0;
    const page = events.slice(offset, offset + Math.max(limit, 0));
    return [page, total, unreadCount];
  }

  async markRead(eventIds: string[]): Promise<number> {
    if (!eventIds.length) return 0;
    const idSet = new Set(eventIds);
    return this.withLock(() => {
      const events = this.loadEvents();
      let updated = 0;
      for (const event of events) {
        if (idSet.has(event.id) && !event.read) {
          event.read = true;
          updated++;
        }
      }
      this.saveEvents(events);
      return updated;
    });
  }

  async markAllRead(): Promise<number> {
    return this.withLock(() => {
      const events = this.loadEvents();
      let updated = 0;
      for (const event of events) {
        if (!event.read) {
          event.read = true;
          updated++;
        }
      }
      this.saveEvents(events);
      return updated;
    });
  }

  async markReadByAclSender(
    agentId: string,
    senderAddress: string,
  ): Promise<number> {
    const needle = (senderAddress || "").toLowerCase().trim();
    if (!agentId || !needle) return 0;
    return this.withLock(() => {
      const events = this.loadEvents();
      let updated = 0;
      for (const event of events) {
        if (event.read) continue;
        if (event.agent_id !== agentId) continue;
        const payload = event.payload;
        if (payload === null || typeof payload !== "object") continue;
        const rec = payload as Record<string, unknown>;
        if (rec["acl_status"] !== "pending") continue;
        const sender = rec["acl_sender_address"];
        if (typeof sender !== "string") continue;
        if (sender.toLowerCase().trim() === needle) {
          event.read = true;
          updated++;
        }
      }
      if (updated > 0) this.saveEvents(events);
      return updated;
    });
  }

  async deleteEvent(
    eventId: string,
  ): Promise<[boolean, string | null, boolean]> {
    if (!eventId) return [false, null, false];
    return this.withLock(() => {
      const events = this.loadEvents();
      let deleted = false;
      let deletedRunId: string | null = null;
      const kept: InboxEvent[] = [];
      for (const event of events) {
        if (!deleted && event.id === eventId) {
          const payload = event.payload;
          if (
            payload !== null &&
            typeof payload === "object" &&
            !Array.isArray(payload) &&
            typeof (payload as Record<string, unknown>)["run_id"] === "string"
          )
            deletedRunId = (payload as Record<string, unknown>)[
              "run_id"
            ] as string;
          deleted = true;
          continue;
        }
        kept.push(event);
      }
      let stillReferenced = false;
      if (deleted && deletedRunId) {
        for (const event of kept) {
          const payload = event.payload;
          if (
            payload !== null &&
            typeof payload === "object" &&
            !Array.isArray(payload) &&
            (payload as Record<string, unknown>)["run_id"] === deletedRunId
          ) {
            stillReferenced = true;
            break;
          }
        }
      }
      if (deleted) this.saveEvents(kept);
      return [deleted, deletedRunId, stillReferenced];
    });
  }
}
