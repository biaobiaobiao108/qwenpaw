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
  signal?: AbortSignal;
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

const MAX_MCP_RESPONSE_BYTES = 16 * 1024 * 1024;

async function readResponseText(
  response: Response,
  throwOnLimit: boolean,
  limit = MAX_MCP_RESPONSE_BYTES,
): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = limit - total;
      if (value.byteLength > remaining) {
        if (remaining > 0) {
          text += decoder.decode(value.slice(0, remaining), { stream: true });
        }
        await reader.cancel().catch(() => undefined);
        if (throwOnLimit) throw new Error("MCP response exceeded size limit");
        break;
      }
      text += decoder.decode(value, { stream: true });
      total += value.byteLength;
    }
    text += decoder.decode();
    return text;
  } finally {
    reader.releaseLock();
  }
}

function rpcFailure(method: string, response: Record<string, unknown>): void {
  if (isRecord(response.error)) {
    throw new Error(
      `MCP ${method} failed: ${String(response.error.message ?? "unknown error")}`,
    );
  }
}

async function withStdioSession<T>(
  card: DriverCard,
  deps: McpToolsClientDeps,
  operation: (
    request: (
      method: string,
      params: Record<string, unknown>,
      timeoutMs: number,
    ) => Promise<Record<string, unknown>>,
  ) => Promise<T>,
): Promise<T> {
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
  const killOnAbort = () => proc.kill();
  if (deps.signal?.aborted) killOnAbort();
  deps.signal?.addEventListener("abort", killOnAbort, { once: true });
  try {
    const encoder = new TextEncoder();
    const writeLine = async (text: string) => {
      await proc.stdin.write(encoder.encode(text));
      await proc.stdin.flush();
    };
    const pending = new Map<
      number,
      {
        resolve: (v: Record<string, unknown>) => void;
        reject: (error: Error) => void;
      }
    >();
    let buffer = "";
    const failPending = (error: Error) => {
      for (const waiter of pending.values()) waiter.reject(error);
      pending.clear();
    };
    const readerLoop = (async () => {
      const reader = proc.stdout.getReader();
      const decoder = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          failPending(new Error("MCP stdio process closed"));
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        if (buffer.length > MAX_MCP_RESPONSE_BYTES) {
          throw new Error("MCP stdio response exceeded size limit");
        }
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
    readerLoop.catch((exc: unknown) => {
      failPending(exc instanceof Error ? exc : new Error(String(exc)));
    });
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
      let timer: ReturnType<typeof setTimeout> | null = null;
      const responsePromise = new Promise<Record<string, unknown>>(
        (resolve, reject) => {
          pending.set(id, { resolve, reject });
          timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error(`MCP ${method} timed out after ${timeoutMs} ms`));
          }, timeoutMs);
          timer.unref?.();
        },
      );
      try {
        await send({ jsonrpc: "2.0", id, method, params });
        const response = await responsePromise;
        rpcFailure(method, response);
        return isRecord(response.result) ? response.result : {};
      } finally {
        if (timer !== null) clearTimeout(timer);
        pending.delete(id);
      }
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
    const result = await operation(request);
    try {
      await proc.stdin.end();
    } catch {
      /* already closed */
    }
    return result;
  } finally {
    deps.signal?.removeEventListener("abort", killOnAbort);
    proc.kill();
  }
}

async function postJsonRpc(
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  timeoutMs: number,
  fetchFn: typeof fetch,
  expectResponse = true,
  externalSignal?: AbortSignal,
): Promise<{
  message: Record<string, unknown> | null;
  sessionId: string | null;
}> {
  const signal = externalSignal
    ? AbortSignal.any([AbortSignal.timeout(timeoutMs), externalSignal])
    : AbortSignal.timeout(timeoutMs);
  const response = await fetchFn(url, {
    method: "POST",
    headers: {
      ...headers,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(body),
    signal,
  });
  const sessionId = response.headers.get("mcp-session-id");
  if (!response.ok) {
    const text = await readResponseText(response, false, 64 * 1024).catch(
      () => "",
    );
    throw new Error(
      `MCP server responded HTTP ${response.status}: ${text.slice(0, 300)}`,
    );
  }
  if (!expectResponse) {
    await response.body?.cancel().catch(() => undefined);
    return { message: null, sessionId };
  }
  const contentType = response.headers.get("content-type") ?? "";
  const text = await readResponseText(response, true);
  if (contentType.includes("text/event-stream")) {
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
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  if (!isRecord(parsed)) throw new Error("MCP server returned invalid JSON");
  // A notification (no id) or an id-less message: surface as-is; the
  // caller matches by position in this sequential client.
  return { message: parsed, sessionId };
}

async function withHttpSession<T>(
  card: DriverCard,
  deps: McpToolsClientDeps,
  operation: (
    request: (
      method: string,
      params: Record<string, unknown>,
      timeoutMs: number,
    ) => Promise<Record<string, unknown>>,
  ) => Promise<T>,
): Promise<T> {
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
    expectResponse = true,
  ): Promise<Record<string, unknown>> => {
    const { message, sessionId: next } = await postJsonRpc(
      url,
      sessionId ? { ...headers, "mcp-session-id": sessionId } : headers,
      body,
      timeoutMs,
      fetchFn,
      expectResponse,
      deps.signal,
    );
    if (next) sessionId = next;
    return message ?? {};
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
    false,
  ).catch(() => undefined);
  let nextId = 2;
  return operation(async (method, params, timeoutMs) => {
    const response = await call(
      { jsonrpc: "2.0", id: nextId++, method, params },
      timeoutMs,
    );
    rpcFailure(method, response);
    return isRecord(response.result) ? response.result : {};
  });
}

type RpcRequest = (
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number,
) => Promise<Record<string, unknown>>;

async function waitFor<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(new Error(`MCP operation timed out after ${timeoutMs} ms`)),
          timeoutMs,
        );
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

async function withSseSession<T>(
  card: DriverCard,
  deps: McpToolsClientDeps,
  operation: (request: RpcRequest) => Promise<T>,
): Promise<T> {
  const endpoint = card.endpoint;
  const url = String(endpoint.url ?? "");
  if (!url) throw new Error("SSE MCP client has no URL");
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
  const controller = new AbortController();
  const abortSse = () => controller.abort();
  if (deps.signal?.aborted) abortSse();
  deps.signal?.addEventListener("abort", abortSse, { once: true });
  const response = await fetchFn(url, {
    method: "GET",
    headers: { ...headers, accept: "text/event-stream" },
    signal: controller.signal,
  });
  if (!response.ok || !response.body) {
    const text = await readResponseText(response, false, 64 * 1024).catch(
      () => "",
    );
    throw new Error(
      `MCP SSE connection failed (HTTP ${response.status}): ${text.slice(0, 300)}`,
    );
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const pending = new Map<
    number,
    {
      resolve: (value: Record<string, unknown>) => void;
      reject: (error: Error) => void;
    }
  >();
  let messageEndpoint = "";
  let resolveEndpoint: ((value: string) => void) | null = null;
  let rejectEndpoint: ((error: Error) => void) | null = null;
  const endpointPromise = new Promise<string>((resolve, reject) => {
    resolveEndpoint = resolve;
    rejectEndpoint = reject;
  });
  let buffer = "";
  let totalBytes = 0;

  const failPending = (error: Error) => {
    rejectEndpoint?.(error);
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  };
  const dispatchBlock = (block: string) => {
    let eventName = "message";
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("event:")) eventName = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length === 0) return;
    const data = dataLines.join("\n");
    if (eventName === "endpoint") {
      messageEndpoint = new URL(data, url).toString();
      resolveEndpoint?.(messageEndpoint);
      resolveEndpoint = null;
      rejectEndpoint = null;
      return;
    }
    if (eventName !== "message") return;
    let message: unknown;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    if (!isRecord(message) || typeof message.id !== "number") return;
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    waiter.resolve(message);
  };
  const readerLoop = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_MCP_RESPONSE_BYTES) {
        throw new Error("MCP SSE response exceeded size limit");
      }
      buffer += decoder.decode(value, { stream: true });
      let match = /\r?\n\r?\n/.exec(buffer);
      while (match) {
        const block = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        dispatchBlock(block);
        match = /\r?\n\r?\n/.exec(buffer);
      }
      if (buffer.length > MAX_MCP_RESPONSE_BYTES) {
        throw new Error("MCP SSE frame exceeded size limit");
      }
    }
    failPending(new Error("MCP SSE connection closed"));
  })();
  readerLoop.catch((exc: unknown) => {
    failPending(exc instanceof Error ? exc : new Error(String(exc)));
  });

  try {
    await waitFor(endpointPromise, httpTimeout * 1000);
    const post = async (
      body: Record<string, unknown>,
      timeoutMs: number,
    ): Promise<void> => {
      const postResponse = await fetchFn(messageEndpoint, {
        method: "POST",
        headers: {
          ...headers,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify(body),
        signal: deps.signal
          ? AbortSignal.any([AbortSignal.timeout(timeoutMs), deps.signal])
          : AbortSignal.timeout(timeoutMs),
      });
      if (!postResponse.ok) {
        const text = await readResponseText(
          postResponse,
          false,
          64 * 1024,
        ).catch(() => "");
        throw new Error(
          `MCP SSE post failed (HTTP ${postResponse.status}): ${text.slice(0, 300)}`,
        );
      }
      await postResponse.body?.cancel().catch(() => undefined);
    };
    let nextId = 1;
    const request: RpcRequest = async (method, params, timeoutMs) => {
      const id = nextId++;
      const responsePromise = new Promise<Record<string, unknown>>(
        (resolve, reject) => {
          pending.set(id, { resolve, reject });
        },
      );
      try {
        await post(
          { jsonrpc: "2.0", id, method, params },
          Math.min(timeoutMs, 60_000),
        );
        const message = await waitFor(responsePromise, timeoutMs);
        rpcFailure(method, message);
        return isRecord(message.result) ? message.result : {};
      } finally {
        pending.delete(id);
      }
    };
    await request(
      "initialize",
      {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "QwenPaw", version: "0.0.0" },
      },
      httpTimeout * 1000,
    );
    await post(
      { jsonrpc: "2.0", method: "notifications/initialized" },
      httpTimeout * 1000,
    ).catch(() => undefined);
    return await operation(request);
  } finally {
    controller.abort();
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
    deps.signal?.removeEventListener("abort", abortSse);
  }
}

async function listToolsStdio(
  card: DriverCard,
  deps: McpToolsClientDeps,
): Promise<unknown> {
  return withStdioSession(card, deps, async (request) => {
    const result = await request("tools/list", {}, 300_000);
    return result.tools;
  });
}

async function listToolsHttp(
  card: DriverCard,
  deps: McpToolsClientDeps,
): Promise<unknown> {
  return withHttpSession(card, deps, async (request) => {
    const result = await request("tools/list", {}, 300_000);
    return result.tools;
  });
}

async function listToolsSse(
  card: DriverCard,
  deps: McpToolsClientDeps,
): Promise<unknown> {
  return withSseSession(card, deps, async (request) => {
    const result = await request("tools/list", {}, 300_000);
    return result.tools;
  });
}

async function callToolStdio(
  card: DriverCard,
  deps: McpToolsClientDeps,
  name: string,
  input: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return withStdioSession(card, deps, (request) =>
    request("tools/call", { name, arguments: input }, 300_000),
  );
}

async function callToolHttp(
  card: DriverCard,
  deps: McpToolsClientDeps,
  name: string,
  input: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return withHttpSession(card, deps, (request) =>
    request("tools/call", { name, arguments: input }, 300_000),
  );
}

async function callToolSse(
  card: DriverCard,
  deps: McpToolsClientDeps,
  name: string,
  input: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return withSseSession(card, deps, (request) =>
    request("tools/call", { name, arguments: input }, 300_000),
  );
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
    rawTools = await listToolsSse(card, deps);
  } else {
    throw new Error(`Unsupported MCP transport '${transport}'`);
  }
  return mapTools(rawTools, card);
}

export async function callMcpTool(
  card: DriverCard,
  name: string,
  input: Record<string, unknown>,
  deps: McpToolsClientDeps,
): Promise<Record<string, unknown>> {
  const transport = String(card.endpoint.transport ?? "stdio");
  if (transport === "stdio") return callToolStdio(card, deps, name, input);
  if (transport === "streamable_http")
    return callToolHttp(card, deps, name, input);
  if (transport === "sse") return callToolSse(card, deps, name, input);
  throw new Error(`Unsupported MCP transport '${transport}'`);
}
