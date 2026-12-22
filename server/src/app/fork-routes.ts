// Port of app/routers/fork.py: POST /api/fork/agent — prepare a forked
// session + git worktree for spawn_subagent(fork=True). Localhost-only.
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { jsonResponse as json, readJsonBody } from "./feature-routes.ts";
import { loadAgentConfigSync } from "../agents/fork-project.ts";
import type { TranscriptCatalog } from "../chats/transcript-catalog.ts";

export interface ForkRouteDeps {
  workingDir?: string | undefined;
  transcriptCatalogFor?:
    | ((agentId: string, workspaceDir: string) => TranscriptCatalog | null)
    | undefined;
}

const WORKTREE_BASE = join(".qwenpaw", "worktrees");
const LOCALHOST_ADDRS = new Set(["127.0.0.1", "::1", "localhost"]);

function detail(message: string, status: number): Response {
  return json({ detail: message }, status);
}

function expandUserPath(path: string): string {
  return path.replace(/^~(?=$|\/)/, process.env["HOME"] ?? "");
}

function normalizeIp(ip: string | null): string {
  if (ip === null) return "";
  if (ip.startsWith("::ffff:")) return ip.slice("::ffff:".length);
  return ip;
}

function getProjectDir(
  workingDir: string,
  agentId: string,
): string | null | Response {
  let projectDirRaw: string | undefined;
  let workspaceDirRaw: string | undefined;
  try {
    const cfg = loadAgentConfigSync(workingDir, agentId);
    if (cfg === null) {
      return detail(`Agent '${agentId}' not found: not found`, 404);
    }
    projectDirRaw = cfg.projectDir;
    workspaceDirRaw = cfg.workspaceDir;
  } catch (exc) {
    return detail(
      `Agent '${agentId}' not found: ${exc instanceof Error ? exc.message : String(exc)}`,
      404,
    );
  }
  const candidate = resolve(
    expandUserPath(projectDirRaw ?? workspaceDirRaw ?? ""),
  );
  let isDir: boolean;
  try {
    isDir = statSync(candidate).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) return null;
  if (!existsSync(join(candidate, ".git"))) return null;
  return candidate;
}

function copyWorktreeincludeFiles(src: string, dst: string): void {
  const includeFile = join(src, ".worktreeinclude");
  if (!existsSync(includeFile)) return;
  const srcResolved = resolve(src);
  const dstResolved = resolve(dst);
  let lines: string[];
  try {
    lines = readFileSync(includeFile, "utf8").split("\n");
  } catch {
    return;
  }
  for (const line of lines) {
    const name = line.trim();
    if (!name || name.startsWith("#")) continue;
    const parts = name.split(/[\\/]/);
    if (name.startsWith("/") || parts.includes("..")) {
      console.warn(`Skipping unsafe .worktreeinclude path: ${name}`);
      continue;
    }
    const srcFile = resolve(join(srcResolved, name));
    const dstFile = resolve(join(dstResolved, name));
    if (srcFile !== srcResolved && !srcFile.startsWith(srcResolved + "/")) {
      console.warn(`Skipping worktreeinclude outside project: ${name}`);
      continue;
    }
    if (dstFile !== dstResolved && !dstFile.startsWith(dstResolved + "/")) {
      console.warn(`Skipping worktreeinclude outside project: ${name}`);
      continue;
    }
    let isFile: boolean;
    try {
      isFile = statSync(srcFile).isFile();
    } catch {
      isFile = false;
    }
    if (!isFile) continue;
    try {
      mkdirSync(dirname(dstFile), { recursive: true });
      copyFileSync(srcFile, dstFile);
    } catch (exc) {
      console.warn(
        `Failed to copy ${srcFile}: ${exc instanceof Error ? exc.message : String(exc)}`,
      );
    }
  }
}

async function createWorktree(
  projectDir: string,
  worktreeId: string,
): Promise<[string, string] | Response> {
  const branch = `fork/${worktreeId}`;
  const worktreePath = join(projectDir, WORKTREE_BASE, worktreeId);
  mkdirSync(dirname(worktreePath), { recursive: true });
  const result = await new Promise<{
    code: number;
    stderr: string;
    timedOut: boolean;
  }>((resolvePromise) => {
    const child = spawn(
      "git",
      ["worktree", "add", worktreePath, "-b", branch],
      { cwd: projectDir },
    );
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, 60000);
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolvePromise({ code: 1, stderr, timedOut: false });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({
        code: code ?? 1,
        stderr,
        timedOut: child.killed,
      });
    });
  });
  if (result.timedOut) {
    return detail("git worktree add timed out (60s)", 500);
  }
  if (result.code !== 0) {
    return detail(`git worktree add failed: ${result.stderr.trim()}`, 500);
  }
  copyWorktreeincludeFiles(projectDir, worktreePath);
  return [worktreePath, branch];
}

export async function handleForkRoute(
  req: Request,
  deps: ForkRouteDeps,
  pathname: string,
  peerIp: string | null,
): Promise<Response | null> {
  if (pathname !== "/api/fork/agent" || req.method !== "POST") return null;
  const clientHost = normalizeIp(peerIp);
  if (clientHost && !LOCALHOST_ADDRS.has(clientHost)) {
    return detail("Fork endpoint is localhost-only", 403);
  }
  if (!clientHost) {
    // No peer information (direct handler calls in tests): Python checks
    // request.client.host the same way; absent client means no rejection
    // happens there either (client is None check).
  }
  const workingDir = deps.workingDir ?? "";
  const body = await readJsonBody(req);
  const agentId = String(body["agent_id"] ?? "");
  const parentSessionId = String(body["parent_session_id"] ?? "");
  const userId = String(body["user_id"] ?? "");
  const channel = String(body["channel"] ?? "");
  const projectDir = getProjectDir(workingDir, agentId);
  if (projectDir instanceof Response) return projectDir;
  const catalogFor = deps.transcriptCatalogFor ?? null;
  if (catalogFor === null) {
    return detail("MultiAgentManager not initialized", 500);
  }
  const cfg = loadAgentConfigSync(workingDir, agentId);
  const workspaceDir = resolve(expandUserPath(cfg?.workspaceDir ?? ""));
  const catalog = catalogFor(agentId, workspaceDir);
  if (catalog === null) {
    return detail("Agent session storage is not available", 503);
  }
  const forkId = crypto.randomUUID().replaceAll("-", "").slice(0, 8);
  const forkSessionId = `sub-${forkId}`;
  const cloned = catalog.cloneSession({
    source_session_id: parentSessionId,
    source_user_id: userId,
    source_channel: channel,
    target_session_id: forkSessionId,
    target_user_id: userId,
    target_channel: channel,
  });
  if (!cloned) {
    catalog.writeRuntimeState({
      session_id: forkSessionId,
      user_id: userId,
      channel,
      state: {},
    });
  }
  let worktreePath = "";
  let worktreeBranch = "";
  if (projectDir !== null) {
    const created = await createWorktree(projectDir, forkId);
    if (created instanceof Response) return created;
    [worktreePath, worktreeBranch] = created;
  }
  return json({
    fork_session_id: forkSessionId,
    worktree_path: worktreePath,
    worktree_branch: worktreeBranch,
  });
}
