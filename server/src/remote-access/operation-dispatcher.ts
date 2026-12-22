// Port of remote_access/operation_dispatcher.py: carry Console API
// requests to the owned loopback Runtime. httpx streaming becomes
// fetch streaming; the shared client pool is Bun fetch defaults.
import { RelayOperation } from "./protocol.ts";

export const CONSOLE_API_ROOTS = new Set([
  "access-control",
  "agent",
  "agent-stats",
  "agent-status",
  "agents",
  "approval",
  "avatars",
  "backups",
  "browser",
  "channels",
  "chats",
  "coding-mode",
  "commands",
  "config",
  "console",
  "cron",
  "envs",
  "files",
  "fork",
  "health",
  "healthz",
  "language",
  "local-models",
  "loops",
  "mail-access-control",
  "mcp",
  "messages",
  "models",
  "providers",
  "profile",
  "runtime",
  "settings",
  "skills",
  "token-usage",
  "terminals",
  "tool-calls",
  "tools",
  "version",
  "workspace",
]);

const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]);
const RESPONSE_HEADERS = [
  "content-disposition",
  "content-range",
  "accept-ranges",
];

export type RuntimeEndpoint =
  | string
  | (() => Promise<{ baseUrl: string; headers: Record<string, string> }>);

export interface RelayResponse {
  status: number;
  contentType: string;
  headers: Record<string, string>;
  body: AsyncIterable<Uint8Array>;
}

export type RelayOperationHandler = (
  payload: Uint8Array,
) => Promise<RelayResponse>;

export class RelayOperationDispatcher {
  private readonly handlers: Map<RelayOperation, RelayOperationHandler>;

  constructor(handlers: Map<RelayOperation, RelayOperationHandler>) {
    this.handlers = handlers;
  }

  async dispatch(
    operation: RelayOperation,
    payload: Uint8Array,
  ): Promise<RelayResponse> {
    const handler = this.handlers.get(operation);
    if (!handler) {
      throw new Error(`Unsupported Relay operation: ${operation}`);
    }
    return handler(payload);
  }
}

type JsonRecord = Record<string, unknown>;

export class RelayLocalApi {
  private readonly endpoint: RuntimeEndpoint;
  private readonly fetchFn: typeof fetch;

  constructor(
    endpoint: RuntimeEndpoint,
    opts: { fetchFn?: typeof fetch } = {},
  ) {
    this.endpoint = endpoint;
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  async close(): Promise<void> {
    // Bun fetch has no explicit pool to close.
  }

  dispatcher(): RelayOperationDispatcher {
    return new RelayOperationDispatcher(
      new Map([[RelayOperation.ConsoleRequest, (p) => this.consoleRequest(p)]]),
    );
  }

  private async consoleRequest(payload: Uint8Array): Promise<RelayResponse> {
    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder().decode(payload));
    } catch {
      throw new Error("Console request must be an object");
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      throw new Error("Console request must be an object");
    }
    const record = body as JsonRecord;
    const [method, routePath] = route(record);
    const agentId = record["agent_id"] ?? "default";
    if (
      typeof agentId !== "string" ||
      agentId === "." ||
      agentId === ".." ||
      !/^[A-Za-z0-9_.:-]{1,200}$/.test(agentId)
    ) {
      throw new Error("Invalid Console agent");
    }
    const encodedBody = record["body"] ?? "";
    if (typeof encodedBody !== "string") {
      throw new Error("Console request body is invalid");
    }
    let content: Uint8Array;
    try {
      content = Buffer.from(encodedBody, "base64");
      // Strict-ish: Node base64 ignores bad chars; re-encode compare is
      // too strict for padded variants, so only length bound matters.
    } catch {
      throw new Error("Console request body is invalid");
    }
    if (content.length > 8 * 1024 * 1024) {
      throw new Error("Console request exceeds 8 MiB");
    }
    const headers: Record<string, string> = { "X-Agent-Id": agentId };
    const runId = record["run_id"];
    if (runId !== null && runId !== undefined) {
      if (
        typeof runId !== "string" ||
        !/^[a-f0-9-]{36}\.[a-f0-9]{64}\.[a-f0-9]{32}$/.test(runId)
      ) {
        throw new Error("Invalid Relay run identity");
      }
      headers["X-QwenPaw-Relay-Run"] = runId;
    }
    const bodyHeaders = (record["headers"] ?? {}) as JsonRecord;
    for (const name of [
      "content-type",
      "range",
      "accept",
      "x-chat-id",
      "x-session-project-dir",
    ]) {
      const value = bodyHeaders[name];
      if (typeof value === "string" && value) {
        headers[name] = value;
      }
    }
    const query = typeof record["query"] === "string" ? record["query"] : "";
    return this.request(method, routePath, query, headers, content);
  }

  private async resolveEndpoint(): Promise<{
    baseUrl: string;
    headers: Record<string, string>;
  }> {
    if (typeof this.endpoint === "string") {
      return { baseUrl: this.endpoint, headers: {} };
    }
    return this.endpoint();
  }

  async syncRuns(
    nodeId: string,
    finished: string[],
  ): Promise<{ runs: string[]; finished: string[] }> {
    const { baseUrl, headers } = await this.resolveEndpoint();
    const base = new URL(baseUrl);
    const routeBase = base.pathname.replace(/\/$/, "");
    const url = `${base.origin}${routeBase}/api/remote-access/relay-runs/${nodeId}`;
    const response = await this.fetchFn(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(finished),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      throw new Error(`relay-runs sync failed: ${response.status}`);
    }
    return (await response.json()) as { runs: string[]; finished: string[] };
  }

  private async request(
    method: string,
    routePath: string,
    query: string,
    headers: Record<string, string>,
    content: Uint8Array,
  ): Promise<RelayResponse> {
    const { baseUrl, headers: runtimeHeaders } = await this.resolveEndpoint();
    const base = new URL(baseUrl);
    const routeBase = base.pathname.replace(/\/$/, "");
    const url = `${base.origin}${routeBase}/api${routePath}${query ? `?${query}` : ""}`;
    const response = await this.fetchFn(url, {
      method,
      headers: { ...runtimeHeaders, ...headers },
      body: content.length > 0 ? new Uint8Array(content) : undefined,
      redirect: "manual",
    });
    const responseHeaders: Record<string, string> = {};
    for (const key of RESPONSE_HEADERS) {
      const v = response.headers.get(key);
      if (v !== null) responseHeaders[key] = v;
    }
    return {
      status: response.status,
      contentType:
        response.headers.get("content-type") ?? "application/octet-stream",
      headers: responseHeaders,
      body: bodyChunks(response),
    };
  }
}

async function* bodyChunks(response: Response): AsyncIterable<Uint8Array> {
  if (!response.body) return;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    if (value) yield value;
  }
}

export function route(body: JsonRecord): [string, string] {
  const method = body["method"];
  const rawPath = body["path"];
  if (
    typeof method !== "string" ||
    !METHODS.has(method) ||
    typeof rawPath !== "string"
  ) {
    throw new Error("Invalid Console request");
  }
  let path: string;
  try {
    path = decodeURIComponent(rawPath);
  } catch {
    throw new Error("Invalid Console path");
  }
  if (
    !path.startsWith("/") ||
    path.includes("?") ||
    path.includes("#") ||
    path.includes("\\")
  ) {
    throw new Error("Invalid Console path");
  }
  const parts = path.slice(1).split("/");
  if (
    parts.some((p) => p === "." || p === "..") ||
    /%(?:2e|2f|5c)/i.test(path)
  ) {
    throw new Error("Invalid Console path");
  }
  if (
    !CONSOLE_API_ROOTS.has(parts[0]!) &&
    !(path === "/auth/status" && method === "GET")
  ) {
    throw new Error("Console route is not available remotely");
  }
  if (
    method === "POST" &&
    path.replace(/\/$/, "") === "/providers/openrouter/oauth/start"
  ) {
    throw new Error("Connect OpenRouter from the local Console");
  }
  return [method, path];
}
