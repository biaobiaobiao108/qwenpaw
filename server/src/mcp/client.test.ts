import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SecretStore } from "../security/secret-store.ts";
import { callMcpTool } from "./client.ts";
import { CredentialStore } from "./stores.ts";
import type { DriverCard } from "./types.ts";

function deps() {
  const dir = mkdtempSync(join(tmpdir(), "qp-mcp-client-"));
  const secretDir = join(dir, "secret");
  mkdirSync(secretDir, { recursive: true });
  const secretStore = new SecretStore(secretDir, {
    QWENPAW_DISABLE_KEYRING: "1",
  });
  return {
    credentialStore: new CredentialStore(
      join(dir, "credentials.yaml"),
      secretStore,
    ),
  };
}

function card(transport: string): DriverCard {
  return {
    name: "remote",
    protocol: "mcp",
    endpoint: {
      transport,
      url:
        transport === "sse" ? "http://mcp.test/events" : "http://mcp.test/rpc",
      headers: {},
      http_timeout: 5,
    },
    credentials: {},
    config: { display_name: "Remote", description: "", tools: null },
    enabled: true,
    policy: { default_effect: "allow", rules: [] },
  };
}

function rpcResponse(body: Record<string, unknown>): Record<string, unknown> {
  if (body.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id: body.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "fake", version: "0" },
      },
    };
  }
  if (body.method === "tools/call") {
    const params = body.params as Record<string, unknown>;
    const args = params.arguments as Record<string, unknown>;
    return {
      jsonrpc: "2.0",
      id: body.id,
      result: {
        content: [{ type: "text", text: `remote:${String(args.value)}` }],
        isError: false,
      },
    };
  }
  return { jsonrpc: "2.0", id: body.id, result: {} };
}

describe("MCP direct client calls", () => {
  test("calls tools over streamable HTTP", async () => {
    const fetchFn = (async (
      _url: string | URL | Request,
      init?: RequestInit,
    ) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<
        string,
        unknown
      >;
      if (body.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      return Response.json(rpcResponse(body), {
        headers: { "mcp-session-id": "session-1" },
      });
    }) as typeof fetch;
    const result = await callMcpTool(
      card("streamable_http"),
      "echo",
      { value: "hello" },
      { ...deps(), fetchFn },
    );
    expect(result).toEqual({
      content: [{ type: "text", text: "remote:hello" }],
      isError: false,
    });
  });

  test("calls tools over the SSE transport", async () => {
    let streamController: ReadableStreamDefaultController<Uint8Array> | null =
      null;
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
        controller.enqueue(
          encoder.encode(
            "event: endpoint\ndata: /messages?session_id=test\n\n",
          ),
        );
      },
    });
    const fetchFn = (async (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      const target = String(url);
      if (init?.method === "GET") {
        return new Response(stream, {
          headers: { "content-type": "text/event-stream" },
        });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<
        string,
        unknown
      >;
      if (typeof body.id === "number") {
        const event = `event: message\ndata: ${JSON.stringify(rpcResponse(body))}\n\n`;
        streamController?.enqueue(encoder.encode(event));
      }
      expect(target).toContain("/messages?session_id=test");
      return new Response(null, { status: 202 });
    }) as typeof fetch;
    const result = await callMcpTool(
      card("sse"),
      "echo",
      { value: "sse" },
      { ...deps(), fetchFn },
    );
    expect(result).toEqual({
      content: [{ type: "text", text: "remote:sse" }],
      isError: false,
    });
  });
});
