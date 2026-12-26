import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSecretDir } from "../envs/store.ts";
import { SecretStore } from "../security/secret-store.ts";
import { TerminalManager } from "../services/terminal.ts";
import { AuthStore } from "./auth-store.ts";
import { createFetchHandler } from "./server.ts";

afterEach(() => {
  delete process.env.QWENPAW_AUTH_ENABLED;
});

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "qp-terminal-"));
  const project = join(dir, "project");
  await Bun.$`mkdir -p ${project}`.quiet();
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
  const secretDir = resolveSecretDir(dir);
  const secrets = new SecretStore(secretDir, { QWENPAW_DISABLE_KEYRING: "1" });
  const authStore = new AuthStore(secretDir, secrets);
  const token = authStore.registerUser("alice", "pw-one")!;
  process.env.QWENPAW_AUTH_ENABLED = "true";
  const terminalManager = new TerminalManager();
  const handler = createFetchHandler({
    health: { startupReady: true, startedAt: 0, listLoadedAgents: () => [] },
    workingDir: dir,
    authStore,
    terminalManager,
  });
  return { dir, project, handler, token, terminalManager };
}

const auth = (token: string) => ({ Authorization: "Bearer " + token });

const call = (
  handler: ReturnType<typeof createFetchHandler>,
  path: string,
  init?: RequestInit,
) => handler(new Request("http://localhost" + path, init));

describe("terminal routes", () => {
  test("creates the default workspace directory on a fresh install", async () => {
    const { handler, token, dir } = await setup();
    // Drop the configured project dir so the terminal falls back to
    // the agent workspace, then remove that directory to model a
    // fresh install whose workspace is created on first agent run.
    await Bun.write(
      join(dir, "workspaces", "default", "agent.json"),
      JSON.stringify({ id: "default", name: "Main", backend: "qwenpaw" }),
    );
    const { rmSync } = await import("node:fs");
    rmSync(join(dir, "workspaces", "default"), {
      recursive: true,
      force: true,
    });
    const group = crypto.randomUUID();
    const created = await call(handler, "/api/terminals/" + group, {
      method: "POST",
      headers: auth(token),
    });
    expect(created.status).toBe(200);
    const { existsSync, statSync } = await import("node:fs");
    expect(
      existsSync(join(dir, "workspaces", "default")) &&
        statSync(join(dir, "workspaces", "default")).isDirectory(),
    ).toBe(true);
  });

  test("status advertises enabled only when auth is on", async () => {
    const { handler, token } = await setup();
    const on = (await (
      await call(handler, "/api/terminals/status", { headers: auth(token) })
    ).json()) as Record<string, unknown>;
    expect(on.enabled).toBe(true);
    delete process.env.QWENPAW_AUTH_ENABLED;
    const off = (await (
      await call(handler, "/api/terminals/status", { headers: auth(token) })
    ).json()) as Record<string, unknown>;
    expect(off.enabled).toBe(false);
  });

  test("create, input, long-poll output, rename, resize, close", async () => {
    const { handler, token, terminalManager } = await setup();
    const group = crypto.randomUUID();
    const headers = auth(token);

    const noAuth = await call(handler, "/api/terminals/" + group);
    expect(noAuth.status).toBe(401);

    const created = await call(handler, "/api/terminals/" + group, {
      method: "POST",
      headers,
    });
    expect(created.status).toBe(200);
    const info = (await created.json()) as Record<string, unknown>;
    expect(typeof info.id).toBe("string");
    const tid = String(info.id);

    const input = await call(
      handler,
      "/api/terminals/" + group + "/" + tid + "/input",
      {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ data: "echo qp-marker-42\n" }),
      },
    );
    expect(input.status).toBe(200);

    let cursor = 0;
    let seen = "";
    for (let i = 0; i < 40 && !seen.includes("qp-marker-42"); i++) {
      const out = (await (
        await call(
          handler,
          "/api/terminals/" + group + "/" + tid + "/output?after=" + cursor,
          {
            headers,
          },
        )
      ).json()) as { data: string; cursor: number };
      seen += out.data;
      cursor = out.cursor;
    }
    expect(seen).toContain("qp-marker-42");

    const tooLong = await call(
      handler,
      "/api/terminals/" + group + "/" + tid + "/input",
      {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ data: "x".repeat(16385) }),
      },
    );
    expect(tooLong.status).toBe(422);

    const resize = await call(
      handler,
      "/api/terminals/" + group + "/" + tid + "/resize",
      {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ rows: 40, cols: 120 }),
      },
    );
    expect(resize.status).toBe(200);
    const badResize = await call(
      handler,
      "/api/terminals/" + group + "/" + tid + "/resize",
      {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ rows: 1, cols: 120 }),
      },
    );
    expect(badResize.status).toBe(422);

    const renamed = await call(handler, "/api/terminals/" + group + "/" + tid, {
      method: "PATCH",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ title: " work " }),
    });
    expect(((await renamed.json()) as Record<string, unknown>).title).toBe(
      "work",
    );

    const otherGroup = crypto.randomUUID();
    const foreign = await call(
      handler,
      "/api/terminals/" + otherGroup + "/" + tid + "/output",
      {
        headers,
      },
    );
    expect(foreign.status).toBe(404);

    const closed = await call(handler, "/api/terminals/" + group + "/" + tid, {
      method: "DELETE",
      headers,
    });
    expect(closed.status).toBe(200);
    const gone = await call(
      handler,
      "/api/terminals/" + group + "/" + tid + "/output",
      {
        headers,
      },
    );
    expect(gone.status).toBe(404);
    terminalManager.shutdown();
  });

  test("cross-site origin rejected, same-origin allowed", async () => {
    const { handler, token, terminalManager } = await setup();
    const group = crypto.randomUUID();
    const evil = await call(handler, "/api/terminals/" + group, {
      headers: { ...auth(token), Origin: "https://evil.example.com" },
    });
    expect(evil.status).toBe(403);
    const local = await call(handler, "/api/terminals/" + group, {
      headers: { ...auth(token), Origin: "http://localhost:5173" },
    });
    expect(local.status).toBe(200);
    terminalManager.shutdown();
  });
});
