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

  test("allow-no-auth-hosts defaults to empty without loopback entries", async () => {
    const { dir, handler } = await setup();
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
    const res = await call(handler, "/api/config/security/allow-no-auth-hosts");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ hosts: [] });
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

  test("skill scanner config, whitelist and blocked history roundtrip", async () => {
    const { handler, dir } = await setup();
    expect(
      await (await call(handler, "/api/config/security/skill-scanner")).json(),
    ).toEqual({ mode: "block", timeout: 30, whitelist: [] });

    const saved = await call(
      handler,
      "/api/config/security/skill-scanner",
      put({
        mode: "warn",
        timeout: 45,
        whitelist: [
          {
            skill_name: "safe",
            content_hash: "abc",
            added_at: "2026-12-25T00:00:00.000Z",
          },
        ],
      }),
    );
    expect(saved.status).toBe(200);
    await call(handler, "/api/config/security/skill-scanner/whitelist", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ skill_name: "reviewed", content_hash: "def" }),
    });
    expect(
      (
        (await (
          await call(handler, "/api/config/security/skill-scanner")
        ).json()) as { whitelist: unknown[] }
      ).whitelist,
    ).toHaveLength(2);

    const removed = await call(
      handler,
      "/api/config/security/skill-scanner/whitelist/safe",
      { method: "DELETE" },
    );
    expect(await removed.json()).toEqual({
      removed: true,
      skill_name: "safe",
    });

    await Bun.write(
      join(dir, "skill_scanner_blocked.json"),
      JSON.stringify([
        {
          skill_name: "bad",
          blocked_at: "2026-12-25T01:00:00.000Z",
          max_severity: "HIGH",
          findings: [],
          content_hash: "bad-hash",
          action: "blocked",
        },
      ]),
    );
    expect(
      await (
        await call(
          handler,
          "/api/config/security/skill-scanner/blocked-history",
        )
      ).json(),
    ).toEqual([
      {
        skill_name: "bad",
        blocked_at: "2026-12-25T01:00:00.000Z",
        max_severity: "HIGH",
        findings: [],
        content_hash: "bad-hash",
        action: "blocked",
      },
    ]);
    expect(
      await (
        await call(
          handler,
          "/api/config/security/skill-scanner/blocked-history/0",
          { method: "DELETE" },
        )
      ).json(),
    ).toEqual({ removed: true });
    expect(
      await (
        await call(
          handler,
          "/api/config/security/skill-scanner/blocked-history",
          { method: "DELETE" },
        )
      ).json(),
    ).toEqual({ cleared: true });
  });
});

describe("security tool-guard and sandbox routes", () => {
  test("tool-guard defaults, PUT persists and returns full config", async () => {
    const { handler, dir } = await setup();
    const initial = await (
      await call(handler, "/api/config/security/tool-guard")
    ).json();
    expect(initial).toEqual({
      enabled: true,
      guarded_tools: null,
      denied_tools: [],
      custom_rules: [],
      disabled_rules: [],
      auto_denied_rules: [],
      shell_evasion_checks: {},
    });
    const res = await call(
      handler,
      "/api/config/security/tool-guard",
      put({ enabled: false, denied_tools: ["shell"] }),
    );
    expect(res.status).toBe(200);
    const saved = (await res.json()) as Record<string, unknown>;
    expect(saved.enabled).toBe(false);
    expect(saved.denied_tools).toEqual(["shell"]);
    const doc = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
    expect(doc.security.tool_guard.enabled).toBe(false);
  });

  test("builtin-rules come from the YAML rules directory", async () => {
    const { handler } = await setup();
    const res = await call(
      handler,
      "/api/config/security/tool-guard/builtin-rules",
    );
    expect(res.status).toBe(200);
    const rules = (await res.json()) as Array<Record<string, unknown>>;
    expect(rules.length).toBeGreaterThan(0);
    expect(rules[0]).toHaveProperty("id");
    expect(rules[0]).toHaveProperty("patterns");
  });

  test("sandbox GET/PUT roundtrip with status fields", async () => {
    const { handler } = await setup();
    const off = await (
      await call(handler, "/api/config/security/sandbox")
    ).json();
    expect(off.enabled).toBe(true);
    expect(typeof off.effective).toBe("boolean");
    const proposed = await (
      await call(handler, "/api/config/security/sandbox?enabled=true")
    ).json();
    expect(proposed.enabled).toBe(true);
    const bad = await call(
      handler,
      "/api/config/security/sandbox",
      put({ enabled: "yes" }),
    );
    expect(bad.status).toBe(422);
  });

  test("deny-paths-protection reports unsupported off Windows", async () => {
    const { handler } = await setup();
    if (process.platform === "win32") return;
    const res = await call(
      handler,
      "/api/config/security/sandbox/deny-paths-protection",
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.platform_supported).toBe(false);
    expect(body.active).toBe(false);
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
    const badEvery = await call(
      handler,
      "/api/config/heartbeat",
      put({ every: "whenever", target: "main" }),
    );
    expect(badEvery.status).toBe(422);
    const badTarget = await call(
      handler,
      "/api/config/heartbeat",
      put({ every: "30m", target: "somewhere" }),
    );
    expect(badTarget.status).toBe(422);
    const cronEvery = await call(
      handler,
      "/api/config/heartbeat",
      put({ every: "0 9 * * mon", target: "inbox" }),
    );
    expect(cronEvery.status).toBe(200);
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
