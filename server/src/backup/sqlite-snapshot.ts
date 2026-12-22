// In-process port of backup/_ops/sqlite_snapshot.py staging. Python
// runs a subprocess worker so opening a database cannot release
// the app process's POSIX locks; the TS server holds no sqlite
// locks of its own here, and VACUUM INTO from a readonly
// connection needs no writes to the source. Cancellation is
// cooperative between entries, matching the parent-side polling.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { snapshotSqliteDatabase } from "./history.ts";
const SIDECARS = ["-wal", "-shm", "-journal"];
const SQLITE_HEADER = Buffer.from("SQLite format 3\u0000", "utf8");
export interface StageResult {
  snapshots: Map<string, string>;
  sidecars: Set<string>;
}
export function stageWorkspaceFiles(opts: {
  entries: string[];
  stagingDir: string;
  isCancelled?: () => boolean;
}): StageResult | null {
  if (opts.isCancelled?.()) return null;
  if (opts.entries.length === 0) {
    return { snapshots: new Map(), sidecars: new Set() };
  }
  mkdirSync(opts.stagingDir, { recursive: true });
  const snapshots = new Map<string, string>();
  const sidecars: string[] = [];
  const databases: Array<{ source: string; destination: string }> = [];
  opts.entries.forEach((entry, index) => {
    if (sidecars.includes(entry)) return;
    const destination = join(opts.stagingDir, String(index));
    const lower = entry.toLowerCase();
    const databaseSuffix =
      lower.endsWith(".db") ||
      lower.endsWith(".sqlite") ||
      lower.endsWith(".sqlite3");
    let candidate = SIDECARS.some((suffix) => existsSync(entry + suffix));
    try {
      const content = readFileSync(entry);
      const header = content.subarray(0, 16) as Buffer;
      candidate =
        candidate ||
        header.equals(SQLITE_HEADER) ||
        (header.length === 0 && databaseSuffix);
      if (!candidate) {
        writeFileSync(destination, content);
      }
    } catch (exc) {
      if (candidate || databaseSuffix) throw exc;
      return;
    }
    if (candidate) {
      databases.push({ source: entry, destination });
      for (const suffix of SIDECARS) sidecars.push(entry + suffix);
    }
    snapshots.set(entry, destination);
  });
  for (const { source, destination } of databases) {
    if (opts.isCancelled?.()) return null;
    snapshotSqliteDatabase(resolve(source), destination);
  }
  for (const sidecar of sidecars) snapshots.delete(sidecar);
  return { snapshots, sidecars: new Set(sidecars) };
}
