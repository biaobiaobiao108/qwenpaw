// Port of agents/fork_project.py: fork worktree path validation and
// integration registry. Python pairs a thread lock with an OS file lock;
// TS is single-threaded, so the store's O_EXCL spin lock (withFileWriteLock)
// provides the same mutual exclusion across processes.

import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { withFileWriteLock } from "./skill-system/store.ts";
import { resolveWorkingDir } from "../config/root-config.ts";

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function expandUserPath(path: string): string {
  return path.replace(/^~(?=$|\/)/, process.env["HOME"] ?? "");
}

function resolvePath(path: string): string {
  return resolve(expandUserPath(path));
}

export const WORKTREE_REL = join(".qwenpaw", "worktrees");
export const REGISTRY_REL = join(".qwenpaw", "fork_registry.json");
export const INTEGRATION_PROJECT_REL = join(
  ".qwenpaw",
  "fork_integration_project",
);
export const ACTIVE_SCOPE_REL = join(".qwenpaw", "fork_active_scope");

const STATUS_PENDING = "pending";
const STATUS_FINALIZING = "finalizing";
const STATUS_FINALIZED = "finalized";
const STATUS_FAILED = "failed";
const STATUS_MERGED = "merged";
const STATUS_SUPERSEDED = "superseded";
const ACTIVE_STATUSES: ReadonlySet<string> = new Set([
  STATUS_PENDING,
  STATUS_FINALIZING,
  STATUS_FINALIZED,
]);

export const FORK_WORKER_COMMIT_PROTOCOL = `## Fork worktree commit protocol (REQUIRED)
You are running inside an isolated git worktree. Relative file/shell
paths resolve to this worktree, not the main workspace.
Before you finish:
1. \`git add -A\`
2. \`git commit -m "<concise summary of your changes>"\`
   (skip the commit only when \`git status\` is already clean)
Uncommitted worktree changes cannot be merged into the main branch.
If the task asks you to write under an absolute path outside this
worktree (e.g. a workflow results dir), use that absolute path as given.
`;

export function resolveAllowedForkProjectDir(
  forkProject: string | null | undefined,
  opts: {
    workspaceDir?: string | null;
    projectDirs?: Array<string | null | undefined>;
  } = {},
): string | null {
  if (typeof forkProject !== "string" || !forkProject.trim()) return null;
  let resolved: string;
  try {
    resolved = resolvePath(forkProject);
  } catch {
    return null;
  }
  let isDir: boolean;
  try {
    isDir = statSync(resolved).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) return null;
  const bases: string[] = [];
  for (const raw of [...(opts.projectDirs ?? []), opts.workspaceDir]) {
    if (!raw) continue;
    try {
      bases.push(resolvePath(raw));
    } catch {
      continue;
    }
  }
  const seen = new Set<string>();
  for (const base of bases) {
    if (seen.has(base)) continue;
    seen.add(base);
    const allowed = resolve(join(base, WORKTREE_REL));
    if (isRelativeTo(resolved, allowed)) return resolved;
  }
  console.warn(
    `Rejected fork_project_dir outside allowed worktree subtree: ${forkProject}`,
  );
  return null;
}

function isRelativeTo(path: string, base: string): boolean {
  const rel =
    path === base
      ? ""
      : path.startsWith(base + sep)
        ? path.slice(base.length + 1)
        : null;
  return rel !== null;
}

function registryPathForProject(projectDir: string): string {
  return join(projectDir, REGISTRY_REL);
}

export function projectDirFromWorktree(worktreePath: string): string {
  const resolved = resolvePath(worktreePath);
  return dirname(dirname(dirname(resolved)));
}

function lockPathForRegistry(projectDir: string): string {
  return `${registryPathForProject(projectDir)}.lock`;
}

function withRegistryLock<T>(projectDir: string, fn: () => T): T {
  return withFileWriteLock(lockPathForRegistry(projectDir), fn);
}

function forkFinalizeLockPath(projectDir: string, branch: string): string {
  const digest = createHash("sha256")
    .update(branch, "utf8")
    .digest("hex")
    .slice(0, 24);
  return join(projectDir, ".qwenpaw", "fork_locks", `${digest}.lock`);
}

function withForkFinalizeLock<T>(
  projectDir: string,
  branch: string,
  fn: () => T,
): T {
  return withFileWriteLock(forkFinalizeLockPath(projectDir, branch), fn);
}

// --- Agent config (sync reader for the fork paths Python reads via
// load_agent_config; agent.json fields override the root profile) ---

export interface AgentConfigLike {
  projectDir?: string;
  workspaceDir?: string;
  [key: string]: unknown;
}

export function loadAgentConfigSync(
  workingDir: string,
  agentId: string,
): AgentConfigLike | null {
  let root: JsonRecord;
  try {
    root = JSON.parse(
      readFileSync(join(workingDir, "config.json"), "utf8"),
    ) as JsonRecord;
  } catch {
    return null;
  }
  const agents = isRecord(root["agents"]) ? root["agents"] : {};
  const profiles = isRecord(agents["profiles"]) ? agents["profiles"] : {};
  const refRaw = profiles[agentId];
  if (!isRecord(refRaw)) return null;
  const merged: AgentConfigLike = { ...refRaw };
  const workspaceDirRaw =
    typeof refRaw["workspace_dir"] === "string"
      ? (refRaw["workspace_dir"] as string)
      : "";
  if (workspaceDirRaw) {
    try {
      const agentDoc = JSON.parse(
        readFileSync(join(resolvePath(workspaceDirRaw), "agent.json"), "utf8"),
      ) as JsonRecord;
      if (isRecord(agentDoc)) {
        for (const [key, value] of Object.entries(agentDoc)) {
          merged[key] = value;
        }
      }
    } catch {
      // No per-agent file: root profile stands.
    }
  }
  const out: AgentConfigLike = { ...merged };
  if (typeof merged["workspace_dir"] === "string") {
    out.workspaceDir = merged["workspace_dir"] as string;
  }
  if (typeof merged["project_dir"] === "string") {
    out.projectDir = merged["project_dir"] as string;
  }
  return out;
}

export function bindWorkspaceIntegrationProject(
  workspaceDir: string | null | undefined,
  projectDir: string,
): void {
  if (workspaceDir === null || workspaceDir === undefined) return;
  let ws: string;
  let proj: string;
  try {
    ws = resolvePath(workspaceDir);
    proj = resolvePath(projectDir);
  } catch {
    return;
  }
  const pointer = join(ws, INTEGRATION_PROJECT_REL);
  try {
    mkdirSync(dirname(pointer), { recursive: true });
    writeFileSync(pointer, `${proj}\n`, "utf8");
  } catch (exc) {
    console.warn(
      `Failed to write fork integration project pointer ${pointer}: ${exc instanceof Error ? exc.message : String(exc)}`,
    );
  }
}

function isGitRepoDir(path: string): boolean {
  try {
    if (!statSync(path).isDirectory()) return false;
  } catch {
    return false;
  }
  try {
    return statSync(join(path, ".git")).isDirectory();
  } catch {
    return false;
  }
}

export interface ResolveGitProjectDirOpts {
  agentId?: string | null | undefined;
  workingDir?: string | undefined;
  currentAgentId?: string | null | undefined;
}

export function resolveGitProjectDir(
  workspaceDir: string | null | undefined,
  opts: ResolveGitProjectDirOpts = {},
): string | null {
  const workingDir = opts.workingDir ?? resolveWorkingDir();
  const candidates: string[] = [];
  let aid: string | null | undefined = opts.agentId;
  if (aid === null || aid === undefined) {
    if (workspaceDir === null || workspaceDir === undefined) {
      aid = opts.currentAgentId ?? null;
    } else {
      aid = null;
    }
  }
  if (aid) {
    try {
      const cfg = loadAgentConfigSync(workingDir, aid);
      if (cfg?.projectDir) candidates.push(resolvePath(cfg.projectDir));
      if (cfg?.workspaceDir) candidates.push(resolvePath(cfg.workspaceDir));
    } catch (exc) {
      console.debug(
        `resolve_git_project_dir: config load failed for ${aid}: ${exc instanceof Error ? exc.message : String(exc)}`,
      );
    }
  }
  if (workspaceDir !== null && workspaceDir !== undefined) {
    try {
      candidates.push(resolvePath(workspaceDir));
    } catch {
      // skip
    }
  }
  const seen = new Set<string>();
  for (const cand of candidates) {
    if (seen.has(cand)) continue;
    seen.add(cand);
    if (isGitRepoDir(cand)) return cand;
  }
  return null;
}

function matchingAgentIdForWorkspace(
  workspaceDir: string,
  opts: ResolveGitProjectDirOpts,
): string | null {
  const aid = opts.currentAgentId ?? null;
  if (!aid) return null;
  const workingDir = opts.workingDir ?? resolveWorkingDir();
  try {
    const cfg = loadAgentConfigSync(workingDir, aid);
    const raw = cfg?.workspaceDir;
    if (!raw) return null;
    if (resolvePath(raw) === workspaceDir) return aid;
  } catch {
    return null;
  }
  return null;
}

export function bindIntegrationProjectForWorkspace(
  workspaceDir: string | null | undefined,
  opts: ResolveGitProjectDirOpts = {},
): string | null {
  let aid: string | null | undefined = opts.agentId;
  if ((aid === null || aid === undefined) && workspaceDir) {
    let ws: string | null;
    try {
      ws = resolvePath(workspaceDir);
    } catch {
      ws = null;
    }
    if (ws !== null) {
      aid = matchingAgentIdForWorkspace(ws, opts);
    }
  }
  const project = resolveGitProjectDir(workspaceDir, { ...opts, agentId: aid });
  if (project !== null && workspaceDir) {
    bindWorkspaceIntegrationProject(workspaceDir, project);
  }
  return project;
}

export function resolveIntegrationProjectDir(
  workspaceDir: string | null | undefined,
  opts: ResolveGitProjectDirOpts = {},
): string | null {
  if (workspaceDir === null || workspaceDir === undefined) return null;
  let ws: string;
  try {
    ws = resolvePath(workspaceDir);
  } catch {
    return null;
  }
  const pointer = join(ws, INTEGRATION_PROJECT_REL);
  if (existsSync(pointer)) {
    try {
      const raw = readFileSync(pointer, "utf8").trim();
      if (raw) {
        const proj = resolvePath(raw);
        if (isGitRepoDir(proj)) return proj;
        console.warn(
          `Ignoring invalid fork integration project pointer: ${raw}`,
        );
      }
    } catch (exc) {
      console.warn(
        `Failed to read fork integration project pointer ${pointer}: ${exc instanceof Error ? exc.message : String(exc)}`,
      );
    }
  }
  return resolveGitProjectDir(ws, opts);
}

function readActiveScope(workspaceDir: string): string {
  const path = join(workspaceDir, ACTIVE_SCOPE_REL);
  if (!existsSync(path)) return "";
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}

function writeActiveScope(workspaceDir: string, scopeId: string): void {
  const path = join(workspaceDir, ACTIVE_SCOPE_REL);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${scopeId}\n`, "utf8");
}

export function beginForkScope(
  workspaceDir: string | null | undefined,
  opts: ResolveGitProjectDirOpts = {},
): string {
  if (workspaceDir === null || workspaceDir === undefined) return "";
  let ws: string;
  try {
    ws = resolvePath(workspaceDir);
  } catch {
    return "";
  }
  bindIntegrationProjectForWorkspace(ws, opts);
  const scopeId = randomUUID().replaceAll("-", "").slice(0, 12);
  writeActiveScope(ws, scopeId);
  const project = resolveIntegrationProjectDir(ws, opts);
  if (project === null) return scopeId;
  withRegistryLock(project, () => {
    const data = readRegistryUnlocked(project);
    const forks = forksOf(data);
    for (const meta of Object.values(forks)) {
      if (!isRecord(meta)) continue;
      const status = String(meta["status"] ?? STATUS_PENDING);
      if (ACTIVE_STATUSES.has(status)) {
        meta["status"] = STATUS_SUPERSEDED;
        meta["finalized"] = false;
      }
    }
    pruneStatusesUnlocked(
      data,
      new Set([STATUS_FAILED, STATUS_MERGED, STATUS_SUPERSEDED]),
    );
    writeRegistryUnlocked(project, data);
  });
  return scopeId;
}

export function getActiveForkScope(
  workspaceDir: string | null | undefined,
): string {
  if (workspaceDir === null || workspaceDir === undefined) return "";
  let ws: string;
  try {
    ws = resolvePath(workspaceDir);
  } catch {
    return "";
  }
  return readActiveScope(ws);
}

// --- Registry IO ---

function forksOf(data: JsonRecord): JsonRecord {
  const forks = data["forks"];
  if (!isRecord(forks)) {
    data["forks"] = {};
    return data["forks"] as JsonRecord;
  }
  return forks;
}

function byTaskOf(data: JsonRecord): JsonRecord {
  const byTask = data["by_task"];
  if (!isRecord(byTask)) {
    data["by_task"] = {};
    return data["by_task"] as JsonRecord;
  }
  return byTask;
}

function readRegistryUnlocked(projectDir: string): JsonRecord {
  const path = registryPathForProject(projectDir);
  if (!existsSync(path)) return { forks: {}, by_task: {} };
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!isRecord(data)) return { forks: {}, by_task: {} };
    if (!isRecord(data["forks"])) data["forks"] = {};
    if (!isRecord(data["by_task"])) data["by_task"] = {};
    return data;
  } catch (exc) {
    console.warn(
      `Failed to read fork registry ${path}: ${exc instanceof Error ? exc.message : String(exc)}`,
    );
    return { forks: {}, by_task: {} };
  }
}

function writeRegistryUnlocked(projectDir: string, data: JsonRecord): void {
  const path = registryPathForProject(projectDir);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  renameSync(tmp, path);
}

function pruneStatusesUnlocked(
  data: JsonRecord,
  statuses: ReadonlySet<string>,
): void {
  const forks = forksOf(data);
  const keep: JsonRecord = {};
  for (const [branch, meta] of Object.entries(forks)) {
    if (!isRecord(meta)) continue;
    const status = String(meta["status"] ?? STATUS_PENDING);
    if (statuses.has(status)) continue;
    keep[branch] = meta;
  }
  data["forks"] = keep;
  const byTask = byTaskOf(data);
  const live = new Set(Object.keys(keep));
  const nextByTask: JsonRecord = {};
  for (const [tid, info] of Object.entries(byTask)) {
    if (isRecord(info) && live.has(String(info["branch"] ?? ""))) {
      nextByTask[tid] = info;
    }
  }
  data["by_task"] = nextByTask;
}

function pruneTerminalUnlocked(data: JsonRecord): void {
  pruneStatusesUnlocked(data, new Set([STATUS_MERGED, STATUS_SUPERSEDED]));
}

// --- Git helpers ---

function gitStdout(args: string[], cwd: string): string | null {
  try {
    const result = spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: 15000,
    });
    if (result.error) return null;
    if (result.status !== 0) return null;
    return (result.stdout ?? "").trim();
  } catch {
    return null;
  }
}

function gitRun(
  args: string[],
  cwd: string,
  timeoutMs: number,
): { status: number; stdout: string; stderr: string } | null {
  try {
    const result = spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: timeoutMs,
    });
    if (result.error) return null;
    return {
      status: result.status ?? 1,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    };
  } catch {
    return null;
  }
}

function ensureGitIdentity(wt: string): void {
  if (process.env["QWENPAW_FORK_AUTO_GIT_IDENTITY"] === "0") return;
  for (const [key, value] of [
    ["user.email", "qwenpaw-fork@localhost"],
    ["user.name", "QwenPaw Fork"],
  ] as const) {
    const current = gitStdout(["config", "--get", key], wt);
    if (!current) {
      gitRun(["config", "--local", key, value], wt, 10000);
    }
  }
}

function fallbackAgentWorkspaceDir(
  opts: ResolveGitProjectDirOpts & { agentId?: string | null },
): string | null {
  const aid = opts.agentId ?? opts.currentAgentId ?? null;
  if (!aid) return null;
  const workingDir = opts.workingDir ?? resolveWorkingDir();
  try {
    const cfg = loadAgentConfigSync(workingDir, aid);
    const raw = cfg?.workspaceDir;
    if (!raw) return null;
    return resolvePath(raw);
  } catch (exc) {
    console.debug(
      `fallback agent workspace_dir failed for ${aid}: ${exc instanceof Error ? exc.message : String(exc)}`,
    );
    return null;
  }
}

export interface RegisterForkOpts {
  sessionId?: string;
  workspaceDir?: string | null;
  scopeId?: string | null;
  workingDir?: string | undefined;
  currentAgentId?: string | null | undefined;
}

export function registerFork(
  worktreePath: string,
  branch: string,
  opts: RegisterForkOpts = {},
): boolean {
  const wt = resolvePath(worktreePath);
  let wtIsDir: boolean;
  try {
    wtIsDir = statSync(wt).isDirectory();
  } catch {
    wtIsDir = false;
  }
  if (!wtIsDir || !branch) return false;
  let workspaceDir: string | null | undefined = opts.workspaceDir;
  if (workspaceDir === null || workspaceDir === undefined) {
    workspaceDir = fallbackAgentWorkspaceDir({
      agentId: opts.currentAgentId ?? null,
      workingDir: opts.workingDir,
    });
  }
  if (workspaceDir === null || workspaceDir === undefined) {
    console.error(
      `register_fork refused: workspace_dir is required to bind the integration project pointer (branch=${branch} worktree=${wt})`,
    );
    return false;
  }
  const projectDir = projectDirFromWorktree(wt);
  bindWorkspaceIntegrationProject(workspaceDir, projectDir);
  try {
    const ws = resolvePath(workspaceDir);
    const pointer = join(ws, INTEGRATION_PROJECT_REL);
    if (!existsSync(pointer)) {
      console.error(
        `register_fork refused: failed to write integration project pointer at ${pointer} (branch=${branch})`,
      );
      return false;
    }
  } catch (exc) {
    console.error(
      `register_fork refused: cannot verify integration pointer (branch=${branch} workspace=${workspaceDir}): ${exc instanceof Error ? exc.message : String(exc)}`,
    );
    return false;
  }
  let scopeId: string | null | undefined = opts.scopeId;
  if (!scopeId) scopeId = getActiveForkScope(workspaceDir);
  const base = gitStdout(["rev-parse", "HEAD"], wt) ?? "";
  withRegistryLock(projectDir, () => {
    const data = readRegistryUnlocked(projectDir);
    let forks = forksOf(data);
    if (scopeId) {
      for (const meta of Object.values(forks)) {
        if (!isRecord(meta)) continue;
        const status = String(meta["status"] ?? STATUS_PENDING);
        if (
          ACTIVE_STATUSES.has(status) &&
          String(meta["scope_id"] ?? "") !== scopeId
        ) {
          meta["status"] = STATUS_SUPERSEDED;
          meta["finalized"] = false;
        }
      }
    }
    pruneTerminalUnlocked(data);
    forks = forksOf(data);
    forks[branch] = {
      worktree: wt,
      branch,
      project_dir: projectDir,
      base,
      head: base,
      session_id: opts.sessionId ?? "",
      task_id: "",
      scope_id: scopeId ?? "",
      status: STATUS_PENDING,
      finalized: false,
      no_changes: false,
      created_at: Date.now() / 1000,
    };
    const byTask = byTaskOf(data);
    const nextByTask: JsonRecord = {};
    for (const [tid, info] of Object.entries(byTask)) {
      if (!(isRecord(info) && String(info["branch"] ?? "") === branch)) {
        nextByTask[tid] = info;
      }
    }
    data["by_task"] = nextByTask;
    writeRegistryUnlocked(projectDir, data);
  });
  return true;
}

function worktreeMatchesMeta(meta: JsonRecord, wt: string): boolean {
  const registered = meta["worktree"];
  if (typeof registered !== "string" || !registered) return true;
  try {
    return resolvePath(registered) === wt;
  } catch {
    return false;
  }
}

export function bindForkTask(
  worktreePath: string,
  branch: string,
  taskId: string,
  opts: { expectedScope?: string | null } = {},
): boolean {
  const expectedScope = opts.expectedScope ?? null;
  if (!taskId || !branch) return false;
  const wt = resolvePath(worktreePath);
  let wtIsDir: boolean;
  try {
    wtIsDir = statSync(wt).isDirectory();
  } catch {
    wtIsDir = false;
  }
  if (!wtIsDir) return false;
  const projectDir = projectDirFromWorktree(wt);
  let bound = false;
  withRegistryLock(projectDir, () => {
    const data = readRegistryUnlocked(projectDir);
    const forks = forksOf(data);
    const meta = forks[branch];
    if (!isRecord(meta)) {
      console.error(
        `bind_fork_task refused: no registered fork for branch=${branch} (worktree=${wt}); refusing to create a ghost registry entry`,
      );
      return;
    }
    const status = String(meta["status"] ?? STATUS_PENDING);
    if (status !== STATUS_PENDING && status !== STATUS_FINALIZING) return;
    if (!worktreeMatchesMeta(meta, wt)) return;
    const rowScope = String(meta["scope_id"] ?? "");
    if (expectedScope !== null) {
      if (rowScope !== expectedScope) return;
    } else if (rowScope) {
      return;
    }
    meta["task_id"] = taskId;
    meta["worktree"] = wt;
    forks[branch] = meta;
    byTaskOf(data)[taskId] = {
      branch,
      worktree: wt,
      project_dir: projectDir,
      scope_id: rowScope,
    };
    writeRegistryUnlocked(projectDir, data);
    bound = true;
  });
  return bound;
}

function markForkFailedUnlocked(
  projectDir: string,
  branch: string,
  opts: { reason?: string; expectedScope?: string | null } = {},
): void {
  const reason = opts.reason ?? "";
  const expectedScope = opts.expectedScope ?? null;
  const data = readRegistryUnlocked(projectDir);
  const forks = forksOf(data);
  const meta = forks[branch];
  if (!isRecord(meta)) return;
  const status = String(meta["status"] ?? STATUS_PENDING);
  if (expectedScope !== null) {
    if (status !== STATUS_PENDING && status !== STATUS_FINALIZING) return;
    if (String(meta["scope_id"] ?? "") !== expectedScope) return;
  } else if (
    status === STATUS_SUPERSEDED ||
    status === STATUS_MERGED ||
    status === STATUS_FINALIZED
  ) {
    return;
  }
  meta["status"] = STATUS_FAILED;
  meta["finalized"] = false;
  if (reason) meta["fail_reason"] = reason.slice(0, 500);
  forks[branch] = meta;
  writeRegistryUnlocked(projectDir, data);
}

export function markForkFailed(
  worktreePath: string,
  branch: string,
  opts: { reason?: string; expectedScope?: string | null } = {},
): void {
  const reason = opts.reason ?? "";
  const expectedScope = opts.expectedScope ?? null;
  if (!worktreePath || !branch) return;
  let wt: string;
  let projectDir: string;
  try {
    wt = resolvePath(worktreePath);
    projectDir = projectDirFromWorktree(wt);
  } catch {
    return;
  }
  withForkFinalizeLock(projectDir, branch, () => {
    let recoveryScope: string | null = null;
    let needsRecovery = false;
    withRegistryLock(projectDir, () => {
      const [status, meta] = forkStatusUnlocked(projectDir, branch);
      if (
        status === STATUS_SUPERSEDED ||
        status === STATUS_MERGED ||
        status === STATUS_FINALIZED
      ) {
        return;
      }
      if (meta === null) return;
      if (!worktreeMatchesMeta(meta, wt)) return;
      const rowScope = String(meta["scope_id"] ?? "");
      if (expectedScope !== null && rowScope !== expectedScope) return;
      if (rowScope && expectedScope === null) return;
      if (status === STATUS_FINALIZING) {
        recoveryScope = expectedScope ?? "";
        needsRecovery = true;
        return;
      }
      markForkFailedUnlocked(projectDir, branch, {
        reason,
        expectedScope,
      });
    });
    if (!needsRecovery) return;
    const [outcome, head] = inspectWorktreeRecovery(wt);
    const recovered = applyCrashRecovery(projectDir, branch, wt, {
      expectedScope: recoveryScope ?? "",
      outcome,
      head,
      allowCleanNoChanges: false,
      failReason: reason,
    });
    if (recovered !== null) return;
    withRegistryLock(projectDir, () => {
      markForkFailedUnlocked(projectDir, branch, {
        reason: reason || "dirty worktree after crashed finalize",
        expectedScope: recoveryScope,
      });
    });
  });
}

export function markForkFailedForTask(
  taskId: string,
  opts: {
    workspaceDir?: string | null;
    reason?: string;
    workingDir?: string | undefined;
    currentAgentId?: string | null | undefined;
  } = {},
): void {
  if (!taskId) return;
  const project = resolveIntegrationProjectDir(opts.workspaceDir ?? null, {
    workingDir: opts.workingDir,
    currentAgentId: opts.currentAgentId,
  });
  if (project === null) return;
  let branch = "";
  let wt = "";
  let scopeId = "";
  withRegistryLock(project, () => {
    const data = readRegistryUnlocked(project);
    const byTask = byTaskOf(data);
    const info = byTask[taskId];
    if (!isRecord(info)) return;
    branch = String(info["branch"] ?? "");
    wt = String(info["worktree"] ?? "");
    scopeId = String(info["scope_id"] ?? "");
  });
  if (branch && wt) {
    markForkFailed(wt, branch, {
      reason: opts.reason ?? "",
      expectedScope: scopeId || null,
    });
  }
}

export function updateForkHead(
  worktreePath: string,
  branch: string,
  opts: { expectedScope?: string | null } = {},
): string | null {
  const expectedScope = opts.expectedScope ?? null;
  const wt = resolvePath(worktreePath);
  let wtIsDir: boolean;
  try {
    wtIsDir = statSync(wt).isDirectory();
  } catch {
    wtIsDir = false;
  }
  if (!wtIsDir || !branch) return null;
  const head = gitStdout(["rev-parse", "HEAD"], wt);
  if (!head) return null;
  const projectDir = projectDirFromWorktree(wt);
  withRegistryLock(projectDir, () => {
    const data = readRegistryUnlocked(projectDir);
    const forks = forksOf(data);
    const meta = forks[branch];
    if (!isRecord(meta)) return;
    const status = String(meta["status"] ?? STATUS_PENDING);
    if (!ACTIVE_STATUSES.has(status)) return;
    const rowScope = String(meta["scope_id"] ?? "");
    if (expectedScope !== null) {
      if (rowScope !== expectedScope) return;
    } else if (rowScope) {
      return;
    }
    if (!worktreeMatchesMeta(meta, wt)) return;
    meta["head"] = head;
    meta["worktree"] = wt;
    forks[branch] = meta;
    writeRegistryUnlocked(projectDir, data);
  });
  return head;
}

export function commitDirtyWorktree(
  worktreePath: string,
  message = "fork worker changes",
): boolean {
  const wt = resolvePath(worktreePath);
  let wtIsDir: boolean;
  try {
    wtIsDir = statSync(wt).isDirectory();
  } catch {
    wtIsDir = false;
  }
  if (!wtIsDir) return false;
  const status = gitStdout(["status", "--porcelain"], wt);
  if (status === null) return false;
  if (!status) return true;
  ensureGitIdentity(wt);
  const add = gitRun(["add", "-A"], wt, 30000);
  if (add === null || add.status !== 0) {
    console.warn(
      `git add failed in fork worktree ${wt}: ${(add?.stderr ?? "").trim()}`,
    );
    return false;
  }
  const commit = gitRun(["commit", "-m", message], wt, 30000);
  if (commit === null || commit.status !== 0) {
    const combined =
      `${commit?.stdout ?? ""}${commit?.stderr ?? ""}`.toLowerCase();
    if (combined.includes("nothing to commit")) return true;
    console.warn(
      `git commit failed in fork worktree ${wt}: ${(commit?.stderr || commit?.stdout || "").trim()}`,
    );
    return false;
  }
  return true;
}

// --- Finalize machinery ---

function forkStatusUnlocked(
  projectDir: string,
  branch: string,
): [string | null, JsonRecord | null] {
  const data = readRegistryUnlocked(projectDir);
  const forks = data["forks"];
  const meta = isRecord(forks) ? forks[branch] : undefined;
  if (!isRecord(meta)) return [null, null];
  return [String(meta["status"] ?? STATUS_PENDING), meta];
}

function writeFinalizedUnlocked(
  projectDir: string,
  branch: string,
  wt: string,
  head: string,
): boolean {
  const data = readRegistryUnlocked(projectDir);
  const forks = forksOf(data);
  const meta = forks[branch];
  if (!isRecord(meta)) return false;
  const status = String(meta["status"] ?? STATUS_PENDING);
  if (status === STATUS_FINALIZED || status === STATUS_MERGED) return true;
  if (status !== STATUS_PENDING && status !== STATUS_FINALIZING) return false;
  const base = String(meta["base"] ?? "");
  meta["head"] = head;
  meta["worktree"] = wt;
  meta["finalized"] = true;
  meta["no_changes"] = Boolean(head) && head === base;
  meta["status"] = STATUS_FINALIZED;
  forks[branch] = meta;
  writeRegistryUnlocked(projectDir, data);
  return true;
}

function inspectWorktreeRecovery(wt: string): [string, string] {
  const porcelain = gitStdout(["status", "--porcelain"], wt);
  if (porcelain === null) return ["unreadable", ""];
  if (porcelain) return ["dirty", ""];
  const head = gitStdout(["rev-parse", "HEAD"], wt) ?? "";
  return ["clean", head];
}

function beginFinalizeUnlocked(
  projectDir: string,
  branch: string,
  wt: string,
  opts: { expectedScope?: string | null } = {},
): [string, string] {
  const expectedScope = opts.expectedScope ?? null;
  const [status, meta] = forkStatusUnlocked(projectDir, branch);
  if (meta === null) return ["skip", ""];
  const rowScope = String(meta["scope_id"] ?? "");
  if (expectedScope !== null) {
    if (rowScope !== expectedScope) return ["skip", ""];
  } else if (rowScope) {
    return ["skip", ""];
  }
  if (!worktreeMatchesMeta(meta, wt)) return ["skip", ""];
  if (status === STATUS_FINALIZED || status === STATUS_MERGED) {
    return ["done", rowScope];
  }
  if (status !== STATUS_PENDING && status !== STATUS_FINALIZING) {
    return ["skip", ""];
  }
  if (status === STATUS_FINALIZING) return ["recover", rowScope];
  const data = readRegistryUnlocked(projectDir);
  const forks = forksOf(data);
  const row = forks[branch];
  if (!isRecord(row)) return ["skip", rowScope];
  row["status"] = STATUS_FINALIZING;
  row["worktree"] = wt;
  forks[branch] = row;
  writeRegistryUnlocked(projectDir, data);
  return ["run", rowScope];
}

function applyCrashRecovery(
  projectDir: string,
  branch: string,
  wt: string,
  opts: {
    expectedScope: string;
    outcome: string;
    head: string;
    allowCleanNoChanges?: boolean;
    failReason?: string;
  },
): boolean | null {
  const allowCleanNoChanges = opts.allowCleanNoChanges ?? true;
  const failReason = opts.failReason ?? "";
  let result: boolean | null = null;
  withRegistryLock(projectDir, () => {
    const [status, meta] = forkStatusUnlocked(projectDir, branch);
    if (status === STATUS_FINALIZED || status === STATUS_MERGED) {
      if (meta === null) {
        result = false;
        return;
      }
      const rowScope = String(meta["scope_id"] ?? "");
      if (opts.expectedScope && rowScope !== opts.expectedScope) {
        result = false;
        return;
      }
      result = true;
      return;
    }
    if (meta === null || status !== STATUS_FINALIZING) {
      result = false;
      return;
    }
    if (String(meta["scope_id"] ?? "") !== opts.expectedScope) {
      result = false;
      return;
    }
    if (opts.outcome === "unreadable") {
      markForkFailedUnlocked(projectDir, branch, {
        reason: failReason || "git unreadable after crashed finalize",
        expectedScope: opts.expectedScope,
      });
      result = false;
      return;
    }
    if (opts.outcome === "clean") {
      const base = String(meta["base"] ?? "");
      if (!allowCleanNoChanges && (!opts.head || opts.head === base)) {
        markForkFailedUnlocked(projectDir, branch, {
          reason: failReason || "no commit evidence after crashed finalize",
          expectedScope: opts.expectedScope,
        });
        result = false;
        return;
      }
      result = writeFinalizedUnlocked(projectDir, branch, wt, opts.head);
      return;
    }
    result = null;
  });
  return result;
}

function finishFinalizeUnlocked(
  projectDir: string,
  branch: string,
  wt: string,
  opts: { expectedScope: string; ok: boolean; head: string },
): boolean {
  const [status, meta] = forkStatusUnlocked(projectDir, branch);
  if (status === STATUS_FINALIZED || status === STATUS_MERGED) {
    if (meta === null) return false;
    const rowScope = String(meta["scope_id"] ?? "");
    if (opts.expectedScope && rowScope !== opts.expectedScope) return false;
    return true;
  }
  if (
    meta === null ||
    (status !== STATUS_PENDING && status !== STATUS_FINALIZING)
  ) {
    return false;
  }
  if (String(meta["scope_id"] ?? "") !== opts.expectedScope) return false;
  if (!opts.ok) {
    const data = readRegistryUnlocked(projectDir);
    const forks = forksOf(data);
    const row = forks[branch];
    if (isRecord(row)) {
      row["status"] = STATUS_PENDING;
      forks[branch] = row;
      writeRegistryUnlocked(projectDir, data);
    }
    return false;
  }
  return writeFinalizedUnlocked(projectDir, branch, wt, opts.head);
}

export function finalizeForkWorktree(
  worktreePath: string,
  branch: string,
  opts: { message?: string | null; expectedScope?: string | null } = {},
): boolean {
  const expectedScope = opts.expectedScope ?? null;
  if (!worktreePath || !branch) return false;
  const wt = resolvePath(worktreePath);
  let wtIsDir: boolean;
  try {
    wtIsDir = statSync(wt).isDirectory();
  } catch {
    wtIsDir = false;
  }
  if (!wtIsDir) return false;
  const projectDir = projectDirFromWorktree(wt);
  return withForkFinalizeLock(projectDir, branch, () => {
    let action = "skip";
    let rowScope = "";
    withRegistryLock(projectDir, () => {
      [action, rowScope] = beginFinalizeUnlocked(projectDir, branch, wt, {
        expectedScope,
      });
    });
    if (action === "done") return true;
    if (action === "skip") {
      console.info(`Skipping finalize for unknown/inactive fork ${branch}`);
      return false;
    }
    if (action === "recover") {
      const [outcome, recoveredHead] = inspectWorktreeRecovery(wt);
      const recovered = applyCrashRecovery(projectDir, branch, wt, {
        expectedScope: rowScope,
        outcome,
        head: recoveredHead,
      });
      if (recovered !== null) return recovered;
    }
    const ok = commitDirtyWorktree(wt, opts.message ?? `fork worker ${branch}`);
    const head = gitStdout(["rev-parse", "HEAD"], wt) ?? "";
    return withRegistryLock(projectDir, () =>
      finishFinalizeUnlocked(projectDir, branch, wt, {
        expectedScope: rowScope,
        ok,
        head,
      }),
    );
  });
}

export function finalizeForkWorktreeOrFail(
  worktreePath: string,
  branch: string,
  opts: { message?: string | null; expectedScope?: string | null } = {},
): boolean {
  const expectedScope = opts.expectedScope ?? null;
  let ok: boolean;
  try {
    ok = finalizeForkWorktree(worktreePath, branch, {
      message: opts.message ?? null,
      expectedScope,
    });
  } catch (exc) {
    markForkFailed(worktreePath, branch, {
      reason: "finalize_fork_worktree raised an exception",
      expectedScope,
    });
    throw exc;
  }
  if (ok) return true;
  markForkFailed(worktreePath, branch, {
    reason: "finalize_fork_worktree failed",
    expectedScope,
  });
  let projectDir: string;
  try {
    projectDir = projectDirFromWorktree(resolvePath(worktreePath));
  } catch {
    return false;
  }
  let status: string | null = null;
  let meta: JsonRecord | null = null;
  withRegistryLock(projectDir, () => {
    [status, meta] = forkStatusUnlocked(projectDir, branch);
  });
  if (status !== STATUS_FINALIZED && status !== STATUS_MERGED) return false;
  if (expectedScope !== null && meta !== null) {
    if (String(meta["scope_id"] ?? "") !== expectedScope) return false;
  }
  return true;
}

export function finalizeForkForTask(
  taskId: string,
  opts: {
    projectDir?: string | null;
    workspaceDir?: string | null;
    workingDir?: string | undefined;
    currentAgentId?: string | null | undefined;
  } = {},
): boolean {
  if (!taskId) return false;
  const roots: string[] = [];
  if (opts.projectDir) roots.push(resolvePath(opts.projectDir));
  const resolved = resolveIntegrationProjectDir(opts.workspaceDir ?? null, {
    workingDir: opts.workingDir,
    currentAgentId: opts.currentAgentId,
  });
  if (resolved !== null) roots.push(resolved);
  const seen = new Set<string>();
  for (const root of roots) {
    if (seen.has(root)) continue;
    seen.add(root);
    let foundBranch: string | null = null;
    let foundWt: string | null = null;
    let taskScope = "";
    withRegistryLock(root, () => {
      const data = readRegistryUnlocked(root);
      const byTask = byTaskOf(data);
      const info = byTask[taskId];
      if (!isRecord(info)) return;
      const branch = String(info["branch"] ?? "");
      const wt = String(info["worktree"] ?? "");
      taskScope = String(info["scope_id"] ?? "");
      if (!branch || !wt) return;
      const [, meta] = forkStatusUnlocked(root, branch);
      if (meta === null) return;
      const rowScope = String(meta["scope_id"] ?? "");
      if (rowScope && taskScope !== rowScope) return;
      let wtPath: string;
      try {
        wtPath = resolvePath(wt);
      } catch {
        return;
      }
      if (!worktreeMatchesMeta(meta, wtPath)) return;
      foundBranch = branch;
      foundWt = wt;
    });
    if (foundBranch !== null && foundWt !== null) {
      return finalizeForkWorktreeOrFail(foundWt, foundBranch, {
        expectedScope: taskScope || null,
      });
    }
  }
  return false;
}

// --- Merge gate ---

function isAncestor(projectDir: string, tip: string): boolean {
  const result = gitRun(
    ["merge-base", "--is-ancestor", tip, "HEAD"],
    projectDir,
    15000,
  );
  return result !== null && result.status === 0;
}

function collectScopeActiveForks(
  forks: JsonRecord,
  scopeId: string | null | undefined,
): [boolean, Array<[string, JsonRecord]>] {
  const active: Array<[string, JsonRecord]> = [];
  for (const [branch, metaRaw] of Object.entries(forks)) {
    if (!isRecord(metaRaw)) return [true, []];
    if (scopeId && String(metaRaw["scope_id"] ?? "") !== scopeId) continue;
    const status = String(metaRaw["status"] ?? STATUS_PENDING);
    if (status === STATUS_FAILED) return [true, []];
    if (!ACTIVE_STATUSES.has(status)) continue;
    active.push([branch, JSON.parse(JSON.stringify(metaRaw)) as JsonRecord]);
  }
  return [false, active];
}

export function forksMergedIntoHead(
  projectDir: string | null | undefined,
  opts: { scopeId?: string | null } = {},
): boolean {
  const scopeId = opts.scopeId ?? null;
  if (projectDir === null || projectDir === undefined) return false;
  const root = resolvePath(projectDir);
  let active: Array<[string, JsonRecord]> = [];
  let verifiedBranches = new Set<string>();
  const firstPass = withRegistryLock(root, () => {
    const data = readRegistryUnlocked(root);
    const forks = { ...forksOf(data) };
    const [hasFailed, collected] = collectScopeActiveForks(forks, scopeId);
    if (hasFailed) return false;
    if (collected.length === 0) return true;
    active = collected;
    verifiedBranches = new Set(collected.map(([b]) => b));
    return "verify";
  });
  if (firstPass === true) return true;
  if (firstPass === false) return false;

  const newlyMerged: string[] = [];
  for (const [branch, meta] of active) {
    if (meta["finalized"] !== true) return false;
    const wtRaw = meta["worktree"];
    let wt: string | null = null;
    if (typeof wtRaw === "string" && wtRaw) {
      wt = wtRaw;
      let wtIsDir: boolean;
      try {
        wtIsDir = statSync(wt).isDirectory();
      } catch {
        wtIsDir = false;
      }
      if (wtIsDir) {
        const porcelain = gitStdout(["status", "--porcelain"], wt);
        if (porcelain) return false;
      }
    }
    let tip = gitStdout(["rev-parse", branch], root);
    if (tip === null && wt !== null) {
      let wtIsDir: boolean;
      try {
        wtIsDir = statSync(wt).isDirectory();
      } catch {
        wtIsDir = false;
      }
      if (wtIsDir) tip = gitStdout(["rev-parse", "HEAD"], wt);
    }
    if (!tip) return false;
    const base = String(meta["base"] ?? "");
    const noChanges = meta["no_changes"] === true;
    if (tip === base && !noChanges) return false;
    if (!isAncestor(root, tip)) return false;
    newlyMerged.push(branch);
  }

  return withRegistryLock(root, () => {
    const data = readRegistryUnlocked(root);
    const forks = forksOf(data);
    const [hasFailed, activeNow] = collectScopeActiveForks(forks, scopeId);
    if (hasFailed) return false;
    const activeNowBranches = new Set(activeNow.map(([b]) => b));
    for (const b of activeNowBranches) {
      if (!verifiedBranches.has(b)) return false;
    }
    for (const branch of newlyMerged) {
      const meta = forks[branch];
      if (!isRecord(meta)) return false;
      if (scopeId && String(meta["scope_id"] ?? "") !== scopeId) return false;
      const status = String(meta["status"] ?? STATUS_PENDING);
      if (status === STATUS_FAILED) return false;
      if (status === STATUS_MERGED) continue;
      if (status !== STATUS_FINALIZED || meta["finalized"] !== true) {
        return false;
      }
      meta["status"] = STATUS_MERGED;
      forks[branch] = meta;
    }
    pruneStatusesUnlocked(data, new Set([STATUS_MERGED, STATUS_SUPERSEDED]));
    writeRegistryUnlocked(root, data);
    return true;
  });
}

export function hasRegisteredForks(
  projectDir: string | null | undefined,
  opts: { scopeId?: string | null } = {},
): boolean {
  const scopeId = opts.scopeId ?? null;
  if (projectDir === null || projectDir === undefined) return false;
  const root = resolvePath(projectDir);
  let forksSnapshot: JsonRecord = {};
  withRegistryLock(root, () => {
    const data = readRegistryUnlocked(root);
    forksSnapshot = { ...forksOf(data) };
  });
  for (const meta of Object.values(forksSnapshot)) {
    if (!isRecord(meta)) continue;
    const status = String(meta["status"] ?? STATUS_PENDING);
    if (!ACTIVE_STATUSES.has(status)) continue;
    if (scopeId && String(meta["scope_id"] ?? "") !== scopeId) continue;
    return true;
  }
  return false;
}
