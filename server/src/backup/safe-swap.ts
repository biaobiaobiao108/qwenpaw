import { Database } from "bun:sqlite";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  extractEntryToFile,
  readCentralDirectory,
  MAX_TOTAL_UNCOMPRESSED_BYTES,
  type ZipEntryInfo,
} from "./zip.ts";
const TMP_SUFFIX = ".restore_tmp";
const OLD_SUFFIX = ".restore_old";
const OLD_CONTENT_DIR = ".qwenpaw_restore_old";
const STATE_FILE = ".qwenpaw_restore_state";
const STATE_TMP_FILE = ".qwenpaw_restore_state.tmp";
const NEW_CONTENT_DIR = ".qwenpaw_restore_new";
const RESERVED_NAMES = new Set([
  OLD_CONTENT_DIR,
  NEW_CONTENT_DIR,
  STATE_FILE,
  STATE_TMP_FILE,
]);

// SQLite releases the exclusive lock even on SIGKILL. Never unlink a live lock database.
export class RestoreProcessLock {
  private db: Database | null = null;
  constructor(private readonly workingDir: string) {}
  acquire(): void {
    if (this.db) throw new Error("Restore already in progress");
    mkdirSync(this.workingDir, { recursive: true });
    const db = new Database(join(this.workingDir, ".qwenpaw_restore.sqlite"));
    try {
      db.run("PRAGMA busy_timeout=0");
      db.run("BEGIN EXCLUSIVE");
      this.db = db;
    } catch (error) {
      db.close();
      throw new Error("Cannot acquire restore lock", { cause: error });
    }
  }
  release(): void {
    this.db?.close();
    this.db = null;
  }
}
export function tmpSibling(dst: string): string {
  return dst + TMP_SUFFIX;
}
function oldSibling(dst: string): string {
  return dst + OLD_SUFFIX;
}
function rmTree(path: string): void {
  rmSync(path, { recursive: true, force: true });
}
function moveChildren(src: string, dst: string): void {
  for (const name of readdirSync(src)) {
    if (!RESERVED_NAMES.has(name)) renameSync(join(src, name), join(dst, name));
  }
}
function writeAtomic(path: string, contents: string): void {
  writeFileSync(path + ".tmp", contents, { mode: 0o600 });
  renameSync(path + ".tmp", path);
}
function recoverMount(dst: string, committed: boolean): void {
  const path = join(dst, STATE_FILE);
  if (!existsSync(path)) return;
  const state = readFileSync(path, "utf8").trim();
  const old = join(dst, OLD_CONTENT_DIR);
  if (committed || state === "committed") {
    rmTree(old);
  } else {
    if (state === "installing_new") {
      if (!existsSync(old)) throw Error("Missing rollback directory: " + old);
      for (const name of readdirSync(dst)) {
        if (!RESERVED_NAMES.has(name)) rmTree(join(dst, name));
      }
      // A second interruption during rollback must preserve already restored children.
      writeAtomic(path, "evacuating_old");
    } else if (state !== "evacuating_old")
      throw Error("Unknown restore state: " + state);
    if (existsSync(old)) {
      moveChildren(old, dst);
      rmTree(old);
    }
  }
  unlinkSync(path);
}
export function discardTmp(dst: string): void {
  rmTree(tmpSibling(dst));
  if (existsSync(dst) && statSync(dst).isDirectory())
    rmTree(join(dst, NEW_CONTENT_DIR));
}
export function cleanupStaleRestoreArtifacts(dst: string): void {
  const old = oldSibling(dst);
  if (existsSync(old)) {
    if (!existsSync(dst)) renameSync(old, dst);
    else rmTree(old);
  }
  if (existsSync(dst) && statSync(dst).isDirectory()) recoverMount(dst, false);
  discardTmp(dst);
}

interface RestoreTarget {
  dst: string;
  existed: boolean;
  inside: boolean;
  stagedInode: number;
}
interface RestoreJournal {
  committed: boolean;
  targets: RestoreTarget[];
}
const JOURNAL = ".qwenpaw_restore.json";
function finishRestore(path: string, journal: RestoreJournal): void {
  const errors: unknown[] = [];
  for (const { dst, existed, inside, stagedInode } of [
    ...journal.targets,
  ].reverse()) {
    try {
      const old = oldSibling(dst);
      if (inside) {
        recoverMount(dst, journal.committed);
      } else if (journal.committed) {
        rmTree(old);
      } else if (existsSync(old)) {
        rmTree(dst);
        renameSync(old, dst);
      } else if (
        !existed &&
        existsSync(dst) &&
        statSync(dst).ino === stagedInode
      ) {
        rmTree(dst);
      }
      discardTmp(dst);
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length)
    throw new AggregateError(errors, "Restore cleanup incomplete: " + path);
  unlinkSync(path);
}
export function recoverRestore(workingDir: string): void {
  const path = join(workingDir, JOURNAL);
  if (existsSync(path))
    finishRestore(path, JSON.parse(readFileSync(path, "utf8")));
}
function install({ dst, inside, existed }: RestoreTarget): void {
  if (inside) {
    const state = join(dst, STATE_FILE);
    const old = join(dst, OLD_CONTENT_DIR);
    writeAtomic(state, "evacuating_old");
    mkdirSync(old, { mode: 0o700 });
    moveChildren(dst, old);
    writeAtomic(state, "installing_new");
    moveChildren(join(dst, NEW_CONTENT_DIR), dst);
  } else {
    if (existed) renameSync(dst, oldSibling(dst));
    renameSync(tmpSibling(dst), dst);
  }
}
export function commitRestore(
  workingDir: string,
  destinations: string[],
  reloadSecrets?: () => void,
): void {
  const path = join(workingDir, JOURNAL);
  if (existsSync(path)) throw Error("Pending restore recovery: " + path);
  const targets = destinations.map((dst) => {
    const existed = existsSync(dst);
    const inside =
      existed &&
      statSync(dst).isDirectory() &&
      existsSync(join(dst, NEW_CONTENT_DIR));
    if (!inside && !existsSync(tmpSibling(dst)))
      throw Error("Missing staged restore: " + dst);
    if (existsSync(oldSibling(dst))) throw Error("Pending restore: " + dst);
    const stagedInode = statSync(
      inside ? join(dst, NEW_CONTENT_DIR) : tmpSibling(dst),
    ).ino;
    return { dst, existed, inside, stagedInode };
  });
  const journal = { targets, committed: false };
  writeAtomic(path, JSON.stringify(journal));
  let reloading = false;
  try {
    for (const target of targets) install(target);
    reloading = true;
    reloadSecrets?.();
    writeAtomic(path, JSON.stringify({ ...journal, committed: true }));
  } catch (error) {
    try {
      finishRestore(path, journal);
      if (reloading) reloadSecrets?.();
    } catch (rollbackError) {
      throw new AggregateError(
        [error, rollbackError],
        "Restore and rollback failed",
        { cause: rollbackError },
      );
    }
    throw error;
  }
  try {
    finishRestore(path, { ...journal, committed: true });
  } catch (error) {
    console.error("Restore committed, cleanup will retry on startup", error);
  }
}
export async function extractToTmp(opts: {
  zipPath: string;
  entries: ZipEntryInfo[];
  prefix: string;
  dst: string;
  zipSlipBase?: string;
  dirMode?: number;
}): Promise<string> {
  const zipSlipBase = resolve(opts.zipSlipBase ?? opts.dst);
  const { dst } = opts;
  const inside =
    existsSync(dst) &&
    (opts.dirMode !== undefined ||
      statSync(dst).dev !== statSync(dirname(dst)).dev ||
      isLinuxMount(dst));
  const tmpDst = inside ? join(dst, NEW_CONTENT_DIR) : tmpSibling(dst);
  mkdirSync(tmpDst, { recursive: true, mode: opts.dirMode });
  try {
    if (opts.dirMode !== undefined) chmodSync(tmpDst, opts.dirMode);
    let producedTotal = 0;
    for (const entry of opts.entries) {
      if (entry.isDir || !entry.name.startsWith(opts.prefix)) continue;
      const rel = entry.name.slice(opts.prefix.length);
      const first = rel.split("/")[0] ?? "";
      if (RESERVED_NAMES.has(first)) {
        console.warn(`Skipping reserved restore path in backup: ${rel}`);
        continue;
      }
      const logical = resolve(zipSlipBase, rel);
      if (logical !== zipSlipBase && !logical.startsWith(zipSlipBase + "/")) {
        console.warn(`Skipping suspicious path in backup: ${entry.name}`);
        continue;
      }
      const target = join(tmpDst, rel);
      mkdirSync(dirname(target), { recursive: true });
      const { size } = await extractEntryToFile(opts.zipPath, entry, target, {
        maxBytes: MAX_TOTAL_UNCOMPRESSED_BYTES - producedTotal,
      });
      producedTotal += size;
    }
    return tmpDst;
  } catch (error) {
    rmTree(tmpDst);
    throw error;
  }
}
// Bind mounts can share the parent's device number.
function isLinuxMount(dst: string): boolean {
  if (process.platform !== "linux" || !existsSync("/proc/self/mountinfo"))
    return false;
  const absolute = resolve(dst);
  return readFileSync("/proc/self/mountinfo", "utf8")
    .split("\n")
    .some(
      (line) =>
        line
          .split(" ")[4]
          ?.replace(/\\([0-7]{3})/g, (_, n) =>
            String.fromCharCode(parseInt(n, 8)),
          ) === absolute,
    );
}
export function dedupeRestoreTargets(targets: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const target of targets) {
    const key = resolve(target);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(target);
  }
  return out;
}
export function assertDirectoryRenamable(_dst: string): void {
  return;
}
export function findBusyRestorePaths(_dst: string): string[] {
  return [];
}
export function readZipEntries(zipPath: string): Promise<ZipEntryInfo[]> {
  return readCentralDirectory(zipPath);
}
export function baseNameOf(path: string): string {
  return basename(path);
}
