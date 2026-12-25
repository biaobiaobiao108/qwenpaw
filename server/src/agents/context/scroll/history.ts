// Durable conversation_history projection with FTS5 index, dedup
// keys, and legacy import with conflict quarantine.
// bun:sqlite is synchronous, so locking collapses to busy_timeout
// plus a small BEGIN IMMEDIATE retry.
import {
  repairTranscriptTimes,
  timeMigration,
  transcriptTime,
} from "./transcript-time.ts";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { LogEntry } from "../types.ts";
import {
  advanceProjectionWatermark,
  pythonUtcNow,
} from "../../../chats/event-store.ts";
import { pythonJsonDumps } from "../../../runtime/schemas.ts";

type JsonRecord = Record<string, unknown>;
type Row = Record<string, unknown>;

const BUSY_TIMEOUT_MS = 5000;
const BACKUP_TIMEOUT_S = 60;
const SCHEMA_VERSION = 1;
const REQUIRED_COLUMNS = new Set(["seq", "session_id", "kind"]);
const OPTIONAL_COLUMNS: Record<string, string> = {
  agent_id: "TEXT",
  role: "TEXT",
  name: "TEXT",
  content: "TEXT",
  tool_call_id: "TEXT",
  tool_input: "TEXT",
  tool_state: "TEXT",
  headline: "TEXT",
  blocks: "TEXT",
  metadata: "TEXT",
  created_at: "TEXT",
  dedup_key: "TEXT",
};
const RECALL_TOOL_NAMES = new Set(["recall_history_python", "recall_history"]);
const INSERT_COLUMNS = [
  "session_id",
  "agent_id",
  "kind",
  "role",
  "name",
  "content",
  "tool_call_id",
  "tool_input",
  "tool_state",
  "headline",
  "blocks",
  "metadata",
  "created_at",
  "dedup_key",
] as const;

export class HistorySchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HistorySchemaError";
  }
}

export class HistoryCorruptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HistoryCorruptionError";
  }
}

export function toJson(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  return pythonJsonDumps(value);
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const entries = Object.entries(value as JsonRecord).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
    .join(",")}}`;
}

function isContentionError(err: unknown): boolean {
  const message = err instanceof Error ? err.message.toLowerCase() : "";
  return (
    message.includes("database is locked") ||
    message.includes("database table is locked") ||
    message.includes("database schema is locked") ||
    message.includes("sqlite_busy") ||
    message.includes("sqlite_locked")
  );
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isCorruptionError(err: unknown): boolean {
  const message = err instanceof Error ? err.message.toLowerCase() : "";
  return (
    message.includes("database disk image is malformed") ||
    message.includes("corrupt") ||
    message.includes("sqlite_corrupt")
  );
}

function isFtsOnlyCorruption(results: string[]): boolean {
  if (results.length === 0) return false;
  const pattern =
    /(?:malformed inverted index for FTS5 table (?:main\.)?conversation_history_fts|fts5: corruption\b.* from table "(?:main\.)?conversation_history_fts")/;
  return results.every((r) => pattern.test(r) || (pattern as RegExp).test(r));
}

function validateHistoryColumns(db: Database): Set<string> {
  const rows = db
    .query("PRAGMA table_info(conversation_history)")
    .all() as Array<{ name: string; type: string; pk: number }>;
  const columns = new Set(rows.map((r) => String(r.name)));
  const missing = [...REQUIRED_COLUMNS].filter((c) => !columns.has(c));
  if (missing.length > 0) {
    throw new HistorySchemaError(
      `history schema is missing required column(s): ${missing.sort().join(", ")}`,
    );
  }
  const primaryKey = rows
    .filter((r) => r.pk > 0)
    .map((r) => [r.name, String(r.type).toUpperCase()] as [string, string]);
  const indexes = db
    .query("PRAGMA index_list(conversation_history)")
    .all() as Array<{ name: string; origin: string }>;
  const indexedPrimaryKey = indexes.some((r) => r.origin === "pk");
  if (
    primaryKey.length !== 1 ||
    primaryKey[0]?.[0] !== "seq" ||
    primaryKey[0]?.[1] !== "INTEGER" ||
    indexedPrimaryKey
  ) {
    throw new HistorySchemaError(
      "history seq must be an INTEGER PRIMARY KEY alias for rowid",
    );
  }
  return columns;
}

function validateHistorySchema(db: Database): number {
  const row = db.query("PRAGMA user_version").get() as {
    user_version: number;
  } | null;
  const version = row ? Number(row.user_version) : 0;
  if (version > SCHEMA_VERSION) {
    throw new HistorySchemaError(
      `history schema version ${version} is newer than supported version ${SCHEMA_VERSION}`,
    );
  }
  validateHistoryColumns(db);
  return version;
}

function validateHistoryConnection(db: Database): number {
  const row = db.query("PRAGMA quick_check").get() as {
    quick_check?: string;
  } | null;
  const result = row
    ? String(Object.values(row)[0] ?? "no result")
    : "no result";
  if (result !== "ok") {
    throw new HistoryCorruptionError(`quick_check failed: ${result}`);
  }
  return validateHistorySchema(db);
}

export function validateHistoryDatabase(
  dbPath: string,
  opts: { checkIntegrity?: boolean } = {},
): number {
  const path = resolve(dbPath);
  if (!existsSync(path)) {
    throw new Error(`History database not found: ${path}`);
  }
  const db = new Database(path, { readonly: true });
  try {
    db.exec(`PRAGMA busy_timeout=${BUSY_TIMEOUT_MS}`);
    if (opts.checkIntegrity ?? true) return validateHistoryConnection(db);
    return validateHistorySchema(db);
  } finally {
    db.close();
  }
}

export function backupHistoryDatabase(
  source: string,
  destination: string,
  opts: { checkCancelled?: (() => void) | null } = {},
): string {
  const checkCancelled = opts.checkCancelled ?? null;
  const deadline = Date.now() + BACKUP_TIMEOUT_S * 1000;
  const checkProgress = (): void => {
    if (checkCancelled) checkCancelled();
    if (Date.now() >= deadline) {
      throw new Error(`History snapshot timed out: ${source}`);
    }
  };
  checkProgress();
  const sourcePath = resolve(source);
  if (!existsSync(sourcePath)) {
    throw new Error(`History database not found: ${sourcePath}`);
  }
  const target = resolve(destination);
  if (target === sourcePath) {
    throw new Error("history backup destination must differ from source");
  }
  if (existsSync(target)) {
    throw new Error(`History backup target already exists: ${target}`);
  }
  mkdirSync(dirname(target), { recursive: true });
  const db = new Database(sourcePath, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout=100");
    checkProgress();
    // VACUUM INTO is the single-shot equivalent of Python's paged
    // online backup for this port (no progress callback available).
    db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
    checkProgress();
    const snapshot = new Database(target);
    try {
      validateHistoryConnection(snapshot);
    } finally {
      snapshot.close();
    }
    return target;
  } finally {
    db.close();
  }
}

const pendingFtsFiles = new Set<string>();

export interface HistoryStoreDeps {
  initialize?: boolean;
}

export class HistoryStore {
  degraded = false;
  writeFailures = 0;
  private readonly path: string;
  private conn: Database;
  private fts = false;
  private closedFlag = false;
  private closeRequested = false;
  private borrowers = 0;
  private openedIdentity: string | null;
  private ftsCheckPending = false;
  private retentionTimer: ReturnType<typeof setInterval> | null = null;
  private retentionDays = 0;
  private static ftsUnavailableWarned = false;

  constructor(dbPath: string, deps: HistoryStoreDeps = {}) {
    const initialize = deps.initialize ?? true;
    this.path = resolve(dbPath);
    if (initialize) mkdirSync(dirname(this.path), { recursive: true });
    try {
      this.conn = new Database(this.path, {
        readonly: !initialize,
        create: initialize,
      });
    } catch {
      // bun:sqlite readonly open of a missing file throws; rethrow.
      throw new Error(`Cannot open history database: ${this.path}`);
    }
    this.openedIdentity = HistoryStore.fileIdentity(this.path);
    this.conn.exec(`PRAGMA busy_timeout=${BUSY_TIMEOUT_MS}`);
    try {
      if (initialize) {
        this.conn.exec("PRAGMA journal_mode=WAL");
        this.initSchema();
      } else {
        validateHistorySchema(this.conn);
        this.fts =
          this.conn
            .query(
              "SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_history_fts'",
            )
            .get() !== null;
      }
    } catch (err) {
      try {
        this.conn.close();
      } catch {
        // ignore
      }
      throw err;
    }
    this.ftsCheckPending = pendingFtsFiles.has(this.recoveryKey());
    this.retryPendingFtsCheck();
  }

  private recoveryKey(): string {
    return `${this.path}\n${this.openedIdentity ?? ""}`;
  }

  private static fileIdentity(path: string): string | null {
    try {
      const info = statSync(path, { bigint: true });
      return `${info.dev}:${info.ino}`;
    } catch {
      return null;
    }
  }

  get dbPath(): string {
    return this.path;
  }

  matchesPath(path: string): boolean {
    return (
      !this.closedFlag &&
      !this.closeRequested &&
      resolve(this.path) === resolve(path) &&
      this.openedIdentity !== null &&
      this.openedIdentity === HistoryStore.fileIdentity(resolve(path))
    );
  }

  get closed(): boolean {
    return this.closedFlag;
  }

  private beginImmediate(): void {
    const deadline = Date.now() + 5000;
    for (;;) {
      try {
        this.conn.exec("BEGIN IMMEDIATE");
        return;
      } catch (err) {
        if (!isContentionError(err) || Date.now() >= deadline) throw err;
        sleepSync(Math.min(20 + Math.random() * 130, deadline - Date.now()));
      }
    }
  }

  private withImmediate<T>(fn: () => T): T {
    this.beginImmediate();
    try {
      const result = fn();
      this.conn.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.conn.exec("ROLLBACK");
      } catch {
        // no transaction active
      }
      throw err;
    }
  }

  private schemaColumns(): Set<string> {
    const rows = this.conn
      .query("PRAGMA table_info(conversation_history)")
      .all() as Array<{ name: string }>;
    return new Set(rows.map((r) => String(r.name)));
  }

  private migrateSchema(): void {
    const row = this.conn.query("PRAGMA user_version").get() as {
      user_version: number;
    } | null;
    const version = row ? Number(row.user_version) : 0;
    if (version > SCHEMA_VERSION) {
      throw new HistorySchemaError(
        `history schema version ${version} is newer than supported version ${SCHEMA_VERSION}`,
      );
    }
    const columns = validateHistoryColumns(this.conn);
    for (const [name, ddl] of Object.entries(OPTIONAL_COLUMNS)) {
      if (!columns.has(name)) {
        this.conn.exec(
          `ALTER TABLE conversation_history ADD COLUMN ${name} ${ddl}`,
        );
      }
    }
  }

  private initSchema(): void {
    const row = this.conn.query("PRAGMA user_version").get() as {
      user_version: number;
    } | null;
    const version = row ? Number(row.user_version) : 0;
    const missing = Object.keys(OPTIONAL_COLUMNS).filter(
      (c) => !this.schemaColumns().has(c),
    );
    const run = (): void => {
      this.conn.exec(`
        CREATE TABLE IF NOT EXISTS conversation_history (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL,
          agent_id TEXT,
          kind TEXT NOT NULL,
          role TEXT,
          name TEXT,
          content TEXT,
          tool_call_id TEXT,
          tool_input TEXT,
          tool_state TEXT,
          headline TEXT,
          blocks TEXT,
          metadata TEXT,
          created_at TEXT,
          dedup_key TEXT
        )
      `);
      this.migrateSchema();
      this.conn.exec(`
        CREATE INDEX IF NOT EXISTS ch_session ON conversation_history(session_id);
        CREATE INDEX IF NOT EXISTS ch_agent ON conversation_history(agent_id);
        CREATE INDEX IF NOT EXISTS ch_kind ON conversation_history(kind);
        CREATE INDEX IF NOT EXISTS ch_created_at ON conversation_history(created_at);
        CREATE UNIQUE INDEX IF NOT EXISTS ux_dedup ON conversation_history(session_id, dedup_key);
        CREATE TABLE IF NOT EXISTS history_migrations (
          agent_id TEXT NOT NULL, migration_key TEXT NOT NULL,
          completed_at TEXT NOT NULL,
          PRIMARY KEY (agent_id, migration_key))
      `);
      this.initFts();
      if (version !== SCHEMA_VERSION) {
        this.conn.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
      }
    };
    if (version === SCHEMA_VERSION && missing.length === 0) {
      // Table may still be absent on a versioned-but-empty file; the
      // CREATE IF NOT EXISTS statements are safe outside a transaction.
      run();
    } else {
      this.withImmediate(run);
    }
  }

  private initFts(): void {
    try {
      const existed =
        this.conn
          .query(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_history_fts'",
          )
          .get() !== null;
      this.conn.exec(
        "CREATE VIRTUAL TABLE IF NOT EXISTS conversation_history_fts " +
          "USING fts5(content, content='conversation_history', content_rowid='seq', tokenize='porter unicode61')",
      );
      if (!existed) this.rebuildFts();
      this.fts = true;
    } catch (err) {
      const message = err instanceof Error ? err.message.toLowerCase() : "";
      if (!message.includes("no such module: fts5")) throw err;
      this.fts = false;
      if (!HistoryStore.ftsUnavailableWarned) {
        HistoryStore.ftsUnavailableWarned = true;
        console.warn(
          "SQLite has no FTS5 module; scroll history keyword search degrades to a slower LIKE scan.",
        );
      }
    }
  }

  private runIntegrityCheck(repair = false): void {
    const rows = this.conn.query("PRAGMA quick_check").all() as Array<
      Record<string, unknown>
    >;
    let results = rows.map((r) => String(Object.values(r)[0] ?? ""));
    if (results.length !== 1 || results[0] !== "ok") {
      if (repair && isFtsOnlyCorruption(results)) {
        this.repairFts();
        const again = this.conn.query("PRAGMA quick_check").all() as Array<
          Record<string, unknown>
        >;
        results = again.map((r) => String(Object.values(r)[0] ?? ""));
      }
      if (isFtsOnlyCorruption(results)) {
        throw new Error(
          `History FTS corruption detected; history preserved: ${this.path}: ${JSON.stringify(results)}`,
        );
      }
      if (results.length !== 1 || results[0] !== "ok") {
        throw new Error(`quick_check failed: ${JSON.stringify(results)}`);
      }
    }
  }

  checkIntegrity(opts: { repair?: boolean } = {}): void {
    const repair = opts.repair ?? false;
    this.runIntegrityCheck(repair);
    if (this.fts) {
      try {
        this.checkFts();
      } catch (err) {
        if (!repair || !isCorruptionError(err)) throw err;
        this.repairFts();
      }
    }
  }

  private checkFts(): void {
    this.conn.exec(
      "INSERT INTO conversation_history_fts(conversation_history_fts) VALUES('integrity-check')",
    );
  }

  private rebuildFts(): void {
    this.conn.exec(
      "INSERT INTO conversation_history_fts(conversation_history_fts) VALUES('rebuild')",
    );
    const rows = this.conn
      .query(
        "SELECT seq, content FROM conversation_history WHERE name IN (?, ?)",
      )
      .all("recall_history_python", "recall_history") as Row[];
    for (const row of rows) {
      this.conn
        .query(
          "INSERT INTO conversation_history_fts(conversation_history_fts, rowid, content) VALUES('delete', ?, ?)",
        )
        .run(row["seq"] as never, (row["content"] as string) ?? "");
    }
  }

  private repairFts(): void {
    console.warn(`Rebuilding damaged history FTS index: ${this.path}`);
    try {
      this.withImmediate(() => {
        this.rebuildFts();
        this.checkFts();
      });
    } catch (err) {
      throw new Error(
        `History FTS repair failed; history preserved: ${this.path}`,
        { cause: err },
      );
    }
    console.info(`History FTS index repaired: ${this.path}`);
  }

  private retryPendingFtsCheck(): void {
    if (!this.ftsCheckPending) return;
    try {
      this.checkFts();
    } catch (err) {
      if (isContentionError(err)) {
        console.debug(
          `Deferring history FTS check until a later borrow: ${this.path}`,
        );
        return;
      }
      if (isCorruptionError(err)) {
        this.repairFts();
      } else {
        throw err;
      }
    }
    this.ftsCheckPending = false;
    pendingFtsFiles.delete(this.recoveryKey());
  }

  private deleteFtsRow(row: Row): void {
    const name = row["name"];
    if (
      typeof name === "string" &&
      RECALL_TOOL_NAMES.has(name) &&
      this.conn
        .query("SELECT 1 FROM conversation_history_fts_docsize WHERE id = ?")
        .get(row["seq"] as never) === null
    ) {
      return;
    }
    this.conn
      .query(
        "INSERT INTO conversation_history_fts(conversation_history_fts, rowid, content) VALUES('delete', ?, ?)",
      )
      .run(row["seq"] as never, (row["content"] as string) ?? "");
  }

  hasFts(): boolean {
    return this.fts;
  }

  migrationComplete(agentId: string, key: string): boolean {
    return (
      this.conn
        .query(
          "SELECT 1 FROM history_migrations WHERE agent_id = ? AND migration_key = ?",
        )
        .get(agentId, key) !== null
    );
  }

  completeMigration(agentId: string, key: string): void {
    this.withImmediate(() => {
      this.conn
        .query("INSERT OR REPLACE INTO history_migrations VALUES (?, ?, ?)")
        .run(agentId, key, pythonUtcNow());
    });
  }

  startRetention(days: number): void {
    if (days === this.retentionDays) return;
    if (this.retentionTimer !== null) {
      clearInterval(this.retentionTimer);
      this.retentionTimer = null;
    }
    this.retentionDays = days;
    if (days <= 0) return;
    const maintain = (): void => {
      try {
        for (;;) {
          const cutoff = new Date(
            Date.now() - days * 24 * 3600 * 1000,
          ).toISOString();
          const removed = this.purge({ before: cutoff, limit: 1000 });
          if (removed === 0) break;
        }
      } catch (err) {
        if (
          err instanceof Error &&
          (isCorruptionError(err) || isContentionError(err))
        ) {
          console.error(`History retention failed: ${this.path}`, err);
        } else {
          throw err;
        }
      }
    };
    const first = setTimeout(() => {
      maintain();
      this.retentionTimer = setInterval(maintain, 24 * 3600 * 1000);
      this.retentionTimer.unref?.();
    }, 1000);
    first.unref?.();
    this.retentionTimer = first as unknown as ReturnType<typeof setInterval>;
  }

  repairUserTimes(): number {
    if (
      !this.hasTable("transcript_messages") ||
      this.migrationComplete("", timeMigration)
    )
      return 0;
    return this.withImmediate(() =>
      repairTranscriptTimes(this.conn, (args) =>
        this.appendConversationFact(args),
      ),
    );
  }

  private insertRow(
    sessionId: string,
    agentId: string | null,
    entry: LogEntry,
    dedupKey: string | null,
  ): unknown[] {
    return [
      sessionId,
      agentId,
      entry.kind,
      entry.role,
      entry.name,
      entry.content,
      entry.toolCallId,
      toJson(entry.toolInput),
      entry.toolState,
      entry.headline,
      toJson(entry.blocks),
      toJson(
        entry.metadata && Object.keys(entry.metadata).length > 0
          ? entry.metadata
          : null,
      ),
      entry.createdAt ??
        (entry.role === "user" &&
        entry.kind === "context_msg" &&
        dedupKey &&
        this.hasTable("transcript_messages")
          ? transcriptTime(this.conn, sessionId, dedupKey)
          : null) ??
        pythonUtcNow(),
      dedupKey,
    ];
  }

  private hasTable(name: string): boolean {
    return (
      this.conn
        .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(name) !== null
    );
  }

  private appendConversationFact(args: {
    sessionId: string;
    agentId: string | null;
    seq: number;
    dedupKey: string | null;
    turnId?: string | null;
    conflict?: JsonRecord | null;
  }): void {
    if (!this.hasTable("event_log")) return;
    const row = this.conn
      .query("SELECT * FROM conversation_history WHERE seq = ?")
      .get(args.seq) as Row | null;
    if (!row) return;
    const value: JsonRecord = {};
    for (const col of INSERT_COLUMNS) value[col] = row[col] ?? null;
    if (args.conflict) value["migration_conflict"] = args.conflict;
    const encoded = canonicalJson(value);
    const digest = createHash("sha256");
    digest.update(Buffer.from("recall-entry-v1\0", "utf8"));
    digest.update(Buffer.from(encoded, "utf8"));
    const contentHash = digest.digest("hex");
    this.conn
      .query(
        "INSERT OR IGNORE INTO content_objects(content_hash, codec, payload, byte_length) VALUES (?, 'recall-entry-v1', ?, ?)",
      )
      .run(
        contentHash,
        Buffer.from(encoded, "utf8"),
        Buffer.byteLength(encoded, "utf8"),
      );
    const payload: JsonRecord = {
      agent_id: args.agentId,
      entry_ref: contentHash,
      history_session_id: args.sessionId,
      source_seq: args.seq,
    };
    const envelope: JsonRecord = {
      block_id: null,
      event_type: "recall.entry_committed",
      message_id: null,
      payload,
      payload_version: 1,
      turn_id: args.turnId ?? null,
    };
    const payloadHash = createHash("sha256")
      .update(Buffer.from(canonicalJson(envelope), "utf8"))
      .digest("hex");
    const identity = args.dedupKey ?? String(args.seq);
    const key = `recall:${args.sessionId}:${identity}:${contentHash}`;
    const result = this.conn
      .query(
        "INSERT OR IGNORE INTO event_log(event_id, event_type, payload_version, turn_id, payload_json, payload_hash, idempotency_key, recorded_at) VALUES (?, 'recall.entry_committed', 1, ?, ?, ?, ?, ?)",
      )
      .run(
        crypto.randomUUID().replace(/-/g, ""),
        args.turnId ?? null,
        canonicalJson(payload),
        payloadHash,
        key,
        (value["created_at"] as string) ?? pythonUtcNow(),
      );
    if (result.changes === 1 && result.lastInsertRowid) {
      advanceProjectionWatermark(this.conn, Number(result.lastInsertRowid));
    }
  }

  private appendPurgeFact(seqs: number[]): void {
    if (seqs.length === 0 || !this.hasTable("event_log")) return;
    const value = { seqs: [...seqs].sort((a, b) => a - b) };
    const encoded = canonicalJson(value);
    const digest = createHash("sha256");
    digest.update(Buffer.from("recall-purge-v1\0", "utf8"));
    digest.update(Buffer.from(encoded, "utf8"));
    const contentHash = digest.digest("hex");
    this.conn
      .query(
        "INSERT OR IGNORE INTO content_objects(content_hash, codec, payload, byte_length) VALUES (?, 'recall-purge-v1', ?, ?)",
      )
      .run(
        contentHash,
        Buffer.from(encoded, "utf8"),
        Buffer.byteLength(encoded, "utf8"),
      );
    const payload = { purge_ref: contentHash };
    const envelope: JsonRecord = {
      block_id: null,
      event_type: "recall.entries_purged",
      message_id: null,
      payload,
      payload_version: 1,
      turn_id: null,
    };
    const payloadHash = createHash("sha256")
      .update(Buffer.from(canonicalJson(envelope), "utf8"))
      .digest("hex");
    const result = this.conn
      .query(
        "INSERT OR IGNORE INTO event_log(event_id, event_type, payload_version, payload_json, payload_hash, idempotency_key, recorded_at) VALUES (?, 'recall.entries_purged', 1, ?, ?, ?, ?)",
      )
      .run(
        crypto.randomUUID().replace(/-/g, ""),
        canonicalJson(payload),
        payloadHash,
        `recall:purge:${contentHash}`,
        pythonUtcNow(),
      );
    if (result.changes === 1 && result.lastInsertRowid) {
      advanceProjectionWatermark(this.conn, Number(result.lastInsertRowid));
    }
  }

  private conflictedSeq(sessionId: string, key: string | null): number | null {
    if (key === null) return null;
    const row = this.conn
      .query(
        "SELECT h.seq FROM conversation_history h, " +
          "json_each(h.metadata, '$.recall_conflict.identities') i " +
          "WHERE h.kind = 'migration_conflict' " +
          "AND json_extract(i.value, '$.session_id') = ? " +
          "AND json_extract(i.value, '$.dedup_key') = ? " +
          "ORDER BY h.seq LIMIT 1",
      )
      .get(sessionId, key) as Row | null;
    return row ? Number(Object.values(row)[0]) : null;
  }

  append(args: {
    sessionId: string;
    entry: LogEntry;
    agentId?: string | null;
    dedupKey?: string | null;
  }): number {
    const agentId = args.agentId ?? null;
    const dedupKey = args.dedupKey ?? null;
    const row = this.insertRow(args.sessionId, agentId, args.entry, dedupKey);
    const placeholders = INSERT_COLUMNS.map(() => "?").join(", ");
    return this.withImmediate(() => {
      const blocked = this.conflictedSeq(args.sessionId, dedupKey);
      if (blocked !== null) return blocked;
      const cur = this.conn
        .query(
          `INSERT INTO conversation_history (${INSERT_COLUMNS.join(", ")}) VALUES (${placeholders}) ON CONFLICT(session_id, dedup_key) DO NOTHING`,
        )
        .run(...(row as never[]));
      if (cur.changes === 0) {
        const existing = this.conn
          .query(
            "SELECT seq FROM conversation_history WHERE session_id = ? AND dedup_key = ?",
          )
          .get(args.sessionId, dedupKey) as Row | null;
        return existing ? Number(existing["seq"]) : 0;
      }
      const seq = Number(cur.lastInsertRowid);
      if (this.fts && !RECALL_TOOL_NAMES.has(args.entry.name ?? "")) {
        this.conn
          .query(
            "INSERT INTO conversation_history_fts(rowid, content) VALUES (?, ?)",
          )
          .run(seq, args.entry.content ?? "");
      }
      this.appendConversationFact({
        sessionId: args.sessionId,
        agentId,
        seq,
        dedupKey,
      });
      return seq;
    });
  }

  appendMany(args: {
    sessionId: string;
    entries: Array<[LogEntry, string | null]>;
    agentId?: string | null;
    turnByKey?: Record<string, string> | null;
  }): number {
    if (args.entries.length === 0) return 0;
    const agentId = args.agentId ?? null;
    const placeholders = INSERT_COLUMNS.map(() => "?").join(", ");
    const sql = `INSERT INTO conversation_history (${INSERT_COLUMNS.join(", ")}) VALUES (${placeholders}) ON CONFLICT(session_id, dedup_key) DO NOTHING`;
    const insert = this.conn.query(sql);
    const insertFts = this.conn.query(
      "INSERT INTO conversation_history_fts(rowid, content) VALUES (?, ?)",
    );
    let inserted = 0;
    this.withImmediate(() => {
      for (const [entry, dedupKey] of args.entries) {
        const row = this.insertRow(args.sessionId, agentId, entry, dedupKey);
        if (this.conflictedSeq(args.sessionId, dedupKey) !== null) continue;
        const cur = insert.run(...(row as never[]));
        if (cur.changes === 0) continue;
        inserted += 1;
        const seq = Number(cur.lastInsertRowid);
        if (this.fts && !RECALL_TOOL_NAMES.has(entry.name ?? "")) {
          insertFts.run(seq, entry.content ?? "");
        }
        this.appendConversationFact({
          sessionId: args.sessionId,
          agentId,
          seq,
          dedupKey,
          turnId: args.turnByKey?.[dedupKey ?? ""] ?? null,
        });
      }
    });
    return inserted;
  }

  importLegacyDatabase(
    sourcePath: string,
    args: {
      sessionId: string;
      agentId?: string | null;
      turnByKey?: Record<string, string> | null;
    },
  ): number {
    const source = resolve(sourcePath);
    if (source === this.path) return 0;
    const markerKey = `migration:history:${args.sessionId}`;
    const eventStore = this.hasTable("event_log");
    if (eventStore) {
      const migrated = this.conn
        .query("SELECT 1 FROM event_log WHERE idempotency_key = ?")
        .get(markerKey);
      if (migrated !== null) return 0;
    }
    let rows: Row[] = [];
    if (existsSync(source)) {
      const src = new Database(source, { readonly: true });
      try {
        const exists =
          src
            .query(
              "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversation_history'",
            )
            .get() !== null;
        if (exists) {
          rows = src
            .query(
              "SELECT * FROM conversation_history WHERE session_id = ? ORDER BY seq",
            )
            .all(args.sessionId) as Row[];
        }
      } finally {
        src.close();
      }
    }
    let inserted = 0;
    this.withImmediate(() => {
      if (eventStore) {
        const migrated = this.conn
          .query("SELECT 1 FROM event_log WHERE idempotency_key = ?")
          .get(markerKey);
        if (migrated !== null) return;
      }
      const result = this.importLegacyRows(
        rows,
        args.sessionId,
        args.agentId ?? null,
        args.turnByKey ?? {},
      );
      inserted = result.inserted;
      if (eventStore) {
        const payload: JsonRecord = {
          history_session_id: args.sessionId,
          row_count: rows.length,
          conflict_seqs: result.conflicts,
          degraded: result.conflicts.length > 0,
        };
        const envelope: JsonRecord = {
          block_id: null,
          event_type: "migration.history_imported",
          message_id: null,
          payload,
          payload_version: 1,
          turn_id: null,
        };
        const payloadHash = createHash("sha256")
          .update(Buffer.from(canonicalJson(envelope), "utf8"))
          .digest("hex");
        const cur = this.conn
          .query(
            "INSERT OR IGNORE INTO event_log(event_id, event_type, payload_version, payload_json, payload_hash, idempotency_key, recorded_at) VALUES (?, 'migration.history_imported', 1, ?, ?, ?, ?, ?)",
          )
          .run(
            crypto.randomUUID().replace(/-/g, ""),
            canonicalJson(payload),
            payloadHash,
            markerKey,
            pythonUtcNow(),
          );
        if (cur.changes === 1 && cur.lastInsertRowid) {
          advanceProjectionWatermark(this.conn, Number(cur.lastInsertRowid));
        }
      }
    });
    return inserted;
  }

  private importLegacyRows(
    rows: Row[],
    sessionId: string,
    agentId: string | null,
    turnByKey: Record<string, string>,
  ): { inserted: number; conflicts: number[] } {
    const incoming = new Map<number, JsonRecord>();
    const originals = new Map<number, Row[]>();
    const occupied = new Map<number, Row>();
    const archives = new Map<number, JsonRecord>();
    const conflicts = new Set<number>();
    const turnIds = new Map<number, string | null>();
    for (const raw of rows) {
      const seq = Number(raw["seq"]);
      const value: JsonRecord = {};
      for (const col of INSERT_COLUMNS) value[col] = raw[col] ?? null;
      value["agent_id"] = value["agent_id"] ?? agentId;
      value["dedup_key"] = value["dedup_key"] ?? `legacy:seq:${seq}`;
      incoming.set(seq, value);
      turnIds.set(
        seq,
        turnByKey[String(value["dedup_key"])] ??
          (value["tool_call_id"] !== null && value["tool_call_id"] !== undefined
            ? (turnByKey[String(value["tool_call_id"])] ?? null)
            : null),
      );
      originals.set(seq, [raw]);
      const matches = this.conn
        .query(
          "SELECT * FROM conversation_history WHERE seq = ? OR (session_id = ? AND dedup_key = ?)",
        )
        .all(seq, sessionId, value["dedup_key"] as never) as Row[];
      for (const match of matches) {
        const otherSeq = Number(match["seq"]);
        occupied.set(otherSeq, match);
        const differs = INSERT_COLUMNS.some(
          (col) => col !== "created_at" && match[col] !== value[col],
        );
        if (otherSeq !== seq || differs) {
          conflicts.add(seq);
          conflicts.add(otherSeq);
        }
      }
    }
    if (conflicts.size > 0 && !this.hasTable("event_log")) {
      throw new Error("Recall conflict requires a conversation DB");
    }
    for (const seq of [...conflicts].sort((a, b) => a - b)) {
      const old = occupied.get(seq) ?? null;
      const records = [...(originals.get(seq) ?? []), ...(old ? [old] : [])];
      const identities = records.map((row) => ({
        session_id: row["session_id"],
        dedup_key: row["dedup_key"] ?? `legacy:seq:${seq}`,
      }));
      const reason = "legacy Recall sequence or identity/content conflict";
      const notice = { seq, reason, identities };
      archives.set(seq, {
        reason,
        source_records: originals.get(seq) ?? [],
        destination_records: old ? [old] : [],
      });
      const base = incoming.get(seq) ?? (occupied.get(seq) as JsonRecord);
      const value: JsonRecord = {};
      for (const col of INSERT_COLUMNS) value[col] = null;
      value["session_id"] = base["session_id"];
      value["agent_id"] = base["agent_id"];
      value["kind"] = "migration_conflict";
      value["role"] = "system";
      value["content"] = `Recall seq ${seq} unavailable: ${reason}.`;
      value["headline"] = "Recall migration degraded";
      value["metadata"] = toJson({ recall_conflict: notice });
      value["created_at"] = base["created_at"];
      if (old !== null) {
        if (this.fts) this.deleteFtsRow(old);
        this.conn
          .query("DELETE FROM conversation_history WHERE seq = ?")
          .run(seq);
      }
      incoming.set(seq, value);
    }
    let inserted = 0;
    const columns = ["seq", ...INSERT_COLUMNS].join(", ");
    const placeholders = ["seq", ...INSERT_COLUMNS].map(() => "?").join(", ");
    const insertStmt = this.conn.query(
      `INSERT INTO conversation_history (${columns}) VALUES (${placeholders}) ON CONFLICT(session_id, dedup_key) DO NOTHING ON CONFLICT(seq) DO NOTHING`,
    );
    for (const seq of [...incoming.keys()].sort((a, b) => a - b)) {
      const value = incoming.get(seq) as JsonRecord;
      const cur = insertStmt.run(
        seq,
        ...(INSERT_COLUMNS.map((c) => value[c] ?? null) as never[]),
      );
      inserted += cur.changes;
      if (
        cur.changes > 0 &&
        this.fts &&
        !RECALL_TOOL_NAMES.has(String(value["name"] ?? ""))
      ) {
        this.conn
          .query(
            "INSERT INTO conversation_history_fts(rowid, content) VALUES (?, ?)",
          )
          .run(seq, (value["content"] as string) ?? "");
      }
      this.appendConversationFact({
        sessionId: String(value["session_id"]),
        agentId: (value["agent_id"] as string) ?? null,
        seq,
        dedupKey: (value["dedup_key"] as string) ?? null,
        turnId: turnIds.get(seq) ?? null,
        conflict: archives.get(seq) ?? null,
      });
    }
    if (conflicts.size > 0) {
      console.warn(
        `Recall migration degraded for ${sessionId}: conflicting seqs ${JSON.stringify([...conflicts].sort((a, b) => a - b))}`,
      );
    }
    return { inserted, conflicts: [...conflicts].sort((a, b) => a - b) };
  }

  updateEntry(
    seq: number,
    args: {
      content: string | null;
      headline: string | null;
      blocks: unknown;
      toolCallId?: string | null;
      name?: string | null;
      toolState?: string | null;
      toolInput?: unknown;
      metadata?: unknown;
      hasMetadata?: boolean;
    },
  ): void {
    this.withImmediate(() => {
      const oldRow = this.conn
        .query(
          "SELECT seq, content, name, kind FROM conversation_history WHERE seq = ?",
        )
        .get(seq) as Row | null;
      if (!oldRow || oldRow["kind"] === "migration_conflict") return;
      if (this.fts) this.deleteFtsRow(oldRow);
      const assignments = [
        "content = ?",
        "headline = ?",
        "blocks = ?",
        "tool_call_id = ?",
        "name = ?",
        "tool_state = ?",
        "tool_input = ?",
      ];
      const values: unknown[] = [
        args.content,
        args.headline,
        toJson(args.blocks),
        args.toolCallId ?? null,
        args.name ?? null,
        args.toolState ?? null,
        toJson(args.toolInput ?? null),
      ];
      if (args.hasMetadata) {
        assignments.push("metadata = ?");
        const metadata = args.metadata;
        values.push(
          toJson(
            metadata === null ||
              metadata === undefined ||
              (typeof metadata === "object" &&
                Object.keys(metadata as JsonRecord).length === 0)
              ? null
              : metadata,
          ),
        );
      }
      values.push(seq);
      this.conn
        .query(
          `UPDATE conversation_history SET ${assignments.join(", ")} WHERE seq = ?`,
        )
        .run(...(values as never[]));
      if (this.fts && !RECALL_TOOL_NAMES.has(args.name ?? "")) {
        this.conn
          .query(
            "INSERT INTO conversation_history_fts(rowid, content) VALUES (?, ?)",
          )
          .run(seq, args.content ?? "");
      }
      const current = this.conn
        .query(
          "SELECT session_id, agent_id, dedup_key FROM conversation_history WHERE seq = ?",
        )
        .get(seq) as Row | null;
      if (current) {
        this.appendConversationFact({
          sessionId: String(current["session_id"]),
          agentId: (current["agent_id"] as string) ?? null,
          seq,
          dedupKey: (current["dedup_key"] as string) ?? null,
        });
      }
    });
  }

  count(sessionId: string): number {
    const row = this.conn
      .query(
        "SELECT COUNT(*) AS n FROM conversation_history WHERE session_id = ?",
      )
      .get(sessionId) as Row;
    return Number(row["n"]);
  }

  claimSession(sessionId: string, agentId: string | null): number {
    if (!sessionId || !agentId) return 0;
    return this.withImmediate(() => {
      const rows = this.conn
        .query(
          "SELECT seq FROM conversation_history WHERE session_id = ? AND agent_id IS NULL",
        )
        .all(sessionId) as Row[];
      const cur = this.conn
        .query(
          "UPDATE conversation_history SET agent_id = ? WHERE session_id = ? AND agent_id IS NULL",
        )
        .run(agentId, sessionId);
      for (const row of rows) {
        this.appendConversationFact({
          sessionId,
          agentId,
          seq: Number(row["seq"]),
          dedupKey: null,
        });
      }
      return cur.changes;
    });
  }

  reconcileSessionRows(
    sourceIds: Set<string>,
    targetId: string,
    dedupKeys: Set<string>,
    opts: { agentId?: string | null } = {},
  ): [number, number] {
    const sources = [...sourceIds].filter((s) => s && s !== targetId).sort();
    const keys = [...dedupKeys]
      .filter((k) => k)
      .map(String)
      .sort();
    if (sources.length === 0 || !targetId || keys.length === 0) return [0, 0];
    let moved = 0;
    let deduplicated = 0;
    this.withImmediate(() => {
      for (const sourceId of sources) {
        for (let start = 0; start < keys.length; start += 400) {
          const chunk = keys.slice(start, start + 400);
          const placeholders = chunk.map(() => "?").join(", ");
          let ownership = "";
          const params: unknown[] = [sourceId, ...chunk];
          if (opts.agentId) {
            ownership = " AND (agent_id = ? OR agent_id IS NULL)";
            params.push(opts.agentId);
          }
          const allRows = this.conn
            .query(
              `SELECT seq, dedup_key, content, name FROM conversation_history WHERE kind != 'migration_conflict' AND session_id = ? AND dedup_key IN (${placeholders})${ownership}`,
            )
            .all(...(params as never[])) as Row[];
          const rows = allRows.filter(
            (row) =>
              this.conflictedSeq(targetId, String(row["dedup_key"])) === null,
          );
          if (rows.length === 0) continue;
          const rowKeys = rows.map((r) => String(r["dedup_key"]));
          const targetPlaceholders = rowKeys.map(() => "?").join(", ");
          const existing = this.conn
            .query(
              `SELECT dedup_key FROM conversation_history WHERE session_id = ? AND dedup_key IN (${targetPlaceholders})`,
            )
            .all(targetId, ...(rowKeys as never[])) as Row[];
          const existingKeys = new Set(
            existing.map((r) => String(r["dedup_key"])),
          );
          const duplicates = rows.filter((r) =>
            existingKeys.has(String(r["dedup_key"])),
          );
          const movable = rows.filter(
            (r) => !existingKeys.has(String(r["dedup_key"])),
          );
          if (this.fts) {
            for (const row of duplicates) this.deleteFtsRow(row);
          }
          if (duplicates.length > 0) {
            const del = this.conn.query(
              "DELETE FROM conversation_history WHERE seq = ?",
            );
            for (const row of duplicates) del.run(row["seq"] as never);
            deduplicated += duplicates.length;
          }
          if (movable.length > 0) {
            const seqs = movable.map((r) => Number(r["seq"]));
            const seqPlaceholders = seqs.map(() => "?").join(", ");
            const cur = this.conn
              .query(
                `UPDATE conversation_history SET session_id = ?, agent_id = COALESCE(agent_id, ?) WHERE seq IN (${seqPlaceholders})`,
              )
              .run(targetId, opts.agentId ?? null, ...(seqs as never[]));
            moved += cur.changes;
          }
        }
      }
    });
    return [moved, deduplicated];
  }

  existingSeqs(seqs: Set<number>): Set<number> {
    if (seqs.size === 0) return new Set();
    const ordered = [...seqs].map((s) => Math.trunc(s)).sort((a, b) => a - b);
    const placeholders = ordered.map(() => "?").join(", ");
    const rows = this.conn
      .query(
        `SELECT seq FROM conversation_history WHERE seq IN (${placeholders})`,
      )
      .all(...(ordered as never[])) as Row[];
    return new Set(rows.map((r) => Number(r["seq"])));
  }

  contentsBySeqs(seqs: Set<number>): Map<number, string | null> {
    const found = new Map<number, string | null>();
    if (seqs.size === 0) return found;
    const ordered = [...seqs].map((s) => Math.trunc(s)).sort((a, b) => a - b);
    for (let start = 0; start < ordered.length; start += 500) {
      const chunk = ordered.slice(start, start + 500);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.conn
        .query(
          `SELECT seq, content FROM conversation_history WHERE seq IN (${placeholders})`,
        )
        .all(...(chunk as never[])) as Row[];
      for (const row of rows) {
        found.set(Number(row["seq"]), (row["content"] as string) ?? null);
      }
    }
    return found;
  }

  private purgeWhere(
    before: string,
    kinds: string[] | null,
  ): [string, unknown[]] {
    let clause = "created_at IS NOT NULL AND created_at < ?";
    const params: unknown[] = [before];
    if (kinds && kinds.length > 0) {
      clause += ` AND kind IN (${kinds.map(() => "?").join(", ")})`;
      params.push(...kinds);
    }
    return [clause, params];
  }

  estimatePurge(args: { before: string; kinds?: string[] | null }): {
    rows: number;
    contentBytes: number;
  } {
    const [where, params] = this.purgeWhere(args.before, args.kinds ?? null);
    const row = this.conn
      .query(
        `SELECT COUNT(*) AS rows, COALESCE(SUM(LENGTH(content)), 0) AS content_bytes FROM conversation_history WHERE ${where}`,
      )
      .get(...(params as never[])) as Row;
    return {
      rows: Number(row["rows"]),
      contentBytes: Number(row["content_bytes"]),
    };
  }

  purge(args: {
    before: string;
    dryRun?: boolean;
    limit?: number;
    kinds?: string[] | null;
  }): number {
    const limit = args.limit ?? -1;
    if (args.dryRun) {
      return this.estimatePurge({
        before: args.before,
        kinds: args.kinds ?? null,
      }).rows;
    }
    const [where, params] = this.purgeWhere(args.before, args.kinds ?? null);
    const match = this.conn
      .query(`SELECT 1 FROM conversation_history WHERE ${where} LIMIT 1`)
      .get(...(params as never[]));
    if (match === null) return 0;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return this.withImmediate(() => {
          const doomed = this.conn
            .query(
              `SELECT seq, content, name FROM conversation_history WHERE ${where} LIMIT ?`,
            )
            .all(...([...params, limit] as never[])) as Row[];
          if (doomed.length === 0) return 0;
          if (this.fts) {
            for (const row of doomed) this.deleteFtsRow(row);
          }
          this.appendPurgeFact(doomed.map((r) => Number(r["seq"])));
          const del = this.conn.query(
            "DELETE FROM conversation_history WHERE seq = ?",
          );
          for (const row of doomed) del.run(row["seq"] as never);
          return doomed.length;
        });
      } catch (err) {
        if (attempt > 0 || !this.fts || !isCorruptionError(err)) throw err;
        this.repairFts();
      }
    }
    return 0;
  }

  vacuum(): void {
    this.conn.exec("VACUUM");
  }

  noteDatabaseError(err: unknown): void {
    if (err instanceof Error && isCorruptionError(err)) {
      if (this.fts && !this.closedFlag) {
        this.ftsCheckPending = true;
        pendingFtsFiles.add(this.recoveryKey());
      }
    }
  }

  noteWriteFailure(err: unknown): void {
    this.noteDatabaseError(err);
    this.writeFailures += 1;
    if (!this.degraded) {
      this.degraded = true;
      console.error(
        `history write-through FAILED; durability degraded (further failures counted silently): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  acquire(): void {
    if (this.closedFlag || this.closeRequested) {
      throw new Error("History store is shutting down");
    }
    this.retryPendingFtsCheck();
    this.borrowers += 1;
  }

  release(): void {
    this.borrowers -= 1;
    if (this.closeRequested && this.borrowers <= 0) {
      this.closeConnection();
    }
  }

  private closeConnection(): void {
    this.conn.close();
    this.closedFlag = true;
  }

  close(): boolean {
    this.closeRequested = true;
    if (this.borrowers > 0) return false;
    this.closeConnection();
    return true;
  }

  async shutdown(): Promise<void> {
    if (this.retentionTimer !== null) {
      clearInterval(this.retentionTimer);
      this.retentionTimer = null;
    }
    while (!this.close()) {
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  toString(): string {
    return `<HistoryStore path=${this.path}>`;
  }
}
