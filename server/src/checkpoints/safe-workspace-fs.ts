// Port of checkpoints/safe_workspace_fs.py with a bytes-based API in
// place of Python streams. Every write goes through a temp file in
// the target directory, then an atomic rename, after revalidating
// that no path component became a symlink in between.
import {
  closeSync,
  existsSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  renameSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  writeSync,
  type Stats,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { CheckpointError } from "./models.ts";
import { REGULAR_TREE_MODES, SYMLINK_TREE_MODE } from "./tree-entries.ts";
function isReparse(stat: Stats): boolean {
  return stat.isSymbolicLink();
}
function identityOf(stat: Stats): string {
  return `${stat.dev}:${stat.ino}`;
}
function isInside(parent: string, target: string): boolean {
  return target === parent || target.startsWith(parent + sep);
}
export class SafeWorkspaceFs {
  readonly workspaceDir: string;
  constructor(workspaceDir: string) {
    this.workspaceDir = resolve(workspaceDir);
  }
  workspacePath(rel: string): string {
    const target = resolve(this.workspaceDir, rel);
    if (!isInside(this.workspaceDir, target)) {
      throw new CheckpointError(`Refusing to write outside workspace: ${rel}`);
    }
    const relParts = target
      .slice(this.workspaceDir.length + 1)
      .split(sep)
      .filter(Boolean);
    let current = this.workspaceDir;
    for (const component of relParts.slice(0, -1)) {
      current = join(current, component);
      let stat: Stats;
      try {
        stat = lstatSync(current);
      } catch (exc) {
        if ((exc as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw new CheckpointError(
          `Failed to inspect workspace path ${rel}: ${String(exc)}`,
        );
      }
      if (isReparse(stat)) {
        throw new CheckpointError(
          `Refusing to follow workspace symlink or reparse point for path: ${rel}`,
        );
      }
      if (!stat.isDirectory()) {
        throw new CheckpointError(
          `Workspace parent is not a directory for path: ${rel}`,
        );
      }
    }
    return target;
  }
  private prepareTarget(rel: string): { target: string; parentId: string } {
    let target = this.workspacePath(rel);
    const parent = dirname(target);
    const relParts = target
      .slice(this.workspaceDir.length + 1)
      .split(sep)
      .filter(Boolean);
    let current = this.workspaceDir;
    for (const component of relParts.slice(0, -1)) {
      current = join(current, component);
      try {
        mkdirSync(current);
      } catch (exc) {
        if ((exc as NodeJS.ErrnoException).code !== "EEXIST") throw exc;
      }
      target = this.workspacePath(rel);
    }
    let parentStat: Stats;
    try {
      parentStat = lstatSync(parent);
    } catch (exc) {
      throw new CheckpointError(
        `Failed to inspect workspace parent for ${rel}: ${String(exc)}`,
      );
    }
    if (isReparse(parentStat) || !parentStat.isDirectory()) {
      throw new CheckpointError(`Unsafe workspace parent for path: ${rel}`);
    }
    return { target, parentId: identityOf(parentStat) };
  }
  private verifyParent(rel: string, expectedId: string): string {
    const target = this.workspacePath(rel);
    let parentStat: Stats;
    try {
      parentStat = lstatSync(dirname(target));
    } catch (exc) {
      throw new CheckpointError(
        `Failed to revalidate workspace parent for ${rel}: ${String(exc)}`,
      );
    }
    if (isReparse(parentStat) || identityOf(parentStat) !== expectedId) {
      throw new CheckpointError(
        `Workspace parent changed while restoring path: ${rel}`,
      );
    }
    return target;
  }
  private removeTree(target: string, expectedId: string): void {
    const stat = lstatSync(target);
    if (isReparse(stat) || identityOf(stat) !== expectedId) {
      throw new CheckpointError(
        `Directory changed while deleting path: ${target}`,
      );
    }
    for (const name of readdirSync(target)) {
      const entryPath = join(target, name);
      const entryStat = lstatSync(entryPath);
      if (isReparse(entryStat)) {
        if (entryStat.isDirectory()) rmdirSync(entryPath);
        else unlinkSync(entryPath);
      } else if (entryStat.isDirectory()) {
        this.removeTree(entryPath, identityOf(entryStat));
      } else {
        unlinkSync(entryPath);
      }
    }
    rmdirSync(target);
  }
  deleteWorkspacePath(rel: string): boolean {
    const target = this.workspacePath(rel);
    let stat: Stats;
    try {
      stat = lstatSync(target);
    } catch (exc) {
      if ((exc as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw new CheckpointError(
        `Failed to inspect file ${rel}: ${String(exc)}`,
      );
    }
    try {
      if (isReparse(stat)) {
        if (stat.isDirectory()) rmdirSync(target);
        else unlinkSync(target);
        return true;
      }
      if (stat.isDirectory()) {
        this.removeTree(target, identityOf(stat));
        return true;
      }
      unlinkSync(target);
      return true;
    } catch (exc) {
      if (exc instanceof CheckpointError) throw exc;
      throw new CheckpointError(`Failed to delete file ${rel}: ${String(exc)}`);
    }
  }
  sameWorkspaceContent(rel: string, expected: Uint8Array): boolean {
    let target: string;
    try {
      target = this.workspacePath(rel);
    } catch {
      return false;
    }
    try {
      const stat = lstatSync(target);
      if (isReparse(stat) || !stat.isFile()) return false;
      return this.sameRegularContent(target, stat, expected);
    } catch {
      return false;
    }
  }
  private sameRegularContent(
    target: string,
    stat: Stats,
    expected: Uint8Array,
  ): boolean {
    if (stat.size !== expected.length) return false;
    const actual = readFileSync(target);
    if (actual.length !== expected.length) return false;
    for (let i = 0; i < actual.length; i++) {
      if (actual[i] !== expected[i]) return false;
    }
    return true;
  }
  sameTreeEntry(rel: string, mode: string, content: Uint8Array): boolean {
    let target: string;
    try {
      target = this.workspacePath(rel);
    } catch {
      return false;
    }
    try {
      const stat = lstatSync(target);
      if (mode === SYMLINK_TREE_MODE) {
        if (!stat.isSymbolicLink()) return false;
        const link = Buffer.from(readlinkSync(target), "utf8");
        return (
          link.length === content.length &&
          link.every((byte, i) => byte === content[i])
        );
      }
      if (isReparse(stat) || !stat.isFile()) return false;
      {
        const expectedExec = mode === "100755";
        const actualExec = (stat.mode & 0o111) !== 0;
        if (actualExec !== expectedExec) return false;
      }
      return this.sameRegularContent(target, stat, content);
    } catch {
      return false;
    }
  }
  restoreTreeEntry(rel: string, mode: string, content: Uint8Array): boolean {
    if (this.sameTreeEntry(rel, mode, content)) return false;
    const target = this.workspacePath(rel);
    try {
      const stat = lstatSync(target);
      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        this.deleteWorkspacePath(rel);
      }
    } catch (exc) {
      if ((exc as NodeJS.ErrnoException).code !== "ENOENT") throw exc;
    }
    if (mode === SYMLINK_TREE_MODE) {
      this.restoreSymlink(rel, content);
    } else {
      const fileMode = REGULAR_TREE_MODES[mode];
      if (fileMode === undefined) {
        throw new CheckpointError(
          `Checkpoint contains unsupported Git tree entry ${rel}: mode=${mode}`,
        );
      }
      this.restoreRegularFile(rel, content, fileMode);
    }
    return true;
  }
  restoreInternalPaths(blobs: Record<string, Uint8Array>): void {
    for (const [rel, content] of Object.entries(blobs)) {
      this.restoreRegularFile(rel, content, 0o600);
    }
  }
  private restoreRegularFile(
    rel: string,
    content: Uint8Array,
    mode: number,
  ): void {
    let tempPath: string | null = null;
    try {
      const { target, parentId } = this.prepareTarget(rel);
      tempPath = join(
        dirname(target),
        `.${basename(target)}.ckpt-${process.pid}-${Date.now()}.tmp`,
      );
      const fd = openSync(tempPath, "w", mode);
      try {
        let offset = 0;
        while (offset < content.length) {
          offset += writeSync(fd, content, offset, content.length - offset);
        }
        fchmodSync(fd, mode);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      const verified = this.verifyParent(rel, parentId);
      renameSync(tempPath, verified);
      tempPath = null;
      this.verifyParent(rel, parentId);
    } catch (exc) {
      if (tempPath !== null) {
        try {
          unlinkSync(tempPath);
        } catch {
          void 0;
        }
      }
      if (exc instanceof CheckpointError) throw exc;
      throw new CheckpointError(
        `Failed to restore file ${rel}: ${String(exc)}`,
      );
    }
  }
  private restoreSymlink(rel: string, content: Uint8Array): void {
    let tempPath: string | null = null;
    try {
      const { target, parentId } = this.prepareTarget(rel);
      tempPath = join(
        dirname(target),
        `.${basename(target)}.ckpt-${process.pid}-${Date.now()}.tmp`,
      );
      writeFileSync(tempPath, "");
      unlinkSync(tempPath);
      symlinkSync(Buffer.from(content).toString("utf8"), tempPath);
      const verified = this.verifyParent(rel, parentId);
      renameSync(tempPath, verified);
      tempPath = null;
      this.verifyParent(rel, parentId);
    } catch (exc) {
      if (tempPath !== null) {
        try {
          unlinkSync(tempPath);
        } catch {
          void 0;
        }
      }
      if (exc instanceof CheckpointError) throw exc;
      throw new CheckpointError(
        `Failed to restore symbolic link ${rel}: ${String(exc)}`,
      );
    }
  }
}
export function pathExists(target: string): boolean {
  return existsSync(target);
}
