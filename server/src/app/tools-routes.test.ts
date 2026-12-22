import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSecretDir } from "../envs/store.ts";
import { SecretStore } from "../security/secret-store.ts";
import { CredentialStore } from "../mcp/stores.ts";
import { createFetchHandler, type ServerDeps } from "./server.ts";

let dir: string;
let workspace: string;
let credentialStore: CredentialStore;
const reloads: string[] = [];

beforeEach(async () => {
  reloads.length = 0;
  dir = mkdtempSync(join(tmpdir(), "qp-tools-"));
  workspace = join(dir, "workspaces", "default");
  await Bun.write(
    join(dir, "config.json"),
    JSON.stringify({
      agents: {
        active_agent: "default",
        agent_order: ["default"],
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
      tools: {
        builtin_tools: {
          read_file: {
            name: "read_file",
            enabled: false,
            description: "Read file contents",
            display_to_user: true,
            async_execution: false,
            icon: "📄",
            config: {},
          },
          web_search: {
            name: "web_search",
            enabled: true,
            description: "Search",
            display_to_user: true,
            async_execution: true,
            icon: "🔎",
            config: { provider: "tavily" },
          },
        },
      },
    }),
  );
  credentialStore = new CredentialStore(
    join(workspace, "credentials.yaml"),
    new SecretStore(resolveSecretDir(dir), {
      QWENPAW_DISABLE_KEYRING: "1",
    }),
  );
});

afterEach(() => {});

function handler(extra?: Partial<ServerDeps>) {
  return createFetchHandler({
    health: { startupReady: true, startedAt: 0, listLoadedAgents: () => [] },
    workingDir: dir,
    secretStore: new SecretStore(resolveSecretDir(dir), {
      QWENPAW_DISABLE_KEYRING: "1",
    }),
    onAgentReload: (agentId) => {
      reloads.push(agentId);
    },
    tools: {
      credentialStoreFor: () => credentialStore,
    },
    ...extra,
  });
}

const call = (
  h: ReturnType<typeof handler>,
  path: string,
  init?: RequestInit,
) => h(new Request(`http://localhost${path}`, init));

interface SavedToolEntry {
  enabled: boolean;
  async_execution: boolean;
  config: Record<string, unknown>;
}

function readAgentJson(): {
  tools: { builtin_tools: Record<string, SavedToolEntry> };
} {
  return JSON.parse(readFileSync(join(workspace, "agent.json"), "utf8")) as {
    tools: { builtin_tools: Record<string, SavedToolEntry> };
  };
}

describe("tools routes", () => {
  test("list merges saved entries with descriptor defaults", async () => {
    const res = await call(handler(), "/api/tools");
    expect(res.status).toBe(200);
    const list = (await res.json()) as Array<Record<string, unknown>>;
    const byName = new Map(list.map((t) => [t.name as string, t]));
    expect(byName.get("read_file")?.enabled).toBe(false);
    expect(byName.get("grep_search")?.enabled).toBe(true);
    expect(byName.get("append_file")?.enabled).toBe(false);
    expect(byName.get("web_search")?.requires_config).toBe(true);
    const fields = byName.get("web_search")?.config_fields as Array<
      Record<string, unknown>
    >;
    expect(fields.map((f) => f.name)).toEqual(["provider", "api_key"]);
    expect(fields[0]?.options).toEqual(["tavily", "anysearch", "firecrawl"]);
    expect(byName.get("read_file")?.icon).toBe("📄");
    expect(byName.get("execute_shell_command")?.icon).toBe("💻");
  });

  test("agent-scoped list path resolves the path agent", async () => {
    const res = await call(handler(), "/api/agents/default/tools");
    expect(res.status).toBe(200);
    const list = (await res.json()) as unknown[];
    expect(list.length).toBeGreaterThan(5);
  });

  test("toggle flips, persists to agent.json, schedules reload", async () => {
    const res = await call(handler(), "/api/tools/read_file/toggle", {
      method: "PATCH",
    });
    expect(res.status).toBe(200);
    const info = (await res.json()) as Record<string, unknown>;
    expect(info.enabled).toBe(true);
    expect(readAgentJson().tools.builtin_tools.read_file!.enabled).toBe(true);
    expect(reloads).toEqual(["default"]);

    const missing = await call(handler(), "/api/tools/nope_tool/toggle", {
      method: "PATCH",
    });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({
      detail: "Tool 'nope_tool' not found",
    });
  });

  test("async-execution updates and validates", async () => {
    const res = await call(handler(), "/api/tools/read_file/async-execution", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ async_execution: true }),
    });
    expect(res.status).toBe(200);
    expect(
      ((await res.json()) as Record<string, unknown>).async_execution,
    ).toBe(true);
    expect(readAgentJson().tools.builtin_tools.read_file!.async_execution).toBe(
      true,
    );

    const bad = await call(handler(), "/api/tools/read_file/async-execution", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ async_execution: "yes" }),
    });
    expect(bad.status).toBe(422);
  });

  test("get config masks stored credential by provider", async () => {
    credentialStore.put({
      ref: "tool/web_search/tavily",
      kind: "static",
      public: {},
      secrets: { api_key: "tvly-secret-key-1234" },
      meta: {},
    });
    const res = await call(handler(), "/api/tools/web_search/config");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.provider).toBe("tavily");
    expect(body.api_key).not.toBe("tvly-secret-key-1234");
    expect(String(body.api_key)).toContain("*");

    const byProvider = await call(
      handler(),
      "/api/tools/web_search/config?provider=firecrawl",
    );
    const body2 = (await byProvider.json()) as Record<string, unknown>;
    expect(body2.provider).toBe("firecrawl");
    expect(body2.api_key).toBeUndefined();
  });

  test("post config stores credential separately and strips api_key from agent.json", async () => {
    const res = await call(handler(), "/api/tools/web_search/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        config: { provider: "anysearch", api_key: "as_sk_newkey" },
      }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: "success",
      message: "Configuration updated",
    });
    expect(readAgentJson().tools.builtin_tools.web_search!.config).toEqual({
      provider: "anysearch",
    });
    expect(
      credentialStore.get("tool/web_search/anysearch").secrets.api_key,
    ).toBe("as_sk_newkey");
    expect(reloads).toEqual(["default"]);
  });

  test("post config with blank key deletes stored credential", async () => {
    credentialStore.put({
      ref: "tool/web_search/tavily",
      kind: "static",
      public: {},
      secrets: { api_key: "old-key" },
      meta: {},
    });
    const res = await call(handler(), "/api/tools/web_search/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ config: { provider: "tavily", api_key: "" } }),
    });
    expect(res.status).toBe(200);
    expect(existsSync(join(workspace, "credentials.yaml"))).toBe(true);
    expect(credentialStore.getOptional("tool/web_search/tavily")).toBeNull();
  });

  test("post config for unknown tool 404s", async () => {
    const res = await call(handler(), "/api/tools/nope_tool/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ config: {} }),
    });
    expect(res.status).toBe(404);
  });

  test("get config for plain tool returns saved config", async () => {
    const res = await call(handler(), "/api/tools/read_file/config");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
  });
});
