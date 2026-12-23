import {
  Client,
  StreamableHTTPClientTransport,
  type OAuthClientProvider,
  type Tool as SdkTool,
} from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { filterEnvForChild } from "../utils/child-env.ts";
import type { McpConnectionManager } from "./connection-manager.ts";
import { createCredentialOAuthProvider } from "./oauth-provider.ts";
import type { CredentialStore } from "./stores.ts";
import type { DriverCard } from "./types.ts";

export interface McpToolInfo {
  name: string;
  description: string;
  enabled: boolean;
  input_schema: Record<string, unknown>;
}

export interface McpToolsClientDeps {
  credentialStore: CredentialStore;
  signal?: AbortSignal;
  manager?: McpConnectionManager;
  fetchFn?: typeof fetch;
}

export interface McpClientConnection {
  isClosed(): boolean;
  listTools(options?: {
    forceRefresh?: boolean;
    signal?: AbortSignal;
  }): Promise<McpToolInfo[]>;
  callTool(
    name: string,
    input: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

export interface ConnectedMcpClient extends McpClientConnection {
  readonly client: Client;
}

export interface McpClientHooks {
  onToolsChanged(): void;
  onClosed?(): void;
}

export type McpClientConnector = (
  card: DriverCard,
  deps: Pick<McpToolsClientDeps, "credentialStore" | "fetchFn">,
  hooks: McpClientHooks,
  signal?: AbortSignal,
) => Promise<McpClientConnection>;

export const MCP_LIST_TIMEOUT_MS = 300_000;
const DEFAULT_HTTP_TIMEOUT_MS = 30_000;
const CATALOG_TTL_MS = 30 * 60 * 1000;
const CONNECT_TIMEOUT_MS = 30_000;
const MAX_STDIO_MESSAGE_BYTES = 16 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function abortError(): Error {
  const error = new Error("MCP operation was cancelled");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  throw abortError();
}

function bindingValue(
  spec: unknown,
  card: DriverCard,
  credentialStore: CredentialStore,
): string {
  if (typeof spec === "string") return spec;
  if (!isRecord(spec)) return "";
  if (spec.source === "literal") return String(spec.value ?? "");
  if (spec.source !== "credential") return "";
  const alias = String(spec.credential ?? "");
  const field = String(spec.field ?? "");
  const ref = card.credentials[alias];
  if (!ref) throw new Error(`Unknown MCP credential alias '${alias}'`);
  const record = credentialStore.get(ref.ref);
  let value = record.secrets[field] ?? "";
  const format = spec.format;
  if (typeof format === "string" && format.includes("{value}")) {
    value = format.replace("{value}", value);
  }
  return value;
}

function resolvedBindings(
  section: Record<string, unknown>,
  card: DriverCard,
  credentialStore: CredentialStore,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, spec] of Object.entries(section)) {
    out[name] = bindingValue(spec, card, credentialStore);
  }
  return out;
}

function endpointRecord(
  card: DriverCard,
  section: string,
): Record<string, unknown> {
  const value = card.endpoint[section];
  return isRecord(value) ? value : {};
}

export function mapMcpTools(
  rawTools: readonly SdkTool[],
  card: DriverCard,
): McpToolInfo[] {
  const whitelistRaw = card.config.tools;
  const whitelist = Array.isArray(whitelistRaw)
    ? whitelistRaw.filter((name): name is string => typeof name === "string")
    : null;
  const tools: McpToolInfo[] = [];
  for (const raw of rawTools) {
    if (typeof raw.name !== "string" || !raw.name) continue;
    tools.push({
      name: raw.name,
      description: typeof raw.description === "string" ? raw.description : "",
      enabled: whitelist === null || whitelist.includes(raw.name),
      input_schema: isRecord(raw.inputSchema)
        ? (raw.inputSchema as Record<string, unknown>)
        : {},
    });
  }
  return tools;
}

function connectTimeoutMs(card: DriverCard): number {
  const transport = String(card.endpoint.transport ?? "stdio");
  if (transport === "stdio") return CONNECT_TIMEOUT_MS;
  const raw = card.endpoint.http_timeout;
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0
    ? raw * 1000
    : DEFAULT_HTTP_TIMEOUT_MS;
}

function requestTimeoutMs(card: DriverCard): number {
  const transport = String(card.endpoint.transport ?? "stdio");
  if (transport === "stdio") return MCP_LIST_TIMEOUT_MS;
  const raw = card.endpoint.http_timeout;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw * 1000;
  }
  return DEFAULT_HTTP_TIMEOUT_MS;
}

function createTransport(
  card: DriverCard,
  deps: Pick<McpToolsClientDeps, "credentialStore" | "fetchFn">,
): {
  transport: StdioClientTransport | StreamableHTTPClientTransport;
  stderrTail(): string;
} {
  const transportName = String(card.endpoint.transport ?? "stdio");
  if (transportName === "stdio") {
    const command = String(card.endpoint.command ?? "");
    if (!command) throw new Error("MCP stdio client has no command");
    const args = Array.isArray(card.endpoint.args)
      ? card.endpoint.args.map((arg) => String(arg))
      : [];
    const env = resolvedBindings(
      endpointRecord(card, "env"),
      card,
      deps.credentialStore,
    );
    const cwd =
      typeof card.endpoint.cwd === "string" && card.endpoint.cwd
        ? card.endpoint.cwd
        : undefined;
    const transport = new StdioClientTransport({
      command,
      args,
      ...(cwd ? { cwd } : {}),
      env: filterEnvForChild(process.env, env),
      stderr: "pipe",
      maxBufferSize: MAX_STDIO_MESSAGE_BYTES,
    });
    let tail = "";
    transport.stderr?.on("data", (chunk: Buffer | string) => {
      tail = (tail + String(chunk)).slice(-8192);
    });
    return { transport, stderrTail: () => tail };
  }
  if (transportName === "sse") {
    throw new Error(
      "MCP transport 'sse' is no longer supported. Configure the server as streamable_http.",
    );
  }
  if (transportName !== "streamable_http" && transportName !== "http") {
    throw new Error(`Unsupported MCP transport '${transportName}'`);
  }
  const urlText = String(card.endpoint.url ?? "");
  if (!urlText) throw new Error("MCP HTTP client has no URL");
  let url: URL;
  try {
    url = new URL(urlText);
  } catch {
    throw new Error(`Invalid MCP server URL '${urlText}'`);
  }
  const headers = resolvedBindings(
    endpointRecord(card, "headers"),
    card,
    deps.credentialStore,
  );
  const oauthProvider = createCredentialOAuthProvider(
    card,
    deps.credentialStore,
  );
  if (oauthProvider) {
    for (const name of Object.keys(headers)) {
      if (name.toLowerCase() === "authorization") delete headers[name];
    }
  }
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers },
    ...(deps.fetchFn ? { fetch: deps.fetchFn } : {}),
    ...(oauthProvider
      ? { authProvider: oauthProvider as OAuthClientProvider }
      : {}),
  });
  return { transport, stderrTail: () => "" };
}

export async function connectMcpClient(
  card: DriverCard,
  deps: Pick<McpToolsClientDeps, "credentialStore" | "fetchFn">,
  hooks: McpClientHooks,
  signal?: AbortSignal,
): Promise<ConnectedMcpClient> {
  throwIfAborted(signal);
  const { transport, stderrTail } = createTransport(card, deps);
  let closed = false;
  const client = new Client(
    { name: "QwenPaw", version: "0.0.0" },
    {
      capabilities: {},
      versionNegotiation: { mode: "auto" },
      defaultCacheTtlMs: CATALOG_TTL_MS,
      listChanged: {
        tools: {
          onChanged: () => hooks.onToolsChanged(),
        },
      },
    },
  );
  const markClosed = () => {
    if (closed) return;
    closed = true;
    hooks.onClosed?.();
  };
  client.onclose = markClosed;
  try {
    await client.connect(transport, {
      timeout: connectTimeoutMs(card),
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    await transport.close().catch(() => undefined);
    const detail = stderrTail().trim();
    if (detail && error instanceof Error) {
      throw new Error(`${error.message}\n${detail.slice(-2000)}`, {
        cause: error,
      });
    }
    throw error;
  }
  if (closed) {
    throw new Error("MCP connection closed during initialization");
  }
  const toolDefinitions = new Map<string, SdkTool>();
  const timeoutMs = requestTimeoutMs(card);
  return {
    client,
    isClosed: () => closed || client.transport === undefined,
    async listTools(options = {}) {
      throwIfAborted(options.signal);
      const result = await client.listTools(undefined, {
        cacheMode: options.forceRefresh ? "refresh" : "use",
        timeout: timeoutMs,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      toolDefinitions.clear();
      for (const tool of result.tools) {
        if (tool.name) toolDefinitions.set(tool.name, tool);
      }
      return mapMcpTools(result.tools, card);
    },
    async callTool(name, input, callSignal) {
      throwIfAborted(callSignal);
      const toolDefinition = toolDefinitions.get(name);
      const result = await client.callTool(
        { name, arguments: input },
        {
          timeout: timeoutMs,
          ...(callSignal ? { signal: callSignal } : {}),
          ...(toolDefinition ? { toolDefinition } : {}),
        },
      );
      return result as unknown as Record<string, unknown>;
    },
    async close() {
      if (closed) return;
      closed = true;
      try {
        await client.close();
      } catch {
        await transport.close().catch(() => undefined);
      }
    },
  };
}

export async function listMcpTools(
  card: DriverCard,
  deps: McpToolsClientDeps,
): Promise<McpToolInfo[]> {
  if (deps.manager) return deps.manager.listTools(card, deps);
  throwIfAborted(deps.signal);
  const connection = await connectMcpClient(
    card,
    deps,
    { onToolsChanged: () => undefined },
    deps.signal,
  );
  try {
    return await connection.listTools({ signal: deps.signal });
  } finally {
    await connection.close();
  }
}

export async function callMcpTool(
  card: DriverCard,
  name: string,
  input: Record<string, unknown>,
  deps: McpToolsClientDeps,
): Promise<Record<string, unknown>> {
  if (deps.manager) return deps.manager.callTool(card, name, input, deps);
  throwIfAborted(deps.signal);
  const connection = await connectMcpClient(
    card,
    deps,
    { onToolsChanged: () => undefined },
    deps.signal,
  );
  try {
    return await connection.callTool(name, input, deps.signal);
  } finally {
    await connection.close();
  }
}
