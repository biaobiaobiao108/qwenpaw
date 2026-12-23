import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFetchHandler } from "./server.ts";

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "qp-git-"));
  const project = join(dir, "project");
  await Bun.$`mkdir -p ${project}`.quiet();
  await Bun.write(join(project, "hello.txt"), "line one\n");
  await Bun.write(
    join(dir, "config.json"),
    JSON.stringify({
      agents: {
        active_agent: "default",
        profiles: {
          default: {
            id: "default",
            workspace_dir: join(dir, "workspaces", "default"),
          },
        },
      },
    }),
  );
  await Bun.write(
    join(dir, "workspaces", "default", "agent.json"),
    JSON.stringify({
      id: "default",
      name: "Main",
      backend: "qwenpaw",
      project_dirs: [{ path: project }],
    }),
  );
  const handler = createFetchHandler({
    health: { startupReady: true, startedAt: 0, listLoadedAgents: () => [] },
    workingDir: dir,
  });
  return { dir, project, handler };
}

const call = (
  handler: ReturnType<typeof createFetchHandler>,
  path: string,
  init?: RequestInit,
) => handler(new Request("http://localhost" + path, init));

const post = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

describe("git routes", () => {
  test("status auto-inits repo with initial commit and default gitignore", async () => {
    const { handler, project } = await setup();
    const res = await call(handler, "/api/workspace/git/status");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(typeof body.branch).toBe("string");
    expect((body.branch as string).length).toBeGreaterThan(0);
    expect(body.changes).toEqual([]);
    expect(existsSync(join(project, ".git"))).toBe(true);
    const gitignore = await Bun.file(join(project, ".gitignore")).text();
    expect(gitignore).toContain("node_modules/");
    expect(gitignore).toContain("agent.json");
  });

  test("stage, commit, log, branches, diff, discard flow", async () => {
    const { handler, project, dir } = await setup();
    await call(handler, "/api/workspace/git/status");
    await Bun.write(join(project, "hello.txt"), "line one\nline two\n");
    await Bun.write(join(project, "new.txt"), "fresh\n");

    const status = (await (
      await call(handler, "/api/workspace/git/status")
    ).json()) as {
      changes: Array<Record<string, unknown>>;
    };
    expect(status.changes.length).toBeGreaterThan(0);

    const diff = (await (
      await call(handler, "/api/workspace/git/diff?path=hello.txt")
    ).json()) as Record<string, unknown>;
    expect(String(diff.diff)).toContain("line two");

    const traversal = await call(
      handler,
      "/api/workspace/git/diff?path=../outside.txt",
    );
    expect(traversal.status).toBe(400);

    const stage = await call(
      handler,
      "/api/workspace/git/stage",
      post({ paths: [] }),
    );
    expect(stage.status).toBe(200);
    const commit = await call(
      handler,
      "/api/workspace/git/commit",
      post({ message: "second version" }),
    );
    expect(commit.status).toBe(200);
    expect(((await commit.json()) as Record<string, unknown>).committed).toBe(
      true,
    );

    const log = (await (
      await call(handler, "/api/workspace/git/log?limit=5")
    ).json()) as Array<Record<string, unknown>>;
    expect(log[0]?.message).toBe("second version");
    expect(log[0]?.author).toBe("QwenPaw");
    expect(String(log[0]?.hash).length).toBe(8);
    const headHash = String(log[0]?.hash);

    const branches = (await (
      await call(handler, "/api/workspace/git/branches")
    ).json()) as Array<Record<string, unknown>>;
    expect(branches.some((b) => b.current === true)).toBe(true);

    const commitDiff = (await (
      await call(
        handler,
        "/api/workspace/git/commit-diff?commit_hash=" + headHash,
      )
    ).json()) as Record<string, unknown>;
    expect(String(commitDiff.diff)).toContain("second version");

    await Bun.write(join(project, "hello.txt"), "dirty\n");
    const discard = await call(
      handler,
      "/api/workspace/git/discard",
      post({ paths: ["hello.txt"] }),
    );
    expect(discard.status).toBe(200);
    expect(await Bun.file(join(project, "hello.txt")).text()).toBe(
      "line one\nline two\n",
    );

    const checkout = await call(
      handler,
      "/api/workspace/git/checkout",
      post({ branch: "feature-x", create: true }),
    );
    expect(checkout.status).toBe(200);
    const status2 = (await (
      await call(handler, "/api/workspace/git/status")
    ).json()) as Record<string, unknown>;
    expect(status2.branch).toBe("feature-x");

    const injectedBranch = await call(
      handler,
      "/api/workspace/git/checkout",
      post({ branch: "--orphan", create: true }),
    );
    expect(injectedBranch.status).toBe(400);

    const outputFile = join(dir, "git-output-injection");
    const injectedShow = await call(
      handler,
      "/api/workspace/git/commit-diff?commit_hash=" +
        encodeURIComponent(`--output=${outputFile}`),
    );
    expect(injectedShow.status).toBe(400);
    expect(existsSync(outputFile)).toBe(false);
  });

  test("empty commit message rejected, unknown chat 404", async () => {
    const { handler } = await setup();
    await call(handler, "/api/workspace/git/status");
    const empty = await call(
      handler,
      "/api/workspace/git/commit",
      post({ message: "  " }),
    );
    expect(empty.status).toBe(400);
    const missingChat = await call(handler, "/api/workspace/git/status", {
      headers: { "X-Chat-Id": "nope" },
    });
    expect(missingChat.status).toBe(404);
  });

  test("pending project dir override wins over agent config", async () => {
    const { handler, dir } = await setup();
    const other = join(dir, "other-proj");
    await Bun.$`mkdir -p ${other}`.quiet();
    await Bun.write(join(other, "x.txt"), "x\n");
    const res = await call(handler, "/api/workspace/git/status", {
      headers: { "X-Session-Project-Dir": other },
    });
    expect(res.status).toBe(200);
    expect(existsSync(join(other, ".git"))).toBe(true);
    const bad = await call(handler, "/api/workspace/git/status", {
      headers: { "X-Session-Project-Dir": join(dir, "missing-dir") },
    });
    expect(bad.status).toBe(400);
  });
});
