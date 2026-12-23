import { createHash } from "node:crypto";
import { filterEnvForChild } from "../utils/child-env.ts";
import type { CredentialStore } from "./stores.ts";
import type { DriverCard } from "./types.ts";

export interface McpToolInfo {
  name: string;
  description: string;
  enabled: boolean;
  input_schema: Record<string, unknown>;
}

export interface McpSessionDeps {
  credentialStore: CredentialStore;
  fetchFn?: typeof fetch;
  onToolsListChanged?: () => void;
}

export interface McpToolsClientDeps extends McpSessionDeps {
  signal?: AbortSignal;
  manager?: McpConnectionManager;
}

const PROTOCOL_VERSION = "2024-11-05";
const MAX_MCP_RESPONSE_BYTES = 16 * 1024 * 1024;
const DEFAULT_HTTP_TIMEOUT_SECONDS = 30;
const CATALOG_CAPACITY = 32;
const CATALOG_TTL_MS = 30 * 60 * 1000;
const FAILURE_COOLDOWN_MS = 5_000;

export const MCP_STDIO_LIST_TIMEOUT_MS = 300_000;
export const MCP_STDIO_CALL_TIMEOUT_MS = 300_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function abortError(message = "MCP operation was cancelled"): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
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
  rawTools: unknown,
  card: DriverCard,
): McpToolInfo[] {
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

function httpTimeoutMs(card: DriverCard): number {
  const raw = card.endpoint.http_timeout;
  const seconds =
    typeof raw === "number" && Number.isFinite(raw) && raw > 0
      ? raw
      : DEFAULT_HTTP_TIMEOUT_SECONDS;
  return seconds * 1000;
}

async function awaitWithGuards<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  label: string,
): Promise<T> {
  const guards: Promise<never>[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let onAbort: (() => void) | null = null;
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    guards.push(
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timed out after ${timeoutMs} ms`)),
          timeoutMs,
        );
        timer.unref?.();
      }),
    );
  }
  if (signal) {
    guards.push(
      new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(abortError());
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }),
    );
  }
  if (guards.length === 0) return promise;
  try {
    return await Promise.race([promise, ...guards]);
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

class HttpStatusError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "McpHttpStatusError";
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
  extraSignal?: AbortSignal,
): Promise<{
  message: Record<string, unknown> | null;
  sessionId: string | null;
}> {
  const signals: AbortSignal[] = [AbortSignal.timeout(timeoutMs)];
  if (externalSignal) signals.push(externalSignal);
  if (extraSignal) signals.push(extraSignal);
  const signal = signals.length === 1 ? signals[0]! : AbortSignal.any(signals);
  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "POST",
      headers: {
        ...headers,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(body),
      signal,
    });
  } catch (error) {
    if (extraSignal?.aborted) {
      throw new Error("MCP HTTP session closed", { cause: error });
    }
    if (externalSignal?.aborted) throw abortError();
    if (
      error instanceof Error &&
      (error.name === "TimeoutError" || error.name === "AbortError")
    ) {
      throw new Error(
        `${String(body.method ?? "MCP request")} timed out after ${timeoutMs} ms`,
        { cause: error },
      );
    }
    throw error;
  }
  const sessionId = response.headers.get("mcp-session-id");
  if (!response.ok) {
    const text = await readResponseText(response, false, 64 * 1024).catch(
      () => "",
    );
    throw new HttpStatusError(
      response.status,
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
      messages.find((message) => message.id === body.id) ??
      messages.find((message) => typeof message.id === "number") ??
      messages[0];
    if (!withId) throw new Error("MCP server returned no response message");
    return { message: withId, sessionId };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  if (Array.isArray(parsed)) {
    parsed =
      parsed.find(
        (item): item is Record<string, unknown> =>
          isRecord(item) && item.id === body.id,
      ) ?? parsed.find(isRecord);
  }
  if (!isRecord(parsed)) throw new Error("MCP server returned invalid JSON");
  return { message: parsed, sessionId };
}

export interface McpSession {
  readonly closed: boolean;
  initialize(signal?: AbortSignal): Promise<void>;
  request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>>;
  close(): void;
}

interface PendingRequest {
  resolve: (message: Record<string, unknown>) => void;
  reject: (error: Error) => void;
}

class StdioMcpSession implements McpSession {
  closed = false;
  private readonly proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  private readonly encoder = new TextEncoder();
  private readonly pending = new Map<number, PendingRequest>();
  private readonly onToolsListChanged?: () => void;
  private nextId = 1;
  private buffer = "";
  private stderrText = "";
  private writeChain: Promise<void> = Promise.resolve();

  constructor(card: DriverCard, deps: McpSessionDeps) {
    const endpoint = card.endpoint;
    const command = String(endpoint.command ?? "");
    if (!command) throw new Error("stdio MCP client has no command");
    const args = Array.isArray(endpoint.args)
      ? endpoint.args.map((arg) => String(arg))
      : [];
    const env = resolvedBindings(
      endpointRecord(card, "env"),
      card,
      deps.credentialStore,
    );
    const cwd =
      typeof endpoint.cwd === "string" && endpoint.cwd
        ? endpoint.cwd
        : undefined;
    this.onToolsListChanged = deps.onToolsListChanged;
    this.proc = Bun.spawn([command, ...args], {
      ...(cwd ? { cwd } : {}),
      env: filterEnvForChild(process.env, env),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    }) as Bun.Subprocess<"pipe", "pipe", "pipe">;
    this.startReaders();
  }

  private startReaders(): void {
    const stdoutReader = this.proc.stdout.getReader();
    const decoder = new TextDecoder();
    void (async () => {
      try {
        for (;;) {
          const { done, value } = await stdoutReader.read();
          if (done) {
            this.shutdown(
              new Error(
                this.stderrText
                  ? `MCP stdio process closed: ${this.stderrText}`
                  : "MCP stdio process closed",
              ),
            );
            break;
          }
          this.buffer += decoder.decode(value, { stream: true });
          if (this.buffer.length > MAX_MCP_RESPONSE_BYTES) {
            this.shutdown(new Error("MCP stdio response exceeded size limit"));
            break;
          }
          let newline = this.buffer.indexOf("\n");
          while (newline >= 0) {
            const line = this.buffer.slice(0, newline).trim();
            this.buffer = this.buffer.slice(newline + 1);
            newline = this.buffer.indexOf("\n");
            if (line) this.handleLine(line);
          }
        }
      } catch (error) {
        this.shutdown(asError(error));
      }
    })();
    const stderrReader = this.proc.stderr.getReader();
    const stderrDecoder = new TextDecoder();
    void (async () => {
      try {
        for (;;) {
          const { done, value } = await stderrReader.read();
          if (done) break;
          this.stderrText = (
            this.stderrText + stderrDecoder.decode(value, { stream: true })
          ).slice(-8192);
        }
      } catch {
        // stderr is diagnostic only
      }
    })();
  }

  private handleLine(line: string): void {
    if (this.closed) return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!isRecord(message)) return;
    if (message.method === "notifications/tools/list_changed") {
      this.onToolsListChanged?.();
    }
    if (typeof message.id !== "number") return;
    const waiter = this.pending.get(message.id);
    if (!waiter) return;
    this.pending.delete(message.id);
    waiter.resolve(message);
  }

  private shutdown(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
    try {
      void this.proc.stdin.end();
    } catch {
      // already closed
    }
    try {
      this.proc.kill();
    } catch {
      // already gone
    }
  }

  private send(message: Record<string, unknown>): Promise<void> {
    const write = this.writeChain.then(async () => {
      if (this.closed) throw new Error("MCP stdio session closed");
      try {
        await this.proc.stdin.write(
          this.encoder.encode(JSON.stringify(message) + "\n"),
        );
        await this.proc.stdin.flush();
      } catch (error) {
        this.shutdown(asError(error));
        throw error;
      }
    });
    this.writeChain = write.catch(() => undefined);
    return write;
  }

  private async cancelRequest(id: number): Promise<void> {
    await this.send({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: id, reason: "cancelled" },
    }).catch(() => undefined);
  }

  async initialize(signal?: AbortSignal): Promise<void> {
    await this.request(
      "initialize",
      {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "QwenPaw", version: "0.0.0" },
      },
      30_000,
      signal,
    );
    await this.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  }

  async request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (this.closed) throw new Error("MCP stdio session closed");
    if (signal?.aborted) throw abortError();
    const id = this.nextId++;
    const responsePromise = new Promise<Record<string, unknown>>(
      (resolve, reject) => {
        this.pending.set(id, { resolve, reject });
      },
    );
    responsePromise.catch(() => undefined);
    try {
      await this.send({ jsonrpc: "2.0", id, method, params });
      let response: Record<string, unknown>;
      try {
        response = await awaitWithGuards(
          responsePromise,
          timeoutMs,
          signal,
          `MCP ${method}`,
        );
      } catch (error) {
        void this.cancelRequest(id);
        throw error;
      }
      rpcFailure(method, response);
      return isRecord(response.result) ? response.result : {};
    } finally {
      this.pending.delete(id);
    }
  }

  close(): void {
    this.shutdown(new Error("MCP stdio session closed"));
  }
}

class HttpMcpSession implements McpSession {
  closed = false;
  private readonly url: string;
  private readonly headers: Record<string, string>;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  private sessionId: string | null = null;
  private nextId = 1;
  private refreshPromise: Promise<void> | null = null;
  private readonly activeControllers = new Set<AbortController>();

  constructor(card: DriverCard, deps: McpSessionDeps) {
    const url = String(card.endpoint.url ?? "");
    if (!url) throw new Error("HTTP MCP client has no URL");
    this.url = url;
    this.headers = resolvedBindings(
      endpointRecord(card, "headers"),
      card,
      deps.credentialStore,
    );
    this.fetchFn = deps.fetchFn ?? fetch;
    this.timeoutMs = httpTimeoutMs(card);
  }

  private async post(
    body: Record<string, unknown>,
    timeoutMs: number,
    expectResponse: boolean,
    signal?: AbortSignal,
  ): Promise<{
    message: Record<string, unknown> | null;
    sessionId: string | null;
  }> {
    if (this.closed) throw new Error("MCP HTTP session closed");
    const controller = new AbortController();
    this.activeControllers.add(controller);
    try {
      return await postJsonRpc(
        this.url,
        this.sessionId
          ? { ...this.headers, "mcp-session-id": this.sessionId }
          : this.headers,
        body,
        timeoutMs,
        this.fetchFn,
        expectResponse,
        signal,
        controller.signal,
      );
    } finally {
      this.activeControllers.delete(controller);
    }
  }

  async initialize(signal?: AbortSignal): Promise<void> {
    await this.reinitialize(signal);
  }

  private async reinitialize(signal?: AbortSignal): Promise<void> {
    if (this.closed) throw new Error("MCP HTTP session closed");
    if (this.refreshPromise) return this.refreshPromise;
    this.sessionId = null;
    const promise = this.initializeInternal(signal).finally(() => {
      if (this.refreshPromise === promise) this.refreshPromise = null;
    });
    this.refreshPromise = promise;
    return promise;
  }

  private async initializeInternal(signal?: AbortSignal): Promise<void> {
    const { message, sessionId } = await this.post(
      {
        jsonrpc: "2.0",
        id: this.nextId++,
        method: "initialize",
        params: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "QwenPaw", version: "0.0.0" },
        },
      },
      this.timeoutMs,
      true,
      signal,
    );
    if (!message) throw new Error("MCP initialize returned no response");
    rpcFailure("initialize", message);
    if (sessionId) this.sessionId = sessionId;
    await this.post(
      { jsonrpc: "2.0", method: "notifications/initialized" },
      this.timeoutMs,
      false,
      signal,
    ).catch(() => undefined);
  }

  async request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (this.closed) throw new Error("MCP HTTP session closed");
    if (signal?.aborted) throw abortError();
    if (this.refreshPromise) {
      await awaitWithGuards(
        this.refreshPromise,
        this.timeoutMs,
        signal,
        "MCP HTTP reinitialize",
      );
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const id = this.nextId++;
      try {
        const { message, sessionId } = await this.post(
          { jsonrpc: "2.0", id, method, params },
          timeoutMs,
          true,
          signal,
        );
        if (sessionId) this.sessionId = sessionId;
        if (!message)
          throw new Error("MCP server returned no response message");
        rpcFailure(method, message);
        return isRecord(message.result) ? message.result : {};
      } catch (error) {
        if (
          error instanceof HttpStatusError &&
          (error.status === 404 || error.status === 410) &&
          attempt === 0 &&
          method !== "initialize" &&
          !signal?.aborted
        ) {
          await awaitWithGuards(
            this.reinitialize(),
            this.timeoutMs,
            signal,
            "MCP HTTP reinitialize",
          );
          continue;
        }
        if (this.closed) {
          throw new Error("MCP HTTP session closed", { cause: error });
        }
        if (signal?.aborted) throw abortError();
        throw error;
      }
    }
    throw new Error("MCP HTTP request retry exhausted");
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const controller of this.activeControllers) controller.abort();
    this.activeControllers.clear();
  }
}

class SseMcpSession implements McpSession {
  closed = false;
  private readonly url: string;
  private readonly headers: Record<string, string>;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  private readonly streamController = new AbortController();
  private readonly pending = new Map<number, PendingRequest>();
  private readonly endpointPromise: Promise<string>;
  private resolveEndpoint: ((value: string) => void) | null = null;
  private rejectEndpoint: ((error: Error) => void) | null = null;
  private messageEndpoint: string | null = null;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private nextId = 1;
  private buffer = "";
  private readonly onToolsListChanged?: () => void;

  constructor(card: DriverCard, deps: McpSessionDeps) {
    const url = String(card.endpoint.url ?? "");
    if (!url) throw new Error("SSE MCP client has no URL");
    this.url = url;
    this.headers = resolvedBindings(
      endpointRecord(card, "headers"),
      card,
      deps.credentialStore,
    );
    this.fetchFn = deps.fetchFn ?? fetch;
    this.timeoutMs = httpTimeoutMs(card);
    this.onToolsListChanged = deps.onToolsListChanged;
    this.endpointPromise = new Promise<string>((resolve, reject) => {
      this.resolveEndpoint = resolve;
      this.rejectEndpoint = reject;
    });
    this.endpointPromise.catch(() => undefined);
    void this.startStream();
  }

  private async startStream(): Promise<void> {
    try {
      const response = await this.fetchFn(this.url, {
        method: "GET",
        headers: { ...this.headers, accept: "text/event-stream" },
        signal: this.streamController.signal,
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
      this.reader = reader;
      const decoder = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        this.buffer += decoder.decode(value, { stream: true });
        if (this.buffer.length > MAX_MCP_RESPONSE_BYTES) {
          throw new Error("MCP SSE frame exceeded size limit");
        }
        let match = /\r?\n\r?\n/.exec(this.buffer);
        while (match) {
          const block = this.buffer.slice(0, match.index);
          this.buffer = this.buffer.slice(match.index + match[0].length);
          this.dispatchBlock(block);
          match = /\r?\n\r?\n/.exec(this.buffer);
        }
      }
      throw new Error("MCP SSE connection closed");
    } catch (error) {
      if (!this.closed) this.shutdown(asError(error));
    }
  }

  private dispatchBlock(block: string): void {
    let eventName = "message";
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("event:")) eventName = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length === 0) return;
    const data = dataLines.join("\n");
    if (eventName === "endpoint") {
      this.messageEndpoint = new URL(data, this.url).toString();
      this.resolveEndpoint?.(this.messageEndpoint);
      this.resolveEndpoint = null;
      this.rejectEndpoint = null;
      return;
    }
    if (eventName !== "message") return;
    let message: unknown;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    if (!isRecord(message)) return;
    if (message.method === "notifications/tools/list_changed") {
      this.onToolsListChanged?.();
      return;
    }
    if (typeof message.id !== "number") return;
    const waiter = this.pending.get(message.id);
    if (!waiter) return;
    this.pending.delete(message.id);
    waiter.resolve(message);
  }

  private shutdown(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectEndpoint?.(error);
    this.rejectEndpoint = null;
    this.resolveEndpoint = null;
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
    this.streamController.abort();
    const reader = this.reader;
    this.reader = null;
    if (reader) {
      void reader.cancel().catch(() => undefined);
      try {
        reader.releaseLock();
      } catch {
        // reader is already released or the stream is locked by a pending read
      }
    }
  }

  private async postMessage(
    body: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.closed) throw new Error("MCP SSE session closed");
    const endpoint = this.messageEndpoint;
    if (!endpoint) throw new Error("MCP SSE endpoint is not ready");
    const signals: AbortSignal[] = [AbortSignal.timeout(timeoutMs)];
    if (signal) signals.push(signal);
    if (this.streamController.signal)
      signals.push(this.streamController.signal);
    const combined =
      signals.length === 1 ? signals[0]! : AbortSignal.any(signals);
    let response: Response;
    try {
      response = await this.fetchFn(endpoint, {
        method: "POST",
        headers: {
          ...this.headers,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify(body),
        signal: combined,
      });
    } catch (error) {
      if (this.closed) {
        throw new Error("MCP SSE session closed", { cause: error });
      }
      if (signal?.aborted) throw abortError();
      if (
        error instanceof Error &&
        (error.name === "TimeoutError" || error.name === "AbortError")
      ) {
        throw new Error(`MCP SSE post timed out after ${timeoutMs} ms`, {
          cause: error,
        });
      }
      throw error;
    }
    if (!response.ok) {
      const text = await readResponseText(response, false, 64 * 1024).catch(
        () => "",
      );
      throw new Error(
        `MCP SSE post failed (HTTP ${response.status}): ${text.slice(0, 300)}`,
      );
    }
    await response.body?.cancel().catch(() => undefined);
  }

  private async rawRequest(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (this.closed) throw new Error("MCP SSE session closed");
    const id = this.nextId++;
    const responsePromise = new Promise<Record<string, unknown>>(
      (resolve, reject) => {
        this.pending.set(id, { resolve, reject });
      },
    );
    responsePromise.catch(() => undefined);
    try {
      await this.postMessage(
        { jsonrpc: "2.0", id, method, params },
        Math.min(timeoutMs, 60_000),
        signal,
      );
      let response: Record<string, unknown>;
      try {
        response = await awaitWithGuards(
          responsePromise,
          timeoutMs,
          signal,
          `MCP ${method}`,
        );
      } catch (error) {
        if (
          signal?.aborted ||
          (error instanceof Error && error.message.includes("timed out"))
        ) {
          void this.postMessage(
            {
              jsonrpc: "2.0",
              method: "notifications/cancelled",
              params: { requestId: id, reason: "cancelled" },
            },
            5_000,
          ).catch(() => undefined);
        }
        throw error;
      }
      rpcFailure(method, response);
      return isRecord(response.result) ? response.result : {};
    } finally {
      this.pending.delete(id);
    }
  }

  async initialize(signal?: AbortSignal): Promise<void> {
    await awaitWithGuards(
      this.endpointPromise,
      this.timeoutMs,
      signal,
      "MCP SSE endpoint",
    );
    await this.rawRequest(
      "initialize",
      {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "QwenPaw", version: "0.0.0" },
      },
      this.timeoutMs,
      signal,
    );
    await this.postMessage(
      { jsonrpc: "2.0", method: "notifications/initialized" },
      this.timeoutMs,
      signal,
    ).catch(() => undefined);
  }

  async request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (!this.messageEndpoint) {
      await awaitWithGuards(
        this.endpointPromise,
        this.timeoutMs,
        signal,
        "MCP SSE endpoint",
      );
    }
    return this.rawRequest(method, params, timeoutMs, signal);
  }

  close(): void {
    this.shutdown(new Error("MCP SSE session closed"));
  }
}

export async function createMcpSession(
  card: DriverCard,
  deps: McpSessionDeps,
  signal?: AbortSignal,
): Promise<McpSession> {
  const transport = String(card.endpoint.transport ?? "stdio");
  let session: McpSession;
  if (transport === "stdio") session = new StdioMcpSession(card, deps);
  else if (transport === "streamable_http" || transport === "http")
    session = new HttpMcpSession(card, deps);
  else if (transport === "sse") session = new SseMcpSession(card, deps);
  else throw new Error(`Unsupported MCP transport '${transport}'`);
  try {
    await session.initialize(signal);
    return session;
  } catch (error) {
    session.close();
    throw error;
  }
}

interface CatalogEntry {
  tools: McpToolInfo[];
  fetchedAt: number;
  fingerprint: string;
}

interface FailureEntry {
  fingerprint: string;
  retryAfter: number;
  message: string;
}

interface ManagedSession {
  fingerprint: string;
  session: McpSession;
}

interface ConnectingSession {
  fingerprint: string;
  promise: Promise<McpSession>;
  controller: AbortController;
}

export interface McpConnectionManagerOptions {
  now?: () => number;
  ttlMs?: number;
  failureCooldownMs?: number;
  capacity?: number;
}

export class McpConnectionManager {
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly failureCooldownMs: number;
  private readonly capacity: number;
  private readonly sessions = new Map<string, ManagedSession>();
  private readonly connecting = new Map<string, ConnectingSession>();
  private readonly catalogs = new Map<string, CatalogEntry>();
  private readonly failures = new Map<string, FailureEntry>();
  private readonly generations = new Map<string, number>();

  constructor(opts: McpConnectionManagerOptions = {}) {
    this.now = opts.now ?? (() => Date.now());
    this.ttlMs = opts.ttlMs ?? CATALOG_TTL_MS;
    this.failureCooldownMs = opts.failureCooldownMs ?? FAILURE_COOLDOWN_MS;
    this.capacity = opts.capacity ?? CATALOG_CAPACITY;
  }

  private generation(name: string): number {
    return this.generations.get(name) ?? 0;
  }

  private bumpGeneration(name: string): number {
    const next = this.generation(name) + 1;
    this.generations.set(name, next);
    return next;
  }

  private fingerprint(card: DriverCard, deps: McpToolsClientDeps): string {
    const credentials = Object.entries(card.credentials)
      .map(([alias, ref]) => {
        let revision: number | string;
        try {
          revision = deps.credentialStore.getVersioned(ref.ref).revision ?? 0;
        } catch {
          revision = "missing";
        }
        return [alias, ref.kind, ref.ref, revision];
      })
      .sort((left, right) => String(left[0]).localeCompare(String(right[0])));
    return createHash("sha256")
      .update(
        JSON.stringify({
          endpoint: card.endpoint,
          config: card.config,
          credentials,
        }),
      )
      .digest("hex");
  }

  private async getSession(
    card: DriverCard,
    deps: McpToolsClientDeps,
  ): Promise<McpSession> {
    const name = card.name;
    const fingerprint = this.fingerprint(card, deps);
    const existing = this.sessions.get(name);
    if (existing) {
      if (existing.fingerprint === fingerprint && !existing.session.closed) {
        return existing.session;
      }
      existing.session.close();
      this.sessions.delete(name);
    }
    const pending = this.connecting.get(name);
    if (pending) {
      if (pending.fingerprint === fingerprint) return pending.promise;
      pending.controller.abort();
      this.connecting.delete(name);
      void pending.promise
        .then((session) => session.close())
        .catch(() => undefined);
    }
    const generation = this.generation(name);
    const controller = new AbortController();
    const sessionDeps: McpSessionDeps = {
      credentialStore: deps.credentialStore,
      ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
      onToolsListChanged: () => this.invalidateCatalog(name),
    };
    const promise = createMcpSession(card, sessionDeps, controller.signal)
      .then((session) => {
        if (this.generation(name) !== generation) {
          session.close();
          throw new Error("MCP configuration changed");
        }
        this.sessions.set(name, { fingerprint, session });
        return session;
      })
      .finally(() => {
        if (this.connecting.get(name)?.promise === promise) {
          this.connecting.delete(name);
        }
      });
    this.connecting.set(name, { fingerprint, promise, controller });
    return promise;
  }

  private setCatalog(name: string, entry: CatalogEntry): void {
    this.catalogs.delete(name);
    if (this.catalogs.size >= this.capacity) {
      const oldest = this.catalogs.keys().next().value;
      if (oldest !== undefined) this.catalogs.delete(oldest);
    }
    this.catalogs.set(name, entry);
  }

  async listTools(
    card: DriverCard,
    deps: McpToolsClientDeps,
    opts: { forceRefresh?: boolean; throwOnError?: boolean } = {},
  ): Promise<McpToolInfo[]> {
    if (deps.signal?.aborted) throw abortError();
    const name = card.name;
    const fingerprint = this.fingerprint(card, deps);
    const now = this.now();
    const cached = this.catalogs.get(name);
    const cachedMatches = cached?.fingerprint === fingerprint;
    if (
      !opts.forceRefresh &&
      cachedMatches &&
      now - cached.fetchedAt < this.ttlMs
    ) {
      this.setCatalog(name, cached);
      return cached.tools.slice();
    }
    const failure = this.failures.get(name);
    const coolingDown =
      failure?.fingerprint === fingerprint && now < failure.retryAfter;
    if (!opts.forceRefresh && coolingDown) {
      if (cachedMatches && cached) return cached.tools.slice();
      throw new Error(
        `MCP tool discovery for '${name}' is cooling down: ${failure?.message ?? "previous failure"}`,
      );
    }
    try {
      const session = await awaitWithGuards(
        this.getSession(card, deps),
        0,
        deps.signal,
        "MCP connection",
      );
      const result = await session.request(
        "tools/list",
        {},
        MCP_STDIO_LIST_TIMEOUT_MS,
        deps.signal,
      );
      const tools = mapMcpTools(result.tools, card);
      this.setCatalog(name, {
        tools,
        fetchedAt: this.now(),
        fingerprint,
      });
      this.failures.delete(name);
      return tools.slice();
    } catch (error) {
      const err = asError(error);
      if (err.name === "AbortError") throw err;
      this.failures.set(name, {
        fingerprint,
        retryAfter: this.now() + this.failureCooldownMs,
        message: err.message,
      });
      if (!opts.throwOnError && cachedMatches && cached) {
        return cached.tools.slice();
      }
      throw err;
    }
  }

  async callTool(
    card: DriverCard,
    name: string,
    input: Record<string, unknown>,
    deps: McpToolsClientDeps,
  ): Promise<Record<string, unknown>> {
    if (deps.signal?.aborted) throw abortError();
    const session = await awaitWithGuards(
      this.getSession(card, deps),
      0,
      deps.signal,
      "MCP connection",
    );
    return session.request(
      "tools/call",
      { name, arguments: input },
      MCP_STDIO_CALL_TIMEOUT_MS,
      deps.signal,
    );
  }

  invalidateCatalog(cardName: string): void {
    this.catalogs.delete(cardName);
    this.failures.delete(cardName);
  }

  invalidate(cardName: string): void {
    this.bumpGeneration(cardName);
    const session = this.sessions.get(cardName);
    if (session) {
      session.session.close();
      this.sessions.delete(cardName);
    }
    this.connecting.get(cardName)?.controller.abort();
    this.connecting.delete(cardName);
    this.invalidateCatalog(cardName);
  }

  closeAll(): void {
    const names = new Set([
      ...this.sessions.keys(),
      ...this.connecting.keys(),
      ...this.catalogs.keys(),
      ...this.failures.keys(),
    ]);
    for (const name of names) {
      this.bumpGeneration(name);
      this.sessions.get(name)?.session.close();
    }
    for (const pending of this.connecting.values()) {
      pending.controller.abort();
      void pending.promise
        .then((session) => session.close())
        .catch(() => undefined);
    }
    this.sessions.clear();
    this.connecting.clear();
    this.catalogs.clear();
    this.failures.clear();
  }
}
