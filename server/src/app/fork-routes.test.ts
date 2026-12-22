import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFetchHandler } from "./server.ts";
import type { TranscriptCatalog } from "../chats/transcript-catalog.ts";

let dir: string;
let proj: string;
let workspace: string;
const cloneCalls: Array<Record<string, unknown>> = [];
const runtimeWrites: Array<Record<string, unknown>> = [];
let cloneResult = true;

function fakeCatalog(): TranscriptCatalog {
  return {
    cloneSession: (args: Record<string, unknown>) => {
      cloneCalls.push(args);
      return cloneResult;
    },
    writeRuntimeState: (args: Record<string, unknown>) => {
      runtimeWrites.push(args);
      return [1, true];
    },
  } as unknown as TranscriptCatalog;
}

beforeEach(async () => {
  cloneCalls.length = 0;
  runtimeWrites.length = 0;
  cloneResult = true;
  dir = mkdtempSync(join(tmpdir(), "qp-forkroute-"));
  proj = join(dir, "proj");
  workspace = join(dir, "workspaces", "default");
  mkdirSync(proj, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  const env = {
    ...process.env,
    GIT_AUTHOR_DATE: "2024-01-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2024-01-01T00:00:00Z",
  };
  const git = (...args: string[]) => {
    const r = spawnSync("git", args, { cwd: proj, encoding: "utf8", env });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  };
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@t.t");
  git("config", "user.name", "T");
  writeFileSync(join(proj, "file.txt"), "base\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  await Bun.write(
    join(dir, "config.json"),
    JSON.stringify({
      agents: {
        active_agent: "default",
        profiles: {
          default: { id: "default", workspace_dir: workspace },
        },
      },
    }),
  );
  await Bun.write(
    join(workspace, "agent.json"),
    JSON.stringify({
      id: "default",
      name: "Main",
      backend: "qwenpaw",
      project_dir: proj,
    }),
  );
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function handler() {
  return createFetchHandler({
    health: { startupReady: true, startedAt: 0, listLoadedAgents: () => [] },
    workingDir: dir,
    transcriptCatalogFor: () => fakeCatalog(),
  });
}

async function callFork(peer: string | null): Promise<Response> {
  const h = handler();
  const req = new Request("http://localhost/api/fork/agent", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      agent_id: "default",
      parent_session_id: "sess-1",
      user_id: "u1",
      channel: "console",
    }),
  });
  const server = peer ? { requestIP: () => ({ address: peer }) } : undefined;
  return h(req, server);
}

describe("fork routes", () => {
  test("creates worktree and clones session for localhost callers", async () => {
    const res = await callFork("127.0.0.1");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    const wtPath = String(body["worktree_path"]);
    expect(String(body["worktree_branch"])).toStartWith("fork/");
    expect(existsSync(join(wtPath, "file.txt"))).toBe(true);
    expect(String(body["fork_session_id"])).toStartWith("sub-");
    expect(cloneCalls).toHaveLength(1);
    expect(cloneCalls[0]?.["source_session_id"]).toBe("sess-1");
    expect(runtimeWrites).toHaveLength(0);
  });

  test("rejects non-localhost callers", async () => {
    const res = await callFork("8.8.8.8");
    expect(res.status).toBe(403);
    expect(((await res.json()) as { detail: string }).detail).toBe(
      "Fork endpoint is localhost-only",
    );
  });

  test("failed clone writes empty runtime state", async () => {
    cloneResult = false;
    const res = await callFork("::1");
    expect(res.status).toBe(200);
    expect(runtimeWrites).toHaveLength(1);
    expect(runtimeWrites[0]?.["state"]).toEqual({});
  });

  test("unknown agent is 404", async () => {
    const h = handler();
    const req = new Request("http://localhost/api/fork/agent", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent_id: "ghost", parent_session_id: "s" }),
    });
    const res = await h(req, { requestIP: () => ({ address: "127.0.0.1" }) });
    expect(res.status).toBe(404);
  });
});
