import { existsSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { assertRealPathInside } from "../services/workspace-files.ts";
import { DEFAULT_GITIGNORE } from "../workspace-git/default-gitignore.ts";
import {
  jsonResponse as json,
  readJsonBody,
  resolveAgent,
} from "./feature-routes.ts";
import {
  normalizeDirEntries,
  ProjectDirUnavailableError,
  readChatMetaFromFile,
  resolveProjectDirForRequest,
} from "./project-dir.ts";

export interface GitRouteDeps {
  workingDir?: string;
}

function detail(message: string, status: number): Response {
  return json({ detail: message }, status);
}

function isCommitHash(value: string): boolean {
  return /^[0-9a-fA-F]{4,64}$/.test(value);
}

const GIT_IDENTITY_ARGS = [
  "-c",
  "user.email=qwenpaw@localhost",
  "-c",
  "user.name=QwenPaw",
];

interface GitResult {
  returncode: number;
  stdout: string;
  stderr: string;
}

async function git(cwd: string, ...args: string[]): Promise<GitResult> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const returncode = await proc.exited;
  return { returncode, stdout, stderr };
}

function raiseIfNotRepo(rc: number, stderr: string): Response | null {
  if (rc !== 0 && stderr.toLowerCase().includes("not a git repository")) {
    return detail("Not a git repository", 422);
  }
  return null;
}

async function writeGitignore(cwd: string): Promise<void> {
  const path = join(cwd, ".gitignore");
  if (existsSync(path)) return;
  try {
    await Bun.write(path, DEFAULT_GITIGNORE);
  } catch {
    // Best effort, matching Python.
  }
}

async function excludeNestedRepos(cwd: string): Promise<void> {
  const nested: string[] = [];
  const proc = Bun.spawnSync(["find", cwd, "-name", ".git", "-type", "d"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode === 0) {
    const out = new TextDecoder().decode(proc.stdout);
    for (const line of out.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const relParent = trimmed.slice(0, trimmed.length - ".git".length);
      if (resolve(relParent) === resolve(cwd)) continue;
      const rel = relParent.slice(resolve(cwd).length + 1);
      if (rel) nested.push(rel.split(sep).join("/") + "/");
    }
  }
  if (!nested.length) return;
  const excludePath = join(cwd, ".git", "info", "exclude");
  try {
    await Bun.$`mkdir -p ${join(cwd, ".git", "info")}`.quiet();
    const existing = existsSync(excludePath)
      ? await Bun.file(excludePath).text()
      : "";
    const additions = nested.filter((rel) => !existing.includes(rel));
    if (additions.length) {
      await Bun.write(excludePath, existing + additions.join("\n") + "\n");
    }
  } catch {
    // Best effort, matching Python.
  }
}

export async function autoInitRepo(cwd: string): Promise<string> {
  const init = await git(cwd, "init");
  if (init.returncode !== 0) {
    console.warn("git init failed in " + cwd + ": " + init.stderr);
    return "";
  }
  await writeGitignore(cwd);
  await excludeNestedRepos(cwd);
  await git(cwd, "add", "-A", "--ignore-errors");
  const commit = await git(
    cwd,
    ...GIT_IDENTITY_ARGS,
    "commit",
    "--allow-empty",
    "-m",
    "Initial commit",
  );
  if (commit.returncode !== 0) {
    console.debug("Initial commit failed in " + cwd + ": " + commit.stderr);
  }
  const branch = await git(cwd, "rev-parse", "--abbrev-ref", "HEAD");
  return branch.returncode === 0 ? branch.stdout.trim() : "main";
}

export async function resolveBranch(
  cwd: string,
): Promise<{ branch: string; needsInit: boolean }> {
  // File-based equivalent of rev-parse --show-toplevel + --abbrev-ref
  // HEAD: this runs on the 10s GitPanel poll, where two git spawns per
  // poll were pure overhead. Own-root iff <cwd>/.git exists (dir, or a
  // gitdir: file for worktrees/submodules); branch is the HEAD symref
  // target short name, or "HEAD" when detached/unreadable.
  const dotGit = join(cwd, ".git");
  let headPath: string | null = null;
  try {
    const st = statSync(dotGit);
    if (st.isDirectory()) {
      headPath = join(dotGit, "HEAD");
    } else {
      const text = await Bun.file(dotGit).text();
      const line = text
        .split("\n")
        .map((l) => l.trim())
        .find((l) => l.startsWith("gitdir:"));
      if (line) {
        const gitdir = line.slice("gitdir:".length).trim();
        headPath = join(
          gitdir.startsWith("/") ? gitdir : join(cwd, gitdir),
          "HEAD",
        );
      }
    }
  } catch {
    return { branch: "", needsInit: true };
  }
  if (!headPath) return { branch: "", needsInit: true };
  try {
    const head = (await Bun.file(headPath).text()).trim();
    const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
    return { branch: ref ? ref[1]! : "HEAD", needsInit: false };
  } catch {
    return { branch: "HEAD", needsInit: false };
  }
}

function safeJoin(root: string, userPath: string): string | null {
  const rootResolved = resolve(root);
  const target = resolve(rootResolved, userPath);
  if (target !== rootResolved && !target.startsWith(rootResolved + sep))
    return null;
  try {
    return assertRealPathInside(root, target);
  } catch {
    return null;
  }
}

async function projectDirFor(
  req: Request,
  workingDir: string,
): Promise<{ cwd: string } | Response> {
  const resolved = await resolveAgent(req, workingDir);
  if (resolved instanceof Response) return resolved;
  const workspaceDir = resolved.profile.workspace_dir;
  const chatId = req.headers.get("x-chat-id");
  let chatMeta: unknown = null;
  if (chatId) {
    const meta = await readChatMetaFromFile(workspaceDir, chatId);
    if (meta === null) return detail("Chat not found", 404);
    chatMeta = meta;
  }
  const pendingOverride = chatId
    ? null
    : req.headers.get("x-session-project-dir");
  const agentDirs = normalizeDirEntries(resolved.profile.project_dirs);
  const agentProjectDirs =
    agentDirs.length > 0
      ? agentDirs
      : typeof resolved.profile.project_dir === "string" &&
          resolved.profile.project_dir
        ? [resolved.profile.project_dir]
        : [];
  try {
    const resolution = await resolveProjectDirForRequest({
      workspaceDir,
      agentProjectDirs,
      chatMeta,
      pendingOverride,
    });
    return { cwd: resolution.primaryPath };
  } catch (exc) {
    if (exc instanceof ProjectDirUnavailableError) {
      return detail("Project directory is unavailable: " + exc.path, 400);
    }
    throw exc;
  }
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === "string");
}

export async function handleGitRoute(
  req: Request,
  deps: GitRouteDeps,
  pathname: string,
): Promise<Response | null> {
  const workingDir = deps.workingDir;
  if (!workingDir) return null;
  const method = req.method;
  const prefix = "/api/workspace/git";
  if (!pathname.startsWith(prefix + "/")) return null;
  const action = pathname.slice(prefix.length + 1);
  const url = new URL(req.url);
  if (action === "status" && method === "GET") {
    const resolved = await projectDirFor(req, workingDir);
    if (resolved instanceof Response) return resolved;
    const cwd = resolved.cwd;
    const resolvedBranch = await resolveBranch(cwd);
    let branch = resolvedBranch.branch;
    const needsInit = resolvedBranch.needsInit;
    if (needsInit) {
      branch = await autoInitRepo(cwd);
      if (!branch)
        return json({ branch: "", changes: [], ahead: 0, behind: 0 });
    }
    let ahead = 0;
    let behind = 0;
    const rev = await git(
      cwd,
      "rev-list",
      "--left-right",
      "--count",
      "@{u}...HEAD",
    );
    if (rev.returncode === 0) {
      const parts = rev.stdout.trim().split(/\s+/).filter(Boolean);
      if (parts.length === 2) {
        behind = Number(parts[0]);
        ahead = Number(parts[1]);
      }
    }
    const status = await git(
      cwd,
      "-c",
      "core.quotepath=false",
      "status",
      "--porcelain",
      "--untracked-files=normal",
    );
    const changes: Array<{ path: string; status: string; staged: boolean }> =
      [];
    for (const line of status.stdout.split("\n")) {
      if (line.length < 4) continue;
      const xy = line.slice(0, 2);
      let path = line.slice(3).trim();
      if (path.includes(" -> ")) path = path.split(" -> ").pop()!;
      path = path.replace(/\/+$/, "");
      const stagedChar = xy[0];
      const unstagedChar = xy[1];
      if (stagedChar !== " " && stagedChar !== "?") {
        changes.push({ path, status: stagedChar!, staged: true });
      }
      if (unstagedChar === "?") {
        changes.push({ path, status: "?", staged: false });
      } else if (unstagedChar !== " ") {
        changes.push({ path, status: unstagedChar!, staged: false });
      }
    }
    return json({ branch, changes, ahead, behind });
  }
  if (action === "branches" && method === "GET") {
    const resolved = await projectDirFor(req, workingDir);
    if (resolved instanceof Response) return resolved;
    const result = await git(
      resolved.cwd,
      "branch",
      "-a",
      "--format=%(refname:short)|%(HEAD)",
    );
    const notRepo = raiseIfNotRepo(result.returncode, result.stderr);
    if (notRepo) return notRepo;
    const branches = result.stdout
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((line) => {
        const parts = line.split("|");
        const name = (parts[0] ?? "").trim();
        return {
          name,
          current: parts.length > 1 && (parts[1] ?? "").trim() === "*",
          remote: name.startsWith("origin/") || name.startsWith("remotes/"),
        };
      });
    return json(branches);
  }
  if (action === "checkout" && method === "POST") {
    const body = await readJsonBody(req);
    const branch = typeof body.branch === "string" ? body.branch : "";
    const resolved = await projectDirFor(req, workingDir);
    if (resolved instanceof Response) return resolved;
    if (
      !branch ||
      branch.startsWith("-") ||
      branch.includes("\0") ||
      /[\r\n]/.test(branch)
    ) {
      return detail("Invalid branch name", 400);
    }
    const valid = await git(
      resolved.cwd,
      "check-ref-format",
      "--branch",
      branch,
    );
    if (valid.returncode !== 0) return detail("Invalid branch name", 400);
    const args = ["checkout"];
    if (body.create === true) args.push("-b", branch);
    else args.push(branch);
    const result = await git(resolved.cwd, ...args);
    if (result.returncode !== 0) return detail(result.stderr.trim(), 400);
    return json({ branch });
  }
  if (action === "diff" && method === "GET") {
    const resolved = await projectDirFor(req, workingDir);
    if (resolved instanceof Response) return resolved;
    const cwd = resolved.cwd;
    const path = url.searchParams.get("path");
    const staged = url.searchParams.get("staged") === "true";
    const untracked = url.searchParams.get("untracked") === "true";
    if (path && untracked) {
      if (!safeJoin(cwd, path))
        return detail("Path traversal not allowed", 400);
      const result = await git(
        cwd,
        "diff",
        "--no-index",
        "--",
        "/dev/null",
        path,
      );
      if (result.returncode !== 0 && result.returncode !== 1)
        return json({ diff: "" });
      return json({ diff: result.stdout });
    }
    const args = ["diff"];
    if (staged) args.push("--staged");
    if (path) {
      if (!safeJoin(cwd, path))
        return detail("Path traversal not allowed", 400);
      args.push("--", path);
    }
    const result = await git(cwd, ...args);
    if (result.returncode !== 0) return detail(result.stderr.trim(), 400);
    return json({ diff: result.stdout });
  }
  if (action === "stage" && method === "POST") {
    const body = await readJsonBody(req);
    const paths = stringList(body.paths);
    const resolved = await projectDirFor(req, workingDir);
    if (resolved instanceof Response) return resolved;
    const targets = paths.length ? paths : ["."];
    const result = await git(resolved.cwd, "add", "--", ...targets);
    if (result.returncode !== 0) return detail(result.stderr.trim(), 400);
    return json({ staged: targets });
  }
  if (action === "unstage" && method === "POST") {
    const body = await readJsonBody(req);
    const paths = stringList(body.paths);
    const resolved = await projectDirFor(req, workingDir);
    if (resolved instanceof Response) return resolved;
    const targets = paths.length ? paths : ["."];
    const result = await git(
      resolved.cwd,
      "restore",
      "--staged",
      "--",
      ...targets,
    );
    if (result.returncode !== 0) return detail(result.stderr.trim(), 400);
    return json({ unstaged: targets });
  }
  if (action === "commit" && method === "POST") {
    const body = await readJsonBody(req);
    const message = typeof body.message === "string" ? body.message.trim() : "";
    if (!message) return detail("Commit message cannot be empty", 400);
    const resolved = await projectDirFor(req, workingDir);
    if (resolved instanceof Response) return resolved;
    const result = await git(
      resolved.cwd,
      ...GIT_IDENTITY_ARGS,
      "commit",
      "-m",
      message,
    );
    if (result.returncode !== 0)
      return detail(result.stderr.trim() || result.stdout.trim(), 400);
    return json({ committed: true, output: result.stdout.trim() });
  }
  if (action === "discard" && method === "POST") {
    const body = await readJsonBody(req);
    const paths = stringList(body.paths);
    const resolved = await projectDirFor(req, workingDir);
    if (resolved instanceof Response) return resolved;
    const targets = paths.length ? paths : ["."];
    const restore = await git(resolved.cwd, "restore", "--", ...targets);
    const clean = await git(resolved.cwd, "clean", "-fd", "--", ...targets);
    if (restore.returncode !== 0 && clean.returncode !== 0) {
      const message = restore.stderr.trim() || clean.stderr.trim();
      if (message) return detail(message, 400);
    }
    return json({ discarded: targets });
  }
  if (action === "commit-diff" && method === "GET") {
    const commitHash = url.searchParams.get("commit_hash") ?? "";
    if (!isCommitHash(commitHash)) return detail("Invalid commit hash", 400);
    const resolved = await projectDirFor(req, workingDir);
    if (resolved instanceof Response) return resolved;
    const result = await git(
      resolved.cwd,
      "show",
      "--stat",
      "--patch",
      commitHash,
    );
    if (result.returncode !== 0) return detail(result.stderr.trim(), 400);
    return json({ diff: result.stdout, hash: commitHash });
  }
  if (action === "revert" && method === "POST") {
    const body = await readJsonBody(req);
    const commitHash =
      typeof body.commit_hash === "string" ? body.commit_hash : "";
    if (!isCommitHash(commitHash)) return detail("Invalid commit hash", 400);
    const resolved = await projectDirFor(req, workingDir);
    if (resolved instanceof Response) return resolved;
    const result = await git(
      resolved.cwd,
      ...GIT_IDENTITY_ARGS,
      "revert",
      "--no-edit",
      commitHash,
    );
    if (result.returncode !== 0)
      return detail(result.stderr.trim() || result.stdout.trim(), 400);
    return json({ reverted: commitHash, output: result.stdout.trim() });
  }
  if (action === "log" && method === "GET") {
    const limitRaw = Number(url.searchParams.get("limit") ?? "20");
    const limit =
      Number.isFinite(limitRaw) && limitRaw > 0 ? Math.trunc(limitRaw) : 20;
    const resolved = await projectDirFor(req, workingDir);
    if (resolved instanceof Response) return resolved;
    const result = await git(
      resolved.cwd,
      "log",
      "-" + limit,
      "--format=%H|%an|%ad|%s",
      "--date=short",
    );
    const notRepo = raiseIfNotRepo(result.returncode, result.stderr);
    if (notRepo) return notRepo;
    const commits = result.stdout
      .split("\n")
      .map((line) => {
        const parts = line.split("|");
        if (parts.length < 4) return null;
        return {
          hash: parts[0]!.slice(0, 8),
          author: parts[1]!,
          date: parts[2]!,
          message: parts.slice(3).join("|"),
        };
      })
      .filter((c) => c !== null);
    return json(commits);
  }
  return null;
}
