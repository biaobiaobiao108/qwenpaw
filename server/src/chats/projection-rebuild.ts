// Port of app/chats/projection_rebuild.py: rebuild mutable
// conversation projections from immutable session facts.
import type { Database } from "bun:sqlite";
import { stableStringify } from "../backup/models.ts";
import { readRevisionState, revisionRetired } from "./context-revisions.ts";
import {
  writeMessageBlocks,
  writeMessageEnvelope,
} from "./transcript-blocks.ts";

export const TURN_USAGE_META_KEY = "qwenpaw_turn_usage";

type JsonObj = Record<string, unknown>;

function canonicalJson(value: unknown): string {
  return stableStringify(value);
}

function objectJson(db: Database, contentHash: string): unknown {
  const row = db
    .query("SELECT payload FROM content_objects WHERE content_hash = ?")
    .get(contentHash) as { payload: Uint8Array } | null;
  if (row === null) throw new Error("event content object is missing");
  return JSON.parse(new TextDecoder().decode(row.payload)) as unknown;
}

interface EventRow {
  seq: number | bigint;
  event_type: string;
  turn_id: string | null;
  message_id: string | null;
  payload_json: string;
}

function sessionIdentity(rows: EventRow[]): [string, string, string, string] {
  for (const row of rows) {
    if (row.event_type !== "session.created") continue;
    const payload = JSON.parse(row.payload_json) as JsonObj;
    return [
      String(payload["session_id"]),
      String(payload["storage_id"]),
      String(payload["user_id"]),
      String(payload["channel"]),
    ];
  }
  throw new Error("session identity event is missing");
}

function projectMessage(
  db: Database,
  args: {
    session_id: string;
    row: EventRow;
    payload: JsonObj;
  },
): void {
  const messageId = String(args.row.message_id);
  const turnId = String(args.row.turn_id);
  const envelope = objectJson(db, String(args.payload["envelope_ref"]));
  const envelopeJson = canonicalJson(envelope);
  writeMessageEnvelope(db, {
    session_id: args.session_id,
    turn_id: turnId,
    message_id: messageId,
    ordinal: Number(args.payload["ordinal"]),
    role: String(args.payload["role"]),
    envelope_json: envelopeJson,
    client_message_id:
      (args.payload["client_message_id"] as string | null) ?? null,
    created_at: String(args.payload["created_at"]),
    finished_at: (args.payload["finished_at"] as string | null) ?? null,
  });
  writeMessageBlocks(db, {
    session_id: args.session_id,
    message_id: messageId,
    content: (args.payload["block_refs"] as string[]).map((ref) =>
      objectJson(db, String(ref)),
    ),
  });
}

function projectTerminal(
  db: Database,
  args: { session_id: string; row: EventRow; payload: JsonObj },
): void {
  const turnId = String(args.row.turn_id);
  const error = args.payload["error"] ?? null;
  const errorJson = error !== null ? canonicalJson(error) : null;
  db.query(
    "UPDATE transcript_turns SET status = ?, error_json = ?, " +
      "finished_at = ? WHERE session_id = ? AND turn_id = ?",
  ).run(
    String(args.payload["status"]),
    errorJson,
    String(args.payload["finished_at"]),
    args.session_id,
    turnId,
  );
  const revision = db
    .query(
      "SELECT revision_id FROM context_revisions " +
        "WHERE session_id = ? AND anchor_turn_id = ? " +
        "ORDER BY rowid DESC LIMIT 1",
    )
    .get(args.session_id, turnId) as { revision_id: string } | null;
  if (revision !== null && !revisionRetired(db, String(revision.revision_id))) {
    db.query(
      "INSERT OR REPLACE INTO turn_context_revision VALUES (?, ?, ?)",
    ).run(args.session_id, turnId, revision.revision_id);
  }
  if (args.payload["status"] !== "completed") return;
  const replaced = db
    .query(
      "SELECT replaces_turn_id FROM transcript_turns " +
        "WHERE session_id = ? AND turn_id = ?",
    )
    .get(args.session_id, turnId) as { replaces_turn_id: string | null } | null;
  if (replaced !== null && replaced.replaces_turn_id !== null) {
    db.query(
      "UPDATE transcript_messages SET superseded_at = ? " +
        "WHERE session_id = ? AND turn_id = ?",
    ).run(
      args.payload["finished_at"] as string,
      args.session_id,
      replaced.replaces_turn_id,
    );
  }
}

function projectUsage(
  db: Database,
  args: { session_id: string; row: EventRow; payload: JsonObj },
): void {
  const usage = objectJson(db, String(args.payload["usage_ref"]));
  const message = db
    .query(
      "SELECT envelope_json FROM transcript_messages " +
        "WHERE session_id = ? AND message_id = ?",
    )
    .get(args.session_id, args.row.message_id) as {
    envelope_json: string;
  } | null;
  if (message === null) return;
  const envelope = JSON.parse(message.envelope_json) as JsonObj;
  const metadata = {
    ...((envelope["metadata"] as JsonObj | null | undefined) ?? {}),
  };
  metadata[TURN_USAGE_META_KEY] = usage;
  const { content: _content, ...rest } = envelope;
  void _content;
  db.query(
    "UPDATE transcript_messages SET envelope_json = ? " +
      "WHERE session_id = ? AND message_id = ?",
  ).run(
    canonicalJson({ ...rest, metadata }),
    args.session_id,
    args.row.message_id,
  );
  db.query(
    "INSERT INTO projection_turn_usage VALUES (?, ?, ?, ?) " +
      "ON CONFLICT(session_id, turn_id) DO UPDATE SET " +
      "usage_json=excluded.usage_json, event_seq=excluded.event_seq",
  ).run(
    args.session_id,
    args.row.turn_id,
    canonicalJson(usage),
    Number(args.row.seq),
  );
}

function projectConversationEvent(
  db: Database,
  args: { session_id: string; row: EventRow; payload: JsonObj },
): JsonObj | null {
  const eventType = args.row.event_type;
  if (eventType === "turn.started") {
    db.query(
      "INSERT INTO transcript_turns(" +
        "session_id, turn_seq, turn_id, status, " +
        "replaces_turn_id, created_at) VALUES (?, ?, ?, 'running', ?, ?)",
    ).run(
      args.session_id,
      Number(args.payload["turn_seq"]),
      args.row.turn_id,
      (args.payload["replaces_turn_id"] as string | null) ?? null,
      args.payload["created_at"] as string,
    );
    return null;
  }
  if (eventType === "message.committed") {
    projectMessage(db, args);
  } else if (
    eventType === "turn.completed" ||
    eventType === "turn.failed" ||
    eventType === "turn.cancelled"
  ) {
    projectTerminal(db, args);
  } else if (eventType === "turn.excluded") {
    db.query(
      "DELETE FROM transcript_turns WHERE session_id = ? AND turn_id = ?",
    ).run(args.session_id, args.row.turn_id);
  } else if (eventType === "turn.usage_attached") {
    projectUsage(db, args);
  } else if (eventType === "runtime.committed") {
    return args.payload;
  }
  return null;
}

export function rebuildProjections(db: Database): void {
  const rows = db
    .query("SELECT * FROM event_log ORDER BY seq")
    .all() as EventRow[];
  const [sessionId, storageId, userId, channel] = sessionIdentity(rows);
  db.exec("DELETE FROM transcript_blocks");
  db.exec("DELETE FROM transcript_messages");
  db.exec("DELETE FROM projection_turn_usage");
  db.exec("DELETE FROM turn_context_revision");
  db.exec("DELETE FROM transcript_turns");
  db.exec("DELETE FROM session_runtime");
  db.exec("DELETE FROM current_context_revision");
  db.query(
    "UPDATE transcript_sessions SET next_turn_seq = 1 WHERE session_id = ?",
  ).run(sessionId);
  let latestRuntime: JsonObj | null = null;
  db.exec(
    "CREATE TEMP TABLE IF NOT EXISTS rebuild_recall(" +
      "seq INTEGER PRIMARY KEY, content_hash TEXT NOT NULL)",
  );
  db.exec("DELETE FROM rebuild_recall");
  let lastSeq = 0;
  for (const row of rows) {
    lastSeq = Number(row.seq);
    const payload = JSON.parse(row.payload_json) as JsonObj;
    const eventType = row.event_type;
    if (eventType === "recall.entry_committed") {
      db.query("INSERT OR REPLACE INTO rebuild_recall VALUES (?, ?)").run(
        Number(payload["source_seq"]),
        String(payload["entry_ref"]),
      );
    } else if (eventType === "recall.entries_purged") {
      const purge = objectJson(db, String(payload["purge_ref"])) as {
        seqs: number[];
      };
      const stmt = db.query("DELETE FROM rebuild_recall WHERE seq = ?");
      for (const seq of purge.seqs) stmt.run(Number(seq));
    } else {
      const runtime = projectConversationEvent(db, {
        session_id: sessionId,
        row,
        payload,
      });
      if (runtime !== null) latestRuntime = runtime;
    }
  }
  const maxRow = db
    .query(
      "SELECT COALESCE(MAX(turn_seq), 0) AS m FROM transcript_turns " +
        "WHERE session_id = ?",
    )
    .get(sessionId) as { m: number | bigint };
  db.query(
    "UPDATE transcript_sessions SET storage_id = ?, user_id = ?, " +
      "channel = ?, next_turn_seq = ? WHERE session_id = ?",
  ).run(storageId, userId, channel, Number(maxRow.m) + 1, sessionId);
  if (latestRuntime !== null) {
    const revisionId = String(latestRuntime["revision_id"]);
    const revision = db
      .query(
        "SELECT context_generation, current_usage_json, created_at " +
          "FROM context_revisions WHERE session_id = ? AND revision_id = ?",
      )
      .get(sessionId, revisionId) as {
      context_generation: number | bigint;
      current_usage_json: string | null;
      created_at: string;
    } | null;
    if (revision === null) throw new Error("runtime revision is missing");
    db.query("INSERT INTO current_context_revision VALUES (?, ?)").run(
      sessionId,
      revisionId,
    );
    const state = readRevisionState(db, {
      session_id: sessionId,
      revision_id: revisionId,
    });
    db.query("INSERT INTO session_runtime VALUES (?, ?, ?, ?, ?)").run(
      sessionId,
      Number(revision.context_generation),
      canonicalJson(state),
      revision.current_usage_json,
      revision.created_at,
    );
  }
  const recallTable = db
    .query(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' " +
        "AND name = 'conversation_history'",
    )
    .get();
  if (recallTable !== null) {
    db.exec("DELETE FROM conversation_history");
    const columns = [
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
    ];
    const recallRows = db
      .query("SELECT seq, content_hash FROM rebuild_recall ORDER BY seq")
      .all() as Array<{ seq: number | bigint; content_hash: string }>;
    const insert = db.query(
      "INSERT INTO conversation_history(seq, " +
        columns.join(", ") +
        ") VALUES (" +
        ["?", ...columns.map(() => "?")].join(", ") +
        ")",
    );
    for (const recallRow of recallRows) {
      const value = objectJson(db, String(recallRow.content_hash)) as JsonObj;
      insert.run(
        Number(recallRow.seq),
        ...columns.map((column) => (value[column] ?? null) as never),
      );
    }
    const fts = db
      .query(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' " +
          "AND name = 'conversation_history_fts'",
      )
      .get();
    if (fts !== null) {
      db.query(
        "INSERT INTO conversation_history_fts" +
          "(conversation_history_fts) VALUES('rebuild')",
      ).run();
    }
  }
  db.exec("DROP TABLE rebuild_recall");
  const timestamp = new Date()
    .toISOString()
    .replace(/(\.\d{3})Z$/, "$1000+00:00");
  db.query(
    "INSERT INTO projection_watermarks VALUES ('conversation', 1, ?, ?) " +
      "ON CONFLICT(projector_name) DO UPDATE SET " +
      "last_event_seq=excluded.last_event_seq, " +
      "updated_at=excluded.updated_at",
  ).run(lastSeq, timestamp);
}
