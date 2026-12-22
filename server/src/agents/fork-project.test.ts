import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bindForkTask,
  beginForkScope,
  finalizeForkWorktreeOrFail,
  forksMergedIntoHead,
  getActiveForkScope,
  hasRegisteredForks,
  markForkFailed,
  registerFork,
  resolveAllowedForkProjectDir,
  resolveIntegrationProjectDir,
} from "./fork-project.ts";

let dir: string;
let proj: string;
let ws: string;
let wt: string;

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_DATE: "2024-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2024-01-01T00:00:00Z",
};

function git(...args: string[]): string {
  const r = spawnSync("git", args, {
    cwd: proj,
    encoding: "utf8",
    env: GIT_ENV,
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return (r.stdout ?? "").trim();
}

function readRegistry(): { forks: Record<string, Record<string, unknown>> } {
  return JSON.parse(
    readFileSync(join(proj, ".qwenpaw", "fork_registry.json"), "utf8"),
  ) as { forks: Record<string, Record<string, unknown>> };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-forkproj-"));
  proj = join(dir, "proj");
  ws = join(dir, "ws");
  mkdirSync(proj, { recursive: true });
  mkdirSync(ws, { recursive: true });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@t.t");
  git("config", "user.name", "T");
  writeFileSync(join(proj, "file.txt"), "base\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  wt = join(proj, ".qwenpaw", "worktrees", "id1");
  git("worktree", "add", wt, "-b", "fork/id1");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("fork_project", () => {
  test("allowed dirs only under worktree subtree of bases", () => {
    expect(
      resolveAllowedForkProjectDir(wt, {
        workspaceDir: ws,
        projectDirs: [proj],
      }),
    ).toBe(wt);
    expect(
      resolveAllowedForkProjectDir(proj, {
        workspaceDir: ws,
        projectDirs: [proj],
      }),
    ).toBeNull();
    expect(resolveAllowedForkProjectDir("", { workspaceDir: ws })).toBeNull();
    expect(
      resolveAllowedForkProjectDir(join(dir, "nope"), { workspaceDir: ws }),
    ).toBeNull();
  });

  test("register, bind, finalize dirty worktree, merge gate", () => {
    expect(
      registerFork(wt, "fork/id1", { sessionId: "sub-x", workspaceDir: ws }),
    ).toBe(true);
    expect(readRegistry().forks["fork/id1"]?.["status"]).toBe("pending");
    expect(resolveIntegrationProjectDir(ws)).toBe(proj);
    expect(bindForkTask(wt, "fork/id1", "task-1")).toBe(true);
    expect(hasRegisteredForks(proj)).toBe(true);

    writeFileSync(join(wt, "file.txt"), "changed\n");
    writeFileSync(join(wt, "new.txt"), "new\n");
    expect(
      finalizeForkWorktreeOrFail(wt, "fork/id1", {
        message: "fork worker fork/id1",
      }),
    ).toBe(true);
    const meta = readRegistry().forks["fork/id1"]!;
    expect(meta["status"]).toBe("finalized");
    expect(meta["finalized"]).toBe(true);
    expect(meta["no_changes"]).toBe(false);
    expect(meta["head"]).not.toBe(meta["base"]);

    expect(forksMergedIntoHead(proj)).toBe(false);
    git("merge", "-q", "--no-edit", "fork/id1");
    expect(forksMergedIntoHead(proj)).toBe(true);
    expect(readRegistry().forks["fork/id1"]).toBeUndefined();
    expect(hasRegisteredForks(proj)).toBe(false);
  });

  test("clean finalize records no_changes; scope supersedes and gates", () => {
    const scope = beginForkScope(ws);
    expect(scope).toHaveLength(12);
    expect(getActiveForkScope(ws)).toBe(scope);
    expect(
      registerFork(wt, "fork/id1", { sessionId: "sub-x", workspaceDir: ws }),
    ).toBe(true);
    expect(
      bindForkTask(wt, "fork/id1", "task-1", { expectedScope: "nope" }),
    ).toBe(false);
    expect(
      bindForkTask(wt, "fork/id1", "task-1", { expectedScope: scope }),
    ).toBe(true);
    expect(
      finalizeForkWorktreeOrFail(wt, "fork/id1", { expectedScope: scope }),
    ).toBe(true);
    const meta = readRegistry().forks["fork/id1"]!;
    expect(meta["no_changes"]).toBe(true);
    expect(meta["status"]).toBe("finalized");

    const wt2 = join(proj, ".qwenpaw", "worktrees", "id2");
    git("worktree", "add", wt2, "-b", "fork/id2");
    expect(
      registerFork(wt2, "fork/id2", { sessionId: "sub-y", workspaceDir: ws }),
    ).toBe(true);
    markForkFailed(wt2, "fork/id2", { reason: "boom", expectedScope: scope });
    const meta2 = readRegistry().forks["fork/id2"]!;
    expect(meta2["status"]).toBe("failed");
    expect(meta2["fail_reason"]).toBe("boom");
    expect(forksMergedIntoHead(proj, { scopeId: scope })).toBe(false);

    const scope2 = beginForkScope(ws);
    expect(scope2).not.toBe(scope);
    expect(readRegistry().forks["fork/id2"]).toBeUndefined();
    expect(existsSync(join(ws, ".qwenpaw", "fork_active_scope"))).toBe(true);
  });

  test("register refuses without workspace binding", () => {
    expect(
      registerFork(wt, "fork/id1", {
        sessionId: "sub-x",
        workspaceDir: null,
        currentAgentId: null,
      }),
    ).toBe(false);
    expect(
      registerFork(join(dir, "missing-wt"), "fork/x", { workspaceDir: ws }),
    ).toBe(false);
  });
});
