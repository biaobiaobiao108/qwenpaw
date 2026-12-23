// Direct MCP tools/list client. The Python implementation listed tools
// through the live DriverManager; the TS server has no driver runtime, so
// this connects to the card endpoint directly (stdio spawn or
// streamable_http POST) and speaks JSON-RPC initialize + tools/list.
import type { DriverCard } from "./types";
import type { CredentialStore } from "./stores";
import { filterEnvForChild } from "../utils/child-env.ts";

export interface McpToolInfo {
  name: string;
  description: string;
  enabled: boolean;
  input_schema: Record<string, unknown>;
}

export interface McpToolsClientDeps {
  credentialStore: CredentialStore;
  fetchFn?: typeof fetch;
}

const PROTOCOL_VERSION = "2024-11-05";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

function mapTools(rawTools: unknown, card: DriverCard): McpToolInfo[] {
  if (!Array.isArray(rawTools)) return [];
  const whitelistRaw = card.config.tools;
  const whitelist = Array.isArray(whitelistRaw)
    ? whitelistRaw.filter((t): t is string => typeof t === "string")
    : null;
  const tools: McpToolInfo[] = [];
  for (const raw of rawTools) {
    if (!isRecord(raw) || typeof raw.name !== "string") continue;
    tools.push({
      name: raw.name,
      description: typeof raw.description === "string" ? raw.description : "",
      enabled: whitelist === null || whitelist.includes(raw.name),
      input_schema: isRecord(raw.inputSchema) ? raw.inputSchema : {},
    });
  }
  return tools;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => {
      setTimeout(
        () => reject(new Error(`timed out after ${ms} ms`)),
        ms,
      ).unref?.();
    }),
  ]);
}

async function listToolsStdio(
  card: DriverCard,
  deps: McpToolsClientDeps,
): Promise<unknown> {
  const endpoint = card.endpoint;
  const command = String(endpoint.command ?? "");
  if (!command) throw new Error("stdio MCP client has no command");
  const args = Array.isArray(endpoint.args)
    ? endpoint.args.map((a) => String(a))
    : [];
  const env = resolvedBindings(
    endpointRecord(card, "env"),
    card,
    deps.credentialStore,
  );
  const cwd =
    typeof endpoint.cwd === "string" && endpoint.cwd ? endpoint.cwd : undefined;
  const proc = Bun.spawn([command, ...args], {
    ...(cwd ? { cwd } : {}),
    env: filterEnvForChild(process.env, env),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  try {
    const encoder = new TextEncoder();
    const writeLine = async (text: string) => {
      await proc.stdin.write(encoder.encode(text));
      await proc.stdin.flush();
    };
    const pending = new Map<
      number,
      { resolve: (v: Record<string, unknown>) => void }
    >();
    let buffer = "";
    const readerLoop = (async () => {
      const reader = proc.stdout.getReader();
      const decoder = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf("\n");
          if (!line) continue;
          let message: unknown;
          try {
            message = JSON.parse(line);
          } catch {
            continue;
          }
          if (!isRecord(message) || typeof message.id !== "number") continue;
          const waiter = pending.get(message.id);
          if (waiter) {
            pending.delete(message.id);
            waiter.resolve(message);
          }
        }
      }
    })();
    readerLoop.catch(() => undefined);
    let nextId = 1;
    const send = async (obj: Record<string, unknown>) => {
      await writeLine(JSON.stringify(obj) + "\n");
    };
    const request = async (
      method: string,
      params: Record<string, unknown>,
      timeoutMs: number,
    ): Promise<Record<string, unknown>> => {
      const id = nextId++;
      const responsePromise = new Promise<Record<string, unknown>>(
        (resolve) => {
          pending.set(id, { resolve });
        },
      );
      await send({ jsonrpc: "2.0", id, method, params });
      const response = await withTimeout(responsePromise, timeoutMs);
      if (isRecord(response.error)) {
        throw new Error(
          `MCP ${method} failed: ${String(response.error.message ?? "unknown error")}`,
        );
      }
      return isRecord(response.result) ? response.result : {};
    };
    await request(
      "initialize",
      {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "QwenPaw", version: "0.0.0" },
      },
      30_000,
    );
    await send({ jsonrpc: "2.0", method: "notifications/initialized" });
    const result = await request("tools/list", {}, 300_000);
    try {
      await proc.stdin.end();
    } catch {
      /* already closed */
    }
    return result.tools;
  } finally {
    proc.kill();
  }
}

async function postJsonRpc(
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  timeoutMs: number,
  fetchFn: typeof fetch,
): Promise<{ message: Record<string, unknown>; sessionId: string | null }> {
  const response = await fetchFn(url, {
    method: "POST",
    headers: {
      ...headers,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const sessionId = response.headers.get("mcp-session-id");
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(
      `MCP server responded HTTP ${response.status}: ${text.slice(0, 300)}`,
    );
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    const text = await response.text();
    const messages: Record<string, unknown>[] = [];
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const data = trimmed.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      try {
        const parsed: unknown = JSON.parse(data);
        if (isRecord(parsed)) messages.push(parsed);
      } catch {
        continue;
      }
    }
    const withId =
      messages.find((m) => typeof m.id === "number") ?? messages[0];
    if (!withId) throw new Error("MCP server returned no response message");
    return { message: withId, sessionId };
  }
  const parsed: unknown = await response.json().catch(() => null);
  if (!isRecord(parsed)) throw new Error("MCP server returned invalid JSON");
  // A notification (no id) or an id-less message: surface as-is; the
  // caller matches by position in this sequential client.
  return { message: parsed, sessionId };
}

async function listToolsHttp(
  card: DriverCard,
  deps: McpToolsClientDeps,
): Promise<unknown> {
  const endpoint = card.endpoint;
  const url = String(endpoint.url ?? "");
  if (!url) throw new Error("HTTP MCP client has no URL");
  const fetchFn = deps.fetchFn ?? fetch;
  const headers = resolvedBindings(
    endpointRecord(card, "headers"),
    card,
    deps.credentialStore,
  );
  const httpTimeout =
    typeof endpoint.http_timeout === "number" && endpoint.http_timeout > 0
      ? endpoint.http_timeout
      : 30;
  let sessionId: string | null = null;
  const call = async (
    body: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> => {
    const { message, sessionId: next } = await postJsonRpc(
      url,
      sessionId ? { ...headers, "mcp-session-id": sessionId } : headers,
      body,
      timeoutMs,
      fetchFn,
    );
    if (next) sessionId = next;
    return message;
  };
  const init = await call(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "QwenPaw", version: "0.0.0" },
      },
    },
    httpTimeout * 1000,
  );
  if (isRecord(init.error)) {
    throw new Error(
      `MCP initialize failed: ${String(init.error.message ?? "unknown error")}`,
    );
  }
  await call(
    { jsonrpc: "2.0", method: "notifications/initialized" },
    httpTimeout * 1000,
  ).catch(() => undefined);
  const result = await call(
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    Math.max(300, httpTimeout) * 1000,
  );
  if (isRecord(result.error)) {
    throw new Error(
      `MCP tools/list failed: ${String(result.error.message ?? "unknown error")}`,
    );
  }
  return isRecord(result.result) ? result.result.tools : undefined;
}

export async function listMcpTools(
  card: DriverCard,
  deps: McpToolsClientDeps,
): Promise<McpToolInfo[]> {
  const transport = String(card.endpoint.transport ?? "stdio");
  let rawTools: unknown;
  if (transport === "stdio") {
    rawTools = await listToolsStdio(card, deps);
  } else if (transport === "streamable_http") {
    rawTools = await listToolsHttp(card, deps);
  } else if (transport === "sse") {
    throw new Error("sse transport is not supported by the direct MCP client");
  } else {
    throw new Error(`Unsupported MCP transport '${transport}'`);
  }
  return mapTools(rawTools, card);
}
