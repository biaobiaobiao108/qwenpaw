// Port of app/chats/event_schema.py and event_store.py. Fresh
// conversation databases keep the Python schema byte-for-byte so a
// database written by either implementation reads in the other.
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { stableStringify } from "../backup/models.ts";

export const EVENT_APPLICATION_ID = 0x51504345;
export const EVENT_SCHEMA_VERSION = 1;

export const EVENT_SCHEMA_SQL = `
CREATE TABLE event_log (
    seq              INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id         TEXT NOT NULL UNIQUE,
    event_type       TEXT NOT NULL,
    payload_version  INTEGER NOT NULL CHECK(payload_version > 0),
    turn_id          TEXT,
    message_id       TEXT,
    block_id         TEXT,
    payload_json     TEXT NOT NULL CHECK(json_valid(payload_json)),
    payload_hash     TEXT NOT NULL,
    idempotency_key  TEXT NOT NULL UNIQUE,
    recorded_at      TEXT NOT NULL
);

CREATE INDEX event_log_turn ON event_log(turn_id, seq);
CREATE INDEX event_log_message ON event_log(message_id, seq);
CREATE INDEX event_log_type ON event_log(event_type, seq);

CREATE TABLE content_objects (
    content_hash  TEXT PRIMARY KEY,
    codec         TEXT NOT NULL,
    payload       BLOB NOT NULL,
    byte_length   INTEGER NOT NULL CHECK(byte_length >= 0)
);

CREATE TABLE projection_watermarks (
    projector_name     TEXT PRIMARY KEY,
    projector_version  INTEGER NOT NULL CHECK(projector_version > 0),
    last_event_seq     INTEGER NOT NULL CHECK(last_event_seq >= 0),
    updated_at         TEXT NOT NULL
);

`;

const REQUIRED_TABLES = [
  "event_log",
  "content_objects",
  "projection_watermarks",
];

export function pythonUtcNow(): string {
  // Python datetime.now(timezone.utc).isoformat(): six-digit
  // microseconds and a +00:00 offset.
  return new Date().toISOString().replace(/(\.\d{3})Z$/, "$1000+00:00");
}

export function advanceProjectionWatermark(
  db: Database,
  eventSeq: number,
  updatedAt?: string | null,
): void {
  const timestamp = updatedAt ?? pythonUtcNow();
  db.query(
    "INSERT INTO projection_watermarks VALUES " +
      "('conversation', 1, ?, ?) " +
      "ON CONFLICT(projector_name) DO UPDATE SET " +
      "projector_version = excluded.projector_version, " +
      "last_event_seq = MAX(last_event_seq, excluded.last_event_seq), " +
      "updated_at = CASE WHEN excluded.last_event_seq >= last_event_seq " +
      "THEN excluded.updated_at ELSE updated_at END",
  ).run(eventSeq, timestamp);
}

function userTables(db: Database): Set<string> {
  const rows = db
    .query(
      "SELECT name FROM sqlite_master WHERE type = 'table' " +
        "AND name NOT LIKE 'sqlite_%'",
    )
    .all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

export function validateEventDatabase(db: Database): void {
  const row = db
    .query(
      "SELECT (SELECT application_id FROM pragma_application_id) AS app_id, " +
        "(SELECT user_version FROM pragma_user_version) AS uv",
    )
    .get() as { app_id: number | bigint; uv: number | bigint } | null;
  const tables = userTables(db);
  const complete =
    row !== null &&
    Number(row.app_id) === EVENT_APPLICATION_ID &&
    Number(row.uv) === EVENT_SCHEMA_VERSION &&
    REQUIRED_TABLES.every((t) => tables.has(t));
  if (!complete) throw new Error("unsupported conversation event database");
  db.query(
    "SELECT seq, event_id, event_type, payload_version, payload_json, " +
      "payload_hash, idempotency_key FROM event_log LIMIT 0",
  ).all();
  db.query(
    "SELECT content_hash, codec, payload, byte_length " +
      "FROM content_objects LIMIT 0",
  ).all();
}

export function initializeEventDatabase(db: Database): void {
  const tables = userTables(db);
  if (tables.size === 0) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(EVENT_SCHEMA_SQL);
      db.exec(`PRAGMA application_id=${EVENT_APPLICATION_ID}`);
      db.exec(`PRAGMA user_version=${EVENT_SCHEMA_VERSION}`);
      db.exec("COMMIT");
    } catch (exc) {
      try {
        db.exec("ROLLBACK");
      } catch {
        void 0;
      }
      throw exc;
    }
  }
  validateEventDatabase(db);
}

export class EventConflictError extends Error {}

export interface EventDraft {
  event_id?: string;
  event_type: string;
  payload: Record<string, unknown>;
  payload_version?: number;
  idempotency_key: string;
  turn_id?: string | null;
  message_id?: string | null;
  block_id?: string | null;
  recorded_at?: string;
}

export interface EventRecord {
  seq: number;
  event_id: string;
  event_type: string;
  payload: Record<string, unknown>;
  payload_version: number;
  idempotency_key: string;
  recorded_at: string;
  turn_id: string | null;
  message_id: string | null;
  block_id: string | null;
}

export class ContentDraft {
  readonly codec: string;
  readonly payload: Uint8Array;
  constructor(codec: string, payload: Uint8Array) {
    this.codec = codec;
    this.payload = payload;
  }
  static fromText(codec: string, payload: string): ContentDraft {
    return new ContentDraft(codec, new TextEncoder().encode(payload));
  }
  get contentHash(): string {
    const hash = createHash("sha256");
    hash.update(new TextEncoder().encode(this.codec));
    hash.update(new Uint8Array([0]));
    hash.update(this.payload);
    return hash.digest("hex");
  }
}

function canonicalJson(value: unknown): string {
  return stableStringify(value);
}

function eventHash(
  draft: Required<Pick<EventDraft, "payload_version">> & EventDraft,
  payloadJson: string,
): string {
  const envelope = {
    block_id: draft.block_id ?? null,
    event_type: draft.event_type,
    message_id: draft.message_id ?? null,
    payload: JSON.parse(payloadJson) as unknown,
    payload_version: draft.payload_version,
    turn_id: draft.turn_id ?? null,
  };
  return createHash("sha256")
    .update(canonicalJson(envelope), "utf8")
    .digest("hex");
}

interface EventRow {
  seq: number | bigint;
  event_id: string;
  event_type: string;
  payload_json: string;
  payload_version: number | bigint;
  idempotency_key: string;
  recorded_at: string;
  turn_id: string | null;
  message_id: string | null;
  block_id: string | null;
}

function recordOf(row: EventRow): EventRecord {
  return {
    seq: Number(row.seq),
    event_id: String(row.event_id),
    event_type: String(row.event_type),
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    payload_version: Number(row.payload_version),
    idempotency_key: String(row.idempotency_key),
    recorded_at: String(row.recorded_at),
    turn_id: row.turn_id ?? null,
    message_id: row.message_id ?? null,
    block_id: row.block_id ?? null,
  };
}

const BUSY_TIMEOUT_MS = 5000;

export class ConversationEventStore {
  readonly path: string;
  private readonly conn: Database;
  private closed = false;

  constructor(path: string) {
    this.path = path;
    mkdirSync(dirname(resolve(path)), { recursive: true });
    this.conn = new Database(path);
    try {
      this.conn.exec("PRAGMA foreign_keys=ON");
      this.conn.exec(`PRAGMA busy_timeout=${BUSY_TIMEOUT_MS}`);
      // On exFAT the first schema write can change the file's inode.
      // Validate existing databases before changing their journal mode.
      const row = this.conn
        .query("SELECT page_count AS c FROM pragma_page_count")
        .get() as { c: number | bigint } | null;
      const empty = row === null || Number(row.c) === 0;
      if (empty) this.conn.exec("PRAGMA journal_mode=WAL");
      initializeEventDatabase(this.conn);
      if (!empty) this.conn.exec("PRAGMA journal_mode=WAL");
    } catch (exc) {
      this.conn.close();
      this.closed = true;
      throw exc;
    }
  }

  close(): void {
    if (this.closed) return;
    this.conn.close();
    this.closed = true;
  }

  private insertObject(draft: ContentDraft): string {
    const contentHash = draft.contentHash;
    this.conn
      .query(
        "INSERT OR IGNORE INTO content_objects(" +
          "content_hash, codec, payload, byte_length) VALUES (?, ?, ?, ?)",
      )
      .run(contentHash, draft.codec, draft.payload, draft.payload.length);
    const row = this.conn
      .query(
        "SELECT codec, payload FROM content_objects WHERE content_hash = ?",
      )
      .get(contentHash) as { codec: string; payload: Uint8Array } | null;
    if (row === null || row.codec !== draft.codec)
      throw new EventConflictError("content hash collision");
    const stored = row.payload;
    if (
      stored.length !== draft.payload.length ||
      stored.some((b, i) => b !== draft.payload[i])
    )
      throw new EventConflictError("content hash collision");
    return contentHash;
  }

  private insertEvent(draft: EventDraft): EventRecord {
    if (!draft.event_type || !draft.idempotency_key)
      throw new Error("event type and idempotency key are required");
    const payloadVersion = draft.payload_version ?? 1;
    if (payloadVersion < 1) throw new Error("payload version must be positive");
    const normalized: Required<Pick<EventDraft, "payload_version">> &
      EventDraft = {
      ...draft,
      payload_version: payloadVersion,
    };
    const payloadJson = canonicalJson(draft.payload);
    const payloadHash = eventHash(normalized, payloadJson);
    const result = this.conn
      .query(
        "INSERT INTO event_log(" +
          "event_id, event_type, payload_version, turn_id, message_id, " +
          "block_id, payload_json, payload_hash, idempotency_key, " +
          "recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT(idempotency_key) DO NOTHING",
      )
      .run(
        draft.event_id ?? crypto.randomUUID(),
        draft.event_type,
        payloadVersion,
        draft.turn_id ?? null,
        draft.message_id ?? null,
        draft.block_id ?? null,
        payloadJson,
        payloadHash,
        draft.idempotency_key,
        draft.recorded_at ?? pythonUtcNow(),
      );
    if (result.changes === 0) {
      const row = this.conn
        .query("SELECT * FROM event_log WHERE idempotency_key = ?")
        .get(draft.idempotency_key) as
        (EventRow & { payload_hash: string }) | null;
      if (row === null || row.payload_hash !== payloadHash)
        throw new EventConflictError("idempotency key payload does not match");
      return recordOf(row);
    }
    const row = this.conn
      .query("SELECT * FROM event_log WHERE seq = ?")
      .get(Number(result.lastInsertRowid)) as EventRow | null;
    if (row === null) throw new Error("appended event cannot be read back");
    return recordOf(row);
  }

  appendBatch(
    events: Iterable<EventDraft>,
    objects: Iterable<ContentDraft> = [],
  ): EventRecord[] {
    const eventList = [...events];
    const objectList = [...objects];
    if (eventList.length === 0 && objectList.length === 0) return [];
    this.conn.exec("BEGIN IMMEDIATE");
    try {
      for (const draft of objectList) this.insertObject(draft);
      const records = eventList.map((d) => this.insertEvent(d));
      this.conn.exec("COMMIT");
      return records;
    } catch (exc) {
      try {
        this.conn.exec("ROLLBACK");
      } catch {
        void 0;
      }
      throw exc;
    }
  }

  append(event: EventDraft): EventRecord {
    return this.appendBatch([event])[0] as EventRecord;
  }

  iterEvents(afterSeq = 0): EventRecord[] {
    if (afterSeq < 0) throw new Error("after_seq must not be negative");
    const db = new Database(resolve(this.path), { readonly: true });
    try {
      const rows = db
        .query("SELECT * FROM event_log WHERE seq > ? ORDER BY seq")
        .all(afterSeq) as EventRow[];
      return rows.map(recordOf);
    } finally {
      db.close();
    }
  }

  readObject(contentHash: string): [string, Uint8Array] | null {
    const db = new Database(resolve(this.path), { readonly: true });
    try {
      const row = db
        .query(
          "SELECT codec, payload FROM content_objects " +
            "WHERE content_hash = ?",
        )
        .get(contentHash) as { codec: string; payload: Uint8Array } | null;
      if (row === null) return null;
      return [String(row.codec), row.payload];
    } finally {
      db.close();
    }
  }
}
