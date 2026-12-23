import { describe, expect, test } from "bun:test";
import {
  McpServer,
  WebStandardStreamableHTTPServerTransport,
  createMcpHandler,
  fromJsonSchema,
  type JsonSchemaType,
} from "@modelcontextprotocol/server";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SecretStore } from "../security/secret-store.ts";
import { connectMcpClient, listMcpTools } from "./client.ts";
import { createCredentialOAuthProvider } from "./oauth-provider.ts";
import { CredentialStore } from "./stores.ts";
import type { DriverCard } from "./types.ts";

function credentialStore(): CredentialStore {
  const dir = mkdtempSync(join(tmpdir(), "qp-mcp-client-"));
  const secretDir = join(dir, "secret");
  mkdirSync(secretDir, { recursive: true });
  return new CredentialStore(
    join(dir, "credentials.yaml"),
    new SecretStore(secretDir, { QWENPAW_DISABLE_KEYRING: "1" }),
  );
}

function card(overrides: Partial<DriverCard> = {}): DriverCard {
  return {
    name: "remote",
    protocol: "mcp",
    endpoint: {
      transport: "streamable_http",
      url: "http://mcp.test/mcp",
      headers: {},
      http_timeout: 5,
    },
    credentials: {},
    config: { display_name: "Remote", description: "", tools: null },
    enabled: true,
    policy: { default_effect: "allow", rules: [] },
    ...overrides,
  };
}

function addTools(server: McpServer): void {
  const echoSchema = {
    type: "object",
    properties: {
      trace: { type: "string", "x-mcp-header": "Trace" },
      text: { type: "string" },
    },
  } as unknown as JsonSchemaType;
  server.registerTool(
    "echo",
    {
      description: "Echo text",
      inputSchema: fromJsonSchema(echoSchema),
    },
    async (args: unknown) => {
      const values =
        typeof args === "object" && args !== null && !Array.isArray(args)
          ? (args as Record<string, unknown>)
          : {};
      const text = typeof values.text === "string" ? values.text : "";
      const trace = typeof values.trace === "string" ? values.trace : "";
      return {
        content: [{ type: "text" as const, text }],
        structuredContent: { echo: text, trace },
      };
    },
  );
  server.registerTool(
    "fail",
    {
      description: "Return a tool error",
      inputSchema: fromJsonSchema({ type: "object", properties: {} }),
    },
    async () => ({
      content: [{ type: "text", text: "server rejected the call" }],
      isError: true,
    }),
  );
}

function createModernHandler() {
  return createMcpHandler(
    () => {
      const server = new McpServer({ name: "modern", version: "1" });
      addTools(server);
      server.registerTool(
        "slow",
        {
          description: "Wait longer than the configured timeout",
          inputSchema: fromJsonSchema({ type: "object", properties: {} }),
        },
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 250));
          return { content: [{ type: "text", text: "late" }] };
        },
      );
      return server;
    },
    { legacy: "reject" },
  );
}

function createLegacyFetch(): typeof fetch {
  return (async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const request = input instanceof Request ? input : new Request(input, init);
    const server = new McpServer({ name: "legacy", version: "1" });
    addTools(server);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    return transport.handleRequest(request);
  }) as typeof fetch;
}

interface CapturedRequest {
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
}

function observingFetch(
  handler: ReturnType<typeof createMcpHandler>,
  captured: CapturedRequest[],
): typeof fetch {
  return (async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const request = input instanceof Request ? input : new Request(input, init);
    const headers: Record<string, string> = {};
    request.headers.forEach((value, key) => {
      headers[key] = value;
    });
    let body: Record<string, unknown> | null = null;
    if (request.method === "POST") {
      const parsed: unknown = await request.clone().json();
      body =
        typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : null;
    }
    captured.push({ headers, body });
    return handler.fetch(request);
  }) as typeof fetch;
}

function changingStdioServer(): string {
  const dir = mkdtempSync(join(tmpdir(), "qp-mcp-changing-"));
  const script = join(dir, "server.ts");
  const serverModule = import.meta.resolve("@modelcontextprotocol/server");
  const stdioModule = import.meta.resolve("@modelcontextprotocol/server/stdio");
  writeFileSync(
    script,
    `import { McpServer, fromJsonSchema } from ${JSON.stringify(serverModule)};
import { serveStdio } from ${JSON.stringify(stdioModule)};

serveStdio(() => {
  const server = new McpServer(
    { name: "changing", version: "1" },
    {
      capabilities: { tools: { listChanged: true } },
      cacheHints: { "tools/list": { ttlMs: 60000, cacheScope: "private" } },
    },
  );
  const echo = server.registerTool(
    "echo",
    {
      description: "Echo v0",
      inputSchema: fromJsonSchema({ type: "object", properties: {} }),
    },
    async () => ({ content: [{ type: "text", text: "v0" }] }),
  );
  server.registerTool(
    "notify",
    {
      description: "Change the tool catalog",
      inputSchema: fromJsonSchema({ type: "object", properties: {} }),
    },
    async () => {
      echo.update({ description: "Echo v1" });
      await server.sendToolListChanged();
      return { content: [{ type: "text", text: "changed" }] };
    },
  );
  return server;
});
`,
  );
  return script;
}

describe("MCP official client adapter", () => {
  test("uses the modern protocol, schema headers, structured results and close semantics", async () => {
    const handler = createModernHandler();
    const captured: CapturedRequest[] = [];
    const connection = await connectMcpClient(
      card(),
      {
        credentialStore: credentialStore(),
        fetchFn: observingFetch(handler, captured),
      },
      { onToolsChanged: () => undefined },
    );
    try {
      expect(connection.client.getProtocolEra()).toBe("modern");
      expect(connection.client.getNegotiatedProtocolVersion()).toBe(
        "2026-07-28",
      );
      const tools = await connection.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(["echo", "fail", "slow"]);
      expect(tools[0]).toMatchObject({
        name: "echo",
        description: "Echo text",
        enabled: true,
      });
      expect(tools[0]?.input_schema).toMatchObject({
        type: "object",
        properties: {
          trace: { "x-mcp-header": "Trace" },
        },
      });

      const result = await connection.callTool("echo", {
        trace: "trace-1",
        text: "hello",
      });
      expect(result).toMatchObject({
        content: [{ type: "text", text: "hello" }],
        structuredContent: { echo: "hello", trace: "trace-1" },
      });

      const failed = await connection.callTool("fail", {});
      expect(failed).toMatchObject({
        content: [{ type: "text", text: "server rejected the call" }],
        isError: true,
      });

      const listRequest = captured.find(
        (request) => request.headers["mcp-method"] === "tools/list",
      );
      expect(listRequest?.headers["mcp-protocol-version"]).toBe("2026-07-28");
      const callRequest = captured.find(
        (request) => request.headers["mcp-method"] === "tools/call",
      );
      expect(callRequest?.headers["mcp-name"]).toBe("echo");
      expect(callRequest?.headers["mcp-param-trace"]).toBe("trace-1");
      expect(
        captured.some((request) => "mcp-session-id" in request.headers),
      ).toBe(false);

      await connection.close();
      expect(connection.isClosed()).toBe(true);
      await connection.close();
    } finally {
      await connection.close();
      await handler.close();
    }
  });

  test("falls back to legacy HTTP automatically, caches tools and force refreshes", async () => {
    let listRequests = 0;
    const legacyFetch = createLegacyFetch();
    const fetchFn = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const request =
        input instanceof Request ? input : new Request(input, init);
      if (request.method === "POST") {
        const body: unknown = await request.clone().json();
        if (
          typeof body === "object" &&
          body !== null &&
          !Array.isArray(body) &&
          (body as Record<string, unknown>).method === "tools/list"
        ) {
          listRequests += 1;
        }
      }
      return legacyFetch(request);
    }) as typeof fetch;
    const connection = await connectMcpClient(
      card(),
      { credentialStore: credentialStore(), fetchFn },
      { onToolsChanged: () => undefined },
    );
    try {
      expect(connection.client.getProtocolEra()).toBe("legacy");
      expect(connection.client.getNegotiatedProtocolVersion()).toMatch(
        /^2025-/,
      );
      expect((await connection.listTools())[0]?.name).toBe("echo");
      expect((await connection.listTools())[0]?.name).toBe("echo");
      expect(listRequests).toBe(1);
      expect(
        (await connection.listTools({ forceRefresh: true }))[0]?.name,
      ).toBe("echo");
      expect(listRequests).toBe(2);
      const result = await connection.callTool("echo", {
        trace: "legacy-trace",
        text: "legacy",
      });
      expect(result).toMatchObject({
        content: [{ type: "text", text: "legacy" }],
      });
    } finally {
      await connection.close();
    }
  });

  test("invalidates cached tools when the server sends list_changed", async () => {
    const script = changingStdioServer();
    let markChanged!: () => void;
    const changed = new Promise<void>((resolve) => {
      markChanged = resolve;
    });
    const connection = await connectMcpClient(
      card({
        endpoint: {
          transport: "stdio",
          command: process.execPath,
          args: [script],
          env: {},
        },
      }),
      { credentialStore: credentialStore() },
      { onToolsChanged: () => markChanged() },
    );
    try {
      expect(connection.client.getProtocolEra()).toBe("modern");
      expect((await connection.listTools())[0]?.description).toBe("Echo v0");
      expect((await connection.listTools())[0]?.description).toBe("Echo v0");

      await connection.callTool("notify", {});
      await Promise.race([
        changed,
        new Promise<never>((_resolve, reject) =>
          setTimeout(
            () => reject(new Error("list_changed was not delivered")),
            2_000,
          ),
        ),
      ]);
      expect((await connection.listTools())[0]?.description).toBe("Echo v1");
    } finally {
      await connection.close();
    }
  });

  test("enforces http_timeout and caller cancellation", async () => {
    const handler = createModernHandler();
    const connection = await connectMcpClient(
      card({
        endpoint: {
          transport: "streamable_http",
          url: "http://mcp.test/mcp",
          headers: {},
          http_timeout: 0.05,
        },
      }),
      {
        credentialStore: credentialStore(),
        fetchFn: observingFetch(handler, []),
      },
      { onToolsChanged: () => undefined },
    );
    try {
      await connection.listTools();
      const started = performance.now();
      await expect(connection.callTool("slow", {})).rejects.toThrow();
      expect(performance.now() - started).toBeLessThan(200);

      const controller = new AbortController();
      controller.abort();
      await expect(
        connection.callTool("fail", {}, controller.signal),
      ).rejects.toMatchObject({ name: "AbortError" });
    } finally {
      await connection.close();
      await handler.close();
    }
  });

  test("rejects removed SSE and unknown transports explicitly", async () => {
    const deps = { credentialStore: credentialStore() };
    await expect(
      listMcpTools(
        card({
          endpoint: { transport: "sse", url: "http://mcp.test/events" },
        }),
        deps,
      ),
    ).rejects.toThrow("no longer supported");
    await expect(
      listMcpTools(
        card({
          endpoint: { transport: "websocket", url: "ws://mcp.test" },
        }),
        deps,
      ),
    ).rejects.toThrow("Unsupported MCP transport");
  });

  test("refreshes stored OAuth tokens through the official provider and removes static auth", async () => {
    const store = credentialStore();
    const ref = "mcp/remote/oauth/1";
    const resource = "https://mcp.test/mcp";
    const issuer = "https://as.test";
    store.put({
      ref,
      kind: "oauth2_auth_code",
      public: {
        client_id: "client-1",
        issuer,
        redirect_uri: "https://mcp.test/api/mcp/oauth/callback",
        token_endpoint_auth_method: "client_secret_basic",
        expires_at: Date.now() / 1000 - 60,
        discovery_state: {
          authorizationServerUrl: issuer,
          resourceMetadataUrl:
            "https://mcp.test/.well-known/oauth-protected-resource",
          resourceMetadata: {
            resource,
            authorization_servers: [issuer],
          },
          authorizationServerMetadata: {
            issuer,
            authorization_endpoint: "https://as.test/authorize",
            token_endpoint: "https://as.test/token",
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            code_challenge_methods_supported: ["S256"],
          },
        },
      },
      secrets: {
        access_token: "old-access",
        refresh_token: "refresh-1",
        client_secret: "client-secret",
      },
      meta: {},
    });
    const legacyFetch = createLegacyFetch();
    const seenAuthorization: string[] = [];
    const tokenRequests: string[] = [];
    const fetchFn = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const request =
        input instanceof Request ? input : new Request(input, init);
      if (request.url === "https://as.test/token") {
        const body = await request.clone().text();
        tokenRequests.push(body);
        expect(request.headers.get("authorization")).toStartWith("Basic ");
        return Response.json({
          access_token: "new-access",
          token_type: "Bearer",
          expires_in: 3600,
          refresh_token: "refresh-2",
        });
      }
      if (
        request.url === "https://mcp.test/.well-known/oauth-protected-resource"
      ) {
        return Response.json({
          resource,
          authorization_servers: [issuer],
        });
      }
      if (
        request.url === "https://as.test/.well-known/oauth-authorization-server"
      ) {
        return Response.json({
          issuer,
          authorization_endpoint: "https://as.test/authorize",
          token_endpoint: "https://as.test/token",
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
        });
      }
      const authorization = request.headers.get("authorization") ?? "";
      seenAuthorization.push(authorization);
      if (authorization !== "Bearer new-access") {
        return new Response("unauthorized", {
          status: 401,
          headers: {
            "www-authenticate":
              'Bearer resource_metadata="https://mcp.test/.well-known/oauth-protected-resource"',
          },
        });
      }
      return legacyFetch(request);
    }) as typeof fetch;
    const value = card({
      endpoint: {
        transport: "streamable_http",
        url: resource,
        headers: {
          Authorization: {
            source: "credential",
            credential: "oauth",
            field: "access_token",
            format: "Static {value}",
          },
        },
        http_timeout: 5,
      },
      credentials: {
        oauth: { kind: "oauth2_auth_code", ref },
      },
    });
    const provider = createCredentialOAuthProvider(value, store);
    expect(provider).not.toBeNull();
    expect(() =>
      provider?.clientInformation({ issuer: "https://other.test" }),
    ).toThrow("Authorization server mismatch");
    const connection = await connectMcpClient(
      value,
      { credentialStore: store, fetchFn },
      { onToolsChanged: () => undefined },
    );
    try {
      expect((await connection.listTools())[0]?.name).toBe("echo");
      expect(seenAuthorization).not.toContain("Static old-access");
      expect(seenAuthorization).toContain("Bearer new-access");
      expect(tokenRequests).toHaveLength(1);
      expect(tokenRequests[0]).toContain("grant_type=refresh_token");
      expect(tokenRequests[0]).toContain("refresh_token=refresh-1");
      const saved = store.getVersioned(ref).record;
      expect(saved.secrets.access_token).toBe("new-access");
      expect(saved.secrets.refresh_token).toBe("refresh-2");
      expect(saved.public.issuer).toBe(issuer);
    } finally {
      await connection.close();
    }
  });
});
