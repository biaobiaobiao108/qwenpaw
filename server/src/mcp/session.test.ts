import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SecretStore } from "../security/secret-store.ts";
import { CredentialStore } from "./stores.ts";
import {
  createMcpSession,
  McpConnectionManager,
  type McpToolsClientDeps,
} from "./session.ts";
import type { DriverCard } from "./types.ts";

const encoder = new TextEncoder();

function credentialStore(): CredentialStore {
  const dir = mkdtempSync(join(tmpdir(), "qp-mcp-session-"));
  const secretDir = join(dir, "secret");
  mkdirSync(secretDir, { recursive: true });
  return new CredentialStore(
    join(dir, "credentials.yaml"),
    new SecretStore(secretDir, { QWENPAW_DISABLE_KEYRING: "1" }),
  );
}

function card(name: string, endpoint: Record<string, unknown>): DriverCard {
  return {
    name,
    protocol: "mcp",
    endpoint,
    credentials: {},
    config: { display_name: name, description: "", tools: null },
    enabled: true,
    policy: { default_effect: "allow", rules: [] },
  };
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

function requestBody(init?: RequestInit): Record<string, unknown> {
  return JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
}

function requestHeaders(init?: RequestInit): Record<string, string> {
  return (init?.headers ?? {}) as Record<string, string>;
}

async function waitFor(check: () => void, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      check();
      return;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}

function markerText(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const FAKE_STDIO_SERVER = `
const { appendFileSync } = require("node:fs");
const marker = process.argv[2] ?? "";
const mark = (value) => { if (marker) appendFileSync(marker, value + ","); };
process.on("SIGTERM", () => { mark("closed"); process.exit(0); });
const decoder = new TextDecoder();
let buffer = "";
let lists = 0;
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const reader = Bun.stdin.stream().getReader();
(async () => {
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let index = buffer.indexOf("\\n");
    while (index >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf("\\n");
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.method === "initialize") {
        send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "0" } } });
      } else if (msg.method === "tools/list") {
        lists += 1;
        send({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo", description: "list:" + lists + ":" + process.pid, inputSchema: { type: "object", properties: {} } }] } });
      } else if (msg.method === "tools/call") {
        const name = String(msg.params?.name ?? "");
        const value = String(msg.params?.arguments?.value ?? "");
        if (name === "echo") {
          send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "echo:" + value }], isError: false } });
        } else if (name === "notify") {
          send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
          send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "notified" }], isError: false } });
        } else if (name === "slow") {
          mark("slow");
        } else if (name === "crash") {
          process.exit(0);
        }
      } else if (msg.method === "notifications/cancelled") {
        mark("cancelled");
      }
    }
  }
})();
`;

const FAKE_HANG_SERVER = `
const { appendFileSync } = require("node:fs");
const marker = process.argv[2] ?? "";
const mark = (value) => { if (marker) appendFileSync(marker, value + ","); };
mark("started");
process.on("SIGTERM", () => { mark("closed"); process.exit(0); });
const reader = Bun.stdin.stream().getReader();
(async () => { for (;;) { const { done } = await reader.read(); if (done) break; } })();
`;

describe("MCP transport sessions", () => {
  test("reuses a stdio process, cancels one request, and reconnects after exit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-mcp-stdio-"));
    const script = join(dir, "server.ts");
    const marker = join(dir, "events.txt");
    writeFileSync(script, FAKE_STDIO_SERVER);
    const value = card("stdio-client", {
      transport: "stdio",
      command: process.execPath,
      args: [script, marker],
      env: {},
    });
    const manager = new McpConnectionManager();
    const deps: McpToolsClientDeps = {
      credentialStore: credentialStore(),
      manager,
    };
    try {
      const first = await manager.listTools(value, deps);
      const firstPid = String(first[0]?.description).split(":")[2];
      expect(first[0]?.description).toBe(`list:1:${firstPid}`);

      const second = await manager.listTools(value, deps, {
        forceRefresh: true,
      });
      expect(second[0]?.description).toBe(`list:2:${firstPid}`);

      const controller = new AbortController();
      const slow = manager.callTool(
        value,
        "slow",
        {},
        { ...deps, signal: controller.signal },
      );
      await waitFor(() => expect(markerText(marker)).toContain("slow,"));
      controller.abort();
      await expect(slow).rejects.toMatchObject({ name: "AbortError" });
      await waitFor(() => expect(markerText(marker)).toContain("cancelled,"));

      const echoed = await manager.callTool(
        value,
        "echo",
        { value: "ok" },
        deps,
      );
      expect(echoed).toMatchObject({
        content: [{ type: "text", text: "echo:ok" }],
        isError: false,
      });
      const third = await manager.listTools(value, deps, {
        forceRefresh: true,
      });
      expect(third[0]?.description).toBe(`list:3:${firstPid}`);

      await manager.callTool(value, "notify", {}, deps);
      const afterNotification = await manager.listTools(value, deps);
      expect(afterNotification[0]?.description).toBe(`list:4:${firstPid}`);

      await expect(
        manager.callTool(value, "crash", {}, deps),
      ).rejects.toThrow();
      const reconnected = await manager.listTools(value, deps, {
        forceRefresh: true,
      });
      const secondPid = String(reconnected[0]?.description).split(":")[2];
      expect(secondPid).not.toBe(firstPid);
      expect(reconnected[0]?.description).toBe(`list:1:${secondPid}`);
    } finally {
      manager.closeAll();
    }
  });

  test("closeAll terminates stdio subprocesses", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-mcp-close-"));
    const script = join(dir, "server.ts");
    const marker = join(dir, "events.txt");
    writeFileSync(script, FAKE_STDIO_SERVER);
    const value = card("stdio-close", {
      transport: "stdio",
      command: process.execPath,
      args: [script, marker],
      env: {},
    });
    const manager = new McpConnectionManager();
    const deps: McpToolsClientDeps = {
      credentialStore: credentialStore(),
      manager,
    };
    const listed = await manager.listTools(value, deps);
    const pid = Number(String(listed[0]?.description).split(":")[2]);
    expect(processAlive(pid)).toBe(true);
    manager.closeAll();
    await waitFor(() => expect(processAlive(pid)).toBe(false));
  });

  test("closeAll cancels a connection while it is still initializing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-mcp-connecting-"));
    const script = join(dir, "server.ts");
    const marker = join(dir, "events.txt");
    writeFileSync(script, FAKE_HANG_SERVER);
    const value = card("stdio-hang", {
      transport: "stdio",
      command: process.execPath,
      args: [script, marker],
      env: {},
    });
    const manager = new McpConnectionManager();
    const deps: McpToolsClientDeps = {
      credentialStore: credentialStore(),
      manager,
    };
    const pending = manager.listTools(value, deps);
    await waitFor(() => expect(markerText(marker)).toContain("started,"));
    manager.closeAll();
    const outcome = await Promise.race([
      pending.then(
        () => "resolved",
        () => "rejected",
      ),
      new Promise<string>((resolve) =>
        setTimeout(() => resolve("timeout"), 1000),
      ),
    ]);
    expect(outcome).toBe("rejected");
    await waitFor(() => expect(markerText(marker)).toContain("closed,"));
  });

  test("reuses the HTTP session id and runs concurrent requests", async () => {
    let initializeCalls = 0;
    let listCalls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sessionIds: string[] = [];
    const fetchFn = (async (
      _input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const body = requestBody(init);
      if (body.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (body.method === "initialize") {
        initializeCalls += 1;
        return initializeResponse(body, "session-1");
      }
      if (body.method === "tools/list") {
        listCalls += 1;
        sessionIds.push(requestHeaders(init)["mcp-session-id"] ?? "");
        if (listCalls === 2) release();
        await Promise.race([
          gate,
          new Promise<never>((_resolve, reject) => {
            setTimeout(
              () => reject(new Error("requests were not concurrent")),
              500,
            );
          }),
        ]);
        return Response.json(
          rpcResult(body, {
            tools: [{ name: "echo", description: "Echo", inputSchema: {} }],
          }),
        );
      }
      return new Response(null, { status: 202 });
    }) as typeof fetch;
    const value = card("http-client", {
      transport: "streamable_http",
      url: "http://mcp.test/rpc",
      headers: {},
      http_timeout: 2,
    });
    const session = await createMcpSession(value, {
      credentialStore: credentialStore(),
      fetchFn,
    });
    try {
      const results = await Promise.all([
        session.request("tools/list", {}, 1000),
        session.request("tools/list", {}, 1000),
      ]);
      expect(results).toHaveLength(2);
      expect(initializeCalls).toBe(1);
      expect(listCalls).toBe(2);
      expect(sessionIds).toEqual(["session-1", "session-1"]);
    } finally {
      session.close();
    }
  });

  test("reinitializes once after 404 or 410 and retries each request once", async () => {
    for (const status of [404, 410]) {
      let initializeCalls = 0;
      let listCalls = 0;
      const fetchFn = (async (
        _input: string | URL | Request,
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
          listCalls += 1;
          if (initializeCalls === 1) {
            return new Response("expired", { status });
          }
          return Response.json(
            rpcResult(body, {
              tools: [{ name: "echo", description: "Echo", inputSchema: {} }],
            }),
          );
        }
        return new Response(null, { status: 202 });
      }) as typeof fetch;
      const value = card(`http-${status}`, {
        transport: "streamable_http",
        url: `http://mcp.test/${status}`,
        headers: {},
        http_timeout: 2,
      });
      const session = await createMcpSession(value, {
        credentialStore: credentialStore(),
        fetchFn,
      });
      try {
        const results = await Promise.all([
          session.request("tools/list", {}, 1000),
          session.request("tools/list", {}, 1000),
        ]);
        expect(results).toHaveLength(2);
        expect(initializeCalls).toBe(2);
        expect(listCalls).toBe(4);
      } finally {
        session.close();
      }
    }
  });

  test("does not retry timed-out or disconnected HTTP requests", async () => {
    let callAttempts = 0;
    const fetchFn = (async (
      _input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const body = requestBody(init);
      if (body.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (body.method === "initialize") {
        return initializeResponse(body, "session-1");
      }
      if (body.method === "tools/call") {
        callAttempts += 1;
        if (callAttempts === 1) {
          return await new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal;
            const fail = () => reject(signal?.reason ?? new Error("aborted"));
            if (!signal) {
              fail();
              return;
            }
            if (signal.aborted) fail();
            else signal.addEventListener("abort", fail, { once: true });
          });
        }
        throw new Error("socket reset");
      }
      return Response.json(
        rpcResult(body, {
          tools: [{ name: "echo", description: "Echo", inputSchema: {} }],
        }),
      );
    }) as typeof fetch;
    const value = card("http-timeout", {
      transport: "streamable_http",
      url: "http://mcp.test/timeout",
      headers: {},
      http_timeout: 2,
    });
    const session = await createMcpSession(value, {
      credentialStore: credentialStore(),
      fetchFn,
    });
    try {
      await expect(
        session.request("tools/call", { name: "echo" }, 20),
      ).rejects.toThrow(/timed out/);
      expect(callAttempts).toBe(1);
      await expect(
        session.request("tools/call", { name: "echo" }, 1000),
      ).rejects.toThrow("socket reset");
      expect(callAttempts).toBe(2);
      const listed = await session.request("tools/list", {}, 1000);
      expect(listed).toHaveProperty("tools");
    } finally {
      session.close();
    }
  });

  test("reuses the SSE stream, invalidates on change, and reconnects after close", async () => {
    const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
    let streamCount = 0;
    let listCount = 0;
    const frame = (event: string, data: string) =>
      encoder.encode(`event: ${event}\ndata: ${data}\n\n`);
    const fetchFn = (async (
      _input: string | URL | Request,
      init?: RequestInit,
    ) => {
      if (init?.method === "GET") {
        streamCount += 1;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controllers.push(controller);
            controller.enqueue(
              frame("endpoint", `/messages?session=${streamCount}`),
            );
          },
        });
        return new Response(body, {
          headers: { "content-type": "text/event-stream" },
        });
      }
      const body = requestBody(init);
      const current = controllers[controllers.length - 1];
      if (body.method === "initialize") {
        current?.enqueue(
          frame(
            "message",
            JSON.stringify(
              rpcResult(body, {
                protocolVersion: "2024-11-05",
                capabilities: { tools: {} },
                serverInfo: { name: "fake", version: "0" },
              }),
            ),
          ),
        );
      } else if (body.method === "tools/list") {
        listCount += 1;
        current?.enqueue(
          frame(
            "message",
            JSON.stringify(
              rpcResult(body, {
                tools: [
                  {
                    name: "echo",
                    description: `list:${listCount}`,
                    inputSchema: {},
                  },
                ],
              }),
            ),
          ),
        );
      } else if (body.method === "tools/call") {
        const name = String(
          (body.params as Record<string, unknown> | undefined)?.name ?? "",
        );
        if (name === "notify") {
          current?.enqueue(
            frame(
              "message",
              JSON.stringify({
                jsonrpc: "2.0",
                method: "notifications/tools/list_changed",
              }),
            ),
          );
        }
        current?.enqueue(
          frame(
            "message",
            JSON.stringify(
              rpcResult(body, {
                content: [{ type: "text", text: `called:${name}` }],
                isError: false,
              }),
            ),
          ),
        );
      }
      return new Response(null, { status: 202 });
    }) as typeof fetch;
    const manager = new McpConnectionManager();
    const value = card("sse-client", {
      transport: "sse",
      url: "http://mcp.test/events",
      headers: {},
      http_timeout: 2,
    });
    const deps: McpToolsClientDeps = {
      credentialStore: credentialStore(),
      fetchFn,
      manager,
    };
    try {
      const first = await manager.listTools(value, deps);
      expect(first[0]?.description).toBe("list:1");
      expect(streamCount).toBe(1);
      const cached = await manager.listTools(value, deps);
      expect(cached[0]?.description).toBe("list:1");
      expect(listCount).toBe(1);

      const called = await manager.callTool(value, "notify", {}, deps);
      expect(called).toMatchObject({
        content: [{ type: "text", text: "called:notify" }],
      });
      const refreshed = await manager.listTools(value, deps);
      expect(refreshed[0]?.description).toBe("list:2");
      expect(streamCount).toBe(1);

      controllers[0]?.close();
      await new Promise((resolve) => setTimeout(resolve, 20));
      const reconnected = await manager.listTools(value, deps, {
        forceRefresh: true,
      });
      expect(reconnected[0]?.description).toBe("list:3");
      expect(streamCount).toBe(2);
    } finally {
      manager.closeAll();
    }
  });
});
