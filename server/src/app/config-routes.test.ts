import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeTimezone } from "./config-routes.ts";
import { createFetchHandler } from "./server.ts";

async function setup(extra?: { onHeartbeatRun?: (agentId: string) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "qp-config-"));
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
      user_timezone: "UTC",
      security: {
        allow_no_auth_hosts: ["127.0.0.1", "::1"],
        file_guard: {
          enabled: true,
          sensitive_files: [],
          allow_preview_outside_workspace: true,
        },
      },
    }),
  );
  await Bun.write(
    join(dir, "workspaces", "default", "agent.json"),
    JSON.stringify({ id: "default", name: "Main", backend: "qwenpaw" }),
  );
  const handler = createFetchHandler({
    health: { startupReady: true, startedAt: 0, listLoadedAgents: () => [] },
    workingDir: dir,
    ...extra,
  });
  return { dir, handler };
}

const call = (
  handler: ReturnType<typeof createFetchHandler>,
  path: string,
  init?: RequestInit,
) => handler(new Request(`http://localhost${path}`, init));

const put = (body: unknown): RequestInit => ({
  method: "PUT",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

describe("timezone routes", () => {
  test("normalizeTimezone maps aliases and rejects junk", () => {
    expect(normalizeTimezone("Asia/Calcutta")).toBe("Asia/Kolkata");
    expect(normalizeTimezone("Asia/Beijing")).toBe("Asia/Shanghai");
    expect(normalizeTimezone("UTC")).toBe("UTC");
    expect(normalizeTimezone("America/New_York")).toBe("America/New_York");
    expect(normalizeTimezone("Mars/Olympus")).toBeNull();
    expect(normalizeTimezone("")).toBeNull();
  });

  test("GET/PUT roundtrip persists to config.json", async () => {
    const { handler, dir } = await setup();
    expect(
      await (await call(handler, "/api/config/user-timezone")).json(),
    ).toEqual({
      timezone: "UTC",
    });
    const res = await call(
      handler,
      "/api/config/user-timezone",
      put({ timezone: "Asia/Calcutta" }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ timezone: "Asia/Kolkata" });
    const saved = JSON.parse(
      readFileSync(join(dir, "config.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(saved.user_timezone).toBe("Asia/Kolkata");
    const bad = await call(
      handler,
      "/api/config/user-timezone",
      put({ timezone: "Nope/Zone" }),
    );
    expect(bad.status).toBe(400);
    const empty = await call(
      handler,
      "/api/config/user-timezone",
      put({ timezone: " " }),
    );
    expect(empty.status).toBe(400);
  });
});

describe("llm routing routes", () => {
  test("defaults and PUT normalization", async () => {
    const { handler } = await setup();
    expect(
      await (await call(handler, "/api/config/agents/llm-routing")).json(),
    ).toEqual({
      enabled: false,
      mode: "local_first",
      local: { provider_id: "", model: "" },
      cloud: null,
    });
    const res = await call(
      handler,
      "/api/config/agents/llm-routing",
      put({
        enabled: true,
        mode: "cloud_first",
        local: { provider_id: "ollama", model: "llama" },
        cloud: { provider_id: "openai", model: "gpt" },
      }),
    );
    expect(await res.json()).toEqual({
      enabled: true,
      mode: "cloud_first",
      local: { provider_id: "ollama", model: "llama" },
      cloud: { provider_id: "openai", model: "gpt" },
    });
    const bad = await call(
      handler,
      "/api/config/agents/llm-routing",
      put({ mode: "sideways" }),
    );
    expect(bad.status).toBe(422);
  });
});

describe("security config routes", () => {
  test("allow-no-auth-hosts normalizes, dedupes, rejects junk", async () => {
    const { handler } = await setup();
    const res = await call(
      handler,
      "/api/config/security/allow-no-auth-hosts",
      put({
        hosts: [
          " 10.0.0.1 ",
          "",
          "10.0.0.1",
          "2001:0DB8:0000:0000:0000:0000:0000:0001",
        ],
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ hosts: ["10.0.0.1", "2001:db8::1"] });
    const bad = await call(
      handler,
      "/api/config/security/allow-no-auth-hosts",
      put({ hosts: ["example.com"] }),
    );
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as Record<string, unknown>).detail).toContain(
      "Only literal IPv4/IPv6",
    );
  });

  test("file-guard GET merges compat secret dirs, PUT persists", async () => {
    const { handler } = await setup();
    const before = (await (
      await call(handler, "/api/config/security/file-guard")
    ).json()) as Record<string, unknown>;
    expect(before.enabled).toBe(true);
    const paths = before.paths as string[];
    expect(paths.some((p) => p.includes(".qwenpaw.secret"))).toBe(true);
    const res = await call(
      handler,
      "/api/config/security/file-guard",
      put({ enabled: false, paths: ["/tmp/secret.txt"] }),
    );
    const after = (await res.json()) as Record<string, unknown>;
    expect(after.enabled).toBe(false);
    expect((after.paths as string[])[0]).toBe("/tmp/secret.txt");
    expect(after.allow_preview_outside_workspace).toBe(true);
  });
});

describe("heartbeat routes", () => {
  test("defaults, PUT persists snake_case on disk, returns camelCase", async () => {
    const { handler, dir } = await setup();
    expect(await (await call(handler, "/api/config/heartbeat")).json()).toEqual(
      {
        enabled: false,
        every: "6h",
        target: "main",
        timeoutSeconds: 300,
        activeHours: null,
      },
    );
    const res = await call(
      handler,
      "/api/config/heartbeat",
      put({
        enabled: true,
        every: "1h",
        target: "main",
        timeoutSeconds: 60,
        activeHours: { start: "08:00", end: "22:00" },
      }),
    );
    expect(await res.json()).toEqual({
      enabled: true,
      every: "1h",
      target: "main",
      timeoutSeconds: 60,
      activeHours: { start: "08:00", end: "22:00" },
    });
    const saved = JSON.parse(
      readFileSync(join(dir, "workspaces", "default", "agent.json"), "utf8"),
    ) as Record<string, unknown>;
    const hb = saved.heartbeat as Record<string, unknown>;
    expect(hb.timeout_seconds).toBe(60);
    expect(hb.active_hours).toEqual({ start: "08:00", end: "22:00" });
    expect(saved.name).toBe("Main");
  });

  test("timeout out of range is rejected", async () => {
    const { handler } = await setup();
    const res = await call(
      handler,
      "/api/config/heartbeat",
      put({ enabled: true, timeoutSeconds: 99999 }),
    );
    expect(res.status).toBe(422);
  });

  test("run without runner wiring is 501, with hook is started", async () => {
    const bare = await setup();
    const noRunner = await call(bare.handler, "/api/config/heartbeat/run", {
      method: "POST",
    });
    expect(noRunner.status).toBe(501);
    let ranFor = "";
    const wired = await setup({
      onHeartbeatRun: (agentId) => {
        ranFor = agentId;
      },
    });
    const res = await call(wired.handler, "/api/config/heartbeat/run", {
      method: "POST",
    });
    expect(await res.json()).toEqual({ started: true });
    expect(ranFor).toBe("default");
  });
});
