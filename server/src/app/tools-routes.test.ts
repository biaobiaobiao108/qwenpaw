import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSecretDir } from "../envs/store.ts";
import { SecretStore } from "../security/secret-store.ts";
import { createFetchHandler, type ServerDeps } from "./server.ts";

let dir: string;
let workspace: string;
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
            timeout_seconds: 42,
            display_to_user: true,
            async_execution: false,
            icon: "📄",
            config: {},
          },
        },
      },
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
    expect(byName.get("read_file")?.icon).toBe("📄");
    expect(byName.get("execute_shell_command")?.icon).toBe("💻");
  });

  test("browser tool exposes no implementation-mode config", async () => {
    const list = (await (await call(handler(), "/api/tools")).json()) as Array<
      Record<string, unknown>
    >;
    const browser = list.find((tool) => tool.name === "browser");
    expect(browser?.config_values).toBeNull();

    const res = await call(handler(), "/api/tools/browser/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ config: { experimental: true } }),
    });
    expect(res.status).toBe(200);
    const root = JSON.parse(readFileSync(join(dir, "config.json"), "utf8")) as {
      browser?: Record<string, unknown>;
    };
    expect(root.browser?.experimental).toBeUndefined();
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

test("capabilities are scoped, validated and saved as one edit", async () => {
  const h = handler(),
    path = "/api/tools/capabilities/config";
  const post = (config: unknown) =>
    call(h, path, {
      method: "POST",
      body: JSON.stringify({ config }),
      headers: { "content-type": "application/json" },
    });
  expect(await (await call(h, path)).json()).toMatchObject({
    native_search: "off",
    dynamic_loading: null,
  });
  expect((await post({ native_search: "external" })).status).toBe(422);
  expect(
    (await post({ enabled_tools: { read_file: true, invalid: true } })).status,
  ).toBe(422);
  expect(reloads).toHaveLength(0);
  expect(
    (
      await post({
        native_search: "auto",
        dynamic_loading: true,
        enabled_tools: { read_file: true, write_file: false },
      })
    ).status,
  ).toBe(200);
  expect(await (await call(h, path)).json()).toMatchObject({
    native_search: "auto",
    dynamic_loading: true,
  });
  expect(
    (
      await post({
        dynamic_loading: null,
      })
    ).status,
  ).toBe(200);
  expect(await (await call(h, path)).json()).toMatchObject({
    dynamic_loading: null,
  });
  expect(readAgentJson().tools.builtin_tools.read_file?.enabled).toBe(true);
  expect(reloads).toEqual(["default", "default"]);
});

test("concurrent changes preserve separate fields and reject stale versions", async () => {
  const h = handler();
  const list = await call(h, "/api/tools");
  const etag = list.headers.get("etag")!;
  expect(etag).toBeTruthy();
  const requests = [
    "read_file",
    "write_file",
    "edit_file",
    "append_file",
    "glob_search",
    "grep_search",
  ].map((name) =>
    call(h, "/api/tools/" + name + "/toggle", { method: "PATCH" }),
  );
  const responses = await Promise.all(requests);
  expect(responses.every((response) => response.ok)).toBe(true);
  const doc = await Bun.file(join(workspace, "agent.json")).json();
  expect(doc.tools.builtin_tools.read_file.timeout_seconds).toBe(42);
  for (const response of responses) {
    const { name, enabled } = (await response.json()) as {
      name: string;
      enabled: boolean;
    };
    expect(doc.tools.builtin_tools[name].enabled).toBe(enabled);
  }
  expect(
    (
      await call(h, "/api/tools/read_file/toggle", {
        method: "PATCH",
        headers: { "If-Match": etag },
      })
    ).status,
  ).toBe(412);
});
