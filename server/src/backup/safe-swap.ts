// Port of backup/_utils/safe_swap.py plus the mount-point content
// swap fallback from _mount_swap.py. Three-phase protocol per
// target: extract into sibling .restore_tmp, rename old to
// .restore_old then tmp into place, delete old. Mount points and
// EBUSY/EXDEV renames fall back to swapping children in place with
// a state file so startup cleanup can roll back. The cross-process
// flock becomes an O_EXCL lock file with the same timeout env;
// Windows busy-target probes are no-ops off Windows, as in Python.
import {
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  closeSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  extractEntryToFile,
  readCentralDirectory,
  type ZipEntryInfo,
} from "./zip.ts";
const TMP_SUFFIX = ".restore_tmp";
const OLD_SUFFIX = ".restore_old";
const LOCK_FILE = ".qwenpaw_restore.lock";
const OLD_CONTENT_DIR = ".qwenpaw_restore_old";
const STATE_FILE = ".qwenpaw_restore_state";
const STATE_TMP_FILE = ".qwenpaw_restore_state.tmp";
const RESERVED_NAMES = new Set([OLD_CONTENT_DIR, STATE_FILE, STATE_TMP_FILE]);
function restoreLockTimeoutSeconds(): number {
  const raw = process.env.QWENPAW_RESTORE_LOCK_TIMEOUT_SECONDS;
  if (!raw) return 300;
  const parsed = Number.parseFloat(raw);
  return Number.isNaN(parsed) ? 300 : Math.max(parsed, 1);
}
function sleepSyncMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
export class RestoreProcessLock {
  private fd: number | null = null;
  private lockPath: string;
  private token = "";
  constructor(workingDir: string) {
    this.lockPath = join(workingDir, LOCK_FILE);
  }
  acquire(): void {
    mkdirSync(dirname(this.lockPath), { recursive: true });
    const deadline = Date.now() + restoreLockTimeoutSeconds() * 1000;
    const token = `${process.pid}:${Date.now()}:${Math.random()}`;
    for (;;) {
      try {
        this.fd = openSync(this.lockPath, "wx");
        writeFileSync(this.fd, token, "utf8");
        this.token = token;
        return;
      } catch (exc) {
        if ((exc as NodeJS.ErrnoException).code !== "EEXIST") throw exc;
        if (Date.now() >= deadline) {
          throw new Error(
            `Timed out waiting to acquire restore lock after ${restoreLockTimeoutSeconds()}s: ${this.lockPath}. Another restore or startup cleanup may still be running; set QWENPAW_RESTORE_LOCK_TIMEOUT_SECONDS to wait longer.`,
            { cause: exc },
          );
        }
        sleepSyncMs(100);
      }
    }
  }
  release(): void {
    if (this.fd !== null) {
      try {
        closeSync(this.fd);
      } catch {
        void 0;
      }
      this.fd = null;
    }
    try {
      const current = readFileSync(this.lockPath, "utf8");
      if (current === this.token) unlinkSync(this.lockPath);
    } catch {
      void 0;
    }
  }
}
export function tmpSibling(dst: string): string {
  return dst + TMP_SUFFIX;
}
export function oldSibling(dst: string): string {
  return dst + OLD_SUFFIX;
}
function rmTree(path: string): void {
  rmSync(path, { recursive: true, force: true });
}
function moveChildren(
  srcDir: string,
  dstDir: string,
  skipReserved = false,
): void {
  mkdirSync(dstDir, { recursive: true });
  for (const name of readdirSync(srcDir)) {
    if (skipReserved && RESERVED_NAMES.has(name)) continue;
    renameSync(join(srcDir, name), join(dstDir, name));
  }
}
function removeChildren(dir: string, skipReserved = false): void {
  for (const name of readdirSync(dir)) {
    if (skipReserved && RESERVED_NAMES.has(name)) continue;
    rmTree(join(dir, name));
  }
}
function isMountPoint(path: string): boolean {
  try {
    const stat = statSync(path);
    const parent = statSync(dirname(path));
    return stat.dev !== parent.dev;
  } catch {
    return false;
  }
}
function writeSwapState(dst: string, state: string): void {
  const tmp = join(dst, STATE_TMP_FILE);
  writeFileSync(tmp, state + "\n", "utf8");
  renameSync(tmp, join(dst, STATE_FILE));
}
function readSwapState(dst: string): string | null {
  try {
    const text = readFileSync(join(dst, STATE_FILE), "utf8").trim();
    return ["evacuating_old", "installing_new", "committed"].includes(text)
      ? text
      : null;
  } catch {
    return null;
  }
}
function swapMountPointContents(dst: string, tmpDst: string): void {
  const oldContent = join(dst, OLD_CONTENT_DIR);
  writeSwapState(dst, "evacuating_old");
  mkdirSync(oldContent, { recursive: true });
  moveChildren(dst, oldContent, true);
  writeSwapState(dst, "installing_new");
  moveChildren(tmpDst, dst, true);
  writeSwapState(dst, "committed");
  rmTree(oldContent);
  rmTree(tmpDst);
  try {
    unlinkSync(join(dst, STATE_FILE));
  } catch {
    void 0;
  }
}
function recoverMountPointSwap(dst: string, _tmpDst: string): void {
  const state = readSwapState(dst);
  if (!state) return;
  const oldContent = join(dst, OLD_CONTENT_DIR);
  if (state === "evacuating_old") {
    if (existsSync(oldContent)) {
      moveChildren(oldContent, dst, true);
      rmTree(oldContent);
    }
  } else if (state === "installing_new") {
    removeChildren(dst, true);
    if (existsSync(oldContent)) {
      moveChildren(oldContent, dst, true);
      rmTree(oldContent);
    }
  } else {
    rmTree(oldContent);
  }
  try {
    unlinkSync(join(dst, STATE_FILE));
  } catch {
    void 0;
  }
}
export function cleanupStaleRestoreArtifacts(baseDir: string): void {
  const tmp = tmpSibling(baseDir);
  const old = oldSibling(baseDir);
  if (existsSync(old) && !existsSync(baseDir)) {
    try {
      renameSync(old, baseDir);
      console.warn(`Recovered ${baseDir} from stale ${OLD_SUFFIX} artifact`);
    } catch {
      return;
    }
  }
  if (existsSync(tmp)) {
    try {
      rmTree(tmp);
      console.warn(`Removed stale ${TMP_SUFFIX} artifact: ${tmp}`);
    } catch {
      void 0;
    }
  }
  if (existsSync(old)) {
    try {
      rmTree(old);
      console.warn(`Removed stale ${OLD_SUFFIX} artifact: ${old}`);
    } catch {
      void 0;
    }
  }
  if (existsSync(baseDir)) recoverMountPointSwap(baseDir, tmp);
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
  const tmpDst = tmpSibling(opts.dst);
  if (existsSync(tmpDst)) rmTree(tmpDst);
  mkdirSync(tmpDst, { recursive: true, mode: opts.dirMode });
  if (opts.dirMode !== undefined) {
    const { chmodSync } = await import("node:fs");
    try {
      chmodSync(tmpDst, opts.dirMode);
    } catch {
      void 0;
    }
  }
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
    await extractEntryToFile(opts.zipPath, entry, target);
  }
  return tmpDst;
}
export function commitTmp(dst: string): void {
  const tmpDst = tmpSibling(dst);
  const oldDst = oldSibling(dst);
  if (!existsSync(tmpDst)) {
    throw new Error(
      `commit_tmp called without a valid staging directory: ${tmpDst}`,
    );
  }
  if (existsSync(dst) && isMountPoint(dst)) {
    swapMountPointContents(dst, tmpDst);
    return;
  }
  let movedOriginal = false;
  if (existsSync(dst)) {
    try {
      renameSync(dst, oldDst);
      movedOriginal = true;
    } catch (exc) {
      const code = (exc as NodeJS.ErrnoException).code;
      if (code === "EBUSY" || code === "EXDEV") {
        swapMountPointContents(dst, tmpDst);
        return;
      }
      throw exc;
    }
  }
  try {
    renameSync(tmpDst, dst);
  } catch (exc) {
    if (movedOriginal && existsSync(oldDst) && !existsSync(dst)) {
      try {
        renameSync(oldDst, dst);
        console.warn(
          "Rolled back rename after failed commit; original data restored",
        );
      } catch {
        console.error(
          "Rollback failed; original data remains in the restore_old directory",
        );
      }
    }
    throw exc;
  }
  if (existsSync(oldDst)) rmTree(oldDst);
}
export function discardTmp(dst: string): void {
  const tmpDst = tmpSibling(dst);
  try {
    if (existsSync(tmpDst)) rmTree(tmpDst);
  } catch {
    console.error(`Failed to discard staging directory ${tmpDst}`);
  }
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
