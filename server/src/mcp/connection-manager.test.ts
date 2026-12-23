import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SecretStore } from "../security/secret-store.ts";
import { CredentialStore } from "./stores.ts";
import { McpConnectionManager, type McpToolsClientDeps } from "./session.ts";
import type { DriverCard } from "./types.ts";

function credentialStore(): CredentialStore {
  const dir = mkdtempSync(join(tmpdir(), "qp-mcp-manager-"));
  const secretDir = join(dir, "secret");
  mkdirSync(secretDir, { recursive: true });
  return new CredentialStore(
    join(dir, "credentials.yaml"),
    new SecretStore(secretDir, { QWENPAW_DISABLE_KEYRING: "1" }),
  );
}

function card(
  name: string,
  url: string,
  overrides: Partial<DriverCard> = {},
): DriverCard {
  return {
    name,
    protocol: "mcp",
    endpoint: {
      transport: "streamable_http",
      url,
      headers: {},
      http_timeout: 2,
    },
    credentials: {},
    config: { display_name: name, description: "", tools: null },
    enabled: true,
    policy: { default_effect: "allow", rules: [] },
    ...overrides,
  };
}

function requestBody(init?: RequestInit): Record<string, unknown> {
  return JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
}

function requestHeaders(init?: RequestInit): Record<string, string> {
  return (init?.headers ?? {}) as Record<string, string>;
}

function rpcResult(
  body: Record<string, unknown>,
  result: Record<string, unknown>,
): Record<string, unknown> {
  return { jsonrpc: "2.0", id: body.id, result };
}

function initializeResponse(
  body: Record<string, unknown>,
  sessionId: string,
): Response {
  return Response.json(
    rpcResult(body, {
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "fake", version: "0" },
    }),
    { headers: { "mcp-session-id": sessionId } },
  );
}

describe("McpConnectionManager", () => {
  test("caches catalogs with TTL, LRU capacity, and forced refresh", async () => {
    let now = 0;
    let initializeCalls = 0;
    const listCounts = new Map<string, number>();
    const fetchFn = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const body = requestBody(init);
      if (body.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (body.method === "initialize") {
        initializeCalls += 1;
        return initializeResponse(body, `session-${initializeCalls}`);
      }
      if (body.method === "tools/list") {
        const url = String(input);
        const count = (listCounts.get(url) ?? 0) + 1;
        listCounts.set(url, count);
        return Response.json(
          rpcResult(body, {
            tools: [
              {
                name: "echo",
                description: `${new URL(url).pathname}:${count}`,
                inputSchema: {},
              },
            ],
          }),
        );
      }
      return new Response(null, { status: 202 });
    }) as typeof fetch;
    const manager = new McpConnectionManager({
      now: () => now,
      ttlMs: 1000,
      capacity: 2,
    });
    const deps: McpToolsClientDeps = {
      credentialStore: credentialStore(),
      fetchFn,
    };
    const a = card("a", "http://mcp.test/a");
    const b = card("b", "http://mcp.test/b");
    const c = card("c", "http://mcp.test/c");

    expect((await manager.listTools(a, deps))[0]?.description).toBe("/a:1");
    now = 400;
    expect((await manager.listTools(a, deps))[0]?.description).toBe("/a:1");
    expect(listCounts.get("http://mcp.test/a")).toBe(1);

    expect(
      (
        await manager.listTools(a, deps, {
          forceRefresh: true,
        })
      )[0]?.description,
    ).toBe("/a:2");
    expect((await manager.listTools(b, deps))[0]?.description).toBe("/b:1");
    expect((await manager.listTools(c, deps))[0]?.description).toBe("/c:1");
    expect((await manager.listTools(a, deps))[0]?.description).toBe("/a:3");

    now = 1600;
    expect((await manager.listTools(a, deps))[0]?.description).toBe("/a:4");

    manager.closeAll();
    expect((await manager.listTools(a, deps))[0]?.description).toBe("/a:5");
    expect(initializeCalls).toBeGreaterThanOrEqual(3);
  });

  test("serves stale catalogs during failure cooldown and honors throwOnError", async () => {
    let now = 0;
    const failing = new Set<string>(["http://mcp.test/a"]);
    let initializeCalls = 0;
    const listCounts = new Map<string, number>();
    const fetchFn = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const body = requestBody(init);
      if (body.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (body.method === "initialize") {
        initializeCalls += 1;
        return initializeResponse(body, `session-${initializeCalls}`);
      }
      if (body.method === "tools/list") {
        const url = String(input);
        const count = (listCounts.get(url) ?? 0) + 1;
        listCounts.set(url, count);
        if (failing.has(url)) {
          return new Response("down", { status: 500 });
        }
        return Response.json(
          rpcResult(body, {
            tools: [
              {
                name: "echo",
                description: `ok:${count}`,
                inputSchema: {},
              },
            ],
          }),
        );
      }
      return new Response(null, { status: 202 });
    }) as typeof fetch;
    const manager = new McpConnectionManager({
      now: () => now,
      ttlMs: 1000,
      failureCooldownMs: 500,
    });
    const deps: McpToolsClientDeps = {
      credentialStore: credentialStore(),
      fetchFn,
    };
    const a = card("a", "http://mcp.test/a");

    failing.delete("http://mcp.test/a");
    expect((await manager.listTools(a, deps))[0]?.description).toBe("ok:1");
    now = 1100;
    failing.add("http://mcp.test/a");
    await expect(
      manager.listTools(a, deps, { throwOnError: true }),
    ).rejects.toThrow("HTTP 500");
    expect(listCounts.get("http://mcp.test/a")).toBe(2);

    now = 1200;
    failing.delete("http://mcp.test/a");
    expect((await manager.listTools(a, deps))[0]?.description).toBe("ok:1");
    expect(listCounts.get("http://mcp.test/a")).toBe(2);
    now = 1601;
    expect((await manager.listTools(a, deps))[0]?.description).toBe("ok:3");
    expect(listCounts.get("http://mcp.test/a")).toBe(3);

    now = 2000;
    const b = card("b", "http://mcp.test/b");
    failing.add("http://mcp.test/b");
    await expect(manager.listTools(b, deps)).rejects.toThrow("HTTP 500");
    await expect(manager.listTools(b, deps)).rejects.toThrow("cooling down");
    expect(listCounts.get("http://mcp.test/b")).toBe(1);
    await expect(
      manager.listTools(b, deps, { forceRefresh: true }),
    ).rejects.toThrow("HTTP 500");
    expect(listCounts.get("http://mcp.test/b")).toBe(2);
  });

  test("rebuilds sessions when endpoint or credentials change", async () => {
    let initializeCalls = 0;
    const tokens: string[] = [];
    const urls: string[] = [];
    const fetchFn = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const body = requestBody(init);
      if (body.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (body.method === "initialize") {
        initializeCalls += 1;
        return initializeResponse(body, `session-${initializeCalls}`);
      }
      if (body.method === "tools/list") {
        urls.push(String(input));
        tokens.push(requestHeaders(init).Authorization ?? "");
        return Response.json(
          rpcResult(body, {
            tools: [{ name: "echo", description: "Echo", inputSchema: {} }],
          }),
        );
      }
      return new Response(null, { status: 202 });
    }) as typeof fetch;
    const store = credentialStore();
    const ref = "mcp/cred/static/1";
    store.put({
      ref,
      kind: "static",
      public: {},
      secrets: { TOKEN: "one" },
      meta: {},
    });
    const base = card("cred", "http://mcp.test/one", {
      endpoint: {
        transport: "streamable_http",
        url: "http://mcp.test/one",
        headers: {
          Authorization: {
            source: "credential",
            credential: "static",
            field: "TOKEN",
          },
        },
        http_timeout: 2,
      },
      credentials: { static: { kind: "static", ref } },
    });
    const manager = new McpConnectionManager();
    const deps: McpToolsClientDeps = {
      credentialStore: store,
      fetchFn,
    };

    await manager.listTools(base, deps);
    expect(initializeCalls).toBe(1);
    expect(tokens).toEqual(["one"]);

    store.put({
      ref,
      kind: "static",
      public: {},
      secrets: { TOKEN: "two" },
      meta: {},
    });
    await manager.listTools(base, deps);
    expect(initializeCalls).toBe(2);
    expect(tokens).toEqual(["one", "two"]);

    const moved = {
      ...base,
      endpoint: { ...base.endpoint, url: "http://mcp.test/two" },
    };
    await manager.listTools(moved, deps);
    expect(initializeCalls).toBe(3);
    expect(urls).toEqual([
      "http://mcp.test/one",
      "http://mcp.test/one",
      "http://mcp.test/two",
    ]);

    manager.invalidate(base.name);
    await manager.listTools(moved, deps);
    expect(initializeCalls).toBe(4);
    manager.closeAll();
  });
});
