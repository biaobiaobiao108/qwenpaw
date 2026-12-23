// Port of the write side of app/chats/transcript.py plus
// steer_store.py: session/turn/message writes, steer receipts and
// runtime-state commits. Read paths live in store.ts.
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { stableStringify } from "../backup/models.ts";
import { sessionStorageIdentity } from "./models.ts";
import {
  commitTurnRevision,
  hasTurnRevision,
  readRevisionState,
  recordRevision,
  revisionRetired,
  type RevisionKind,
} from "./context-revisions.ts";
import {
  advanceProjectionWatermark,
  ConversationEventStore,
  pythonUtcNow,
} from "./event-store.ts";
import { initializeTranscriptDb, validateTranscriptDb } from "./store.ts";
import {
  enumValue,
  messageEnvelope,
  writeMessageBlocks,
  writeMessageEnvelope,
  type MessageDump,
} from "./transcript-blocks.ts";
import { rebuildProjections as rebuildProjectionsImpl } from "./projection-rebuild.ts";
import { initializeHistorySchema } from "./history-schema.ts";

export interface RuntimeSnapshot {
  state: Record<string, unknown>;
  context_generation: number;
  current_usage: Record<string, unknown> | null;
}

export type TurnStatus = "running" | "completed" | "failed" | "cancelled";
export const TURN_USAGE_META_KEY = "qwenpaw_turn_usage";
export const CLIENT_MESSAGE_ID_KEY = "qwenpaw_client_message_id";

type JsonObj = Record<string, unknown>;
type SessionRow = {
  session_id: string;
  storage_id: string;
  user_id: string;
  channel: string;
  next_turn_seq: number | bigint;
};

function canonicalJson(value: unknown): string {
  return stableStringify(value);
}

function contentHashOf(codec: string, payload: Uint8Array): string {
  const hash = createHash("sha256");
  hash.update(new TextEncoder().encode(codec));
  hash.update(new Uint8Array([0]));
  hash.update(payload);
  return hash.digest("hex");
}

function messageMetadata(message: MessageDump): JsonObj {
  const meta = message["metadata"];
  return typeof meta === "object" && meta !== null && !Array.isArray(meta)
    ? (meta as JsonObj)
    : {};
}

export interface SteerReceipt {
  session_id: string;
  turn_id: string;
  client_message_id: string;
  user_message_id: string;
  content: unknown;
  append_seq: number;
  revision: number;
  status: string;
  applied_step_index?: number;
  ordinal?: number;
  reason?: string;
}

export class TranscriptStore {
  readonly path: string;
  readonly storageId: string;
  private conn: Database;
  private closed = false;
  private txDepth = 0;

  constructor(
    dbPath: string,
    opts: { storage_id?: string | null; create?: boolean } = {},
  ) {
    this.path = dbPath;
    const stem = basename(dbPath, extname(dbPath));
    this.storageId = opts.storage_id ?? stem;
    mkdirSync(dirname(resolve(dbPath)), { recursive: true });
    this.conn = initializeTranscriptDb(dbPath);
    this.conn.exec("PRAGMA foreign_keys=ON");
    this.conn.exec("PRAGMA busy_timeout=5000");
    if (opts.storage_id === undefined || opts.storage_id === null) {
      const row = this.conn
        .query("SELECT storage_id FROM transcript_sessions LIMIT 1")
        .get() as { storage_id: string } | null;
      if (row !== null)
        (this as { storageId: string }).storageId = String(row.storage_id);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.conn.close();
  }

  private transaction<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      this.txDepth++;
      try {
        return fn();
      } finally {
        this.txDepth--;
      }
    }
    this.conn.exec("BEGIN IMMEDIATE");
    this.txDepth = 1;
    try {
      const result = fn();
      this.conn.exec("COMMIT");
      this.txDepth = 0;
      return result;
    } catch (exc) {
      this.txDepth = 0;
      try {
        this.conn.exec("ROLLBACK");
      } catch {
        void 0;
      }
      throw exc;
    }
  }

  private sessionRow(sessionId: string): SessionRow | null {
    return (
      (this.conn
        .query("SELECT * FROM transcript_sessions WHERE session_id = ?")
        .get(sessionId) as SessionRow | null) ?? null
    );
  }

  private assertIdentity(
    row: SessionRow,
    userId: string,
    channel: string,
    storageId?: string | null,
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
      (storageId !== undefined &&
        storageId !== null &&
        row.storage_id !== storageId)
    ) {
      throw new Error("transcript session identity mismatch");
    }
  }

  private writeFactObject(codec: string, value: unknown): string {
    const payload = new TextEncoder().encode(canonicalJson(value));
    const hash = contentHashOf(codec, payload);
    this.conn
      .query(
        "INSERT OR IGNORE INTO content_objects(" +
          "content_hash, codec, payload, byte_length) VALUES (?, ?, ?, ?)",
      )
      .run(hash, codec, payload, payload.length);
    return hash;
  }

  private appendFact(args: {
    event_type: string;
    payload: JsonObj;
    idempotency_key: string;
    recorded_at: string;
    turn_id?: string | null;
    message_id?: string | null;
    block_id?: string | null;
  }): number {
    const payloadJson = canonicalJson(args.payload);
    const envelope = {
      block_id: args.block_id ?? null,
      event_type: args.event_type,
      message_id: args.message_id ?? null,
      payload: args.payload,
      payload_version: 1,
      turn_id: args.turn_id ?? null,
    };
    const payloadHash = createHash("sha256")
      .update(canonicalJson(envelope), "utf8")
      .digest("hex");
    const result = this.conn
      .query(
        "INSERT INTO event_log(" +
          "event_id, event_type, payload_version, turn_id, message_id, " +
          "block_id, payload_json, payload_hash, idempotency_key, " +
          "recorded_at) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT(idempotency_key) DO NOTHING",
      )
      .run(
        crypto.randomUUID().replace(/-/g, ""),
        args.event_type,
        args.turn_id ?? null,
        args.message_id ?? null,
        args.block_id ?? null,
        payloadJson,
        payloadHash,
        args.idempotency_key,
        args.recorded_at,
      );
    let eventSeq: number;
    if (result.changes === 1) {
      eventSeq = Number(result.lastInsertRowid);
    } else {
      const row = this.conn
        .query(
          "SELECT seq, payload_hash FROM event_log WHERE idempotency_key = ?",
        )
        .get(args.idempotency_key) as {
        seq: number | bigint;
        payload_hash: string;
      } | null;
      if (row === null || row.payload_hash !== payloadHash)
        throw new Error("event idempotency conflict");
      eventSeq = Number(row.seq);
    }
    advanceProjectionWatermark(this.conn, eventSeq, args.recorded_at);
    return eventSeq;
  }

  private appendSessionFact(args: {
    session_id: string;
    user_id: string;
    channel: string;
    recorded_at: string;
  }): void {
    let userId = args.user_id;
    const session = this.sessionRow(args.session_id);
    if (session !== null) {
      this.assertIdentity(session, args.user_id, args.channel);
      userId = session.user_id;
    }
    this.appendFact({
      event_type: "session.created",
      payload: {
        channel: args.channel,
        session_id: args.session_id,
        storage_id: this.storageId,
        user_id: userId,
      },
      idempotency_key: "session:created",
      recorded_at: args.recorded_at,
    });
  }

  private static clientMessageId(message: MessageDump): string | null {
    const metadata = messageMetadata(message);
    let value = metadata[CLIENT_MESSAGE_ID_KEY];
    const nested = metadata["metadata"];
    if (!value && typeof nested === "object" && nested !== null) {
      value = (nested as JsonObj)[CLIENT_MESSAGE_ID_KEY];
    }
    return value ? String(value) : null;
  }

  hasSession(args: {
    session_id: string;
    user_id: string;
    channel: string;
  }): boolean {
    const session = this.sessionRow(args.session_id);
    if (session === null) return false;
    this.assertIdentity(session, args.user_id, args.channel, this.storageId);
    return true;
  }

  ensureSessionIdentity(args: {
    session_id: string;
    user_id: string;
    channel: string;
  }): void {
    this.transaction(() => {
      this.conn
        .query(
          "INSERT INTO transcript_sessions " +
            "(session_id, storage_id, user_id, channel) " +
            "VALUES (?, ?, ?, ?) ON CONFLICT(session_id) DO NOTHING",
        )
        .run(args.session_id, this.storageId, args.user_id, args.channel);
      const session = this.sessionRow(args.session_id);
      if (session === null)
        throw new Error("failed to create transcript session");
      this.assertIdentity(session, args.user_id, args.channel, this.storageId);
      this.appendSessionFact({
        session_id: args.session_id,
        user_id: args.user_id,
        channel: args.channel,
        recorded_at: pythonUtcNow(),
      });
    });
  }

  isEmptySession(args: {
    session_id: string;
    user_id: string;
    channel: string;
  }): boolean {
    const session = this.sessionRow(args.session_id);
    if (session === null) return false;
    this.assertIdentity(session, args.user_id, args.channel, this.storageId);
    const row = this.conn
      .query(
        "SELECT EXISTS(SELECT 1 FROM transcript_turns WHERE session_id = ?) AS a, " +
          "EXISTS(SELECT 1 FROM session_runtime WHERE session_id = ?) AS b, " +
          "EXISTS(SELECT 1 FROM context_revisions WHERE session_id = ?) AS c, " +
          "EXISTS(SELECT 1 FROM event_log WHERE event_type <> 'session.created') AS d",
      )
      .get(args.session_id, args.session_id, args.session_id) as {
      a: number;
      b: number;
      c: number;
      d: number;
    };
    return !(row.a || row.b || row.c || row.d);
  }

  isPristine(): boolean {
    const row = this.conn
      .query(
        "SELECT EXISTS(SELECT 1 FROM transcript_sessions) AS s, " +
          "EXISTS(SELECT 1 FROM event_log) AS e, " +
          "EXISTS(SELECT 1 FROM content_objects) AS o, " +
          "EXISTS(SELECT 1 FROM projection_watermarks) AS w, " +
          "EXISTS(SELECT 1 FROM context_nodes) AS n, " +
          "EXISTS(SELECT 1 FROM sqlite_sequence) AS q",
      )
      .get() as Record<string, number>;
    if (Object.values(row).some((v) => v)) return false;
    const scroll = this.conn
      .query(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND " +
          "(name = 'history_migrations' OR name LIKE 'conversation_history%') LIMIT 1",
      )
      .get();
    if (scroll !== null) return false;
    return this.conn.query("PRAGMA foreign_key_check").get() === null;
  }

  recordProviderFact(args: {
    session_id: string;
    kind: string;
    data: JsonObj;
    turn_id?: string | null;
  }): void {
    if (args.kind !== "session_bound" && args.kind !== "turn_boundary")
      throw new Error("invalid provider fact kind");
    void args.session_id;
    this.transaction(() => {
      this.appendFact({
        event_type: `provider.${args.kind}`,
        payload: args.data,
        idempotency_key:
          args.kind === "turn_boundary"
            ? `provider:boundary:${args.turn_id ?? ""}`
            : crypto.randomUUID().replace(/-/g, ""),
        recorded_at: pythonUtcNow(),
        turn_id: args.turn_id ?? null,
      });
    });
  }

  recordedTurnStatus(sessionId: string, turnId: string): string | null {
    const row = this.conn
      .query(
        "SELECT status FROM transcript_turns WHERE session_id=? AND turn_id=?",
      )
      .get(sessionId, turnId) as { status: string } | null;
    return row?.status ?? null;
  }

  turnUserContentHash(sessionId: string, turnId: string): string | null {
    const row = this.conn
      .query(
        "SELECT message_id FROM transcript_messages " +
          "WHERE session_id = ? AND turn_id = ? AND role = 'user' " +
          "ORDER BY ordinal LIMIT 1",
      )
      .get(sessionId, turnId) as { message_id: string } | null;
    if (row === null) return null;
    const blocks = this.conn
      .query(
        "SELECT payload_json FROM transcript_blocks " +
          "WHERE session_id = ? AND message_id = ? ORDER BY ordinal",
      )
      .all(sessionId, row.message_id) as Array<{ payload_json: string }>;
    if (blocks.length === 0) return null;
    let content: unknown[];
    try {
      content = blocks.map((b) => JSON.parse(b.payload_json) as unknown);
    } catch {
      return null;
    }
    return createHash("sha256")
      .update(canonicalJson(content) ?? "null")
      .digest("hex");
  }

  startTurn(args: {
    session_id: string;
    user_id: string;
    channel: string;
    turn_id: string;
    replaces_turn_id?: string | null;
    created_at?: string | null;
  }): void {
    const timestamp = args.created_at ?? pythonUtcNow();
    const replaces = args.replaces_turn_id ?? null;
    this.transaction(() => {
      this.conn
        .query(
          "INSERT INTO transcript_sessions(" +
            "session_id, storage_id, user_id, channel) VALUES (?, ?, ?, ?) " +
            "ON CONFLICT(session_id) DO NOTHING",
        )
        .run(args.session_id, this.storageId, args.user_id, args.channel);
      const session = this.sessionRow(args.session_id);
      if (session === null)
        throw new Error("failed to create transcript session");
      this.assertIdentity(session, args.user_id, args.channel, this.storageId);
      this.appendSessionFact({
        session_id: args.session_id,
        user_id: args.user_id,
        channel: args.channel,
        recorded_at: timestamp,
      });
      const existing = this.conn
        .query(
          "SELECT turn_seq, replaces_turn_id, created_at FROM transcript_turns " +
            "WHERE session_id = ? AND turn_id = ?",
        )
        .get(args.session_id, args.turn_id) as {
        turn_seq: number | bigint;
        replaces_turn_id: string | null;
        created_at: string;
      } | null;
      if (existing !== null) {
        if (existing.replaces_turn_id !== replaces)
          throw new Error("transcript replacement target mismatch");
        const original = String(existing.created_at);
        this.appendFact({
          event_type: "turn.started",
          payload: {
            created_at: original,
            replaces_turn_id: replaces,
            turn_seq: Number(existing.turn_seq),
          },
          idempotency_key: `turn:${args.turn_id}:started`,
          recorded_at: original,
          turn_id: args.turn_id,
        });
        return;
      }
      if (replaces !== null) {
        const replacement = this.conn
          .query(
            "SELECT 1 FROM transcript_turns WHERE session_id = ? AND turn_id = ?",
          )
          .get(args.session_id, replaces);
        if (replacement === null)
          throw new Error("replacement transcript turn not found");
      }
      const turnSeq = Number(session.next_turn_seq);
      this.conn
        .query(
          "INSERT INTO transcript_turns(" +
            "session_id, turn_seq, turn_id, status, replaces_turn_id, created_at) " +
            "VALUES (?, ?, ?, 'running', ?, ?)",
        )
        .run(args.session_id, turnSeq, args.turn_id, replaces, timestamp);
      this.appendFact({
        event_type: "turn.started",
        payload: {
          created_at: timestamp,
          replaces_turn_id: replaces,
          turn_seq: turnSeq,
        },
        idempotency_key: `turn:${args.turn_id}:started`,
        recorded_at: timestamp,
        turn_id: args.turn_id,
      });
      this.conn
        .query(
          "UPDATE transcript_sessions SET next_turn_seq = ? WHERE session_id = ?",
        )
        .run(turnSeq + 1, args.session_id);
    });
  }

  upsertMessage(args: {
    session_id: string;
    turn_id: string;
    message: MessageDump;
    ordinal: number;
    created_at?: string | null;
    finished_at?: string | null;
    force_event?: boolean;
  }): void {
    const { session_id, turn_id, message, ordinal } = args;
    const payload = messageEnvelope(message);
    const role = enumValue(message["role"]);
    const clientMessageId = TranscriptStore.clientMessageId(message);
    let timestamp = args.created_at ?? pythonUtcNow();
    const finishedAt = args.finished_at ?? null;
    const blocks = (message["content"] as unknown[] | undefined) ?? [];
    this.transaction(() => {
      const turn = this.conn
        .query(
          "SELECT 1 FROM transcript_turns WHERE session_id = ? AND turn_id = ?",
        )
        .get(session_id, turn_id);
      if (turn === null) throw new Error("transcript turn does not exist");
      const existing = this.conn
        .query(
          "SELECT turn_id, ordinal, role, envelope_json, client_message_id, " +
            "created_at, finished_at FROM transcript_messages " +
            "WHERE session_id = ? AND message_id = ?",
        )
        .get(session_id, message.id) as {
        turn_id: string;
        created_at: string;
      } | null;
      if (existing !== null && existing.turn_id !== turn_id)
        throw new Error("transcript message belongs to another turn");
      if (existing !== null) timestamp = String(existing.created_at);
      writeMessageEnvelope(this.conn, {
        session_id,
        turn_id,
        message_id: message.id,
        ordinal,
        role,
        envelope_json: payload,
        client_message_id: clientMessageId,
        created_at: timestamp,
        finished_at: finishedAt,
      });
      writeMessageBlocks(this.conn, {
        session_id,
        message_id: message.id,
        content: blocks,
      });
      const envelopeRef = this.writeFactObject(
        "message-envelope-v1",
        JSON.parse(payload) as unknown,
      );
      const blockRefs = blocks.map((b) =>
        this.writeFactObject("message-block-v1", b),
      );
      const snapshotHash = createHash("sha256")
        .update(
          canonicalJson({
            blocks: blockRefs,
            envelope: envelopeRef,
            finished_at: finishedAt,
            ordinal,
          }),
          "utf8",
        )
        .digest("hex");
      const keyPrefix = `message:${message.id}:${snapshotHash}`;
      const latest = this.conn
        .query(
          "SELECT idempotency_key FROM event_log " +
            "WHERE message_id = ? AND event_type = 'message.committed' " +
            "ORDER BY seq DESC LIMIT 1",
        )
        .get(message.id) as { idempotency_key: string } | null;
      if (
        !args.force_event &&
        latest !== null &&
        (latest.idempotency_key === keyPrefix ||
          latest.idempotency_key.startsWith(`${keyPrefix}:`))
      ) {
        return;
      }
      this.appendFact({
        event_type: "message.committed",
        payload: {
          block_refs: blockRefs,
          client_message_id: clientMessageId,
          created_at: timestamp,
          envelope_ref: envelopeRef,
          finished_at: finishedAt,
          ordinal,
          role,
        },
        idempotency_key: `${keyPrefix}:${crypto.randomUUID().replace(/-/g, "")}`,
        recorded_at: timestamp,
        turn_id,
        message_id: message.id,
      });
    });
  }

  importLegacyMessages(args: {
    session_id: string;
    user_id: string;
    channel: string;
    messages: MessageDump[];
  }): boolean {
    if (args.messages.length === 0) return false;
    const turns: MessageDump[][] = [];
    for (const message of args.messages) {
      if (turns.length === 0 || enumValue(message["role"]) === "user")
        turns.push([]);
      (turns[turns.length - 1] as MessageDump[]).push(message);
    }
    const now = pythonUtcNow();
    let imported = true;
    this.transaction(() => {
      const session = this.sessionRow(args.session_id);
      if (session !== null) {
        this.assertIdentity(
          session,
          args.user_id,
          args.channel,
          this.storageId,
        );
        const existingTurn = this.conn
          .query("SELECT 1 FROM transcript_turns WHERE session_id = ? LIMIT 1")
          .get(args.session_id);
        if (existingTurn !== null) {
          imported = false;
          return;
        }
        this.conn
          .query(
            "UPDATE transcript_sessions SET next_turn_seq = ? WHERE session_id = ?",
          )
          .run(turns.length + 1, args.session_id);
      } else {
        this.conn
          .query(
            "INSERT INTO transcript_sessions(" +
              "session_id, storage_id, user_id, channel, next_turn_seq) " +
              "VALUES (?, ?, ?, ?, ?)",
          )
          .run(
            args.session_id,
            this.storageId,
            args.user_id,
            args.channel,
            turns.length + 1,
          );
      }
      this.appendSessionFact({
        session_id: args.session_id,
        user_id: args.user_id,
        channel: args.channel,
        recorded_at: now,
      });
      turns.forEach((turnMessages, idx) => {
        const turnSeq = idx + 1;
        const firstMeta = messageMetadata(turnMessages[0] as MessageDump);
        const lastMeta = messageMetadata(
          turnMessages[turnMessages.length - 1] as MessageDump,
        );
        const createdAt = String(firstMeta["timestamp"] ?? now);
        const finishedAt = String(
          lastMeta["finished_at"] ?? lastMeta["timestamp"] ?? createdAt,
        );
        const turnId = `legacy:${turnSeq}`;
        this.conn
          .query(
            "INSERT INTO transcript_turns(" +
              "session_id, turn_seq, turn_id, status, created_at, finished_at) " +
              "VALUES (?, ?, ?, 'completed', ?, ?)",
          )
          .run(args.session_id, turnSeq, turnId, createdAt, finishedAt);
        this.appendFact({
          event_type: "turn.started",
          payload: {
            created_at: createdAt,
            replaces_turn_id: null,
            turn_seq: turnSeq,
          },
          idempotency_key: `turn:${turnId}:started`,
          recorded_at: createdAt,
          turn_id: turnId,
        });
        turnMessages.forEach((message, ordinal) => {
          const metadata = messageMetadata(message);
          const blocks = (message["content"] as unknown[] | undefined) ?? [];
          this.conn
            .query(
              "INSERT INTO transcript_messages(" +
                "session_id, turn_id, message_id, ordinal, role, envelope_json, " +
                "created_at, client_message_id, finished_at) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .run(
              args.session_id,
              turnId,
              message.id,
              ordinal,
              enumValue(message["role"]),
              messageEnvelope(message),
              String(metadata["timestamp"] ?? createdAt),
              TranscriptStore.clientMessageId(message),
              (metadata["finished_at"] as string | undefined) ?? null,
            );
          writeMessageBlocks(this.conn, {
            session_id: args.session_id,
            message_id: message.id,
            content: blocks,
          });
          const envelopeRef = this.writeFactObject(
            "message-envelope-v1",
            JSON.parse(messageEnvelope(message)) as unknown,
          );
          const blockRefs = blocks.map((b) =>
            this.writeFactObject("message-block-v1", b),
          );
          const snapshotHash = createHash("sha256")
            .update(
              canonicalJson({
                blocks: blockRefs,
                envelope: envelopeRef,
                finished_at: metadata["finished_at"] ?? null,
                ordinal,
              }),
              "utf8",
            )
            .digest("hex");
          this.appendFact({
            event_type: "message.committed",
            payload: {
              block_refs: blockRefs,
              client_message_id: TranscriptStore.clientMessageId(message),
              created_at: String(metadata["timestamp"] ?? createdAt),
              envelope_ref: envelopeRef,
              finished_at: metadata["finished_at"] ?? null,
              ordinal,
              role: enumValue(message["role"]),
            },
            idempotency_key: `message:${message.id}:${snapshotHash}`,
            recorded_at: createdAt,
            turn_id: turnId,
            message_id: message.id,
          });
        });
        this.appendFact({
          event_type: "turn.completed",
          payload: {
            error: null,
            finished_at: finishedAt,
            status: "completed",
          },
          idempotency_key: `turn:${turnId}:terminal`,
          recorded_at: finishedAt,
          turn_id: turnId,
        });
      });
      this.appendFact({
        event_type: "migration.json_imported",
        payload: { message_count: args.messages.length },
        idempotency_key: "migration:json",
        recorded_at: now,
      });
    });
    return imported;
  }

  finishTurn(args: {
    session_id: string;
    turn_id: string;
    status: TurnStatus;
    error?: JsonObj | null;
    finished_at?: string | null;
  }): void {
    if (args.status === "running")
      throw new Error("finish_turn requires a terminal status");
    const error = args.error ?? null;
    const errorJson = error !== null ? canonicalJson(error) : null;
    this.transaction(() => {
      const existing = this.conn
        .query(
          "SELECT status, error_json, finished_at, replaces_turn_id " +
            "FROM transcript_turns WHERE session_id = ? AND turn_id = ?",
        )
        .get(args.session_id, args.turn_id) as {
        status: string;
        error_json: string | null;
        finished_at: string | null;
        replaces_turn_id: string | null;
      } | null;
      if (existing === null) throw new Error("transcript turn does not exist");
      if (
        (args.finished_at ?? null) === null &&
        existing.status === args.status &&
        existing.error_json === errorJson &&
        existing.finished_at !== null
      ) {
        return;
      }
      const timestamp = args.finished_at ?? pythonUtcNow();
      if (
        existing.status === args.status &&
        existing.error_json === errorJson &&
        existing.finished_at === timestamp
      ) {
        return;
      }
      this.conn
        .query(
          "UPDATE transcript_turns SET status = ?, error_json = ?, " +
            "finished_at = ? WHERE session_id = ? AND turn_id = ?",
        )
        .run(args.status, errorJson, timestamp, args.session_id, args.turn_id);
      this.appendFact({
        event_type: `turn.${args.status}`,
        payload: { error, finished_at: timestamp, status: args.status },
        idempotency_key: `turn:${args.turn_id}:terminal`,
        recorded_at: timestamp,
        turn_id: args.turn_id,
      });
      commitTurnRevision(this.conn, {
        session_id: args.session_id,
        turn_id: args.turn_id,
      });
      if (args.status === "completed" && existing.replaces_turn_id !== null) {
        this.conn
          .query(
            "UPDATE transcript_messages SET superseded_at = ? " +
              "WHERE session_id = ? AND turn_id = ? AND superseded_at IS NULL",
          )
          .run(timestamp, args.session_id, existing.replaces_turn_id);
      }
    });
  }

  attachTurnUsage(args: {
    session_id: string;
    turn_id: string;
    usage: unknown;
    context_usage: unknown;
  }): boolean {
    const snapshot = {
      usage: args.usage ?? null,
      context_usage: args.context_usage ?? null,
    };
    let attached = false;
    this.transaction(() => {
      const row = this.conn
        .query(
          "SELECT message_id, envelope_json FROM transcript_messages " +
            "WHERE session_id = ? AND turn_id = ? AND role = 'assistant' " +
            "ORDER BY ordinal DESC LIMIT 1",
        )
        .get(args.session_id, args.turn_id) as {
        message_id: string;
        envelope_json: string;
      } | null;
      if (row === null) return;
      const envelope = JSON.parse(row.envelope_json) as JsonObj;
      const metadata = messageMetadata(envelope as MessageDump);
      if (
        canonicalJson(metadata[TURN_USAGE_META_KEY]) === canonicalJson(snapshot)
      ) {
        attached = true;
        return;
      }
      const updated: JsonObj = {
        ...envelope,
        metadata: { ...metadata, [TURN_USAGE_META_KEY]: snapshot },
      };
      const { content: _c, ...rest } = updated;
      this.conn
        .query(
          "UPDATE transcript_messages SET envelope_json = ? " +
            "WHERE session_id = ? AND message_id = ?",
        )
        .run(canonicalJson(rest), args.session_id, row.message_id);
      const usageJson = canonicalJson(snapshot);
      const usageRef = this.writeFactObject("turn-usage-v1", snapshot);
      const timestamp = pythonUtcNow();
      const eventSeq = this.appendFact({
        event_type: "turn.usage_attached",
        payload: { usage_ref: usageRef },
        idempotency_key: `turn:${args.turn_id}:usage:${usageRef}`,
        recorded_at: timestamp,
        turn_id: args.turn_id,
        message_id: String(row.message_id),
      });
      this.conn
        .query(
          "INSERT INTO projection_turn_usage VALUES (?, ?, ?, ?) " +
            "ON CONFLICT(session_id, turn_id) DO UPDATE SET " +
            "usage_json=excluded.usage_json, event_seq=excluded.event_seq",
        )
        .run(args.session_id, args.turn_id, usageJson, eventSeq);
      attached = true;
    });
    return attached;
  }

  writeRuntimeState(args: {
    session_id: string;
    user_id: string;
    channel: string;
    state: JsonObj;
    current_usage?: JsonObj | null;
    reset_context?: boolean;
    reset_provider?: string | null;
    only_if_missing?: boolean;
    turn_id?: string | null;
    migration_anchor?: boolean;
    migration_approximate?: boolean;
    context_generation?: number | null;
    exact_current_usage?: boolean;
    legacy_import?: boolean;
  }): [number, boolean] {
    const stateJson = canonicalJson(args.state);
    const timestamp = pythonUtcNow();
    let result: [number, boolean] = [0, false];
    this.transaction(() => {
      this.conn
        .query(
          "INSERT INTO transcript_sessions(" +
            "session_id, storage_id, user_id, channel) VALUES (?, ?, ?, ?) " +
            "ON CONFLICT(session_id) DO NOTHING",
        )
        .run(args.session_id, this.storageId, args.user_id, args.channel);
      const session = this.sessionRow(args.session_id);
      if (session === null)
        throw new Error("failed to create transcript session");
      this.assertIdentity(session, args.user_id, args.channel, this.storageId);
      this.appendSessionFact({
        session_id: args.session_id,
        user_id: args.user_id,
        channel: args.channel,
        recorded_at: timestamp,
      });
      const existing = this.conn
        .query(
          "SELECT context_generation, current_usage_json, state_json " +
            "FROM session_runtime WHERE session_id = ?",
        )
        .get(args.session_id) as {
        context_generation: number | bigint;
        current_usage_json: string | null;
        state_json: string;
      } | null;
      if (existing !== null && args.legacy_import) {
        const revision = this.conn
          .query(
            "SELECT r.kind FROM current_context_revision c " +
              "JOIN context_revisions r ON r.session_id = c.session_id " +
              "AND r.revision_id = c.revision_id WHERE c.session_id = ?",
          )
          .get(args.session_id) as { kind: string } | null;
        if (revision === null || revision.kind !== "migration_approximate") {
          result = [Number(existing.context_generation), false];
          return;
        }
      }
      if (existing !== null && args.only_if_missing) {
        if (args.migration_anchor)
          this.ensureMigrationAnchorForWriteRuntime({
            session_id: args.session_id,
            state: JSON.parse(existing.state_json) as JsonObj,
            generation: Number(existing.context_generation),
            usage_json: existing.current_usage_json,
            created_at: timestamp,
          });
        result = [Number(existing.context_generation), false];
        return;
      }
      let generation = existing ? Number(existing.context_generation) : 0;
      if (
        args.context_generation !== undefined &&
        args.context_generation !== null
      )
        generation = args.context_generation;
      let usageJson: string | null = existing
        ? existing.current_usage_json
        : null;
      if (
        (args.current_usage !== undefined && args.current_usage !== null) ||
        args.exact_current_usage
      ) {
        usageJson =
          args.current_usage !== undefined && args.current_usage !== null
            ? canonicalJson(args.current_usage)
            : null;
      }
      if (args.reset_context) {
        generation += 1;
        const previous = usageJson ? (JSON.parse(usageJson) as JsonObj) : {};
        const previousContext =
          (previous["context_usage"] as JsonObj | undefined) ?? {};
        usageJson = canonicalJson({
          usage: null,
          context_usage: {
            estimated_tokens: 0,
            max_input_length:
              Number(previousContext["max_input_length"] ?? 0) || 0,
            context_usage_ratio: 0,
          },
        });
      }
      this.conn
        .query(
          "INSERT INTO session_runtime(" +
            "session_id, context_generation, state_json, " +
            "current_usage_json, updated_at) VALUES (?, ?, ?, ?, ?) " +
            "ON CONFLICT(session_id) DO UPDATE SET " +
            "context_generation = excluded.context_generation, " +
            "state_json = excluded.state_json, " +
            "current_usage_json = excluded.current_usage_json, " +
            "updated_at = excluded.updated_at",
        )
        .run(args.session_id, generation, stateJson, usageJson, timestamp);
      let turnId = args.turn_id ?? null;
      if (args.migration_anchor && turnId === null) {
        const latest = this.conn
          .query(
            "SELECT turn_id FROM transcript_turns " +
              "WHERE session_id = ? AND status != 'running' " +
              "ORDER BY turn_seq DESC LIMIT 1",
          )
          .get(args.session_id) as { turn_id: string } | null;
        turnId = latest ? String(latest.turn_id) : null;
      }
      const kind: RevisionKind = args.migration_approximate
        ? "migration_approximate"
        : args.migration_anchor
          ? "migration_anchor"
          : args.reset_context
            ? "clear"
            : turnId !== null
              ? "turn_commit"
              : "snapshot";
      const revisionId = recordRevision(this.conn, {
        session_id: args.session_id,
        turn_id: turnId,
        state: args.state,
        previous_state: existing
          ? (JSON.parse(existing.state_json) as JsonObj)
          : {},
        generation,
        usage_json: usageJson,
        created_at: timestamp,
        kind,
      });
      let reason = turnId !== null ? "turn_commit" : "snapshot";
      if (args.reset_context) reason = "clear";
      else if (args.migration_approximate) reason = "migration_approximate";
      else if (args.migration_anchor) reason = "migration";
      this.appendFact({
        event_type: "runtime.committed",
        payload: { generation, reason, revision_id: revisionId },
        idempotency_key: `runtime:${revisionId}`,
        recorded_at: timestamp,
        turn_id: turnId,
      });
      if (args.reset_provider !== undefined && args.reset_provider !== null) {
        this.appendFact({
          event_type: "provider.session_bound",
          payload: { provider: args.reset_provider, external_session_id: null },
          idempotency_key: crypto.randomUUID().replace(/-/g, ""),
          recorded_at: timestamp,
          turn_id: turnId,
        });
      }
      result = [generation, true];
    });
    return result;
  }

  private ensureMigrationAnchorForWriteRuntime(args: {
    session_id: string;
    state: JsonObj;
    generation: number;
    usage_json: string | null;
    created_at: string;
  }): void {
    const latest = this.conn
      .query(
        "SELECT turn_id FROM transcript_turns " +
          "WHERE session_id = ? AND status != 'running' " +
          "ORDER BY turn_seq DESC LIMIT 1",
      )
      .get(args.session_id) as { turn_id: string } | null;
    if (latest === null) return;
    const bound = this.conn
      .query(
        "SELECT 1 FROM turn_context_revision " +
          "WHERE session_id = ? AND turn_id = ?",
      )
      .get(args.session_id, latest.turn_id);
    if (bound !== null) return;
    recordRevision(this.conn, {
      session_id: args.session_id,
      turn_id: String(latest.turn_id),
      state: args.state,
      generation: args.generation,
      usage_json: args.usage_json,
      created_at: args.created_at,
      kind: "migration_anchor",
    });
  }

  setCurrentUsage(args: {
    session_id: string;
    usage: unknown;
    context_usage: unknown;
  }): void {
    const payload = canonicalJson({
      usage: args.usage ?? null,
      context_usage: args.context_usage ?? null,
    });
    this.transaction(() => {
      const row = this.conn
        .query(
          "SELECT state_json, context_generation FROM session_runtime " +
            "WHERE session_id = ?",
        )
        .get(args.session_id) as {
        state_json: string;
        context_generation: number | bigint;
      } | null;
      if (row === null) throw new Error(args.session_id);
      const timestamp = pythonUtcNow();
      const cursor = this.conn
        .query(
          "UPDATE session_runtime SET current_usage_json = ?, " +
            "updated_at = ? WHERE session_id = ?",
        )
        .run(payload, timestamp, args.session_id);
      if (cursor.changes !== 1) throw new Error(args.session_id);
      const revisionId = recordRevision(this.conn, {
        session_id: args.session_id,
        turn_id: null,
        state: JSON.parse(row.state_json) as JsonObj,
        generation: Number(row.context_generation),
        usage_json: payload,
        created_at: timestamp,
        kind: "usage_update",
      });
      this.appendFact({
        event_type: "runtime.committed",
        payload: {
          generation: Number(row.context_generation),
          reason: "usage_update",
          revision_id: revisionId,
        },
        idempotency_key: `runtime:${revisionId}`,
        recorded_at: timestamp,
      });
    });
  }

  commitTurn(args: {
    session_id: string;
    turn_id: string;
    status: TurnStatus;
    messages: Array<[MessageDump, number]>;
    runtime?:
      | (Omit<
          Parameters<TranscriptStore["writeRuntimeState"]>[0],
          "session_id" | "user_id" | "channel" | "turn_id"
        > & { turn_id?: string | null })
      | null;
    usage?: { usage?: unknown; context_usage?: unknown } | null;
    error?: JsonObj | null;
    finished_at?: string | null;
  }): void {
    this.transaction(() => {
      const session = this.sessionRow(args.session_id);
      if (session === null)
        throw new Error("transcript session does not exist");
      for (const [message, ordinal] of args.messages) {
        this.upsertMessage({
          session_id: args.session_id,
          turn_id: args.turn_id,
          message,
          ordinal,
          finished_at: args.finished_at ?? null,
        });
      }
      if (args.runtime !== undefined && args.runtime !== null) {
        const { turn_id: runtimeTurnId, ...runtimeRest } = args.runtime;
        void runtimeTurnId;
        this.writeRuntimeState({
          ...runtimeRest,
          session_id: args.session_id,
          user_id: session.user_id,
          channel: session.channel,
          turn_id: args.turn_id,
        });
      } else if (
        args.usage !== undefined &&
        args.usage !== null &&
        this.conn
          .query("SELECT 1 FROM session_runtime WHERE session_id = ?")
          .get(args.session_id) !== null
      ) {
        this.setCurrentUsage({
          session_id: args.session_id,
          usage: args.usage.usage ?? null,
          context_usage: args.usage.context_usage ?? null,
        });
      }
      if (args.usage !== undefined && args.usage !== null) {
        this.attachTurnUsage({
          session_id: args.session_id,
          turn_id: args.turn_id,
          usage: args.usage.usage ?? null,
          context_usage: args.usage.context_usage ?? null,
        });
      }
      this.finishTurn({
        session_id: args.session_id,
        turn_id: args.turn_id,
        status: args.status,
        error: args.error ?? null,
        finished_at: args.finished_at ?? null,
      });
    });
  }

  failTurn(args: {
    session_id: string;
    turn_id: string;
    error: JsonObj;
  }): boolean {
    let result = false;
    this.transaction(() => {
      const row = this.conn
        .query(
          "SELECT status FROM transcript_turns " +
            "WHERE session_id = ? AND turn_id = ?",
        )
        .get(args.session_id, args.turn_id) as { status: string } | null;
      if (row === null || row.status !== "running") return;
      this.failSteers({
        session_id: args.session_id,
        turn_id: args.turn_id,
        reason: "failed",
      });
      this.finishTurn({
        session_id: args.session_id,
        turn_id: args.turn_id,
        status: "failed",
        error: args.error,
      });
      result = true;
    });
    return result;
  }

  private legacyAnchorTurnSeq(sessionId: string): number {
    const row = this.conn
      .query(
        "SELECT COALESCE(MAX(t.turn_seq), 0) AS seq FROM context_revisions r " +
          "JOIN transcript_turns t ON t.session_id = r.session_id " +
          "AND t.turn_id = r.anchor_turn_id " +
          "WHERE r.session_id = ? AND r.kind = 'migration_anchor'",
      )
      .get(sessionId) as { seq: number | bigint };
    return Number(row.seq);
  }

  readProviderState(args: { session_id: string }): {
    binding: Record<string, unknown> | null;
    boundaries: Record<string, Record<string, unknown>>;
    has_history: boolean;
  } {
    const rows = this.conn
      .query(
        "SELECT event_type, turn_id, payload_json FROM event_log " +
          "WHERE event_type IN " +
          "('provider.session_bound', 'provider.turn_boundary') ORDER BY seq",
      )
      .all() as Array<{
      event_type: string;
      turn_id: string | null;
      payload_json: string;
    }>;
    const completed = new Set(
      (
        this.conn
          .query(
            "SELECT turn_id FROM transcript_turns " +
              "WHERE session_id = ? AND status = 'completed'",
          )
          .all(args.session_id) as Array<{ turn_id: string }>
      ).map((r) => String(r.turn_id)),
    );
    const hasHistory =
      this.conn
        .query(
          "SELECT 1 FROM transcript_turns WHERE session_id = ? " +
            "AND status = 'completed' LIMIT 1",
        )
        .get(args.session_id) !== null;
    const legacyAnchor = this.legacyAnchorTurnSeq(args.session_id);
    if (legacyAnchor) {
      for (const row of this.conn
        .query(
          "SELECT turn_id FROM transcript_turns " +
            "WHERE session_id = ? AND turn_seq < ? AND turn_id LIKE 'legacy:%'",
        )
        .all(args.session_id, legacyAnchor) as Array<{ turn_id: string }>) {
        completed.delete(String(row.turn_id));
      }
    }
    let binding: Record<string, unknown> | null = null;
    const boundaries: Record<string, Record<string, unknown>> = {};
    for (const row of rows) {
      const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      if (row.event_type === "provider.session_bound") {
        binding = payload;
      } else if (row.turn_id !== null && completed.has(String(row.turn_id))) {
        boundaries[String(row.turn_id)] = payload;
      }
    }
    return { binding, boundaries, has_history: hasHistory };
  }

  readLegacyTurnBlocks(args: {
    session_id: string;
  }): Record<string, Array<[string, unknown]>> {
    const rows = this.conn
      .query(
        "SELECT t.turn_id, m.role, b.payload_json " +
          "FROM transcript_turns t " +
          "JOIN transcript_messages m ON m.session_id=t.session_id " +
          "AND m.turn_id=t.turn_id " +
          "JOIN transcript_blocks b ON b.session_id=m.session_id " +
          "AND b.message_id=m.message_id " +
          "WHERE t.session_id=? AND t.status='completed' " +
          "AND t.turn_id LIKE 'legacy:%' AND t.turn_seq >= ? " +
          "AND m.superseded_at IS NULL " +
          "ORDER BY t.turn_seq, m.ordinal, b.ordinal",
      )
      .all(
        args.session_id,
        this.legacyAnchorTurnSeq(args.session_id),
      ) as Array<{
      turn_id: string;
      role: string;
      payload_json: string;
    }>;
    const turns: Record<string, Array<[string, unknown]>> = {};
    for (const row of rows) {
      (turns[String(row.turn_id)] ??= []).push([
        String(row.role),
        JSON.parse(row.payload_json) as unknown,
      ]);
    }
    return turns;
  }

  readRuntimeState(args: {
    session_id: string;
    user_id: string;
    channel: string;
  }): RuntimeSnapshot | null {
    const session = this.sessionRow(args.session_id);
    if (session === null) return null;
    this.assertIdentity(session, args.user_id, args.channel, this.storageId);
    const row = this.conn
      .query(
        "SELECT state_json, context_generation, current_usage_json " +
          "FROM session_runtime WHERE session_id = ?",
      )
      .get(args.session_id) as {
      state_json: string;
      context_generation: number | bigint;
      current_usage_json: string | null;
    } | null;
    if (row === null) return null;
    return {
      state: JSON.parse(row.state_json) as Record<string, unknown>,
      context_generation: Number(row.context_generation),
      current_usage: row.current_usage_json
        ? (JSON.parse(row.current_usage_json) as Record<string, unknown>)
        : null,
    };
  }

  readCurrentUsage(args: {
    session_id: string;
    user_id: string;
    channel: string;
  }): [number, Record<string, unknown> | null] | null {
    const session = this.sessionRow(args.session_id);
    if (session === null) return null;
    this.assertIdentity(session, args.user_id, args.channel, this.storageId);
    const row = this.conn
      .query(
        "SELECT context_generation, current_usage_json " +
          "FROM session_runtime WHERE session_id = ?",
      )
      .get(args.session_id) as {
      context_generation: number | bigint;
      current_usage_json: string | null;
    } | null;
    if (row === null) return null;
    return [
      Number(row.context_generation),
      row.current_usage_json
        ? (JSON.parse(row.current_usage_json) as Record<string, unknown>)
        : null,
    ];
  }

  readTurnContext(args: {
    session_id: string;
    user_id: string;
    channel: string;
    turn_id: string;
  }): RuntimeSnapshot | null {
    const session = this.sessionRow(args.session_id);
    if (session === null) return null;
    this.assertIdentity(session, args.user_id, args.channel, this.storageId);
    const row = this.conn
      .query(
        "SELECT r.revision_id, r.context_generation, " +
          "COALESCE(u.usage_json, r.current_usage_json) " +
          "AS current_usage_json FROM turn_context_revision t " +
          "JOIN context_revisions r ON r.session_id = t.session_id " +
          "AND r.revision_id = t.revision_id " +
          "LEFT JOIN projection_turn_usage u " +
          "ON u.session_id = t.session_id AND u.turn_id = t.turn_id " +
          "WHERE t.session_id = ? AND t.turn_id = ?",
      )
      .get(args.session_id, args.turn_id) as {
      revision_id: string;
      context_generation: number | bigint;
      current_usage_json: string | null;
    } | null;
    if (row === null) return null;
    return {
      state: readRevisionState(this.conn, {
        session_id: args.session_id,
        revision_id: String(row.revision_id),
      }),
      context_generation: Number(row.context_generation),
      current_usage: row.current_usage_json
        ? (JSON.parse(row.current_usage_json) as Record<string, unknown>)
        : null,
    };
  }

  turnContextExists(args: {
    session_id: string;
    user_id: string;
    channel: string;
    turn_id: string;
  }): boolean {
    const session = this.sessionRow(args.session_id);
    if (session === null) return false;
    this.assertIdentity(session, args.user_id, args.channel, this.storageId);
    return hasTurnRevision(this.conn, {
      session_id: args.session_id,
      turn_id: args.turn_id,
    });
  }

  recordLegacyMigration(args: {
    session_id: string;
    user_id: string;
    channel: string;
    complete?: boolean;
  }): boolean {
    let restoreRuntime = false;
    this.transaction(() => {
      this.ensureSessionIdentity({
        session_id: args.session_id,
        user_id: args.user_id,
        channel: args.channel,
      });
      const row = this.conn
        .query("SELECT payload_json FROM event_log WHERE idempotency_key = ?")
        .get(`migration:started:${args.session_id}`) as {
        payload_json: string;
      } | null;
      restoreRuntime = row
        ? Boolean(
            (JSON.parse(row.payload_json) as Record<string, unknown>)[
              "restore_runtime"
            ],
          )
        : this.conn
            .query("SELECT 1 FROM session_runtime WHERE session_id = ?")
            .get(args.session_id) === null;
      const stage = args.complete ? "completed" : "started";
      this.appendFact({
        event_type: `migration.${stage}`,
        payload: { restore_runtime: restoreRuntime },
        idempotency_key: `migration:${stage}:${args.session_id}`,
        recorded_at: pythonUtcNow(),
      });
    });
    return restoreRuntime;
  }

  private migrationIncomplete(sessionId: string): boolean {
    const rows = this.conn
      .query(
        "SELECT idempotency_key FROM event_log " +
          "WHERE idempotency_key IN (?, ?)",
      )
      .all(
        `migration:started:${sessionId}`,
        `migration:completed:${sessionId}`,
      ) as Array<{ idempotency_key: string }>;
    const keys = new Set(rows.map((r) => String(r.idempotency_key)));
    return (
      keys.has(`migration:started:${sessionId}`) &&
      !keys.has(`migration:completed:${sessionId}`)
    );
  }

  hasIncompleteLegacyMigration(args: {
    session_id: string;
    user_id: string;
    channel: string;
  }): boolean {
    const session = this.sessionRow(args.session_id);
    if (session !== null) {
      this.assertIdentity(session, args.user_id, args.channel);
    }
    return this.migrationIncomplete(args.session_id);
  }

  replaceRuntimeState(args: {
    session_id: string;
    user_id: string;
    channel: string;
    state: Record<string, unknown>;
    context_generation: number;
    current_usage: Record<string, unknown> | null;
  }): void {
    const timestamp = pythonUtcNow();
    const usageJson =
      args.current_usage !== null ? canonicalJson(args.current_usage) : null;
    this.transaction(() => {
      this.conn
        .query(
          "INSERT INTO transcript_sessions(" +
            "session_id, storage_id, user_id, channel) VALUES (?, ?, ?, ?) " +
            "ON CONFLICT(session_id) DO NOTHING",
        )
        .run(args.session_id, this.storageId, args.user_id, args.channel);
      const session = this.sessionRow(args.session_id);
      if (session === null)
        throw new Error("failed to create transcript session");
      this.assertIdentity(session, args.user_id, args.channel, this.storageId);
      this.appendSessionFact({
        session_id: args.session_id,
        user_id: args.user_id,
        channel: args.channel,
        recorded_at: timestamp,
      });
      this.conn
        .query(
          "INSERT INTO session_runtime(" +
            "session_id, context_generation, state_json, " +
            "current_usage_json, updated_at) VALUES (?, ?, ?, ?, ?) " +
            "ON CONFLICT(session_id) DO UPDATE SET " +
            "context_generation = excluded.context_generation, " +
            "state_json = excluded.state_json, " +
            "current_usage_json = excluded.current_usage_json, " +
            "updated_at = excluded.updated_at",
        )
        .run(
          args.session_id,
          args.context_generation,
          canonicalJson(args.state),
          usageJson,
          timestamp,
        );
      const revisionId = recordRevision(this.conn, {
        session_id: args.session_id,
        turn_id: null,
        state: args.state,
        generation: args.context_generation,
        usage_json: usageJson,
        created_at: timestamp,
        kind: "restore",
      });
      this.appendFact({
        event_type: "runtime.committed",
        payload: {
          generation: args.context_generation,
          reason: "restore",
          revision_id: revisionId,
        },
        idempotency_key: `runtime:${revisionId}`,
        recorded_at: timestamp,
      });
    });
  }

  updateRuntimeState(args: {
    session_id: string;
    path: string[];
    value: unknown;
    delete?: boolean;
  }): void {
    this.transaction(() => {
      const row = this.conn
        .query(
          "SELECT state_json, context_generation, current_usage_json " +
            "FROM session_runtime WHERE session_id = ?",
        )
        .get(args.session_id) as {
        state_json: string;
        context_generation: number | bigint;
        current_usage_json: string | null;
      } | null;
      if (row === null) throw new Error(args.session_id);
      const state = JSON.parse(row.state_json) as Record<string, unknown>;
      let current: Record<string, unknown> = state;
      for (const key of args.path.slice(0, -1)) {
        const child = current[key];
        if (
          typeof child !== "object" ||
          child === null ||
          Array.isArray(child)
        ) {
          if (args.delete) return;
          current[key] = {};
        }
        current = current[key] as Record<string, unknown>;
      }
      const last = args.path[args.path.length - 1] as string;
      if (args.delete) delete current[last];
      else current[last] = args.value;
      const timestamp = pythonUtcNow();
      this.conn
        .query(
          "UPDATE session_runtime SET state_json = ?, updated_at = ? " +
            "WHERE session_id = ?",
        )
        .run(canonicalJson(state), timestamp, args.session_id);
      const revisionId = recordRevision(this.conn, {
        session_id: args.session_id,
        turn_id: null,
        state,
        generation: Number(row.context_generation),
        usage_json: row.current_usage_json,
        created_at: timestamp,
        kind: "state_update",
        previous_state: JSON.parse(row.state_json) as Record<string, unknown>,
      });
      this.appendFact({
        event_type: "runtime.committed",
        payload: {
          generation: Number(row.context_generation),
          reason: "state_update",
          revision_id: revisionId,
        },
        idempotency_key: `runtime:${revisionId}`,
        recorded_at: timestamp,
      });
    });
  }

  recoverRunningTurns(): number {
    const orphans = this.conn
      .query(
        "SELECT session_id, turn_id FROM transcript_turns " +
          "WHERE status = 'running' ORDER BY turn_seq",
      )
      .all() as Array<{ session_id: string; turn_id: string }>;
    if (orphans.length === 0) return 0;
    let count = 0;
    this.transaction(() => {
      for (const orphan of orphans) {
        this.failSteers({
          session_id: String(orphan.session_id),
          turn_id: String(orphan.turn_id),
          reason: "invocation_lost",
        });
      }
      const timestamp = pythonUtcNow();
      const cursor = this.conn
        .query(
          "UPDATE transcript_turns SET status = 'cancelled', " +
            "finished_at = COALESCE(finished_at, ?) WHERE status = 'running'",
        )
        .run(timestamp);
      count = cursor.changes;
      for (const orphan of orphans) {
        this.appendFact({
          event_type: "turn.cancelled",
          payload: {
            error: null,
            finished_at: timestamp,
            status: "cancelled",
          },
          idempotency_key: `turn:${String(orphan.turn_id)}:terminal`,
          recorded_at: timestamp,
          turn_id: String(orphan.turn_id),
        });
      }
      for (const orphan of orphans) {
        commitTurnRevision(this.conn, {
          session_id: String(orphan.session_id),
          turn_id: String(orphan.turn_id),
        });
      }
    });
    return count;
  }

  messagePayloads(args: {
    session_id: string;
    start_date: string;
    end_date: string;
  }): Array<Record<string, unknown>> {
    const rows = this.conn
      .query(
        "SELECT payload_json, created_at " +
          "FROM transcript_message_payloads WHERE session_id = ? " +
          "AND superseded_at IS NULL " +
          "AND substr(created_at, 1, 10) BETWEEN ? AND ? " +
          "ORDER BY created_at, ordinal",
      )
      .all(args.session_id, args.start_date, args.end_date) as Array<{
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
      if (!rec["created_at"] && !rec["timestamp"])
        rec["created_at"] = row.created_at;
      messages.push(rec);
    }
    return messages;
  }

  historySteers(args: {
    session_id: string;
    messages: MessageDump[];
  }): Record<string, SteerReceipt[]> {
    const turns = new Map<string, MessageDump[]>();
    for (const message of args.messages) {
      const metadata = messageMetadata(message);
      const position = (metadata["qwenpaw_transcript_position"] ??
        {}) as Record<string, unknown>;
      if (position["turn_id"]) {
        const list = turns.get(String(position["turn_id"])) ?? [];
        list.push(message);
        turns.set(String(position["turn_id"]), list);
      }
    }
    const result: Record<string, SteerReceipt[]> = {};
    for (const [turnId, fragment] of turns) {
      const row = this.conn
        .query(
          "SELECT MAX(ordinal) AS m FROM transcript_messages " +
            "WHERE session_id = ? AND turn_id = ? AND superseded_at IS NULL",
        )
        .get(args.session_id, turnId) as { m: number | bigint | null };
      const last = row.m === null ? null : Number(row.m);
      let tail = false;
      for (const message of fragment) {
        const metadata = messageMetadata(message);
        const position = metadata["qwenpaw_transcript_position"] as Record<
          string,
          unknown
        >;
        const bounds = (metadata["qwenpaw_history_fragment"] ?? {}) as Record<
          string,
          unknown
        >;
        if (
          position["ordinal"] === last &&
          ["content", "text", "serialized"].every(
            (kind) =>
              Number(bounds[`${kind}_end`] ?? 0) ===
              Number(bounds[`${kind}_total`] ?? 0),
          )
        ) {
          tail = true;
        }
      }
      const present = new Set(fragment.map((m) => m.id));
      result[turnId] = this.listSteers({
        session_id: args.session_id,
        turn_id: turnId,
      }).filter(
        (receipt) =>
          (receipt.status === "applied" &&
            present.has(receipt.user_message_id)) ||
          (receipt.status !== "applied" && tail),
      );
    }
    return result;
  }

  exportDatabase(args: {
    session_id: string;
    user_id: string;
    channel: string;
  }): Uint8Array {
    const dir = mkdtempSync(join(tmpdir(), "qp-export-"));
    const snapshotPath = join(dir, "session.db");
    try {
      const session = this.sessionRow(args.session_id);
      if (session === null) throw new Error(args.session_id);
      this.assertIdentity(session, args.user_id, args.channel, this.storageId);
      writeFileSync(snapshotPath, this.conn.serialize());
      const snapshot = new Database(snapshotPath);
      let runningTurnIds: string[] = [];
      try {
        snapshot.exec("PRAGMA foreign_keys=ON");
        runningTurnIds = (
          snapshot
            .query(
              "SELECT turn_id FROM transcript_turns " +
                "WHERE session_id = ? AND status = 'running'",
            )
            .all(args.session_id) as Array<{ turn_id: string }>
        ).map((r) => String(r.turn_id));
        snapshot.exec("BEGIN");
        try {
          snapshot
            .query(
              "DELETE FROM transcript_turns " +
                "WHERE session_id = ? AND status = 'running'",
            )
            .run(args.session_id);
          snapshot
            .query(
              "UPDATE transcript_sessions SET next_turn_seq = " +
                "COALESCE((SELECT MAX(turn_seq) + 1 " +
                "FROM transcript_turns WHERE session_id = ?), 1) " +
                "WHERE session_id = ?",
            )
            .run(args.session_id, args.session_id);
          snapshot.exec("COMMIT");
        } catch (exc) {
          try {
            snapshot.exec("ROLLBACK");
          } catch {
            void 0;
          }
          throw exc;
        }
        const integrity = snapshot
          .query("PRAGMA integrity_check")
          .get() as Record<string, string> | null;
        const first = integrity
          ? String(Object.values(integrity)[0] ?? "")
          : "";
        if (first !== "ok")
          throw new Error("checkpoint database integrity check failed");
        snapshot.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      } finally {
        snapshot.close();
      }
      const events = new ConversationEventStore(snapshotPath);
      try {
        for (const turnId of runningTurnIds) {
          events.append({
            event_type: "turn.excluded",
            payload: {},
            turn_id: turnId,
            idempotency_key: `checkpoint:exclude:${turnId}`,
          });
        }
      } finally {
        events.close();
      }
      return new Uint8Array(readFileSync(snapshotPath));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  rebuildProjections(): void {
    this.transaction(() => rebuildProjectionsImpl(this.conn));
  }

  private static forkHistorySessionId(
    value: string,
    sourceSessionId: string,
    targetSessionId: string,
  ): string {
    if (value === sourceSessionId) return targetSessionId;
    const prefix = `${sourceSessionId}\u001fcontext:`;
    if (value.startsWith(prefix)) {
      return `${targetSessionId}${value.slice(sourceSessionId.length)}`;
    }
    return value;
  }

  private static forkRuntimeState(
    state: Record<string, unknown>,
    sourceSessionId: string,
    targetSessionId: string,
  ): Record<string, unknown> {
    const copied = JSON.parse(canonicalJson(state)) as Record<string, unknown>;
    const agent = copied["agent"];
    if (typeof agent !== "object" || agent === null || Array.isArray(agent))
      return copied;
    const scroll = (agent as Record<string, unknown>)["scroll"];
    if (typeof scroll !== "object" || scroll === null || Array.isArray(scroll))
      return copied;
    const scrollObj = scroll as Record<string, unknown>;
    const index = scrollObj["index"];
    if (
      typeof index === "object" &&
      index !== null &&
      !Array.isArray(index) &&
      typeof (index as Record<string, unknown>)["session_id"] === "string"
    ) {
      (index as Record<string, unknown>)["session_id"] =
        TranscriptStore.forkHistorySessionId(
          (index as Record<string, unknown>)["session_id"] as string,
          sourceSessionId,
          targetSessionId,
        );
    }
    return copied;
  }

  private sourceObjectJson(source: Database, contentHash: string): unknown {
    const row = source
      .query("SELECT payload FROM content_objects WHERE content_hash = ?")
      .get(contentHash) as { payload: Uint8Array } | null;
    if (row === null) throw new Error("event content object is missing");
    return JSON.parse(new TextDecoder().decode(row.payload)) as unknown;
  }

  forkCopyTurn(
    source: Database,
    turn: {
      turn_id: string;
      replaces_turn_id: string | null;
      created_at: string;
      status: string;
      error_json: string | null;
      finished_at: string | null;
    },
    args: {
      source_session_id: string;
      target_session_id: string;
      target_user_id: string;
      target_channel: string;
      native_context?: boolean;
      agent_only?: boolean;
      restore_active?: boolean;
    },
  ): void {
    const sourceTurnId = String(turn.turn_id);
    const recordedStart =
      this.conn
        .query("SELECT 1 FROM event_log WHERE idempotency_key = ?")
        .get(`turn:${sourceTurnId}:started`) !== null;
    this.startTurn({
      session_id: args.target_session_id,
      user_id: args.target_user_id,
      channel: args.target_channel,
      turn_id: sourceTurnId,
      replaces_turn_id: turn.replaces_turn_id,
      created_at: String(turn.created_at),
    });
    if (args.restore_active && recordedStart) {
      this.transaction(() => {
        const restoredTurn = this.conn
          .query(
            "SELECT turn_seq FROM transcript_turns " +
              "WHERE session_id = ? AND turn_id = ?",
          )
          .get(args.target_session_id, sourceTurnId) as {
          turn_seq: number | bigint;
        } | null;
        this.appendFact({
          event_type: "turn.started",
          payload: {
            created_at: String(turn.created_at),
            replaces_turn_id: turn.replaces_turn_id,
            turn_seq: restoredTurn ? Number(restoredTurn.turn_seq) : 0,
          },
          idempotency_key: `restore:turn:${crypto.randomUUID().replace(/-/g, "")}`,
          recorded_at: pythonUtcNow(),
          turn_id: sourceTurnId,
        });
      });
    }
    const messageEvents = source
      .query(
        "SELECT payload_json FROM event_log " +
          "WHERE event_type = 'message.committed' AND turn_id = ? ORDER BY seq",
      )
      .all(sourceTurnId) as Array<{ payload_json: string }>;
    for (const event of messageEvents) {
      const row = JSON.parse(event.payload_json) as Record<string, unknown>;
      const envelope = this.sourceObjectJson(
        source,
        String(row["envelope_ref"]),
      ) as Record<string, unknown>;
      const content = (row["block_refs"] as string[]).map((ref) =>
        this.sourceObjectJson(source, String(ref)),
      );
      const message: MessageDump = {
        ...(envelope as MessageDump),
        content,
      };
      let metadata =
        (message["metadata"] as Record<string, unknown> | null) ?? null;
      if (
        metadata !== null &&
        args.source_session_id !== args.target_session_id
      ) {
        metadata = { ...metadata };
        delete metadata["steer_scope"];
      }
      if (metadata !== null && TURN_USAGE_META_KEY in metadata) {
        metadata = { ...metadata };
        delete metadata[TURN_USAGE_META_KEY];
      }
      this.upsertMessage({
        session_id: args.target_session_id,
        turn_id: sourceTurnId,
        message: { ...message, metadata },
        ordinal: Number(row["ordinal"]),
        created_at: String(row["created_at"]),
        finished_at: (row["finished_at"] as string | null) ?? null,
        force_event: args.restore_active ?? false,
      });
    }
    const revision = source
      .query(
        "SELECT r.revision_id, r.context_generation, " +
          "COALESCE(u.usage_json, r.current_usage_json) " +
          "AS current_usage_json " +
          "FROM turn_context_revision t " +
          "JOIN context_revisions r ON r.session_id = t.session_id " +
          "AND r.revision_id = t.revision_id " +
          "LEFT JOIN projection_turn_usage u " +
          "ON u.session_id = t.session_id AND u.turn_id = t.turn_id " +
          "WHERE t.session_id = ? AND t.turn_id = ?",
      )
      .get(args.source_session_id, sourceTurnId) as {
      revision_id: string;
      context_generation: number | bigint;
      current_usage_json: string | null;
    } | null;
    if (revision !== null && !args.native_context) {
      let state = readRevisionState(source, {
        session_id: args.source_session_id,
        revision_id: String(revision.revision_id),
      });
      if (args.agent_only) {
        state =
          "agent" in state
            ? { agent: state["agent"] as Record<string, unknown> }
            : {};
      }
      const usageJson = revision.current_usage_json;
      this.writeRuntimeState({
        session_id: args.target_session_id,
        user_id: args.target_user_id,
        channel: args.target_channel,
        state: TranscriptStore.forkRuntimeState(
          state,
          args.source_session_id,
          args.target_session_id,
        ),
        current_usage: usageJson
          ? (JSON.parse(usageJson) as Record<string, unknown>)
          : null,
        turn_id: sourceTurnId,
        context_generation: Number(revision.context_generation),
        exact_current_usage: true,
      });
    }
    if (turn.status !== "running") {
      this.finishTurn({
        session_id: args.target_session_id,
        turn_id: sourceTurnId,
        status: String(turn.status) as TurnStatus,
        error: turn.error_json
          ? (JSON.parse(turn.error_json) as Record<string, unknown>)
          : null,
        finished_at: turn.finished_at,
      });
    }
    const usage = source
      .query(
        "SELECT usage_json FROM projection_turn_usage " +
          "WHERE session_id = ? AND turn_id = ?",
      )
      .get(args.source_session_id, sourceTurnId) as {
      usage_json: string;
    } | null;
    if (usage !== null) {
      const snapshot = JSON.parse(usage.usage_json) as Record<string, unknown>;
      this.attachTurnUsage({
        session_id: args.target_session_id,
        turn_id: sourceTurnId,
        usage: snapshot["usage"] ?? null,
        context_usage: snapshot["context_usage"] ?? null,
      });
    }
  }

  private forkCopyRecallEvents(
    source: Database,
    args: {
      source_session_id: string;
      target_session_id: string;
      through_event_seq: number;
      next_legacy_source_seq?: number | null;
    },
  ): void {
    const recallEvents = source
      .query(
        "SELECT event_type, payload_json, recorded_at FROM event_log " +
          "WHERE seq <= ? AND event_type IN " +
          "('recall.entry_committed', 'recall.entries_purged') ORDER BY seq",
      )
      .all(args.through_event_seq) as Array<{
      event_type: string;
      payload_json: string;
      recorded_at: string;
    }>;
    const candidates = new Set(
      recallEvents
        .filter((e) => e.event_type === "recall.entry_committed")
        .map((e) =>
          Number(
            (JSON.parse(e.payload_json) as Record<string, unknown>)[
              "source_seq"
            ],
          ),
        ),
    );
    const purged = new Set<number>();
    const laterPurges = source
      .query(
        "SELECT payload_json FROM event_log WHERE seq > ? " +
          "AND event_type = 'recall.entries_purged' ORDER BY seq",
      )
      .all(args.through_event_seq) as Array<{ payload_json: string }>;
    for (const event of laterPurges) {
      const payload = JSON.parse(event.payload_json) as Record<string, unknown>;
      const purge = this.sourceObjectJson(
        source,
        String(payload["purge_ref"]),
      ) as { seqs: number[] };
      for (const seq of purge.seqs) {
        if (candidates.has(Number(seq))) purged.add(Number(seq));
      }
    }
    this.transaction(() => {
      for (const event of recallEvents) {
        const payload = JSON.parse(event.payload_json) as Record<
          string,
          unknown
        >;
        if (
          event.event_type === "recall.entry_committed" &&
          purged.has(Number(payload["source_seq"]))
        ) {
          continue;
        }
        if (
          args.next_legacy_source_seq !== undefined &&
          args.next_legacy_source_seq !== null &&
          event.event_type === "recall.entry_committed" &&
          Number(payload["source_seq"] ?? 0) >= args.next_legacy_source_seq
        ) {
          continue;
        }
        const refKey =
          event.event_type === "recall.entry_committed"
            ? "entry_ref"
            : "purge_ref";
        const sourceObject = source
          .query(
            "SELECT codec, payload FROM content_objects " +
              "WHERE content_hash = ?",
          )
          .get(String(payload[refKey])) as {
          codec: string;
          payload: Uint8Array;
        } | null;
        if (sourceObject === null)
          throw new Error("fork recall object is missing");
        const value = JSON.parse(
          new TextDecoder().decode(sourceObject.payload),
        ) as Record<string, unknown>;
        if (refKey === "entry_ref") {
          const historySessionId = TranscriptStore.forkHistorySessionId(
            String(payload["history_session_id"]),
            args.source_session_id,
            args.target_session_id,
          );
          payload["history_session_id"] = historySessionId;
          value["session_id"] = historySessionId;
          const metadata = JSON.parse(
            String(value["metadata"] ?? "{}"),
          ) as Record<string, unknown>;
          const conflict = metadata["recall_conflict"] as
            Record<string, unknown> | undefined;
          if (conflict) {
            for (const identity of conflict["identities"] as Array<
              Record<string, unknown>
            >) {
              identity["session_id"] = TranscriptStore.forkHistorySessionId(
                String(identity["session_id"]),
                args.source_session_id,
                args.target_session_id,
              );
            }
            value["metadata"] = canonicalJson(metadata);
          }
        }
        const targetRef = this.writeFactObject(
          String(sourceObject.codec),
          value,
        );
        payload[refKey] = targetRef;
        const key =
          refKey === "entry_ref"
            ? `recall:${String(payload["history_session_id"])}:${String(payload["source_seq"])}:${targetRef}`
            : `recall:purge:${targetRef}`;
        this.appendFact({
          event_type: String(event.event_type),
          payload,
          idempotency_key: key,
          recorded_at: String(event.recorded_at),
        });
      }
    });
  }

  cloneCompletedSessionFrom(args: {
    source_path: string;
    source_session_id: string;
    target_session_id: string;
    target_user_id: string;
    target_channel: string;
  }): boolean {
    if (this.sessionRow(args.target_session_id) !== null)
      throw new Error("target transcript session already exists");
    const source = new Database(resolve(args.source_path), {
      readonly: true,
    });
    try {
      source.exec("BEGIN");
      const sourceSession = source
        .query("SELECT * FROM transcript_sessions WHERE session_id = ?")
        .get(args.source_session_id) as SessionRow | null;
      if (sourceSession === null) return false;
      this.transaction(() => {
        this.conn
          .query(
            "INSERT INTO transcript_sessions(" +
              "session_id, storage_id, user_id, channel) VALUES (?, ?, ?, ?)",
          )
          .run(
            args.target_session_id,
            this.storageId,
            args.target_user_id,
            args.target_channel,
          );
        this.appendSessionFact({
          session_id: args.target_session_id,
          user_id: args.target_user_id,
          channel: args.target_channel,
          recorded_at: pythonUtcNow(),
        });
      });
      const turns = source
        .query(
          "SELECT * FROM transcript_turns WHERE session_id = ? " +
            "AND status != 'running' ORDER BY turn_seq",
        )
        .all(args.source_session_id) as Array<{
        turn_id: string;
        replaces_turn_id: string | null;
        created_at: string;
        status: string;
        error_json: string | null;
        finished_at: string | null;
      }>;
      for (const turn of turns) {
        this.forkCopyTurn(source, turn, {
          source_session_id: args.source_session_id,
          target_session_id: args.target_session_id,
          target_user_id: args.target_user_id,
          target_channel: args.target_channel,
          agent_only: true,
        });
      }
      const runtime = source
        .query("SELECT * FROM session_runtime WHERE session_id = ?")
        .get(args.source_session_id) as {
        state_json: string;
        context_generation: number | bigint;
        current_usage_json: string | null;
      } | null;
      if (runtime !== null) {
        const state = JSON.parse(runtime.state_json) as Record<string, unknown>;
        this.writeRuntimeState({
          session_id: args.target_session_id,
          user_id: args.target_user_id,
          channel: args.target_channel,
          state: TranscriptStore.forkRuntimeState(
            "agent" in state
              ? { agent: state["agent"] as Record<string, unknown> }
              : {},
            args.source_session_id,
            args.target_session_id,
          ),
          context_generation: Number(runtime.context_generation),
          current_usage: runtime.current_usage_json
            ? (JSON.parse(runtime.current_usage_json) as Record<
                string,
                unknown
              >)
            : null,
          exact_current_usage: true,
        });
      }
      initializeHistorySchema(this.conn);
      const maxSeqRow = source
        .query("SELECT COALESCE(MAX(seq), 0) AS m FROM event_log")
        .get() as { m: number | bigint };
      this.forkCopyRecallEvents(source, {
        source_session_id: args.source_session_id,
        target_session_id: args.target_session_id,
        through_event_seq: Number(maxSeqRow.m),
      });
      this.rebuildProjections();
      return true;
    } finally {
      source.close();
    }
  }

  forkCompletedTurnFrom(args: {
    source_path: string;
    source_session_id: string;
    source_chat_id: string;
    turn_id: string;
    target_session_id: string;
    target_user_id: string;
    target_channel: string;
    native_context?: boolean;
  }): number {
    if (
      this.conn.query("SELECT 1 FROM transcript_sessions LIMIT 1").get() !==
      null
    ) {
      throw new Error("target transcript session already exists");
    }
    const source = new Database(resolve(args.source_path), {
      readonly: true,
    });
    try {
      source.exec("BEGIN");
      const sourceSession = source
        .query(
          "SELECT storage_id FROM transcript_sessions WHERE session_id = ?",
        )
        .get(args.source_session_id) as { storage_id: string } | null;
      if (sourceSession === null)
        throw new Error("source transcript session not found");
      const boundary = source
        .query(
          "SELECT turn_seq, status FROM transcript_turns " +
            "WHERE session_id = ? AND turn_id = ?",
        )
        .get(args.source_session_id, args.turn_id) as {
        turn_seq: number | bigint;
        status: string;
      } | null;
      if (boundary === null) throw new Error("fork turn not found");
      if (boundary.status !== "completed" && boundary.status !== "cancelled")
        throw new Error("fork turn must be settled");
      const nativeContext = args.native_context ?? false;
      if (
        !nativeContext &&
        !steerForkBoundary(source, args.source_session_id, args.turn_id)
      ) {
        throw new Error("fork turn has no consistent runtime");
      }
      const turnSeq = Number(boundary.turn_seq);
      let boundaryEventSeq: number | null = null;
      if (!nativeContext) {
        const boundaryRevision = source
          .query(
            "SELECT r.revision_id FROM turn_context_revision t " +
              "JOIN context_revisions r " +
              "ON r.session_id = t.session_id " +
              "AND r.revision_id = t.revision_id " +
              "WHERE t.session_id = ? AND t.turn_id = ?",
          )
          .get(args.source_session_id, args.turn_id) as {
          revision_id: string;
        } | null;
        if (boundaryRevision === null)
          throw new Error("fork turn has no committed runtime");
        const boundaryEvent = source
          .query(
            "SELECT seq FROM event_log " +
              "WHERE event_type = 'runtime.committed' " +
              "AND json_extract(payload_json, '$.revision_id') = ? " +
              "ORDER BY seq DESC LIMIT 1",
          )
          .get(boundaryRevision.revision_id) as {
          seq: number | bigint;
        } | null;
        if (boundaryEvent === null)
          throw new Error("fork runtime event is missing");
        boundaryEventSeq = Number(boundaryEvent.seq);
      }
      let nextLegacySourceSeq: number | null = null;
      if (args.turn_id.startsWith("legacy:")) {
        const nextLegacy = source
          .query(
            "SELECT turn_id FROM transcript_turns " +
              "WHERE session_id = ? AND turn_seq > ? " +
              "AND turn_id LIKE 'legacy:%' ORDER BY turn_seq LIMIT 1",
          )
          .get(args.source_session_id, turnSeq) as {
          turn_id: string;
        } | null;
        if (nextLegacy !== null) {
          const nextRow = source
            .query(
              "SELECT MIN(json_extract(payload_json, " +
                "'$.source_seq')) AS m FROM event_log " +
                "WHERE event_type = 'recall.entry_committed' " +
                "AND turn_id = ?",
            )
            .get(nextLegacy.turn_id) as { m: number | bigint | null };
          if (nextRow.m !== null) nextLegacySourceSeq = Number(nextRow.m);
        }
      }
      this.transaction(() => {
        const timestamp = pythonUtcNow();
        this.conn
          .query(
            "INSERT INTO transcript_sessions(" +
              "session_id, storage_id, user_id, channel) VALUES (?, ?, ?, ?)",
          )
          .run(
            args.target_session_id,
            this.storageId,
            args.target_user_id,
            args.target_channel,
          );
        this.appendSessionFact({
          session_id: args.target_session_id,
          user_id: args.target_user_id,
          channel: args.target_channel,
          recorded_at: timestamp,
        });
        this.appendFact({
          event_type: "session.forked",
          payload: {
            source_chat_id: args.source_chat_id,
            source_session_id: args.source_session_id,
            source_storage_id: String(sourceSession.storage_id),
            turn_id: args.turn_id,
            turn_seq: turnSeq,
          },
          idempotency_key: "session:forked",
          recorded_at: timestamp,
          turn_id: args.turn_id,
        });
      });
      initializeHistorySchema(this.conn);
      const turns = source
        .query(
          "SELECT * FROM transcript_turns WHERE session_id = ? " +
            "AND turn_seq <= ? ORDER BY turn_seq",
        )
        .all(args.source_session_id, turnSeq) as Array<{
        turn_id: string;
        replaces_turn_id: string | null;
        created_at: string;
        status: string;
        error_json: string | null;
        finished_at: string | null;
      }>;
      if (turns.some((row) => row.status === "running"))
        throw new Error("fork history contains a running turn");
      for (const turn of turns) {
        this.forkCopyTurn(source, turn, {
          source_session_id: args.source_session_id,
          target_session_id: args.target_session_id,
          target_user_id: args.target_user_id,
          target_channel: args.target_channel,
          native_context: nativeContext,
        });
      }
      for (const turn of turns) {
        const anchor = source
          .query(
            "SELECT payload_json FROM event_log WHERE " +
              "event_type = 'provider.turn_boundary' AND turn_id = ? " +
              "ORDER BY seq DESC LIMIT 1",
          )
          .get(turn.turn_id) as { payload_json: string } | null;
        if (anchor !== null) {
          this.recordProviderFact({
            session_id: args.target_session_id,
            kind: "turn_boundary",
            turn_id: String(turn.turn_id),
            data: JSON.parse(anchor.payload_json) as Record<string, unknown>,
          });
        }
      }
      if (boundaryEventSeq !== null) {
        this.forkCopyRecallEvents(source, {
          source_session_id: args.source_session_id,
          target_session_id: args.target_session_id,
          through_event_seq: boundaryEventSeq,
          next_legacy_source_seq: nextLegacySourceSeq,
        });
      }
      this.rebuildProjections();
      return turnSeq;
    } finally {
      source.close();
    }
  }

  restoreDatabase(
    blob: Uint8Array,
    args: { session_id: string; user_id: string; channel: string },
  ): void {
    const dir = mkdtempSync(join(tmpdir(), "qp-restore-"));
    const snapshotPath = join(dir, "session.db");
    try {
      writeFileSync(snapshotPath, blob);
      const source = new Database(snapshotPath, { readonly: true });
      const runningTurns = this.conn
        .query(
          "SELECT session_id, turn_seq, turn_id, status, " +
            "error_json, replaces_turn_id, created_at, finished_at " +
            "FROM transcript_turns " +
            "WHERE session_id = ? AND status = 'running'",
        )
        .all(args.session_id) as Array<{
        turn_id: string;
        replaces_turn_id: string | null;
        created_at: string;
        status: string;
        error_json: string | null;
        finished_at: string | null;
      }>;
      try {
        validateTranscriptDb(source);
        const integrity = source
          .query("PRAGMA integrity_check")
          .get() as Record<string, string> | null;
        const first = integrity
          ? String(Object.values(integrity)[0] ?? "")
          : "";
        if (first !== "ok")
          throw new Error("checkpoint database integrity check failed");
        const session = source
          .query("SELECT * FROM transcript_sessions WHERE session_id = ?")
          .get(args.session_id) as SessionRow | null;
        if (session === null) throw new Error(args.session_id);
        this.assertIdentity(
          session,
          args.user_id,
          args.channel,
          this.storageId,
        );
      } finally {
        source.close();
      }
      const restored = new TranscriptStore(snapshotPath, {
        storage_id: this.storageId,
      });
      try {
        for (const turn of runningTurns) {
          restored.forkCopyTurn(this.conn, turn, {
            source_session_id: args.session_id,
            target_session_id: args.session_id,
            target_user_id: args.user_id,
            target_channel: args.channel,
            native_context: true,
            restore_active: true,
          });
        }
      } finally {
        restored.close();
      }
      // bun:sqlite has no backup API; swap the checkpointed file in
      // place of the live one (the catalog lease excludes writers).
      this.conn.close();
      for (const suffix of ["-wal", "-shm", "-journal"]) {
        try {
          rmSync(this.path + suffix, { force: true });
        } catch {
          void 0;
        }
      }
      writeFileSync(this.path, readFileSync(snapshotPath));
      this.conn = new Database(this.path);
      this.conn.exec("PRAGMA foreign_keys=ON");
      this.conn.exec("PRAGMA busy_timeout=5000");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  readReplayPage(args: {
    session_id: string;
    turn_id: string;
    through: number;
    after: number;
  }): Array<[number, string]> {
    const rows = this.conn
      .query(
        "SELECT ordinal,payload_json FROM transcript_message_payloads " +
          "WHERE session_id = ? AND turn_id = ? AND ordinal > ? " +
          "AND json_extract(envelope_json, " +
          "'$.sequence_number') <= ? " +
          "AND (role != 'user' OR json_extract(envelope_json, " +
          "'$.metadata.input_kind') = 'steer') " +
          "ORDER BY ordinal LIMIT 40",
      )
      .all(args.session_id, args.turn_id, args.after, args.through) as Array<{
      ordinal: number | bigint;
      payload_json: string;
    }>;
    const result: Array<[number, string]> = [];
    let size = 0;
    for (const row of rows) {
      const payload = String(row.payload_json);
      const length = new TextEncoder().encode(payload).length;
      if (length > 8 * 1024 * 1024)
        throw new Error("replay message exceeds byte budget");
      if (result.length > 0 && size + length > 2 * 1024 * 1024) break;
      result.push([Number(row.ordinal), payload]);
      size += length;
    }
    return result;
  }

  findTurnForMessage(args: {
    session_id: string;
    message_id?: string | null;
    client_message_id?: string | null;
  }): string | null {
    if (!args.message_id && !args.client_message_id) return null;
    if (args.message_id) {
      const row = this.conn
        .query(
          "SELECT turn_id FROM transcript_messages " +
            "WHERE session_id = ? AND message_id = ?",
        )
        .get(args.session_id, args.message_id) as { turn_id: string } | null;
      if (row !== null) return String(row.turn_id);
    }
    if (args.client_message_id) {
      const row = this.conn
        .query(
          "SELECT turn_id FROM transcript_messages " +
            "WHERE session_id = ? AND client_message_id = ? " +
            "ORDER BY created_at DESC LIMIT 1",
        )
        .get(args.session_id, args.client_message_id) as {
        turn_id: string;
      } | null;
      if (row !== null) return String(row.turn_id);
    }
    return null;
  }

  listSteers(args: {
    session_id: string;
    turn_id?: string | null;
    latest?: boolean;
    include_messages?: boolean;
  }): SteerReceipt[] {
    let turnId = args.turn_id ?? null;
    if (args.latest && turnId === null) {
      const turn = this.conn
        .query(
          "SELECT turn_id FROM transcript_turns " +
            "WHERE session_id = ? ORDER BY turn_seq DESC LIMIT 1",
        )
        .get(args.session_id) as { turn_id: string } | null;
      if (turn === null) return [];
      turnId = turn.turn_id;
    }
    const query =
      "SELECT payload_json FROM event_log " +
      "WHERE event_type = 'steer.receipt'" +
      (turnId !== null ? " AND turn_id = ?" : "") +
      " ORDER BY seq";
    const rows = (
      turnId !== null
        ? this.conn.query(query).all(turnId)
        : this.conn.query(query).all()
    ) as Array<{ payload_json: string }>;
    const receipts = new Map<string, SteerReceipt>();
    for (const row of rows) {
      const receipt = JSON.parse(row.payload_json) as SteerReceipt;
      if (receipt.session_id === args.session_id)
        receipts.set(receipt.client_message_id, receipt);
    }
    const result = [...receipts.values()];
    if (args.include_messages) {
      for (const receipt of result) {
        if (receipt.status !== "applied") continue;
        const message = this.conn
          .query(
            "SELECT payload_json FROM transcript_message_payloads " +
              "WHERE session_id = ? AND message_id = ? AND superseded_at IS NULL",
          )
          .get(args.session_id, receipt.user_message_id) as {
          payload_json: string;
        } | null;
        if (message !== null)
          (receipt as SteerReceipt & { message?: unknown }).message =
            JSON.parse(message.payload_json) as unknown;
      }
    }
    return result;
  }

  private saveSteer(receipt: SteerReceipt): void {
    this.appendFact({
      event_type: "steer.receipt",
      payload: receipt as unknown as JsonObj,
      idempotency_key: `steer:${receipt.client_message_id}:${receipt.revision}`,
      turn_id: receipt.turn_id,
      recorded_at: pythonUtcNow(),
    });
  }

  acceptSteer(args: {
    session_id: string;
    turn_id: string;
    client_message_id: string;
    content: unknown;
  }): SteerReceipt {
    let result: SteerReceipt | null = null;
    this.transaction(() => {
      const receipts = this.listSteers({ session_id: args.session_id });
      for (const receipt of receipts) {
        if (receipt.client_message_id === args.client_message_id) {
          if (
            canonicalJson(receipt.content) !== canonicalJson(args.content) ||
            receipt.turn_id !== args.turn_id
          ) {
            throw new Error("idempotency_conflict");
          }
          result = receipt;
          return;
        }
      }
      const turn = this.conn
        .query(
          "SELECT status FROM transcript_turns " +
            "WHERE session_id = ? AND turn_id = ?",
        )
        .get(args.session_id, args.turn_id) as { status: string } | null;
      if (turn === null || turn.status !== "running")
        throw new Error("no_active_turn");
      const contentBytes = new TextEncoder().encode(
        JSON.stringify(args.content),
      ).length;
      if (!args.content || contentBytes > 16 * 1024)
        throw new Error("unsupported_content");
      const current = receipts.filter((r) => r.turn_id === args.turn_id);
      const currentBytes = current.reduce(
        (sum, r) =>
          sum + new TextEncoder().encode(JSON.stringify(r.content)).length,
        0,
      );
      if (
        current.length >= 32 ||
        current.filter((r) => r.status === "accepted").length >= 10 ||
        currentBytes + contentBytes > 128 * 1024
      ) {
        throw new Error("capacity_exceeded");
      }
      const receipt: SteerReceipt = {
        session_id: args.session_id,
        turn_id: args.turn_id,
        client_message_id: args.client_message_id,
        user_message_id: `msg_${crypto.randomUUID().replace(/-/g, "")}`,
        content: args.content,
        append_seq: current.length + 1,
        revision: 1,
        status: "accepted",
      };
      this.saveSteer(receipt);
      result = receipt;
    });
    return result as unknown as SteerReceipt;
  }

  applySteers(args: {
    session_id: string;
    turn_id: string;
    messages: Array<[MessageDump, number]>;
    step_index: number;
  }): void {
    this.transaction(() => {
      const receipts = new Map(
        this.listSteers({
          session_id: args.session_id,
          turn_id: args.turn_id,
        }).map((r) => [r.user_message_id, r]),
      );
      for (const [message, ordinal] of args.messages) {
        const receipt = receipts.get(message.id);
        if (!receipt || receipt.status !== "accepted")
          throw new Error("steer_not_pending");
        this.upsertMessage({
          session_id: args.session_id,
          turn_id: args.turn_id,
          message,
          ordinal,
        });
        this.saveSteer({
          ...receipt,
          status: "applied",
          revision: 2,
          applied_step_index: args.step_index,
          ordinal,
        });
      }
    });
  }

  failSteers(args: {
    session_id: string;
    turn_id?: string | null;
    reason: string;
  }): void {
    this.transaction(() => {
      for (const receipt of this.listSteers({
        session_id: args.session_id,
        turn_id: args.turn_id ?? null,
      })) {
        if (receipt.status === "accepted") {
          this.saveSteer({
            ...receipt,
            status: "failed",
            revision: 2,
            reason: args.reason,
          });
        }
      }
    });
  }

  canForkTurn(args: { session_id: string; turn_id: string }): boolean {
    return steerForkBoundary(this.conn, args.session_id, args.turn_id, false);
  }

  hasTurnRevision(args: { session_id: string; turn_id: string }): boolean {
    return hasTurnRevision(this.conn, args);
  }
}

export function steerForkBoundary(
  db: Database,
  sessionId: string,
  turnId: string,
  validateState = true,
): boolean {
  const turn = db
    .query(
      "SELECT status FROM transcript_turns WHERE session_id = ? AND turn_id = ?",
    )
    .get(sessionId, turnId) as { status: string } | null;
  const revision = db
    .query(
      "SELECT t.revision_id FROM turn_context_revision t " +
        "JOIN context_revisions r ON r.session_id = t.session_id " +
        "AND r.revision_id = t.revision_id " +
        "WHERE t.session_id = ? AND t.turn_id = ?",
    )
    .get(sessionId, turnId) as { revision_id: string } | null;
  if (
    turn === null ||
    (turn.status !== "completed" && turn.status !== "cancelled") ||
    revision === null
  ) {
    return false;
  }
  const runningPrefix = db
    .query(
      "SELECT 1 FROM transcript_turns WHERE session_id = ? " +
        "AND status = 'running' AND turn_seq <= " +
        "(SELECT turn_seq FROM transcript_turns " +
        "WHERE session_id = ? AND turn_id = ?) LIMIT 1",
    )
    .get(sessionId, sessionId, turnId);
  if (runningPrefix !== null) return false;
  const latest = new Map<string, SteerReceipt>();
  const receiptRows = db
    .query(
      "SELECT payload_json FROM event_log " +
        "WHERE event_type = 'steer.receipt' AND turn_id = ? ORDER BY seq",
    )
    .all(turnId) as Array<{ payload_json: string }>;
  for (const row of receiptRows) {
    const receipt = JSON.parse(row.payload_json) as SteerReceipt;
    latest.set(receipt.client_message_id, receipt);
  }
  if ([...latest.values()].some((r) => r.status === "accepted")) return false;
  const appliedRows = db
    .query(
      "SELECT message_id FROM transcript_messages " +
        "WHERE session_id = ? AND turn_id = ? " +
        "AND json_extract(envelope_json, '$.metadata.input_kind') = 'steer'",
    )
    .all(sessionId, turnId) as Array<{ message_id: string }>;
  const appliedIds = new Set(appliedRows.map((r) => String(r.message_id)));
  const expected = new Set(
    [...latest.values()]
      .filter((r) => r.status === "applied")
      .map((r) => r.user_message_id),
  );
  if (![...expected].every((id) => appliedIds.has(id))) return false;
  const committed = db
    .query(
      "SELECT 1 FROM event_log WHERE event_type = 'runtime.committed' " +
        "AND json_extract(payload_json, '$.revision_id') = ? LIMIT 1",
    )
    .get(revision.revision_id);
  if (committed === null) return false;
  if (
    !validateState &&
    turn.status === "completed" &&
    latest.size === 0 &&
    appliedIds.size === 0
  ) {
    if (revisionRetired(db, revision.revision_id)) return false;
    return (
      db
        .query(
          "SELECT 1 FROM revision_components " +
            "WHERE session_id = ? AND revision_id = ? LIMIT 1",
        )
        .get(sessionId, revision.revision_id) !== null
    );
  }
  const state = readRevisionState(db, {
    session_id: sessionId,
    revision_id: revision.revision_id,
  });
  const agent = (state["agent"] as JsonObj | undefined) ?? {};
  const agentState = (agent["state"] as JsonObj | undefined) ?? {};
  if (turn.status === "cancelled") {
    const context = (agentState["context"] as unknown[] | undefined) ?? [];
    const clientId = turnId.replace(/^client:/, "");
    const hasCanceled = context.some((m) => {
      if (typeof m !== "object" || m === null) return false;
      const msg = m as JsonObj;
      const meta = (msg["metadata"] as JsonObj | undefined) ?? {};
      const turnState =
        (meta["qwenpaw_turn_state"] as JsonObj | undefined) ?? {};
      return (
        msg["role"] === "user" &&
        meta["qwenpaw_client_message_id"] === clientId &&
        turnState["status"] === "canceled"
      );
    });
    if (!hasCanceled) return false;
    const pendingTools = new Set<unknown>();
    for (const m of context) {
      if (typeof m !== "object" || m === null) continue;
      for (const block of ((m as JsonObj)["content"] as
        unknown[] | undefined) ?? []) {
        if (typeof block !== "object" || block === null) continue;
        const b = block as JsonObj;
        if (b["type"] === "tool_call") pendingTools.add(b["id"]);
        else if (b["type"] === "tool_result") pendingTools.delete(b["id"]);
      }
    }
    if (pendingTools.size > 0) return false;
  }
  if (appliedIds.size === 0) return true;
  const middle = (agentState["middle_context"] as JsonObj | undefined) ?? {};
  const marker =
    (middle["qwenpaw_steer_boundary"] as JsonObj | undefined) ?? {};
  const contextIds = new Set(
    ((agentState["context"] as unknown[] | undefined) ?? [])
      .filter(
        (m): m is JsonObj =>
          typeof m === "object" &&
          m !== null &&
          (m as JsonObj)["role"] === "user",
      )
      .map((m) => m["id"]),
  );
  return (
    marker["turn_id"] === turnId &&
    canonicalJson(marker["message_ids"]) === canonicalJson([...appliedIds]) &&
    [...appliedIds].every((id) => contextIds.has(id))
  );
}
