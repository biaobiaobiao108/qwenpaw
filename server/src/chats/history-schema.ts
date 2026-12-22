// Port of the schema-initialization subset of
// agents/context/scroll/history.py (_init_schema, _migrate_schema,
// _init_fts, _validate_history_columns). The full recall runtime
// (append/search/purge) lands with the Scroll context slice; the
// fork path only needs these tables to exist in the target file.
import type { Database } from "bun:sqlite";

export const HISTORY_SCHEMA_VERSION = 1;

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

export function validateHistoryColumns(db: Database): Set<string> {
  const rows = db
    .query("PRAGMA table_info(conversation_history)")
    .all() as Array<{ name: string; type: string; pk: number | bigint }>;
  const columns = new Set(rows.map((r) => String(r.name)));
  const missing = ["seq", "session_id", "kind"].filter((c) => !columns.has(c));
  if (missing.length > 0) {
    throw new Error(
      `history schema is missing required column(s): ${[...missing].sort().join(", ")}`,
    );
  }
  const primaryKey = rows
    .filter((r) => Number(r.pk) > 0)
    .map((r) => [String(r.name), String(r.type).toUpperCase()] as const);
  const indexedPrimaryKey = (
    db.query("PRAGMA index_list(conversation_history)").all() as Array<{
      origin?: string;
    }>
  ).some((r) => r.origin === "pk");
  if (
    primaryKey.length !== 1 ||
    primaryKey[0]?.[0] !== "seq" ||
    primaryKey[0]?.[1] !== "INTEGER" ||
    indexedPrimaryKey
  ) {
    throw new Error(
      "history seq must be an INTEGER PRIMARY KEY alias for rowid",
    );
  }
  return columns;
}

export function initializeHistorySchema(db: Database): boolean {
  const versionRow = db.query("PRAGMA user_version").get() as {
    user_version: number | bigint;
  } | null;
  const version = versionRow ? Number(versionRow.user_version) : 0;
  if (version > HISTORY_SCHEMA_VERSION) {
    throw new Error(
      `history schema version ${version} is newer than supported version ${HISTORY_SCHEMA_VERSION}`,
    );
  }
  let ftsAvailable: boolean;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(
      "CREATE TABLE IF NOT EXISTS conversation_history (" +
        "seq INTEGER PRIMARY KEY AUTOINCREMENT, " +
        "session_id TEXT NOT NULL, agent_id TEXT, kind TEXT NOT NULL, " +
        "role TEXT, name TEXT, content TEXT, tool_call_id TEXT, " +
        "tool_input TEXT, tool_state TEXT, headline TEXT, blocks TEXT, " +
        "metadata TEXT, created_at TEXT, dedup_key TEXT)",
    );
    const columns = validateHistoryColumns(db);
    for (const [name, ddl] of Object.entries(OPTIONAL_COLUMNS)) {
      if (!columns.has(name)) {
        db.exec(`ALTER TABLE conversation_history ADD COLUMN ${name} ${ddl}`);
      }
    }
    db.exec(
      "CREATE INDEX IF NOT EXISTS ch_session ON conversation_history(session_id); " +
        "CREATE INDEX IF NOT EXISTS ch_agent ON conversation_history(agent_id); " +
        "CREATE INDEX IF NOT EXISTS ch_kind ON conversation_history(kind); " +
        "CREATE INDEX IF NOT EXISTS ch_created_at ON conversation_history(created_at); " +
        "CREATE UNIQUE INDEX IF NOT EXISTS ux_dedup " +
        "ON conversation_history(session_id, dedup_key); " +
        "CREATE TABLE IF NOT EXISTS history_migrations (" +
        "agent_id TEXT NOT NULL, migration_key TEXT NOT NULL, " +
        "completed_at TEXT NOT NULL, PRIMARY KEY (agent_id, migration_key))",
    );
    try {
      const existed = db
        .query(
          "SELECT 1 FROM sqlite_master WHERE type='table' " +
            "AND name='conversation_history_fts'",
        )
        .get();
      db.exec(
        "CREATE VIRTUAL TABLE IF NOT EXISTS conversation_history_fts " +
          "USING fts5(content, content='conversation_history', " +
          "content_rowid='seq', tokenize='porter unicode61')",
      );
      if (existed === null) {
        db.exec(
          "INSERT INTO conversation_history_fts(conversation_history_fts) VALUES('rebuild')",
        );
      }
      ftsAvailable = true;
    } catch (exc) {
      if (
        !(exc instanceof Error) ||
        !exc.message.toLowerCase().includes("no such module: fts5")
      ) {
        throw exc;
      }
      ftsAvailable = false;
    }
    if (version !== HISTORY_SCHEMA_VERSION) {
      db.exec(`PRAGMA user_version=${HISTORY_SCHEMA_VERSION}`);
    }
    db.exec("COMMIT");
  } catch (exc) {
    try {
      db.exec("ROLLBACK");
    } catch {
      void 0;
    }
    throw exc;
  }
  return ftsAvailable;
}
