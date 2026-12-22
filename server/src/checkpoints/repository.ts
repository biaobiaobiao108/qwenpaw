// Port of checkpoints/repository.py. Git runs synchronously through
// Bun.spawnSync with the same isolated environment: shadow bare
// repo under checkpoints/shadow.git, caller-supplied index file,
// byte-preserving attributes so CRLF content survives regardless of
// user git config. Blob reads return bytes; Python streams them
// through a cat-file batch process, this port reads one blob per
// call, which is simpler and keeps the same restore semantics.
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
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { CheckpointError } from "./models.ts";
import {
  DEFAULT_CONFIG,
  EXCLUDE_PATTERNS,
  GIT_REQUIRED_MESSAGE,
  SNAPSHOT_EXCLUDE_PATHSPECS,
  ensureGitAvailable,
} from "./policy.ts";
import { SafeWorkspaceFs } from "./safe-workspace-fs.ts";
import { parseTreeEntries, type TreeEntry } from "./tree-entries.ts";
const GIT_TIMEOUT_SECONDS = 120;
const INDEX_CONTENT_POLICY = "byte-preserving";
const BYTE_PRESERVING_ATTRIBUTES =
  "* -text -eol -filter -ident -working-tree-encoding\n";
export class CheckpointRepository {
  readonly workspaceDir: string;
  readonly stateDir: string;
  readonly gitDir: string;
  readonly indexFile: string;
  readonly indexPolicyFile: string;
  readonly gitGlobalConfig: string;
  readonly gitAttributesFile: string;
  readonly configFile: string;
  readonly headsFile: string;
  private workspaceFs: SafeWorkspaceFs;
  private gitEnv: Record<string, string>;
  private heads: Record<string, string> | null = null;
  private pendingIndexPolicy: string | null = null;
  constructor(workspaceDir: string) {
    ensureGitAvailable();
    this.workspaceDir = resolve(workspaceDir);
    this.workspaceFs = new SafeWorkspaceFs(this.workspaceDir);
    this.stateDir = join(this.workspaceDir, "checkpoints");
    this.gitDir = join(this.stateDir, "shadow.git");
    this.indexFile = join(this.stateDir, "index");
    this.indexPolicyFile = join(this.stateDir, "index.policy");
    this.gitGlobalConfig = join(this.stateDir, "gitconfig");
    this.gitAttributesFile = join(this.stateDir, "gitattributes");
    this.configFile = join(this.stateDir, "config.toml");
    this.headsFile = join(this.stateDir, "heads.json");
    this.gitEnv = this.buildGitEnv();
    this.ensureRepo();
  }
  private buildGitEnv(): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) env[key] = value;
    }
    Object.assign(env, {
      GIT_DIR: this.gitDir,
      GIT_WORK_TREE: this.workspaceDir,
      GIT_INDEX_FILE: this.indexFile,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: this.gitGlobalConfig,
      GIT_ATTR_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "QwenPaw",
      GIT_AUTHOR_EMAIL: "checkpoints@qwenpaw.local",
      GIT_COMMITTER_NAME: "QwenPaw",
      GIT_COMMITTER_EMAIL: "checkpoints@qwenpaw.local",
    });
    return env;
  }
  private gitCommand(args: string[]): string[] {
    return [
      "git",
      "-c",
      "core.quotePath=false",
      "-c",
      "core.autocrlf=false",
      "-c",
      "core.safecrlf=false",
      "-c",
      "core.longpaths=true",
      "-c",
      `core.attributesFile=${this.gitAttributesFile}`,
      ...args,
    ];
  }
  private runGitRaw(
    args: string[],
    opts: {
      inputText?: string;
      inputBytes?: Uint8Array;
      env?: Record<string, string>;
    } = {},
  ): { exitCode: number; stdout: Uint8Array; stderr: Uint8Array } {
    const proc = Bun.spawnSync(this.gitCommand(args), {
      cwd: this.workspaceDir,
      env: opts.env ?? this.gitEnv,
      stdin:
        opts.inputBytes ??
        (opts.inputText !== undefined
          ? Buffer.from(opts.inputText, "utf8")
          : "ignore"),
      stdout: "pipe",
      stderr: "pipe",
      timeout: GIT_TIMEOUT_SECONDS * 1000,
    });
    return {
      exitCode: proc.exitCode ?? -1,
      stdout: proc.stdout ?? new Uint8Array(),
      stderr: proc.stderr ?? new Uint8Array(),
    };
  }
  runGit(
    args: string[],
    opts: { inputText?: string; inputBytes?: Uint8Array } = {},
  ): string {
    if (opts.inputText !== undefined && opts.inputBytes !== undefined) {
      throw new Error("Git input must be text or bytes, not both");
    }
    let result: ReturnType<CheckpointRepository["runGitRaw"]>;
    try {
      result = this.runGitRaw(args, opts);
    } catch (exc) {
      const message = exc instanceof Error ? exc.message : String(exc);
      if (message.includes("ENOENT")) {
        throw new CheckpointError(GIT_REQUIRED_MESSAGE);
      }
      throw new CheckpointError(
        `git ${args.join(" ")} timed out after ${GIT_TIMEOUT_SECONDS} seconds`,
      );
    }
    if (result.exitCode !== 0) {
      const detail = Buffer.from(
        result.stderr.length > 0 ? result.stderr : result.stdout,
      )
        .toString("utf8")
        .trim();
      throw new CheckpointError(`git ${args.join(" ")} failed: ${detail}`);
    }
    return Buffer.from(result.stdout).toString("utf8").trim();
  }
  runGitBytes(
    args: string[],
    opts: { inputText?: string; errorMessage?: string } = {},
  ): Uint8Array {
    let result: ReturnType<CheckpointRepository["runGitRaw"]>;
    try {
      result = this.runGitRaw(args, {
        ...(opts.inputText !== undefined ? { inputText: opts.inputText } : {}),
      });
    } catch {
      throw new CheckpointError(
        `git ${args.join(" ")} timed out after ${GIT_TIMEOUT_SECONDS} seconds`,
      );
    }
    if (result.exitCode !== 0) {
      const detail = Buffer.from(result.stderr).toString("utf8").trim();
      const base = opts.errorMessage ?? `git ${args.join(" ")} failed`;
      throw new CheckpointError(base + (detail ? `: ${detail}` : ""));
    }
    return result.stdout;
  }
  ensureRepo(): void {
    mkdirSync(this.stateDir, { recursive: true });
    writeFileSync(this.gitGlobalConfig, "", "utf8");
    writeFileSync(this.gitAttributesFile, BYTE_PRESERVING_ATTRIBUTES, "utf8");
    if (!existsSync(this.gitDir)) {
      const initEnv = { ...this.gitEnv };
      delete initEnv.GIT_DIR;
      delete initEnv.GIT_WORK_TREE;
      delete initEnv.GIT_INDEX_FILE;
      let result: ReturnType<CheckpointRepository["runGitRaw"]>;
      try {
        result = this.runGitRaw(["init", "--bare", this.gitDir], {
          env: initEnv,
        });
      } catch {
        throw new CheckpointError(
          `git init timed out after ${GIT_TIMEOUT_SECONDS} seconds`,
        );
      }
      if (result.exitCode !== 0) {
        const detail = Buffer.from(
          result.stderr.length > 0 ? result.stderr : result.stdout,
        )
          .toString("utf8")
          .trim();
        throw new CheckpointError(`git init failed: ${detail}`);
      }
    }
    const infoDir = join(this.gitDir, "info");
    mkdirSync(infoDir, { recursive: true });
    writeFileSync(
      join(infoDir, "attributes"),
      BYTE_PRESERVING_ATTRIBUTES,
      "utf8",
    );
    const excludePath = join(infoDir, "exclude");
    const existing = existsSync(excludePath)
      ? readFileSync(excludePath, "utf8").split(/\r?\n/)
      : [];
    const existingSet = new Set(existing);
    const missing = EXCLUDE_PATTERNS.filter((p) => !existingSet.has(p));
    if (missing.length > 0) {
      const merged = [
        ...existing.filter((line) => line.length > 0),
        ...missing,
      ];
      writeFileSync(excludePath, merged.join("\n") + "\n", "utf8");
    }
    if (!existsSync(this.configFile)) {
      writeFileSync(this.configFile, DEFAULT_CONFIG, "utf8");
    }
  }
  private loadHeads(): Record<string, string> {
    if (!existsSync(this.headsFile)) return {};
    try {
      const data = JSON.parse(readFileSync(this.headsFile, "utf8")) as unknown;
      if (typeof data !== "object" || data === null || Array.isArray(data)) {
        return {};
      }
      const out: Record<string, string> = {};
      for (const [key, value] of Object.entries(data)) {
        if (typeof value === "string") out[key] = value;
      }
      return out;
    } catch {
      return {};
    }
  }
  getSessionHead(key: string): string | null {
    if (this.heads === null) this.heads = this.loadHeads();
    return this.heads[key] ?? null;
  }
  setSessionHead(key: string, commit: string): void {
    if (this.heads === null) this.heads = this.loadHeads();
    const updated = { ...this.heads, [key]: commit };
    this.atomicWriteJson(this.headsFile, updated);
    this.heads = updated;
  }
  removeSessionHeads(keys: Set<string>): void {
    if (keys.size === 0) return;
    if (this.heads === null) this.heads = this.loadHeads();
    const updated: Record<string, string> = {};
    for (const [key, commit] of Object.entries(this.heads)) {
      if (!keys.has(key)) updated[key] = commit;
    }
    if (Object.keys(updated).length === Object.keys(this.heads).length) {
      return;
    }
    this.atomicWriteJson(this.headsFile, updated);
    this.heads = updated;
  }
  private indexPolicyMatches(pathspecs: string[]): boolean {
    const digest = createHash("sha256")
      .update([INDEX_CONTENT_POLICY, ...pathspecs].join("\u0000"), "utf8")
      .digest("hex");
    let current: string;
    try {
      current = readFileSync(this.indexPolicyFile, "ascii").trim();
    } catch {
      current = "";
    }
    if (current === digest && existsSync(this.indexFile)) return true;
    this.pendingIndexPolicy = digest;
    return false;
  }
  private commitIndexPolicy(): void {
    const digest = this.pendingIndexPolicy;
    if (!digest) return;
    try {
      const tmp = `${this.indexPolicyFile}.tmp-${process.pid}`;
      writeFileSync(tmp, digest + "\n", "ascii");
      renameSync(tmp, this.indexPolicyFile);
    } catch (exc) {
      throw new CheckpointError(
        `Failed to persist checkpoint index policy: ${String(exc)}`,
      );
    }
    this.pendingIndexPolicy = null;
  }
  writeWorkspaceTree(
    virtualFiles: Record<string, string | Uint8Array> = {},
  ): string {
    const pathspecs = [...SNAPSHOT_EXCLUDE_PATHSPECS];
    if (!this.indexPolicyMatches(pathspecs)) {
      this.runGit(["read-tree", "--empty"]);
    }
    this.runGit(["add", "-f", "-A", "--", ".", ...pathspecs]);
    this.stageVirtualFiles(virtualFiles);
    const tree = this.runGit(["write-tree"]);
    this.commitIndexPolicy();
    return tree;
  }
  addVirtualFilesToTree(
    tree: string,
    virtualFiles: Record<string, string | Uint8Array>,
  ): string {
    this.runGit(["read-tree", tree]);
    this.stageVirtualFiles(virtualFiles);
    return this.runGit(["write-tree"]);
  }
  private stageVirtualFiles(
    virtualFiles: Record<string, string | Uint8Array>,
  ): void {
    for (const [rel, content] of Object.entries(virtualFiles)) {
      const blob =
        typeof content === "string"
          ? this.runGit(["hash-object", "-w", "--stdin"], {
              inputText: content,
            })
          : this.runGit(["hash-object", "-w", "--stdin"], {
              inputBytes: content,
            });
      this.runGit([
        "update-index",
        "--add",
        "--cacheinfo",
        "100644",
        blob,
        rel,
      ]);
    }
  }
  reset(): void {
    if (existsSync(this.stateDir)) {
      const fixModes = (dir: string): void => {
        for (const name of readdirSync(dir)) {
          const path = join(dir, name);
          try {
            const stat = statSync(path);
            if (stat.isDirectory()) fixModes(path);
            else chmodSync(path, 0o600);
          } catch {
            void 0;
          }
        }
      };
      try {
        fixModes(this.stateDir);
      } catch {
        void 0;
      }
      rmSync(this.stateDir, { recursive: true, force: true });
    }
    this.heads = null;
    this.ensureRepo();
  }
  private atomicWriteJson(path: string, payload: Record<string, string>): void {
    try {
      const tmp = `${path}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify(payload, null, 2), "utf8");
      renameSync(tmp, path);
    } catch (exc) {
      throw new CheckpointError(
        `Failed to write checkpoint state ${path.split("/").pop() ?? path}: ${String(exc)}`,
      );
    }
  }
  refExists(ref: string): boolean {
    const result = this.runGitRaw(["show-ref", "--verify", "--quiet", ref]);
    return result.exitCode === 0;
  }
  readBlob(commit: string, rel: string): Uint8Array {
    return this.readBlobSpec(`${commit}:${rel}`, {
      errorMessage: `Checkpoint ${commit.slice(0, 12)} does not contain file ${rel}`,
    });
  }
  readBlobSpec(spec: string, opts: { errorMessage: string }): Uint8Array {
    const result = this.runGitRaw(["cat-file", "blob", spec]);
    if (result.exitCode !== 0) {
      const detail = Buffer.from(result.stderr).toString("utf8").trim();
      throw new CheckpointError(
        opts.errorMessage + (detail ? `: ${detail}` : ""),
      );
    }
    return result.stdout;
  }
  treeHasBlob(commit: string, rel: string): boolean {
    const output = this.runGit([
      "ls-tree",
      "-z",
      "--format=%(objecttype)",
      commit,
      "--",
      rel,
    ]);
    return output.split("\u0000").some((item) => item.trim() === "blob");
  }
  treeEntries(commit: string, paths: Set<string>): Map<string, TreeEntry> {
    if (paths.size === 0) return new Map();
    const output = Buffer.from(
      this.runGitBytes(["ls-tree", "-r", "-z", "--full-tree", commit]),
    ).toString("utf8");
    return parseTreeEntries(output, { commit, paths });
  }
  listTreePaths(commit: string, prefixes: string[]): string[] {
    const output = this.runGit([
      "ls-tree",
      "-r",
      "--name-only",
      commit,
      "--",
      ...prefixes,
    ]);
    return [...new Set(output.split(/\r?\n/).filter(Boolean))].sort();
  }
  workspacePath(rel: string): string {
    return this.workspaceFs.workspacePath(rel);
  }
  deleteWorkspacePath(rel: string): boolean {
    return this.workspaceFs.deleteWorkspacePath(rel);
  }
  sameWorkspaceContent(rel: string, expected: Uint8Array): boolean {
    return this.workspaceFs.sameWorkspaceContent(rel, expected);
  }
  planTreeRestore(
    commit: string,
    paths: Set<string>,
  ): { restored: string[]; deleted: string[] } {
    const restored: string[] = [];
    const deleted: string[] = [];
    const entries = this.treeEntries(commit, paths);
    for (const rel of [...paths].filter((p) => !entries.has(p)).sort()) {
      const target = this.workspacePath(rel);
      try {
        statSync(target);
        deleted.push(rel);
      } catch (exc) {
        if ((exc as NodeJS.ErrnoException).code !== "ENOENT") throw exc;
      }
    }
    for (const rel of [...entries.keys()].sort()) {
      const entry = entries.get(rel)!;
      const content = this.readBlobByObject(entry.object_id, rel);
      if (!this.workspaceFs.sameTreeEntry(rel, entry.mode, content)) {
        restored.push(rel);
      }
    }
    return { restored, deleted };
  }
  restoreTreePaths(
    commit: string,
    paths: Set<string>,
  ): { restored: string[]; deleted: string[] } {
    const restored: string[] = [];
    const deleted: string[] = [];
    const entries = this.treeEntries(commit, paths);
    const missing = [...paths]
      .filter((p) => !entries.has(p))
      .sort()
      .reverse();
    for (const rel of missing) {
      if (this.deleteWorkspacePath(rel)) deleted.push(rel);
    }
    for (const rel of [...entries.keys()].sort()) {
      const entry = entries.get(rel)!;
      const content = this.readBlobByObject(entry.object_id, rel);
      if (this.workspaceFs.sameTreeEntry(rel, entry.mode, content)) {
        continue;
      }
      this.workspaceFs.restoreTreeEntry(rel, entry.mode, content);
      restored.push(rel);
    }
    return { restored, deleted: deleted.sort() };
  }
  private readBlobByObject(objectId: string, rel: string): Uint8Array {
    return this.runGitBytes(["cat-file", "blob", objectId], {
      errorMessage: `Failed to read checkpoint file ${rel}`,
    });
  }
  restoreInternalPaths(blobs: Record<string, Uint8Array>): void {
    this.workspaceFs.restoreInternalPaths(blobs);
  }
  statMtimeMs(path: string): number {
    return statSync(path).mtimeMs;
  }
  removeFileQuietly(path: string): void {
    try {
      unlinkSync(path);
    } catch {
      void 0;
    }
  }
}
