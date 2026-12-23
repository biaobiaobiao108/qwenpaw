import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SecretStore } from "../security/secret-store.ts";
import {
  createMcpConfigService,
  type McpConfigService,
} from "../mcp/config-service.ts";
import { McpOAuthBridge } from "../mcp/oauth.ts";
import { createFetchHandler } from "./server.ts";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonObj = Record<string, any>;
type Handler = ReturnType<typeof createFetchHandler>;

const FAKE_MCP_SERVER = `
const decoder = new TextDecoder();
let buffer = "";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const reader = Bun.stdin.stream().getReader();
(async () => {
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx = buffer.indexOf("\\n");
    while (idx >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      idx = buffer.indexOf("\\n");
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.method === "initialize") {
        send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "0" } } });
      } else if (msg.method === "tools/list") {
        send({ jsonrpc: "2.0", id: msg.id, result: { tools: [
          { name: "echo", description: "Echo tool", inputSchema: { type: "object" } },
          { name: "noop", description: "", inputSchema: { type: "object" } },
        ] } });
      } else if (msg.id !== undefined) {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
      }
    }
  }
})();
`;

interface Setup {
  dir: string;
  workspace: string;
  secretDir: string;
  handler: Handler;
  service: McpConfigService;
  bridge: McpOAuthBridge;
  serverScript: string;
}

const okFetch = async () =>
  new Response(
    JSON.stringify({
      access_token: "tok-123",
      token_type: "Bearer",
      expires_in: 3600,
      scope: "read",
    }),
    {
      status: 200,
      headers: { "content-type": "application/json" },
    },
  );

async function setup(fetchFn?: typeof fetch): Promise<Setup> {
  const dir = mkdtempSync(join(tmpdir(), "qp-mcp-routes-"));
  const workspace = join(dir, "workspaces", "default");
  const secretDir = join(dir, "secret");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(secretDir, { recursive: true });
  await Bun.write(
    join(dir, "config.json"),
    JSON.stringify({
      agents: {
        active_agent: "default",
        profiles: { default: { id: "default", workspace_dir: workspace } },
      },
    }),
  );
  await Bun.write(
    join(workspace, "agent.json"),
    JSON.stringify({ id: "default", name: "Main", backend: "qwenpaw" }),
  );
  const serverScript = join(dir, "fake-mcp.ts");
  writeFileSync(serverScript, FAKE_MCP_SERVER);
  const secretStore = new SecretStore(secretDir);
  const service = createMcpConfigService(workspace, secretStore);
  const bridge = new McpOAuthBridge(
    fetchFn ? { fetchFn } : { fetchFn: okFetch as unknown as typeof fetch },
  );
  const handler = createFetchHandler({
    health: { startupReady: true, startedAt: 0, listLoadedAgents: () => [] },
    workingDir: dir,
    mcpServiceFor: () => service,
    oauthBridge: bridge,
  });
  return { dir, workspace, secretDir, handler, service, bridge, serverScript };
}

const call = (handler: Handler, path: string, init?: RequestInit) =>
  handler(new Request("http://localhost" + path, init));
const send = (method: string, body?: unknown): RequestInit => ({
  method,
  headers: body === undefined ? {} : { "content-type": "application/json" },
  body: body === undefined ? undefined : JSON.stringify(body),
});

function httpClientBody(overrides: JsonObj = {}): JsonObj {
  return {
    client_key: "remote",
    client: {
      name: "Remote",
      transport: "streamable_http",
      url: "https://mcp.example.com/mcp",
      headers: { Authorization: "Bearer abc123" },
      ...overrides,
    },
  };
}

describe("mcp routes", () => {
  test("create/list/get/toggle/delete lifecycle", async () => {
    const s = await setup();
    const created = await call(
      s.handler,
      "/api/mcp",
      send("POST", httpClientBody()),
    );
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as JsonObj;
    expect(createdBody.key).toBe("remote");
    expect(createdBody.headers.Authorization).toBe("Be*********23");

    const dup = await call(
      s.handler,
      "/api/mcp",
      send("POST", httpClientBody({ name: "Other" })),
    );
    expect(dup.status).toBe(400);
    expect(((await dup.json()) as JsonObj).detail).toContain("already exists");

    const reserved = await call(
      s.handler,
      "/api/mcp",
      send("POST", { client_key: "policy/x", client: httpClientBody().client }),
    );
    expect(reserved.status).toBe(400);

    const missing = await call(
      s.handler,
      "/api/mcp",
      send("POST", { client_key: "x" }),
    );
    expect(missing.status).toBe(422);

    const list = await call(s.handler, "/api/mcp");
    expect(list.status).toBe(200);
    const listBody = (await list.json()) as JsonObj[];
    expect(listBody.map((c) => c.key)).toEqual(["remote"]);

    const got = await call(s.handler, "/api/mcp/remote");
    expect(got.status).toBe(200);
    expect(((await got.json()) as JsonObj).key).toBe("remote");

    const notFound = await call(s.handler, "/api/mcp/nope");
    expect(notFound.status).toBe(404);

    const toggled = await call(
      s.handler,
      "/api/mcp/toggle/remote",
      send("PATCH"),
    );
    expect(toggled.status).toBe(200);
    expect(((await toggled.json()) as JsonObj).enabled).toBe(false);

    const updated = await call(
      s.handler,
      "/api/mcp/remote",
      send("PUT", { description: "changed" }),
    );
    expect(updated.status).toBe(200);
    expect(((await updated.json()) as JsonObj).description).toBe("changed");

    const deleted = await call(s.handler, "/api/mcp/remote", send("DELETE"));
    expect(deleted.status).toBe(200);
    expect(((await deleted.json()) as JsonObj).message).toBe(
      "MCP client 'remote' deleted successfully",
    );
    const afterDelete = await call(s.handler, "/api/mcp/remote");
    expect(afterDelete.status).toBe(404);
  });

  test("policy routes roundtrip and validation", async () => {
    const s = await setup();
    await call(s.handler, "/api/mcp", send("POST", httpClientBody()));

    const got = await call(s.handler, "/api/mcp/policy/remote");
    expect(got.status).toBe(200);
    const policy = (await got.json()) as JsonObj;
    expect(policy.default_effect).toBe("ask");

    const put = await call(
      s.handler,
      "/api/mcp/policy/remote",
      send("PUT", {
        default_effect: "deny",
        client_overrides: [
          {
            source_type: "channel",
            source_value: "telegram",
            subject_type: "all",
            subject_value: "",
            effect: "allow",
          },
        ],
        tool_defaults: [{ tool_name: "echo", effect: "ask" }],
        tool_overrides: [],
      }),
    );
    expect(put.status).toBe(200);
    const putBody = (await put.json()) as JsonObj;
    expect(putBody.default_effect).toBe("deny");
    expect(putBody.tool_defaults).toEqual([
      { tool_name: "echo", effect: "ask" },
    ]);
    expect(putBody.client_overrides).toHaveLength(1);

    const invalid = await call(
      s.handler,
      "/api/mcp/policy/remote",
      send("PUT", {
        default_effect: "deny",
        tool_defaults: [{ tool_name: "", effect: "allow" }],
      }),
    );
    expect(invalid.status).toBe(400);
  });

  test("access principals from chats.json", async () => {
    const s = await setup();
    writeFileSync(
      join(s.workspace, "chats.json"),
      JSON.stringify({
        version: 1,
        chats: [
          {
            id: "c1",
            channel: "console",
            user_id: "u1",
            name: "Old",
            session_id: "s1",
            updated_at: "2026-01-01T00:00:00.000Z",
          },
          {
            id: "c2",
            channel: "console",
            user_id: "u1",
            name: "New",
            session_id: "s2",
            updated_at: "2026-02-01T00:00:00.000Z",
          },
        ],
        groups: [],
      }),
    );
    const res = await call(s.handler, "/api/mcp/access-principals");
    expect(res.status).toBe(200);
    const body = (await res.json()) as JsonObj[];
    expect(body).toHaveLength(1);
    expect(body[0]?.label).toBe("console / u1 (New)");
  });

  test("tools through a real stdio MCP server, whitelist flags", async () => {
    const s = await setup();
    const created = await call(
      s.handler,
      "/api/mcp",
      send("POST", {
        client_key: "local",
        client: {
          name: "Local",
          transport: "stdio",
          command: "bun",
          args: [s.serverScript],
          tools: ["echo"],
        },
      }),
    );
    expect(created.status).toBe(201);

    const toolsRes = await call(s.handler, "/api/mcp/tools/local");
    expect(toolsRes.status).toBe(200);
    const tools = (await toolsRes.json()) as JsonObj[];
    expect(tools.map((t) => t.name)).toEqual(["echo", "noop"]);
    expect(tools.map((t) => t.enabled)).toEqual([true, false]);
    expect(tools[0]?.description).toBe("Echo tool");

    const allRes = await call(
      s.handler,
      "/api/mcp/tools/local",
      send("PUT", { tools: null }),
    );
    expect(allRes.status).toBe(200);
    const all = (await allRes.json()) as JsonObj[];
    expect(all.map((t) => t.enabled)).toEqual([true, true]);

    await call(s.handler, "/api/mcp/toggle/local", send("PATCH"));
    const disabledRes = await call(s.handler, "/api/mcp/tools/local");
    expect(await disabledRes.json()).toEqual([]);
  });

  test("oauth start/callback/status/revoke with mock token endpoint", async () => {
    const s = await setup();
    await call(s.handler, "/api/mcp", send("POST", httpClientBody()));

    const start = await call(
      s.handler,
      "/api/mcp/oauth/start/remote",
      send("POST", {
        url: "https://mcp.example.com/mcp",
        auth_endpoint: "https://auth.example.com/authorize",
        token_endpoint: "https://auth.example.com/token",
        client_id: "cid-1",
        scope: "read",
      }),
    );
    expect(start.status).toBe(200);
    const startBody = (await start.json()) as JsonObj;
    expect(String(startBody.auth_url)).toContain("code_challenge=");
    expect(String(startBody.auth_url)).toContain("client_id=cid-1");
    const state = String(startBody.session_id);

    const cb = await call(
      s.handler,
      `/api/mcp/oauth/callback?code=code-1&state=${state}`,
    );
    expect(cb.status).toBe(200);
    const html = await cb.text();
    expect(html).toContain("mcp_oauth_result");
    expect(html).toContain("Authorization successful!");

    const card = s.service.loadCard("remote");
    const alias = Object.keys(card.credentials).find(
      (a) => card.credentials[a]?.kind === "oauth2_auth_code",
    );
    expect(alias).toBeDefined();
    const headers = card.endpoint.headers as JsonObj;
    expect(headers.Authorization?.format).toBe("Bearer {value}");

    const statusRes = await call(
      s.handler,
      `/api/mcp/oauth/status/remote?session_id=${state}`,
    );
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as JsonObj;
    expect(statusBody.authorized).toBe(true);
    expect(statusBody.scope).toBe("read");
    expect(statusBody.attempt_status).toBe("succeeded");
    expect(statusBody.can_revoke).toBe(true);

    const revoke = await call(
      s.handler,
      "/api/mcp/oauth/remote",
      send("DELETE"),
    );
    expect(revoke.status).toBe(200);
    expect(((await revoke.json()) as JsonObj).message).toBe(
      "OAuth tokens cleared",
    );

    const cardAfter = s.service.loadCard("remote");
    const aliasAfter = Object.keys(cardAfter.credentials).filter(
      (a) => cardAfter.credentials[a]?.kind === "oauth2_auth_code",
    );
    expect(aliasAfter).toEqual([]);

    const status2 = await call(s.handler, "/api/mcp/oauth/status/remote");
    const status2Body = (await status2.json()) as JsonObj;
    expect(status2Body.authorized).toBe(false);
  });

  test("oauth callback failure renders the error popup", async () => {
    const s = await setup();
    const cb = await call(
      s.handler,
      "/api/mcp/oauth/callback?error=access_denied&error_description=Denied",
    );
    expect(cb.status).toBe(400);
    const html = await cb.text();
    expect(html).toContain("Authorization failed");
    expect(html).toContain("Denied");
  });

  test("oauth callback rejects an issuer mismatch without reflecting it", async () => {
    const s = await setup();
    await call(s.handler, "/api/mcp", send("POST", httpClientBody()));
    const start = await call(
      s.handler,
      "/api/mcp/oauth/start/remote",
      send("POST", {
        url: "https://mcp.example.com/mcp",
        auth_endpoint: "https://auth.example.com/authorize",
        token_endpoint: "https://auth.example.com/token",
        client_id: "cid-1",
      }),
    );
    expect(start.status).toBe(200);
    const state = String(((await start.json()) as JsonObj).session_id);
    const callback = await call(
      s.handler,
      `/api/mcp/oauth/callback?code=code-1&state=${state}&iss=${encodeURIComponent("https://evil.example")}`,
    );
    expect(callback.status).toBe(400);
    const html = await callback.text();
    expect(html).toContain("OAuth issuer validation failed");
    expect(html).not.toContain("evil.example");
  });

  test("oauth discovery with mocked metadata endpoints", async () => {
    const discoveryFetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "GET" && url === "https://mcp.example.com/mcp") {
        return new Response("", {
          status: 401,
          headers: {
            "www-authenticate":
              'Bearer resource_metadata="https://as.example.com/prm"',
          },
        });
      }
      if (url === "https://as.example.com/prm") {
        return Response.json({
          resource: "https://mcp.example.com/mcp",
          authorization_servers: ["https://as.example.com"],
        });
      }
      if (
        url === "https://as.example.com/.well-known/oauth-authorization-server"
      ) {
        return Response.json({
          issuer: "https://as.example.com",
          authorization_endpoint: "https://as.example.com/authorize",
          token_endpoint: "https://as.example.com/token",
          registration_endpoint: "https://as.example.com/register",
          response_types_supported: ["code"],
        });
      }
      if (url === "https://as.example.com/register" && method === "POST") {
        return Response.json(
          {
            client_id: "dyn-42",
            redirect_uris: ["http://localhost/api/mcp/oauth/callback"],
          },
          { status: 201 },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    const s = await setup(discoveryFetch);
    await call(s.handler, "/api/mcp", send("POST", httpClientBody()));

    const start = await call(
      s.handler,
      "/api/mcp/oauth/start/remote",
      send("POST", { url: "https://mcp.example.com/mcp" }),
    );
    expect(start.status).toBe(200);
    const body = (await start.json()) as JsonObj;
    expect(String(body.auth_url)).toContain(
      "https://as.example.com/authorize?",
    );
    expect(String(body.auth_url)).toContain("client_id=dyn-42");
  });
});
