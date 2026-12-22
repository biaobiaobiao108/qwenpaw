// Port of app/routers/mcp.py + app/routers/mcp_oauth.py. Fixed segments
// are matched before the /{client_key:path} catch-all; agent resolution
// is the config-only resolveAgent (no live runtime in the TS server).
import { McpHttpError, type McpConfigService } from "../mcp/config-service.ts";
import type { McpOAuthBridge } from "../mcp/oauth.ts";
import type { McpClientData } from "../mcp/card-builder.ts";
import type { McpAccessPolicy } from "../mcp/policy.ts";
import {
  jsonResponse as json,
  readJsonBody,
  resolveAgent,
} from "./feature-routes.ts";

export interface McpRouteDeps {
  workingDir?: string;
  mcpServiceFor?: (agentId: string, workspaceDir: string) => McpConfigService;
  oauthBridge?: McpOAuthBridge;
}

function detail(message: string, status: number): Response {
  return json({ detail: message }, status);
}

function errMsg(exc: unknown): string {
  return exc instanceof Error ? exc.message : String(exc);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const TRANSPORTS = new Set(["stdio", "streamable_http", "sse"]);
const EFFECTS = new Set(["allow", "ask", "deny"]);

function strRecord(value: unknown, field: string): Record<string, string> {
  if (!isRecord(value)) {
    throw new McpHttpError(422, `${field} must be an object`);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== "string") {
      throw new McpHttpError(422, `${field}.${k} must be a string`);
    }
    out[k] = v;
  }
  return out;
}

function strArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
    throw new McpHttpError(422, `${field} must be an array of strings`);
  }
  return value as string[];
}

// Builds an McpClientData from a request body. For partial updates only
// keys present in the body are included (Python model_fields_set
// semantics); null values pass through and are ignored by the merge.
function parseClientData(
  body: Record<string, unknown>,
  partial: boolean,
): McpClientData {
  const out: Record<string, unknown> = {};
  const has = (key: string) => key in body;
  if (!partial && !(typeof body.name === "string" && body.name)) {
    throw new McpHttpError(422, "name is required");
  }
  for (const key of ["name", "description", "url", "command", "cwd"] as const) {
    if (!has(key)) continue;
    const value = body[key];
    if (value === null || value === undefined) {
      out[key] = null;
    } else if (typeof value === "string") {
      out[key] = value;
    } else {
      throw new McpHttpError(422, `${key} must be a string`);
    }
  }
  if (has("enabled")) {
    const value = body.enabled;
    if (value === null || typeof value === "boolean") out.enabled = value;
    else throw new McpHttpError(422, "enabled must be a boolean");
  }
  if (has("transport")) {
    const value = body.transport;
    if (value === null || value === undefined) out.transport = null;
    else if (typeof value === "string" && TRANSPORTS.has(value)) {
      out.transport = value;
    } else {
      throw new McpHttpError(
        422,
        "transport must be one of stdio, streamable_http, sse",
      );
    }
  }
  if (has("headers")) {
    const value = body.headers;
    out.headers =
      value === null || value === undefined
        ? null
        : strRecord(value, "headers");
  }
  if (has("env")) {
    const value = body.env;
    out.env =
      value === null || value === undefined ? null : strRecord(value, "env");
  }
  if (has("args")) {
    const value = body.args;
    out.args =
      value === null || value === undefined ? null : strArray(value, "args");
  }
  if (has("http_timeout")) {
    const value = body.http_timeout;
    if (value === null || value === undefined) {
      out.http_timeout = null;
    } else if (typeof value === "number" && value > 0) {
      out.http_timeout = value;
    } else {
      throw new McpHttpError(422, "http_timeout must be greater than 0");
    }
  }
  if (has("tools")) {
    const value = body.tools;
    out.tools =
      value === null || value === undefined ? null : strArray(value, "tools");
  }
  if (!partial) {
    if (!("description" in out)) out.description = "";
    if (!("enabled" in out)) out.enabled = true;
    if (!("transport" in out)) out.transport = "stdio";
    if (!("url" in out)) out.url = "";
    if (!("headers" in out)) out.headers = {};
    if (!("command" in out)) out.command = "";
    if (!("args" in out)) out.args = [];
    if (!("env" in out)) out.env = {};
    if (!("cwd" in out)) out.cwd = "";
    if (!("http_timeout" in out)) out.http_timeout = null;
    if (!("tools" in out)) out.tools = null;
  }
  return out as McpClientData;
}

function parseAccessRule(
  value: unknown,
  withToolName: boolean,
): Record<string, unknown> {
  if (!isRecord(value))
    throw new McpHttpError(422, "policy rule must be an object");
  const effect = value.effect;
  if (typeof effect !== "string" || !EFFECTS.has(effect)) {
    throw new McpHttpError(422, "policy rule effect is invalid");
  }
  const rule: Record<string, unknown> = {
    source_type:
      typeof value.source_type === "string" ? value.source_type : "channel",
    source_value:
      typeof value.source_value === "string" ? value.source_value : "console",
    subject_type:
      typeof value.subject_type === "string" ? value.subject_type : "all",
    subject_value:
      typeof value.subject_value === "string" ? value.subject_value : "",
    effect,
  };
  if (withToolName) {
    rule.tool_name = typeof value.tool_name === "string" ? value.tool_name : "";
  }
  return rule;
}

function parsePolicy(body: Record<string, unknown>): McpAccessPolicy {
  const defaultEffect = body.default_effect ?? "deny";
  if (typeof defaultEffect !== "string" || !EFFECTS.has(defaultEffect)) {
    throw new McpHttpError(422, "default_effect is invalid");
  }
  const list = (key: string, withToolName: boolean) => {
    const value = body[key];
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) {
      throw new McpHttpError(422, `${key} must be an array`);
    }
    return value.map((item) => parseAccessRule(item, withToolName));
  };
  const toolDefaultsRaw = body.tool_defaults;
  const toolDefaults: McpAccessPolicy["tool_defaults"] = [];
  if (toolDefaultsRaw !== undefined && toolDefaultsRaw !== null) {
    if (!Array.isArray(toolDefaultsRaw)) {
      throw new McpHttpError(422, "tool_defaults must be an array");
    }
    for (const item of toolDefaultsRaw) {
      if (!isRecord(item)) {
        throw new McpHttpError(422, "tool_defaults entries must be objects");
      }
      const effect = item.effect;
      if (typeof effect !== "string" || !EFFECTS.has(effect)) {
        throw new McpHttpError(422, "tool_defaults effect is invalid");
      }
      toolDefaults.push({
        tool_name: typeof item.tool_name === "string" ? item.tool_name : "",
        effect: effect as McpAccessPolicy["default_effect"],
      });
    }
  }
  return {
    default_effect: defaultEffect as McpAccessPolicy["default_effect"],
    client_overrides: list(
      "client_overrides",
      false,
    ) as unknown as McpAccessPolicy["client_overrides"],
    tool_defaults: toolDefaults,
    tool_overrides: list(
      "tool_overrides",
      true,
    ) as unknown as McpAccessPolicy["tool_overrides"],
    unmanaged_rules_count: 0,
  };
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");
}

// Verbatim port of the Python popup contract (routers/mcp_oauth.py).
function popupHtml(
  status: string,
  bodyHtml: string,
  extraData?: Record<string, unknown>,
): string {
  const data: Record<string, unknown> = { type: "mcp-oauth", status };
  if (extraData) Object.assign(data, extraData);
  const jsonData = JSON.stringify(data).replace(/</g, "\\u003c");
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>OAuth - QwenPaw</title>
  <style>
    body {
      font-family: -apple-system, BlinkMacSystemFont,
                   'Segoe UI', sans-serif;
      display: flex; align-items: center;
      justify-content: center;
      min-height: 100vh; margin: 0;
      background: #f8fafc;
    }
    .card {
      background: #fff; border-radius: 12px;
      padding: 40px 48px; text-align: center;
      box-shadow: 0 4px 24px rgba(0,0,0,.08);
      max-width: 400px;
    }
    .close-btn {
      margin-top: 20px; padding: 8px 28px;
      background: #4a90e2; color: #fff;
      border: none; border-radius: 6px;
      font-size: 14px; cursor: pointer;
    }
    .close-btn:hover { background: #357abd; }
  </style>
</head>
<body>
  <div class="card">
    ${bodyHtml}
    <button class="close-btn" onclick="window.close()">
      Close
    </button>
  </div>
  <script>
    (function () {
      var data = ${jsonData};
      var KEY = 'mcp_oauth_result';
      try { localStorage.setItem(KEY, JSON.stringify(data)); }
      catch (e) {}
      if (window.opener && !window.opener.closed) {
        try { window.opener.postMessage(data, '*'); }
        catch (e) {}
      }
      setTimeout(function () { window.close(); }, 1500);
    })();
  </script>
</body>
</html>`;
}

function errorPage(message: string): Response {
  const safe = escapeHtml(message);
  const body =
    "<p style='color:#c0392b;font-size:1.1em'>" +
    "<strong>Authorization failed</strong></p>" +
    `<p style='color:#666;font-size:13px'>${safe}</p>`;
  return new Response(popupHtml("error", body), {
    status: 400,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function redirectUriFor(req: Request): string {
  if (process.env.QWENPAW_RUNTIME_INTERNAL_TOKEN) {
    const managed = req.headers.get("x-qwenpaw-hub-oauth-callback-url")?.trim();
    if (managed) return managed;
  }
  return `${new URL(req.url).origin}/api/mcp/oauth/callback`;
}

async function resolveService(
  req: Request,
  deps: McpRouteDeps,
): Promise<
  | { service: McpConfigService; agentId: string; workspaceDir: string }
  | Response
> {
  const workingDir = deps.workingDir ?? "";
  const resolved = await resolveAgent(req, workingDir);
  if (resolved instanceof Response) return resolved;
  const service = deps.mcpServiceFor?.(
    resolved.agentId,
    resolved.profile.workspace_dir,
  );
  if (!service) return detail("MCP service not initialized", 500);
  return {
    service,
    agentId: resolved.agentId,
    workspaceDir: resolved.profile.workspace_dir,
  };
}

function withErrors(fn: () => Promise<Response>): Promise<Response> {
  return fn().catch((exc) => {
    if (exc instanceof McpHttpError) return detail(exc.detail, exc.status);
    return detail(errMsg(exc), 500);
  });
}

export async function handleMcpRoute(
  req: Request,
  deps: McpRouteDeps,
  pathname: string,
): Promise<Response | null> {
  if (pathname !== "/api/mcp" && !pathname.startsWith("/api/mcp/")) {
    return null;
  }
  if (!deps.workingDir) return null;
  const method = req.method;
  const rest = pathname.slice("/api/mcp".length).replace(/^\//, "");
  const segments = rest
    ? rest
        .split("/")
        .filter(Boolean)
        .map((s) => decodeURIComponent(s))
    : [];
  const keyFrom = (start: number) => segments.slice(start).join("/");

  // OAuth callback needs no agent resolution (state carries the binding).
  if (
    segments[0] === "oauth" &&
    segments[1] === "callback" &&
    method === "GET"
  ) {
    if (!deps.oauthBridge) return errorPage("MCP OAuth bridge not initialized");
    const query = new URL(req.url).searchParams;
    try {
      const result = await deps.oauthBridge.callback({
        state: query.get("state"),
        code: query.get("code"),
        error: query.get("error"),
        errorDescription: query.get("error_description"),
        serviceFor: (agentId, workspaceDir) => {
          const service = deps.mcpServiceFor?.(agentId, workspaceDir);
          if (!service)
            throw new McpHttpError(500, "MCP service not initialized");
          return service;
        },
      });
      return new Response(
        popupHtml(
          "success",
          "<p>Authorization successful!</p><p>This window will close shortly.</p>",
          { clientKey: result.clientKey, agentId: result.agentId },
        ),
        { headers: { "content-type": "text/html; charset=utf-8" } },
      );
    } catch (exc) {
      return errorPage(exc instanceof McpHttpError ? exc.detail : errMsg(exc));
    }
  }

  if (
    segments[0] === "access-principals" &&
    segments.length === 1 &&
    method === "GET"
  ) {
    return withErrors(async () => {
      const resolved = await resolveService(req, deps);
      if (resolved instanceof Response) return resolved;
      return json(resolved.service.listAccessPrincipals());
    });
  }

  if (segments[0] === "tools" && segments.length >= 2) {
    const clientKey = keyFrom(1);
    if (method === "GET") {
      return withErrors(async () => {
        const resolved = await resolveService(req, deps);
        if (resolved instanceof Response) return resolved;
        return json(await resolved.service.listTools(clientKey));
      });
    }
    if (method === "PUT") {
      return withErrors(async () => {
        const resolved = await resolveService(req, deps);
        if (resolved instanceof Response) return resolved;
        const body = await readJsonBody(req);
        const tools =
          body.tools === null || body.tools === undefined
            ? null
            : strArray(body.tools, "tools");
        return json(
          await resolved.service.updateToolWhitelist(clientKey, tools),
        );
      });
    }
  }

  if (segments[0] === "policy" && segments.length >= 2) {
    const clientKey = keyFrom(1);
    if (method === "GET") {
      return withErrors(async () => {
        const resolved = await resolveService(req, deps);
        if (resolved instanceof Response) return resolved;
        return json(resolved.service.getPolicy(clientKey));
      });
    }
    if (method === "PUT") {
      return withErrors(async () => {
        const resolved = await resolveService(req, deps);
        if (resolved instanceof Response) return resolved;
        const body = await readJsonBody(req);
        return json(
          resolved.service.updatePolicy(clientKey, parsePolicy(body)),
        );
      });
    }
  }

  if (segments[0] === "toggle" && segments.length >= 2 && method === "PATCH") {
    const clientKey = keyFrom(1);
    return withErrors(async () => {
      const resolved = await resolveService(req, deps);
      if (resolved instanceof Response) return resolved;
      return json(resolved.service.toggleClient(clientKey));
    });
  }

  if (
    segments[0] === "oauth" &&
    segments[1] === "start" &&
    segments.length >= 3 &&
    method === "POST"
  ) {
    const clientKey = keyFrom(2);
    return withErrors(async () => {
      if (!deps.oauthBridge)
        return detail("MCP OAuth bridge not initialized", 500);
      const resolved = await resolveService(req, deps);
      if (resolved instanceof Response) return resolved;
      const body = await readJsonBody(req);
      if (typeof body.url !== "string") {
        throw new McpHttpError(422, "url is required");
      }
      const result = await deps.oauthBridge.start({
        service: resolved.service,
        clientKey,
        agentId: resolved.agentId,
        workspaceDir: resolved.workspaceDir,
        body: {
          url: body.url,
          scope: typeof body.scope === "string" ? body.scope : "",
          client_id: typeof body.client_id === "string" ? body.client_id : "",
          auth_endpoint:
            typeof body.auth_endpoint === "string" ? body.auth_endpoint : "",
          token_endpoint:
            typeof body.token_endpoint === "string" ? body.token_endpoint : "",
        },
        redirectUri: redirectUriFor(req),
      });
      return json(result);
    });
  }

  if (
    segments[0] === "oauth" &&
    segments[1] === "status" &&
    segments.length >= 3 &&
    method === "GET"
  ) {
    const clientKey = keyFrom(2);
    return withErrors(async () => {
      if (!deps.oauthBridge)
        return detail("MCP OAuth bridge not initialized", 500);
      const resolved = await resolveService(req, deps);
      if (resolved instanceof Response) return resolved;
      const sessionId = new URL(req.url).searchParams.get("session_id");
      return json(
        deps.oauthBridge.status({
          service: resolved.service,
          clientKey,
          agentId: resolved.agentId,
          sessionId,
        }),
      );
    });
  }

  if (segments[0] === "oauth" && segments.length >= 2 && method === "DELETE") {
    const clientKey = keyFrom(1);
    return withErrors(async () => {
      if (!deps.oauthBridge)
        return detail("MCP OAuth bridge not initialized", 500);
      const resolved = await resolveService(req, deps);
      if (resolved instanceof Response) return resolved;
      return json(
        deps.oauthBridge.revoke({ service: resolved.service, clientKey }),
      );
    });
  }

  if (segments.length === 0) {
    if (method === "GET") {
      return withErrors(async () => {
        const resolved = await resolveService(req, deps);
        if (resolved instanceof Response) return resolved;
        return json(resolved.service.listClients());
      });
    }
    if (method === "POST") {
      return withErrors(async () => {
        const resolved = await resolveService(req, deps);
        if (resolved instanceof Response) return resolved;
        const body = await readJsonBody(req);
        const clientKey = body.client_key;
        if (typeof clientKey !== "string" || !clientKey) {
          throw new McpHttpError(422, "client_key is required");
        }
        if (!isRecord(body.client)) {
          throw new McpHttpError(422, "client is required");
        }
        const client = parseClientData(body.client, false);
        return json(resolved.service.createClient(clientKey, client), 201);
      });
    }
    return null;
  }

  if (segments.length >= 1) {
    const clientKey = keyFrom(0);
    if (method === "GET") {
      return withErrors(async () => {
        const resolved = await resolveService(req, deps);
        if (resolved instanceof Response) return resolved;
        return json(
          resolved.service.buildInfoFromCard(
            resolved.service.loadCard(clientKey),
          ),
        );
      });
    }
    if (method === "PUT") {
      return withErrors(async () => {
        const resolved = await resolveService(req, deps);
        if (resolved instanceof Response) return resolved;
        const body = await readJsonBody(req);
        const updates = parseClientData(body, true);
        return json(resolved.service.updateClient(clientKey, updates));
      });
    }
    if (method === "DELETE") {
      return withErrors(async () => {
        const resolved = await resolveService(req, deps);
        if (resolved instanceof Response) return resolved;
        return json(resolved.service.deleteClient(clientKey));
      });
    }
  }
  return null;
}
