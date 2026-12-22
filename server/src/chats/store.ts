import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import {
  TRANSCRIPT_APPLICATION_ID,
  TRANSCRIPT_SCHEMA_SQL,
  TRANSCRIPT_SCHEMA_VERSION,
} from "./transcript-schema.ts";
import {
  selectPage,
  TranscriptPageBudgetError,
  type TranscriptCursor,
  type WireMessage,
} from "./transcript-page.ts";
import {
  defaultChatGroups,
  isArchived,
  isSessionSource,
  nowIso,
  sessionStorageIdentity,
  truncateName,
  type ChatGroup,
  type ChatSpec,
  type ChatsFileData,
  type SessionSource,
  SOURCE_CHAT_GROUP_IDS,
} from "./models.ts";
export { TranscriptPageBudgetError };
export type { TranscriptCursor, WireMessage };
export const DEFAULT_CHANNEL = "console";

// chats.json is tiny but load() re-reads and re-normalizes it on every
// call (71 call sites, sidebar polls it every 10s). Cache the parsed
// result per path, keyed by (mtimeMs, size): save() runs in-process
// and updates the entry, external writes (backup restore, manual edit)
// change the key, and a miss always re-reads from disk. Callers get a
// deep copy so mutating a loaded value can never poison the cache.
interface ChatsCacheEntry {
  key: string;
  data: ChatsFileData;
}
const chatsLoadCache = new Map<string, ChatsCacheEntry>();

function chatsFileKey(path: string): string | null {
  try {
    const st = statSync(path);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return null;
  }
}

export function invalidateChatsCache(path?: string): void {
  if (path === undefined) chatsLoadCache.clear();
  else chatsLoadCache.delete(path);
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function str(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}
function optStr(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}
function serializeChat(chat: ChatSpec): Record<string, unknown> {
  return { ...chat, archived: isArchived(chat) };
}

/** Python json.dumps(value) with default separators and
 * ensure_ascii=True, for the JSON-safe subset used by shell
 * target identity hashing (null, strings, nested arrays). */
function pythonJsonDumpsAscii(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return pythonJsonStringAscii(value);
  if (Array.isArray(value)) {
    return `[${value.map(pythonJsonDumpsAscii).join(", ")}]`;
  }
  throw new Error("unsupported value for pythonJsonDumpsAscii");
}

function pythonJsonStringAscii(text: string): string {
  let out = '"';
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (ch === "\b") out += "\\b";
    else if (ch === "\f") out += "\\f";
    else if (code < 0x20) out += `\\u${code.toString(16).padStart(4, "0")}`;
    else if (code < 0x7f) out += ch;
    else if (code <= 0xffff) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
    } else {
      const cp = code - 0x10000;
      const hi = 0xd800 + (cp >> 10);
      const lo = 0xdc00 + (cp & 0x3ff);
      out += `\\u${hi.toString(16).padStart(4, "0")}\\u${lo.toString(16).padStart(4, "0")}`;
    }
  }
  return `${out}"`;
}
function normalizeChat(raw: Record<string, unknown>): ChatSpec {
  const id = str(raw.id);
  const storageId = str(raw.storage_id) || id;
  const source: SessionSource = isSessionSource(raw.source)
    ? raw.source
    : "chat";
  const chat: ChatSpec = {
    ...raw,
    id,
    storage_id: storageId,
    name: truncateName(
      typeof raw.name === "string" && raw.name ? raw.name : "New Chat",
    ),
    session_id: str(raw.session_id),
    user_id: str(raw.user_id),
    channel: str(raw.channel) || DEFAULT_CHANNEL,
    created_at: str(raw.created_at) || nowIso(),
    updated_at: str(raw.updated_at) || nowIso(),
    last_finished_at: optStr(raw.last_finished_at),
    meta: asRecord(raw.meta),
    status: str(raw.status) || "idle",
    pinned: raw.pinned === true,
    archived_at: optStr(raw.archived_at),
    source,
    group_id: typeof raw.group_id === "string" ? raw.group_id : null,
    parent_session_id: optStr(raw.parent_session_id),
    root_session_id: optStr(raw.root_session_id),
    parent_chat_id: optStr(raw.parent_chat_id),
    fork_name_root_id: optStr(raw.fork_name_root_id),
    fork_turn_id: optStr(raw.fork_turn_id),
    fork_turn_seq:
      typeof raw.fork_turn_seq === "number" ? raw.fork_turn_seq : null,
  };
  chat.archived = isArchived(chat);
  return chat;
}
function normalizeGroup(raw: Record<string, unknown>): ChatGroup {
  const kindRaw = raw.kind;
  const kind: ChatGroup["kind"] =
    kindRaw === "default" ||
    kindRaw === "cron" ||
    kindRaw === "subagents" ||
    kindRaw === "custom"
      ? kindRaw
      : "custom";
  return {
    ...raw,
    id: str(raw.id),
    name: str(raw.name),
    order: typeof raw.order === "number" ? raw.order : 0,
    kind,
    source: isSessionSource(raw.source) ? raw.source : null,
    pinned: raw.pinned === true,
  };
}
export function isFixedSourceGroup(group: ChatGroup): boolean {
  return group.kind === "cron" || group.kind === "subagents";
}
function sourceOrder(group: ChatGroup): number {
  if (group.kind === "cron") return 1;
  if (group.kind === "subagents") return 2;
  return -1;
}
export function orderedGroups(groups: ChatGroup[]): ChatGroup[] {
  return groups
    .map((g, i) => ({ g, i }))
    .sort((a, b) => {
      const fa = isFixedSourceGroup(a.g) ? 1 : 0;
      const fb = isFixedSourceGroup(b.g) ? 1 : 0;
      if (fa !== fb) return fa - fb;
      if (isFixedSourceGroup(a.g)) {
        const d = sourceOrder(a.g) - sourceOrder(b.g);
        return d !== 0 ? d : a.i - b.i;
      }
      const pa = a.g.pinned ? 0 : 1;
      const pb = b.g.pinned ? 0 : 1;
      if (pa !== pb) return pa - pb;
      const d = a.g.order - b.g.order;
      return d !== 0 ? d : a.i - b.i;
    })
    .map((x) => x.g);
}
const writes = new Map<string, Promise<void>>();

export class ChatsStore {
  // Separate routes construct separate stores for the same workspace.
  private async serializeWrite<T>(work: () => Promise<T>): Promise<T> {
    const path = resolve(this.chatsPath);
    const previous = writes.get(path);
    const result = (previous ?? Promise.resolve()).then(work);
    const tail = result.then(
      () => {},
      () => {},
    );
    writes.set(path, tail);
    try {
      return await result;
    } finally {
      if (writes.get(path) === tail) writes.delete(path);
    }
  }

  update(edit: (data: ChatsFileData) => boolean): Promise<void> {
    return this.serializeWrite(async () => {
      const data = this.load();
      if (edit(data)) await this.persist(data);
    });
  }

  readonly workspaceDir: string;
  readonly chatsPath: string;
  private readonly shellWorkspaceId: string | null;
  private readonly shellTargetsDir: string | null;
  constructor(
    workspaceDir: string,
    opts: {
      agentId?: string | null;
      shellTargetsDir?: string | null;
    } = {},
  ) {
    this.workspaceDir = workspaceDir;
    this.chatsPath = join(workspaceDir, "chats.json");
    this.shellWorkspaceId = opts.agentId ?? null;
    this.shellTargetsDir =
      opts.shellTargetsDir !== undefined && opts.shellTargetsDir !== null
        ? resolve(opts.shellTargetsDir)
        : null;
  }
  load(): ChatsFileData {
    const key = chatsFileKey(this.chatsPath);
    if (key !== null) {
      const cached = chatsLoadCache.get(this.chatsPath);
      if (cached && cached.key === key) {
        return structuredClone(cached.data);
      }
    }
    const data = this.loadFromDisk();
    if (key !== null) {
      chatsLoadCache.set(this.chatsPath, {
        key,
        data: structuredClone(data),
      });
    } else {
      chatsLoadCache.delete(this.chatsPath);
    }
    return data;
  }
  private loadFromDisk(): ChatsFileData {
    let raw: Record<string, unknown> = {};
    if (existsSync(this.chatsPath)) {
      try {
        raw = asRecord(
          JSON.parse(readFileSync(this.chatsPath, "utf8")) as unknown,
        );
      } catch {
        raw = {};
      }
    }
    const rawChats = Array.isArray(raw.chats) ? raw.chats : [];
    const chats = rawChats
      .filter(
        (c): c is Record<string, unknown> =>
          typeof c === "object" && c !== null && !Array.isArray(c),
      )
      .map(normalizeChat);
    const identities = new Map<string, string>();
    for (const chat of chats) {
      const identity = sessionStorageIdentity(
        chat.session_id,
        chat.user_id,
        chat.channel,
      ).join("\u0000");
      const previous = identities.get(chat.storage_id);
      if (previous !== undefined && previous !== identity)
        throw new Error("duplicate chat storage_id");
      identities.set(chat.storage_id, identity);
    }
    const rawGroups = Array.isArray(raw.groups) ? raw.groups : [];
    const groups = rawGroups
      .filter(
        (g): g is Record<string, unknown> =>
          typeof g === "object" && g !== null && !Array.isArray(g),
      )
      .map(normalizeGroup);
    const byId = new Set(groups.map((g) => g.id));
    for (const group of defaultChatGroups())
      if (!byId.has(group.id)) groups.push(group);
    return {
      version: typeof raw.version === "number" ? raw.version : 1,
      chats,
      groups,
    };
  }
  save(data: ChatsFileData): Promise<void> {
    return this.serializeWrite(() => this.persist(data));
  }

  private async persist(data: ChatsFileData): Promise<void> {
    const payload = {
      version: data.version,
      chats: data.chats.map(serializeChat),
      groups: data.groups,
    };
    const { mkdir, rename, writeFile, unlink } =
      await import("node:fs/promises");
    const { dirname } = await import("node:path");
    await mkdir(dirname(this.chatsPath), { recursive: true });
    const tmp = this.chatsPath + ".tmp-" + crypto.randomUUID();
    try {
      await writeFile(tmp, stableStringify(payload), "utf8");
      await rename(tmp, this.chatsPath);
    } catch (error) {
      await unlink(tmp).catch(() => undefined);
      throw error;
    }
    // Cache exactly what was written so the next load() is a hit even
    // before the filesystem mtime settles; key format matches load().
    const key = chatsFileKey(this.chatsPath);
    if (key !== null) {
      chatsLoadCache.set(this.chatsPath, {
        key,
        data: structuredClone(data),
      });
    }
  }
  getChat(chatId: string): ChatSpec | null {
    return this.load().chats.find((c) => c.id === chatId) ?? null;
  }
  getChatBySession(
    sessionId: string,
    userId: string,
    channel: string,
  ): ChatSpec | null {
    return (
      this.load().chats.find(
        (c) =>
          c.session_id === sessionId &&
          c.user_id === userId &&
          c.channel === channel,
      ) ?? null
    );
  }
  /** Python ChatManager.get_chat_id_by_session: most recently
   * updated chat matching session+channel (+user when given). */
  async getChatIdBySession(
    sessionId: string,
    channel: string,
    userId?: string | null,
  ): Promise<string | null> {
    const matching = this.load().chats.filter(
      (c) =>
        c.session_id === sessionId &&
        c.channel === channel &&
        (!userId || c.user_id === userId),
    );
    if (matching.length === 0) return null;
    let best = matching[0] as ChatSpec;
    for (const chat of matching.slice(1)) {
      if (chat.updated_at > best.updated_at) best = chat;
    }
    return best.id;
  }

  private shellTargetPath(
    sessionId: string,
    userId: string,
    channel: string,
  ): string {
    if (this.shellTargetsDir === null) {
      throw new Error("shell targets dir is not configured");
    }
    const identity = [
      [this.shellWorkspaceId, resolve(this.chatsPath)],
      sessionId,
      userId,
      channel,
    ];
    const key = createHash("sha256")
      .update(pythonJsonDumpsAscii(identity), "ascii")
      .digest("hex");
    return join(this.shellTargetsDir, `${key}.json`);
  }

  /** Python ChatManager.shell_backend_for. */
  async shellBackendFor(
    sessionId: string,
    userId: string,
    channel: string,
  ): Promise<string | null> {
    const path = this.shellTargetPath(sessionId, userId, channel);
    if (!existsSync(path)) return null;
    const target = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (typeof target !== "string" || !target) {
      throw new Error("Invalid stored shell backend");
    }
    return target;
  }

  /** Python ChatManager.set_shell_backend (owner check included). */
  async setShellBackend(
    sessionId: string,
    userId: string,
    channel: string,
    backend: string | null,
    opts: { owner?: string | null } = {},
  ): Promise<boolean> {
    if (this.getChatBySession(sessionId, userId, channel) === null)
      return false;
    const path = this.shellTargetPath(sessionId, userId, channel);
    if (backend === null) {
      if (opts.owner) {
        const current = await this.shellBackendFor(sessionId, userId, channel);
        if (current && current.split(":", 1)[0] !== opts.owner) return false;
      }
      try {
        unlinkSync(path);
      } catch {
        // missing_ok
      }
    } else {
      mkdirSync(join(path, ".."), { recursive: true });
      const tmp = `${path}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify(backend), "utf8");
      renameSync(tmp, path);
    }
    return true;
  }
  async updateExisting(
    id: string,
    edit: (chat: ChatSpec) => void,
  ): Promise<ChatSpec> {
    let result!: ChatSpec;
    await this.update((data) => {
      const current = data.chats.find((c) => c.id === id);
      if (!current) throw new Error("Chat no longer exists");
      edit(current);
      result = current;
      return true;
    });
    return result;
  }
  async upsertChatAsync(spec: ChatSpec): Promise<ChatSpec> {
    await this.update((data) => {
      const index = data.chats.findIndex((c) => c.id === spec.id);
      if (index >= 0) data.chats[index] = spec;
      else data.chats.push(spec);
      return true;
    });
    return spec;
  }
  catalogPath(): string {
    return join(this.workspaceDir, "transcript_catalog.db");
  }
  resolveSessionDatabasePath(
    sessionId: string,
    userId: string,
    channel: string,
  ): string | null {
    const catalog = this.catalogPath();
    if (!existsSync(catalog)) return null;
    let db: Database | null = null;
    try {
      db = new Database(catalog, { readonly: true });
      const hasTable = db
        .query(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='transcript_files'",
        )
        .get();
      if (!hasTable) return null;
      const [, normUser] = sessionStorageIdentity(sessionId, userId, channel);
      const rows = db
        .query(
          "SELECT storage_id FROM transcript_files WHERE session_id = ? " +
            "AND channel = ? AND (user_id = ? OR (user_id = '' AND session_id = ?))",
        )
        .all(sessionId, channel, normUser, normUser) as Array<{
        storage_id: string;
      }>;
      if (rows.length > 1)
        throw new Error("conflicting transcript storage identities");
      if (rows.length === 0) return null;
      const path = join(
        this.workspaceDir,
        "transcripts",
        rows[0]!.storage_id + ".db",
      );
      return existsSync(path) ? path : null;
    } catch (exc) {
      if (
        exc instanceof Error &&
        exc.message === "conflicting transcript storage identities"
      ) {
        throw exc;
      }
      return null;
    } finally {
      db?.close();
    }
  }
  transcriptDbPathForChat(chat: ChatSpec): string | null {
    const resolved = this.resolveSessionDatabasePath(
      chat.session_id,
      chat.user_id,
      chat.channel,
    );
    if (resolved) return resolved;
    const fallback = join(
      this.workspaceDir,
      "transcripts",
      chat.storage_id + ".db",
    );
    return existsSync(fallback) ? fallback : null;
  }
}
function stableStringify(value: unknown): string {
  const sortValue = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sortValue);
    if (typeof v === "object" && v !== null) {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(v).sort())
        out[key] = sortValue((v as Record<string, unknown>)[key]);
      return out;
    }
    return v;
  };
  return JSON.stringify(sortValue(value), null, 2);
}
export function defaultGroupId(source: SessionSource): string {
  return SOURCE_CHAT_GROUP_IDS[source];
}
export function validateTranscriptDb(db: Database): void {
  const row = db
    .query(
      "SELECT (SELECT application_id FROM pragma_application_id) AS app_id, " +
        "(SELECT user_version FROM pragma_user_version) AS uv",
    )
    .get() as { app_id: number | bigint; uv: number | bigint } | null;
  const tables = new Set(
    (
      db
        .query(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
        )
        .all() as Array<{ name: string }>
    ).map((r) => r.name),
  );
  const complete =
    row !== null &&
    Number(row.app_id) === TRANSCRIPT_APPLICATION_ID &&
    Number(row.uv) === TRANSCRIPT_SCHEMA_VERSION &&
    tables.has("event_log") &&
    tables.has("content_objects") &&
    tables.has("projection_watermarks") &&
    tables.has("transcript_sessions") &&
    tables.has("transcript_turns") &&
    tables.has("transcript_messages") &&
    tables.has("transcript_blocks");
  if (!complete) throw new Error("unsupported conversation event database");
  db.query(
    "SELECT s.storage_id, m.envelope_json, b.payload_json, b.version, " +
      "o.codec, n.node_hash, c.component_key, u.event_seq " +
      "FROM transcript_sessions s, transcript_messages m, " +
      "transcript_blocks b, content_objects o, context_nodes n, " +
      "revision_components c, projection_turn_usage u LIMIT 0",
  ).all();
}
export function openTranscriptDb(path: string): Database {
  const db = new Database(path, { readonly: true });
  try {
    validateTranscriptDb(db);
    return db;
  } catch (exc) {
    db.close();
    throw exc;
  }
}
export function initializeTranscriptDb(path: string): Database {
  mkdirSync(join(path, ".."), { recursive: true });
  const db = new Database(path);
  const existing = db
    .query("SELECT name FROM sqlite_master WHERE type='table' LIMIT 1")
    .get();
  if (!existing) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(TRANSCRIPT_SCHEMA_SQL);
      db.exec("COMMIT");
    } catch (exc) {
      try {
        db.exec("ROLLBACK");
      } catch {
        void 0;
      }
      throw exc;
    }
    db.exec("PRAGMA application_id=" + String(TRANSCRIPT_APPLICATION_ID));
    db.exec("PRAGMA user_version=" + String(TRANSCRIPT_SCHEMA_VERSION));
  }
  try {
    validateTranscriptDb(db);
    return db;
  } catch (exc) {
    db.close();
    throw exc;
  }
}
interface SessionRow {
  session_id: string;
  storage_id: string;
  user_id: string;
  channel: string;
  next_turn_seq: number;
}
function sessionRow(db: Database, sessionId: string): SessionRow | null {
  const row = db
    .query("SELECT * FROM transcript_sessions WHERE session_id = ?")
    .get(sessionId) as SessionRow | null;
  return row ?? null;
}
function assertIdentity(
  row: SessionRow,
  userId: string,
  channel: string,
  storageId: string,
): void {
  const stored = sessionStorageIdentity(
    row.session_id,
    row.user_id,
    row.channel,
  );
  const requested = sessionStorageIdentity(row.session_id, userId, channel);
  if (
    stored[0] !== requested[0] ||
    stored[1] !== requested[1] ||
    stored[2] !== requested[2] ||
    row.storage_id !== storageId
  ) {
    throw new Error("transcript session identity mismatch");
  }
}
function migrationIncomplete(db: Database, sessionId: string): boolean {
  const rows = db
    .query(
      "SELECT idempotency_key FROM event_log WHERE idempotency_key IN (?, ?)",
    )
    .all(
      "migration:started:" + sessionId,
      "migration:completed:" + sessionId,
    ) as Array<{
    idempotency_key: string;
  }>;
  const keys = new Set(rows.map((r) => r.idempotency_key));
  return (
    keys.has("migration:started:" + sessionId) &&
    !keys.has("migration:completed:" + sessionId)
  );
}
const VISIBLE_TURN_AT_SNAPSHOT =
  "NOT EXISTS (SELECT 1 FROM transcript_turns replacement " +
  "JOIN event_log terminal ON terminal.turn_id = replacement.turn_id " +
  "WHERE replacement.session_id = t.session_id " +
  "AND replacement.replaces_turn_id = t.turn_id " +
  "AND terminal.event_type = 'turn.completed' AND terminal.seq <= ?) ";
export interface HistoryPage {
  messages: WireMessage[];
  nextBefore: TranscriptCursor | null;
  hasMore: boolean;
  snapshotTurnSeq: number;
  snapshotEventSeq: number;
}
export function getTranscriptPage(
  dbPath: string,
  identity: { sessionId: string; userId: string; channel: string },
  opts: {
    before?: TranscriptCursor | null;
    afterMessageId?: string | null;
    beforeMessageId?: string | null;
    limit?: number;
    maxBytes?: number;
    maxContentBlocks?: number;
  } = {},
): HistoryPage | null {
  const before0 = opts.before ?? null;
  const afterMessageId = opts.afterMessageId ?? null;
  const beforeMessageId = opts.beforeMessageId ?? null;
  const boundaryCount = [before0, afterMessageId, beforeMessageId].filter(
    (v) => v !== null && v !== undefined,
  ).length;
  if (boundaryCount > 1)
    throw new Error("history boundaries are mutually exclusive");
  const limit = opts.limit ?? 5;
  const maxBytes = opts.maxBytes ?? 2 * 1024 * 1024;
  const maxContentBlocks = opts.maxContentBlocks ?? 40;
  if (limit < 1 || limit > 100)
    throw new Error("transcript turn limit must be between 1 and 100");
  if (maxBytes < 1)
    throw new Error("transcript page max_bytes must be positive");
  if (maxContentBlocks < 1)
    throw new Error("transcript page max_content_blocks must be positive");
  const db = openTranscriptDb(dbPath);
  try {
    db.exec("BEGIN");
    const session = sessionRow(db, identity.sessionId);
    if (!session) {
      db.exec("ROLLBACK");
      return null;
    }
    assertIdentity(
      session,
      identity.userId,
      identity.channel,
      basename(dbPath).replace(/\.db$/, ""),
    );
    const snapshotTurnSeq =
      before0?.snapshotTurnSeq ??
      Math.max(0, Number(session.next_turn_seq) - 1);
    if (snapshotTurnSeq === 0 && migrationIncomplete(db, identity.sessionId)) {
      db.exec("ROLLBACK");
      return null;
    }
    const snapshotEventSeq =
      before0?.snapshotEventSeq ??
      Number(
        (
          db
            .query("SELECT COALESCE(MAX(seq), 0) AS s FROM event_log")
            .get() as { s: number }
        ).s,
      );
    let before: TranscriptCursor | null = before0;
    if (beforeMessageId !== null) {
      const boundary = db
        .query(
          "SELECT t.turn_seq AS turn_seq FROM transcript_messages m " +
            "JOIN transcript_turns t ON t.session_id=m.session_id " +
            "AND t.turn_id=m.turn_id WHERE m.session_id=? " +
            "AND m.message_id=? AND m.superseded_at IS NULL",
        )
        .get(identity.sessionId, beforeMessageId) as {
        turn_seq: number;
      } | null;
      if (!boundary) throw new Error("history boundary message not found");
      before = {
        turnSeq: Number(boundary.turn_seq),
        ordinal: 0,
        contentBefore: 0,
        textBefore: 0,
        snapshotTurnSeq,
        snapshotEventSeq,
      };
    }
    let afterTurnSeq: number | null = null;
    if (afterMessageId !== null) {
      const boundary = db
        .query(
          "SELECT t.turn_seq AS turn_seq FROM transcript_messages m " +
            "JOIN transcript_turns t ON t.session_id = m.session_id " +
            "AND t.turn_id = m.turn_id WHERE m.session_id = ? " +
            "AND m.message_id = ? AND m.superseded_at IS NULL",
        )
        .get(identity.sessionId, afterMessageId) as { turn_seq: number } | null;
      if (!boundary) throw new Error("history boundary message not found");
      afterTurnSeq = Number(boundary.turn_seq);
      const following = db
        .query(
          "SELECT t.turn_seq AS turn_seq FROM transcript_turns t " +
            "WHERE t.session_id = ? AND t.turn_seq > ? " +
            "AND t.turn_seq <= ? AND EXISTS (" +
            "SELECT 1 FROM transcript_messages m " +
            "WHERE m.session_id = t.session_id " +
            "AND m.turn_id = t.turn_id " +
            "AND m.superseded_at IS NULL " +
            "AND (t.status != 'running' OR m.role = 'user')) " +
            "ORDER BY t.turn_seq ASC LIMIT ?",
        )
        .all(
          identity.sessionId,
          boundary.turn_seq,
          snapshotTurnSeq,
          limit,
        ) as Array<{ turn_seq: number }>;
      if (following.length === 0) {
        db.exec("ROLLBACK");
        return {
          messages: [],
          nextBefore: null,
          hasMore: false,
          snapshotTurnSeq,
          snapshotEventSeq,
        };
      }
      before = {
        turnSeq: Number(following[following.length - 1]!.turn_seq) + 1,
        ordinal: 0,
        contentBefore: 0,
        textBefore: 0,
        snapshotTurnSeq,
        snapshotEventSeq,
      };
    }
    let turnSql =
      "SELECT t.turn_seq AS turn_seq FROM transcript_turns t " +
      "WHERE t.session_id = ? AND t.turn_seq <= ? ";
    const params: unknown[] = [identity.sessionId, snapshotTurnSeq];
    if (afterTurnSeq !== null) {
      turnSql += "AND t.turn_seq > ? ";
      params.push(afterTurnSeq);
    }
    if (before !== null) {
      const atTurnBoundary = before.ordinal === 0 && before.contentBefore === 0;
      turnSql += "AND t.turn_seq " + (atTurnBoundary ? "<" : "<=") + " ? ";
      params.push(before.turnSeq);
    }
    turnSql +=
      "AND EXISTS (SELECT 1 FROM transcript_messages vm " +
      "WHERE vm.session_id = t.session_id " +
      "AND vm.turn_id = t.turn_id " +
      "AND (t.status != 'running' OR vm.role = 'user')) AND " +
      VISIBLE_TURN_AT_SNAPSHOT +
      "ORDER BY t.turn_seq DESC LIMIT ?";
    params.push(snapshotEventSeq, limit + 1);
    const candidates = db.query(turnSql).all(...(params as never[])) as Array<{
      turn_seq: number;
    }>;
    const selectedTurns = candidates
      .slice(0, limit)
      .map((r) => Number(r.turn_seq));
    if (selectedTurns.length === 0) {
      db.exec("ROLLBACK");
      return {
        messages: [],
        nextBefore: null,
        hasMore: false,
        snapshotTurnSeq,
        snapshotEventSeq,
      };
    }
    let messageFilter =
      "FROM transcript_turns t CROSS JOIN transcript_messages m " +
      "ON m.session_id = t.session_id AND m.turn_id = t.turn_id " +
      "WHERE t.session_id = ? AND " +
      VISIBLE_TURN_AT_SNAPSHOT +
      "AND (t.status != 'running' OR m.role = 'user') " +
      "AND t.turn_seq IN (SELECT value FROM json_each(?)) ";
    const messageParams: unknown[] = [
      identity.sessionId,
      snapshotEventSeq,
      JSON.stringify(selectedTurns),
    ];
    if (before !== null && (before.ordinal > 0 || before.contentBefore > 0)) {
      messageFilter += "AND (t.turn_seq < ? OR ";
      messageFilter +=
        before.contentBefore > 0
          ? "(t.turn_seq = ? AND m.ordinal <= ?)) "
          : "(t.turn_seq = ? AND m.ordinal < ?)) ";
      messageParams.push(before.turnSeq, before.turnSeq, before.ordinal);
    }
    const sizeSql =
      "SELECT m.envelope_json, m.session_id, m.message_id, " +
      "(SELECT COUNT(*) FROM transcript_blocks b " +
      "WHERE b.session_id = m.session_id " +
      "AND b.message_id = m.message_id) AS content_total, " +
      "m.created_at AS message_created_at, " +
      "m.finished_at AS message_finished_at, m.ordinal, " +
      "t.turn_id, t.turn_seq, t.status AS turn_status, " +
      "t.error_json, t.finished_at AS turn_finished_at " +
      messageFilter +
      "ORDER BY t.turn_seq DESC, m.ordinal DESC";
    const rows = db.query(sizeSql).all(...(messageParams as never[])) as Array<
      Record<string, unknown>
    >;
    const selection = selectPage(db, rows as never, {
      before,
      snapshotTurnSeq,
      snapshotEventSeq,
      maxBytes,
      maxContentBlocks,
      hasMore: candidates.length > limit,
    });
    db.exec("ROLLBACK");
    if (selection.messages.length === 0) {
      return {
        messages: [],
        nextBefore: null,
        hasMore: false,
        snapshotTurnSeq,
        snapshotEventSeq,
      };
    }
    selection.messages.reverse();
    return {
      messages: selection.messages,
      nextBefore: selection.hasMore ? selection.oldestPosition : null,
      hasMore: selection.hasMore,
      snapshotTurnSeq,
      snapshotEventSeq,
    };
  } finally {
    db.close();
  }
}
export interface UserMessageItem {
  message_id: string;
  client_message_id: string | null;
  preview: string;
  created_at: string;
  anchor: TranscriptCursor;
}
export interface UserMessagePage {
  items: UserMessageItem[];
  nextBefore: TranscriptCursor | null;
  hasMore: boolean;
  snapshotTurnSeq: number;
  snapshotEventSeq: number;
  total: number;
}
function userMessagePreview(
  db: Database,
  sessionId: string,
  messageId: string,
  limit = 160,
): string {
  const blocks = db
    .query(
      "SELECT ordinal FROM transcript_blocks WHERE session_id = ? " +
        "AND message_id = ? AND kind = 'text' ORDER BY ordinal",
    )
    .all(sessionId, messageId) as Array<{ ordinal: number }>;
  const preview: string[] = [];
  for (const block of blocks) {
    let whitespace = preview.length > 0;
    let offset = 1;
    for (;;) {
      const row = db
        .query(
          "SELECT substr(json_extract(payload_json, '$.text'), " +
            "?, 1024) AS t FROM transcript_blocks WHERE session_id = ? " +
            "AND message_id = ? AND ordinal = ?",
        )
        .get(offset, sessionId, messageId, block.ordinal) as {
        t: string | null;
      } | null;
      const text = row?.t ?? "";
      for (const char of text) {
        if (/\s/.test(char)) {
          whitespace = preview.length > 0;
          continue;
        }
        if (whitespace) {
          preview.push(" ");
          whitespace = false;
        }
        if (preview.length < limit) preview.push(char);
        if (preview.length >= limit) return preview.join("");
      }
      if (text.length < 1024) break;
      offset += text.length;
    }
  }
  return preview.join("");
}
export function getUserMessagePage(
  dbPath: string,
  identity: { sessionId: string; userId: string; channel: string },
  opts: { before?: TranscriptCursor | null; limit?: number } = {},
): UserMessagePage | null {
  const before = opts.before ?? null;
  const limit = opts.limit ?? 200;
  if (limit < 1 || limit > 1000)
    throw new Error("user-message index limit must be between 1 and 1000");
  const db = openTranscriptDb(dbPath);
  try {
    db.exec("BEGIN");
    const session = sessionRow(db, identity.sessionId);
    if (!session) {
      db.exec("ROLLBACK");
      return null;
    }
    assertIdentity(
      session,
      identity.userId,
      identity.channel,
      basename(dbPath).replace(/\.db$/, ""),
    );
    const snapshotTurnSeq =
      before?.snapshotTurnSeq ?? Math.max(0, Number(session.next_turn_seq) - 1);
    const snapshotEventSeq =
      before?.snapshotEventSeq ??
      Number(
        (
          db
            .query("SELECT COALESCE(MAX(seq), 0) AS s FROM event_log")
            .get() as { s: number }
        ).s,
      );
    let query =
      "SELECT m.message_id, m.created_at, " +
      "m.client_message_id, " +
      "m.ordinal, t.turn_seq " +
      "FROM transcript_turns AS t " +
      "JOIN transcript_messages AS m " +
      "ON m.session_id = t.session_id " +
      "AND m.turn_id = t.turn_id " +
      "WHERE t.session_id = ? AND t.turn_seq <= ? " +
      "AND m.role = 'user' AND " +
      VISIBLE_TURN_AT_SNAPSHOT;
    const params: unknown[] = [
      identity.sessionId,
      snapshotTurnSeq,
      snapshotEventSeq,
    ];
    const totalRow = db
      .query(
        "SELECT COUNT(*) AS c FROM transcript_turns AS t " +
          "JOIN transcript_messages AS m " +
          "ON m.session_id = t.session_id AND m.turn_id = t.turn_id " +
          "WHERE t.session_id = ? AND t.turn_seq <= ? " +
          "AND m.role = 'user' AND " +
          VISIBLE_TURN_AT_SNAPSHOT,
      )
      .get(...(params as never[])) as { c: number };
    const total = Number(totalRow.c);
    if (before !== null) {
      query +=
        "AND (t.turn_seq < ? OR " + "(t.turn_seq = ? AND m.ordinal < ?)) ";
      params.push(before.turnSeq, before.turnSeq, before.ordinal);
    }
    query += "ORDER BY t.turn_seq DESC, m.ordinal DESC LIMIT ?";
    params.push(limit + 1);
    const rows = db.query(query).all(...(params as never[])) as Array<{
      message_id: string;
      created_at: string;
      client_message_id: string | null;
      ordinal: number;
      turn_seq: number;
    }>;
    db.exec("ROLLBACK");
    const hasMore = rows.length > limit;
    const selected = rows.slice(0, limit);
    const items: UserMessageItem[] = selected.map((row) => ({
      message_id: String(row.message_id),
      client_message_id: row.client_message_id ?? null,
      preview: userMessagePreview(
        db,
        identity.sessionId,
        String(row.message_id),
      ),
      created_at: String(row.created_at),
      anchor: {
        turnSeq: Number(row.turn_seq) + 1,
        ordinal: 0,
        contentBefore: 0,
        textBefore: 0,
        snapshotTurnSeq,
        snapshotEventSeq,
      },
    }));
    items.reverse();
    let nextBefore: TranscriptCursor | null = null;
    if (hasMore && selected.length > 0) {
      const oldest = selected[selected.length - 1]!;
      nextBefore = {
        turnSeq: Number(oldest.turn_seq),
        ordinal: Number(oldest.ordinal),
        contentBefore: 0,
        textBefore: 0,
        snapshotTurnSeq,
        snapshotEventSeq,
      };
    }
    return {
      items,
      nextBefore,
      hasMore,
      snapshotTurnSeq,
      snapshotEventSeq,
      total,
    };
  } finally {
    db.close();
  }
}
export function getUserMessageText(
  dbPath: string,
  identity: { sessionId: string; userId: string; channel: string },
  messageId: string,
): string | null {
  const db = openTranscriptDb(dbPath);
  try {
    db.exec("BEGIN");
    const session = sessionRow(db, identity.sessionId);
    if (!session) {
      db.exec("ROLLBACK");
      return null;
    }
    assertIdentity(
      session,
      identity.userId,
      identity.channel,
      basename(dbPath).replace(/\.db$/, ""),
    );
    const row = db
      .query(
        "SELECT payload_json FROM transcript_message_payloads " +
          "WHERE session_id = ? AND message_id = ? " +
          "AND role = 'user' AND superseded_at IS NULL",
      )
      .get(identity.sessionId, messageId) as { payload_json: string } | null;
    db.exec("ROLLBACK");
    if (!row) return null;
    const message = asRecord(JSON.parse(row.payload_json) as unknown);
    const content = Array.isArray(message.content) ? message.content : [];
    return content
      .map((part) => {
        const rec = asRecord(part);
        return rec.type === "text" && typeof rec.text === "string" && rec.text
          ? rec.text
          : "";
      })
      .filter((t) => t.length > 0)
      .join("\n");
  } finally {
    db.close();
  }
}
export function readCurrentUsage(
  dbPath: string,
  identity: { sessionId: string; userId: string; channel: string },
): { generation: number; usage: Record<string, unknown> | null } | null {
  const db = openTranscriptDb(dbPath);
  try {
    const session = sessionRow(db, identity.sessionId);
    if (!session) return null;
    assertIdentity(
      session,
      identity.userId,
      identity.channel,
      basename(dbPath).replace(/\.db$/, ""),
    );
    const row = db
      .query(
        "SELECT context_generation, current_usage_json " +
          "FROM session_runtime WHERE session_id = ?",
      )
      .get(identity.sessionId) as {
      context_generation: number;
      current_usage_json: string | null;
    } | null;
    if (!row) return null;
    return {
      generation: Number(row.context_generation),
      usage: row.current_usage_json
        ? (JSON.parse(row.current_usage_json) as Record<string, unknown>)
        : null,
    };
  } finally {
    db.close();
  }
}
export interface CatalogSession {
  sessionId: string;
  userId: string;
  channel: string;
  storageId: string;
}
export function listCatalogSessions(workspaceDir: string): CatalogSession[] {
  const catalog = join(workspaceDir, "transcript_catalog.db");
  if (!existsSync(catalog)) return [];
  let db: Database | null = null;
  try {
    db = new Database(catalog, { readonly: true });
    const hasTable = db
      .query(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='transcript_files'",
      )
      .get();
    if (!hasTable) return [];
    const rows = db
      .query(
        "SELECT session_id, user_id, channel, storage_id " +
          "FROM transcript_files ORDER BY session_id",
      )
      .all() as Array<{
      session_id: string;
      user_id: string;
      channel: string;
      storage_id: string;
    }>;
    return rows.map((r) => ({
      sessionId: String(r.session_id),
      userId: String(r.user_id),
      channel: String(r.channel),
      storageId: String(r.storage_id),
    }));
  } catch {
    return [];
  } finally {
    db?.close();
  }
}
export function sessionMessagePayloads(
  dbPath: string,
  identity: { sessionId: string; userId: string; channel: string },
  startDate: string,
  endDate: string,
): Array<Record<string, unknown>> {
  const db = openTranscriptDb(dbPath);
  try {
    const session = sessionRow(db, identity.sessionId);
    if (!session) return [];
    assertIdentity(
      session,
      identity.userId,
      identity.channel,
      basename(dbPath).replace(/\.db$/, ""),
    );
    const rows = db
      .query(
        "SELECT payload_json, created_at " +
          "FROM transcript_message_payloads WHERE session_id = ? " +
          "AND superseded_at IS NULL " +
          "AND substr(created_at, 1, 10) BETWEEN ? AND ? " +
          "ORDER BY created_at, ordinal",
      )
      .all(identity.sessionId, startDate, endDate) as Array<{
      payload_json: string;
      created_at: string;
    }>;
    const messages: Array<Record<string, unknown>> = [];
    for (const row of rows) {
      const payload = JSON.parse(row.payload_json) as unknown;
      if (
        typeof payload !== "object" ||
        payload === null ||
        Array.isArray(payload)
      )
        continue;
      const rec = payload as Record<string, unknown>;
      if (!rec.created_at && !rec.timestamp) rec.created_at = row.created_at;
      messages.push(rec);
    }
    return messages;
  } finally {
    db.close();
  }
}
export function sessionRuntimeState(
  dbPath: string,
  identity: { sessionId: string; userId: string; channel: string },
): Record<string, unknown> | null {
  const db = openTranscriptDb(dbPath);
  try {
    const session = sessionRow(db, identity.sessionId);
    if (!session) return null;
    assertIdentity(
      session,
      identity.userId,
      identity.channel,
      basename(dbPath).replace(/\.db$/, ""),
    );
    const row = db
      .query("SELECT state_json FROM session_runtime WHERE session_id = ?")
      .get(identity.sessionId) as { state_json: string } | null;
    if (!row) return null;
    const state = JSON.parse(row.state_json) as unknown;
    return typeof state === "object" && state !== null && !Array.isArray(state)
      ? (state as Record<string, unknown>)
      : null;
  } finally {
    db.close();
  }
}
