// Port of backup/_utils/history_sqlite.py plus the scroll history
// database validation backup relies on. Validation mirrors
// agents/context/scroll/history.py: quick_check plus schema
// columns, seq as rowid-alias INTEGER PRIMARY KEY.
import { Database } from "bun:sqlite";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
export const DEFAULT_HISTORY_DB_FILENAME = "history.db";
export const SQLITE_SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"];
const HISTORY_SCHEMA_VERSION = 1;
function normalizeHistoryDbFilename(value: string): string {
  if (!value || !value.trim()) {
    throw new Error("history db_filename must be a non-empty path");
  }
  const raw = value.trim().replaceAll("\\", "/");
  const parts = raw.split("/").filter((part) => part !== "" && part !== ".");
  const name = parts[parts.length - 1] ?? "";
  if (!name || name === ".." || raw.includes("\u0000")) {
    throw new Error("history db_filename must name a file");
  }
  return parts.join("/") || name;
}
export function resolveHistoryDbPath(
  workspaceDir: string,
  filename: string,
): string {
  const normalized = normalizeHistoryDbFilename(filename);
  const expanded = normalized.startsWith("~/")
    ? join(process.env.HOME ?? "", normalized.slice(2))
    : normalized;
  if (expanded.startsWith("/")) return resolve(expanded);
  return resolve(join(workspaceDir, expanded));
}
export function configuredHistoryDbPath(
  workspaceDir: string,
  opts: { configPath?: string } = {},
): string {
  let filename = DEFAULT_HISTORY_DB_FILENAME;
  const agentJson = opts.configPath ?? join(workspaceDir, "agent.json");
  if (existsSync(agentJson)) {
    try {
      const data = JSON.parse(readFileSync(agentJson, "utf8")) as Record<
        string,
        unknown
      >;
      const configured = (
        (
          (data.running as Record<string, unknown> | undefined)
            ?.light_context_config as Record<string, unknown> | undefined
        )?.scroll_config as Record<string, unknown> | undefined
      )?.db_filename;
      if (typeof configured === "string" && configured.trim()) {
        filename = configured;
      }
    } catch {
      console.warn(
        `Could not read history DB path from ${agentJson}; using ${filename}`,
      );
    }
  }
  return resolveHistoryDbPath(resolve(workspaceDir), filename);
}
function existsOrSymlink(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}
export function archiveHistoryDbFilename(
  workspaceDir: string,
  dbPath: string,
): string {
  const workspace = resolve(workspaceDir);
  const rel = relative(workspace, resolve(dbPath));
  if (rel && !rel.startsWith(".." + sep) && rel !== "..") {
    return rel.split(sep).join("/");
  }
  let filename = DEFAULT_HISTORY_DB_FILENAME;
  let index = 0;
  while (
    ["", ...SQLITE_SIDECAR_SUFFIXES].some((suffix) =>
      existsOrSymlink(join(workspace, filename + suffix)),
    )
  ) {
    index += 1;
    filename = `history-${index}.db`;
  }
  return filename;
}
export function historyAgentConfigBytes(
  content: Uint8Array,
  archiveFilename: string,
): Uint8Array {
  let data: unknown;
  try {
    data = JSON.parse(Buffer.from(content).toString("utf8")) as unknown;
  } catch {
    return content;
  }
  let cursor: unknown = data;
  for (const key of ["running", "light_context_config", "scroll_config"]) {
    if (
      typeof cursor !== "object" ||
      cursor === null ||
      Array.isArray(cursor)
    ) {
      return content;
    }
    cursor = (cursor as Record<string, unknown>)[key];
  }
  if (typeof cursor === "object" && cursor !== null && !Array.isArray(cursor)) {
    (cursor as Record<string, unknown>).db_filename = archiveFilename;
    return Buffer.from(JSON.stringify(data, null, 2), "utf8");
  }
  return content;
}
export function validateHistoryDatabase(
  dbPath: string,
  opts: { checkIntegrity?: boolean } = {},
): number {
  const checkIntegrity = opts.checkIntegrity ?? true;
  if (!existsSync(dbPath)) {
    throw new Error(`history database not found: ${dbPath}`);
  }
  const db = new Database(dbPath, { readonly: true });
  try {
    if (checkIntegrity) {
      const row = db.query("PRAGMA quick_check").get() as Record<
        string,
        unknown
      > | null;
      const result = row ? String(Object.values(row)[0] ?? "") : "";
      if (result !== "ok") {
        throw new Error(`quick_check failed: ${result || "no result"}`);
      }
    }
    const versionRow = db.query("PRAGMA user_version").get() as Record<
      string,
      unknown
    > | null;
    const version = versionRow ? Number(Object.values(versionRow)[0] ?? 0) : 0;
    if (version > HISTORY_SCHEMA_VERSION) {
      throw new Error(
        `history schema version ${version} is newer than supported version ${HISTORY_SCHEMA_VERSION}`,
      );
    }
    const rows = db
      .query("PRAGMA table_info(conversation_history)")
      .all() as Array<{
      name: string;
      type: string;
      pk: number;
    }>;
    const columns = new Set(rows.map((row) => String(row.name)));
    const required = ["seq", "session_id", "kind"];
    const missing = required.filter((name) => !columns.has(name));
    if (missing.length > 0) {
      throw new Error(
        `history schema is missing required column(s): ${[...missing].sort().join(", ")}`,
      );
    }
    const primaryKey = rows
      .filter((row) => Number(row.pk) > 0)
      .map((row) => [String(row.name), String(row.type).toUpperCase()]);
    const indexes = db
      .query("PRAGMA index_list(conversation_history)")
      .all() as Array<{
      name: string;
      origin: string;
    }>;
    const indexedPrimaryKey = indexes.some((row) => row.origin === "pk");
    if (
      primaryKey.length !== 1 ||
      primaryKey[0]![0] !== "seq" ||
      primaryKey[0]![1] !== "INTEGER" ||
      indexedPrimaryKey
    ) {
      throw new Error(
        "history seq must be an INTEGER PRIMARY KEY alias for rowid",
      );
    }
    return version;
  } finally {
    db.close();
  }
}
export function backupHistoryDatabase(
  sourcePath: string,
  destinationPath: string,
): string {
  const source = resolve(sourcePath);
  if (resolve(destinationPath) === source) {
    throw new Error("history backup destination must differ from source");
  }
  if (existsSync(destinationPath)) {
    throw new Error(`history backup destination exists: ${destinationPath}`);
  }
  const db = new Database(source, { readonly: true });
  try {
    const escaped = resolve(destinationPath).replaceAll("'", "''");
    db.exec(`VACUUM INTO '${escaped}'`);
  } finally {
    db.close();
  }
  const snapshot = new Database(destinationPath);
  try {
    snapshot.exec("PRAGMA journal_mode=DELETE");
  } finally {
    snapshot.close();
  }
  validateHistoryDatabase(destinationPath, { checkIntegrity: true });
  return destinationPath;
}
export function snapshotSqliteDatabase(
  sourcePath: string,
  destinationPath: string,
): void {
  const db = new Database(sourcePath, { readonly: true });
  try {
    const escaped = resolve(destinationPath).replaceAll("'", "''");
    db.exec(`VACUUM INTO '${escaped}'`);
    const check = checkQuick(db);
    void check;
  } finally {
    db.close();
  }
  const dest = new Database(destinationPath);
  try {
    const row = dest.query("PRAGMA quick_check").get() as Record<
      string,
      unknown
    > | null;
    const result = row ? String(Object.values(row)[0] ?? "") : "";
    if (result !== "ok") {
      throw new Error(`Invalid SQLite snapshot for ${sourcePath}: ${result}`);
    }
    dest.exec("PRAGMA journal_mode=DELETE");
  } finally {
    dest.close();
  }
}
function checkQuick(db: Database): string {
  const row = db.query("PRAGMA quick_check").get() as Record<
    string,
    unknown
  > | null;
  return row ? String(Object.values(row)[0] ?? "") : "";
}
