// Port of the client machinery in agents/tools/agent_management.py:
// runtime API endpoint discovery (utils/runtime_api.py,
// app/base_path.py normalize, config last_api record), SSE chat
// collection, background-task calls and the text formatters the
// tools return. The HTTP layer is fetch (ctx.fetchFn seam).
import { isIP } from "node:net";
import {
  configPath,
  loadRootConfig,
  resolveWorkingDir,
} from "../../config/root-config.ts";
import type { ToolContext } from "../../agentscope/toolkit.ts";

export const DEFAULT_AGENT_API_BASE_URL = "http://127.0.0.1:8088";
export const DEFAULT_AGENT_API_TIMEOUT = 30;
export const AGENT_CHAT_STOP_TIMEOUT = 3;
export const DEFAULT_SPAWN_FOREGROUND_TIMEOUT_SECONDS = 600;
export const DEFAULT_STREAM_TASK_TIMEOUT_SECONDS = 3600;
export const MAX_SPAWN_BATCH_SIZE = 10;
export const MAX_SPAWN_BATCH_CONCURRENCY = 3;

const RUNTIME_TOKEN_ENV = "QWENPAW_RUNTIME_INTERNAL_TOKEN";
const RUNTIME_TOKEN_HEADER = "X-QwenPaw-Runtime-Token";

export class HttpStatusError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpStatusError";
    this.status = status;
  }
}

type JsonRecord = Record<string, unknown>;

export function asRecord(value: unknown): JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : {};
}

export function normalizeId(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  const stripped = text
    .replace(/^["']+/, "")
    .replace(/["']+$/, "")
    .trim();
  return stripped === "" ? "" : stripped;
}

export function pyRepr(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") {
    const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
    let out = quote;
    for (const ch of value) {
      if (ch === "\\") out += "\\\\";
      else if (ch === quote) out += `\\${quote}`;
      else if (ch === "\n") out += "\\n";
      else if (ch === "\r") out += "\\r";
      else if (ch === "\t") out += "\\t";
      else out += ch;
    }
    return out + quote;
  }
  return String(value);
}

function pyTypeName(value: unknown): string {
  if (value === null || value === undefined) return "NoneType";
  if (typeof value === "boolean") return "bool";
  if (typeof value === "number")
    return Number.isInteger(value) ? "int" : "float";
  if (typeof value === "string") return "str";
  if (Array.isArray(value)) return "list";
  return "dict";
}

export function parsePositiveTimeoutSeconds(
  value: unknown,
  opts: { fieldName?: string } = {},
): number {
  const field = opts.fieldName ?? "timeout";
  const fail = (): never => {
    throw new Error(
      `'${field}' must be a positive number (seconds), got ${pyRepr(value)}`,
    );
  };
  if (typeof value === "boolean") fail();
  let asFloat!: number;
  if (typeof value === "number") {
    asFloat = value;
  } else if (typeof value === "string") {
    const text = value.trim();
    if (!text) fail();
    asFloat = Number(text);
    if (Number.isNaN(asFloat)) fail();
  } else {
    fail();
  }
  if (!Number.isFinite(asFloat as number)) fail();
  const asInt = Math.trunc(asFloat as number);
  if (asInt <= 0) fail();
  return asInt;
}

export function coerceJsonList(
  value: unknown,
  fieldName: string,
): unknown[] | null {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return [...value];
  if (typeof value === "string") {
    const text = value.trim();
    if (!text) {
      throw new Error(`'${fieldName}' must be a list or a JSON array string`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`'${fieldName}' must be a list or a JSON array string`);
    }
    if (!Array.isArray(parsed)) {
      throw new Error(
        `'${fieldName}' JSON value must be an array, got ${pyTypeName(parsed)}`,
      );
    }
    return parsed;
  }
  throw new Error(`'${fieldName}' must be a list or a JSON array string`);
}

export function normalizeStrList(
  value: unknown,
  fieldName: string,
): string[] | null {
  if (value === null || value === undefined) return null;
  const coerced = coerceJsonList(value, fieldName);
  if (coerced === null) return null;
  if (!coerced.every((item) => typeof item === "string")) {
    throw new Error(`'${fieldName}' must be a list of strings or null`);
  }
  return [...(coerced as string[])];
}

export function coerceBool(
  value: unknown,
  defaultValue = false,
  fieldName = "value",
): boolean {
  if (value === null || value === undefined) return defaultValue;
  if (typeof value === "boolean") return value;
  if (typeof value === "number" && (value === 0 || value === 1))
    return value === 1;
  if (typeof value === "string") {
    const text = value.trim().toLowerCase();
    if (["true", "1", "yes", "on"].includes(text)) return true;
    if (["false", "0", "no", "off"].includes(text)) return false;
  }
  throw new Error(
    `'${fieldName}' must be a boolean (or 0/1 / true/false / yes/no / on/off)`,
  );
}

export function normalizeBasePath(value: string | null | undefined): string {
  const raw = value ?? "";
  if (
    [...raw].some((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
    })
  ) {
    throw new Error("QWENPAW_BASE_PATH must not contain control characters");
  }
  const path = raw.trim();
  if (!path || path === "/") return "";
  if (!path.startsWith("/")) {
    throw new Error("QWENPAW_BASE_PATH must start with '/'");
  }
  if (/[?#\\]/.test(path)) {
    throw new Error(
      "QWENPAW_BASE_PATH must be a URL path without query or fragment",
    );
  }
  if (path.includes("%")) {
    throw new Error(
      "QWENPAW_BASE_PATH must use decoded path segments, not percent encoding",
    );
  }
  const stripped = path.replace(/\/+$/, "");
  if (stripped && /\s$/.test(stripped)) {
    throw new Error(
      "QWENPAW_BASE_PATH must not end with whitespace after removing trailing slashes",
    );
  }
  for (const segment of stripped.split("/").slice(1)) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new Error("QWENPAW_BASE_PATH contains an invalid path segment");
    }
  }
  return stripped;
}

interface RuntimeTarget {
  host: string;
  port: number;
  token: string;
  origin: string;
}

function isLoopbackHost(host: string): boolean {
  const ip = isIP(host);
  if (ip === 4) {
    const first = Number(host.split(".")[0]);
    return first === 127;
  }
  if (ip === 6) {
    const lower = host.toLowerCase();
    return lower === "::1" || lower.startsWith("::ffff:127.");
  }
  return false;
}

export function runtimeApiTarget(): RuntimeTarget | null {
  const runtimeId = process.env["QWENPAW_RUNTIME_ID"];
  const token = process.env[RUNTIME_TOKEN_ENV];
  if (!runtimeId || !token) return null;
  const value = process.env["QWENPAW_RUNTIME_API_URL"];
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (
    url.protocol !== "http:" ||
    !isLoopbackHost(host) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    return null;
  }
  const port = url.port ? Number(url.port) : 80;
  const displayHost = host.includes(":") ? `[${host}]` : host;
  return {
    host: displayHost,
    port,
    token,
    origin: `http://${displayHost}:${port}`,
  };
}

interface LastApiRecord {
  host: string;
  port: number;
  basePath: string | null;
}

async function readLastApiRecord(
  workingDir: string,
): Promise<LastApiRecord | null> {
  const envHost = process.env["QWENPAW_INTERNAL_HOST_API_HOST"];
  const envPort = Number.parseInt(
    process.env["QWENPAW_INTERNAL_HOST_API_PORT"] ?? "",
    10,
  );
  if (envHost && envPort >= 1 && envPort <= 65535) {
    const mount =
      process.env["QWENPAW_INTERNAL_HOST_API_BASE_PATH"] ??
      process.env["QWENPAW_BASE_PATH"];
    return { host: envHost, port: envPort, basePath: normalizeBasePath(mount) };
  }
  const root = await loadRootConfig(configPath(workingDir));
  const lastApi = asRecord(root["last_api"]);
  const host = typeof lastApi["host"] === "string" ? lastApi["host"] : "";
  const port = typeof lastApi["port"] === "number" ? lastApi["port"] : null;
  if (!host || port === null) return null;
  return {
    host,
    port,
    basePath:
      typeof lastApi["base_path"] === "string"
        ? (lastApi["base_path"] as string)
        : null,
  };
}

export async function resolveAgentApiEndpoint(
  workingDir: string,
  baseUrl?: string | null,
): Promise<string> {
  if (baseUrl) {
    const base = baseUrl.replace(/\/+$/, "");
    return base.endsWith("/api") ? base : `${base}/api`;
  }
  const runtime = runtimeApiTarget();
  if (runtime) {
    return `${runtime.origin}${normalizeBasePath(process.env["QWENPAW_BASE_PATH"])}/api`;
  }
  const record = await readLastApiRecord(workingDir);
  if (!record) {
    return `${DEFAULT_AGENT_API_BASE_URL}${normalizeBasePath(process.env["QWENPAW_BASE_PATH"])}/api`;
  }
  const basePath = normalizeBasePath(record.basePath ?? undefined);
  return `http://${record.host}:${record.port}${basePath}/api`;
}

function workingDirFor(ctx: ToolContext): string {
  return ctx.workingDir ?? resolveWorkingDir();
}

function fetchFor(ctx: ToolContext): typeof fetch {
  return ctx.fetchFn ?? fetch;
}

function withTimeoutSignal(
  ctx: ToolContext,
  timeoutSeconds: number,
  extra?: AbortSignal,
): AbortSignal {
  const signals: AbortSignal[] = [];
  if (ctx.signal) signals.push(ctx.signal);
  if (extra) signals.push(extra);
  signals.push(AbortSignal.timeout(timeoutSeconds * 1000));
  return signals.length === 1
    ? (signals[0] as AbortSignal)
    : AbortSignal.any(signals);
}

async function agentRequest(
  ctx: ToolContext,
  endpoint: string,
  path: string,
  init: {
    method?: string;
    body?: unknown;
    params?: Record<string, string | number>;
    toAgent?: string | null;
    timeoutSeconds?: number;
    signal?: AbortSignal;
    raise?: boolean;
  } = {},
): Promise<{ status: number; json: unknown; text: string }> {
  const url = new URL(`${endpoint}${path}`);
  for (const [key, value] of Object.entries(init.params ?? {})) {
    url.searchParams.set(key, String(value));
  }
  const headers: Record<string, string> = {
    accept: "application/json",
  };
  if (init.body !== undefined) headers["content-type"] = "application/json";
  if (init.toAgent) headers["X-Agent-Id"] = init.toAgent;
  const runtime = runtimeApiTarget();
  if (runtime && url.origin === runtime.origin) {
    headers[RUNTIME_TOKEN_HEADER] = runtime.token;
  }
  const res = await fetchFor(ctx)(url, {
    method: init.method ?? "GET",
    headers,
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    signal: withTimeoutSignal(
      ctx,
      init.timeoutSeconds ?? DEFAULT_AGENT_API_TIMEOUT,
      init.signal,
    ),
  });
  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (init.raise !== false && !res.ok) {
    throw new HttpStatusError(
      res.status,
      `HTTP ${res.status} for ${init.method ?? "GET"} ${path}`,
    );
  }
  return { status: res.status, json: parsed, text };
}

export async function listAgentsData(
  ctx: ToolContext,
  baseUrl?: string | null,
): Promise<JsonRecord> {
  const endpoint = await resolveAgentApiEndpoint(workingDirFor(ctx), baseUrl);
  const res = await agentRequest(ctx, endpoint, "/agents");
  return asRecord(res.json);
}

export function extractAgentIds(data: JsonRecord): Set<string> {
  const agents = data["agents"];
  const ids = new Set<string>();
  if (!Array.isArray(agents)) return ids;
  for (const agent of agents) {
    if (typeof agent !== "object" || agent === null) continue;
    const id = (agent as JsonRecord)["id"];
    if (typeof id === "string" && id) ids.add(id);
  }
  return ids;
}

export async function agentExists(
  ctx: ToolContext,
  toAgent: string,
  baseUrl?: string | null,
): Promise<boolean> {
  return extractAgentIds(await listAgentsData(ctx, baseUrl)).has(toAgent);
}

export function generateUniqueSessionId(
  fromAgent: string,
  toAgent: string,
): string {
  const timestamp = Date.now();
  const uuidShort = crypto.randomUUID().slice(0, 8);
  return `${fromAgent}:to:${toAgent}:${timestamp}:${uuidShort}`;
}

export function ensureAgentIdentityPrefix(
  text: string,
  callerAgentId: string,
): string {
  const stripped = text.trim();
  if (/^\[Agent\s+\w+/.test(stripped) || /^\[来自智能体\s+\w+/.test(stripped)) {
    return text;
  }
  return `[Agent ${callerAgentId} requesting] ${text}`;
}

export function buildAgentChatRequest(args: {
  toAgent: string;
  text: string;
  callerAgentId: string;
  sessionId?: string | null;
  rootSessionId?: string | null;
}): { sessionId: string; payload: JsonRecord; prefixed: boolean } {
  const sessionId =
    args.sessionId ?? generateUniqueSessionId(args.callerAgentId, args.toAgent);
  const finalText = ensureAgentIdentityPrefix(args.text, args.callerAgentId);
  const payload: JsonRecord = {
    session_id: sessionId,
    user_id: args.callerAgentId,
    input: [
      {
        role: "user",
        content: [{ type: "text", text: finalText }],
      },
    ],
    request_context: { root_agent_id: args.callerAgentId },
  };
  if (args.rootSessionId) payload["root_session_id"] = args.rootSessionId;
  return { sessionId, payload, prefixed: finalText !== args.text };
}

export function parseAgentSseLine(line: string): JsonRecord | null {
  const stripped = line.trim();
  if (!stripped.startsWith("data: ")) return null;
  try {
    const parsed = JSON.parse(stripped.slice(6)) as unknown;
    return typeof parsed === "object" && parsed !== null
      ? (parsed as JsonRecord)
      : null;
  } catch {
    return null;
  }
}

export function extractAgentTextContent(responseData: JsonRecord): string {
  const output = responseData["output"];
  if (!Array.isArray(output) || output.length === 0) return "";
  const last = output[output.length - 1] as JsonRecord;
  const content = Array.isArray(last["content"]) ? last["content"] : [];
  const parts: string[] = [];
  for (const item of content) {
    if (
      typeof item === "object" &&
      item !== null &&
      (item as JsonRecord)["type"] === "text"
    ) {
      const t = (item as JsonRecord)["text"];
      parts.push(typeof t === "string" ? t : "");
    }
  }
  return parts.join("\n").trim();
}

async function readSseLines(
  res: Response,
  signal: AbortSignal,
): Promise<string[]> {
  if (!res.body) return [];
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const lines: string[] = [];
  for (;;) {
    if (signal.aborted) {
      await reader.cancel().catch(() => undefined);
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error("aborted");
    }
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx = buffer.search(/\r\n|\r|\n/);
    while (idx >= 0) {
      const sepLen = buffer[idx] === "\r" && buffer[idx + 1] === "\n" ? 2 : 1;
      lines.push(buffer.slice(0, idx));
      buffer = buffer.slice(idx + sepLen);
      idx = buffer.search(/\r\n|\r|\n/);
    }
  }
  buffer += decoder.decode();
  if (buffer) lines.push(buffer);
  return lines;
}

export async function collectFinalAgentChatResponse(
  ctx: ToolContext,
  requestPayload: JsonRecord,
  toAgent: string,
  timeoutSeconds: number,
  signal?: AbortSignal,
): Promise<JsonRecord | null> {
  const endpoint = await resolveAgentApiEndpoint(workingDirFor(ctx));
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "text/event-stream",
  };
  if (toAgent) headers["X-Agent-Id"] = toAgent;
  const url = new URL(`${endpoint}/console/chat`);
  const runtime = runtimeApiTarget();
  if (runtime && url.origin === runtime.origin) {
    headers[RUNTIME_TOKEN_HEADER] = runtime.token;
  }
  const combined = withTimeoutSignal(ctx, timeoutSeconds, signal);
  const res = await fetchFor(ctx)(url, {
    method: "POST",
    headers,
    body: JSON.stringify(requestPayload),
    signal: combined,
  });
  if (!res.ok) {
    throw new HttpStatusError(
      res.status,
      `HTTP ${res.status} for POST /console/chat`,
    );
  }
  const lines = await readSseLines(res, combined);
  let responseData: JsonRecord | null = null;
  for (const line of lines) {
    if (!line) continue;
    const parsed = parseAgentSseLine(line);
    if (parsed && parsed["type"] !== "turn_usage") responseData = parsed;
  }
  return responseData;
}

export async function stopAgentChat(
  ctx: ToolContext,
  sessionId: string,
  toAgent: string,
  opts: { cancelReason?: string | null; initiator?: string | null } = {},
): Promise<boolean> {
  const endpoint = await resolveAgentApiEndpoint(workingDirFor(ctx));
  const params: Record<string, string> = { chat_id: sessionId };
  if (opts.cancelReason) params["cancel_reason"] = opts.cancelReason;
  if (opts.initiator) params["initiator"] = opts.initiator;
  const res = await agentRequest(ctx, endpoint, "/console/chat/stop", {
    method: "POST",
    params,
    toAgent,
    timeoutSeconds: AGENT_CHAT_STOP_TIMEOUT,
  });
  const payload = asRecord(res.json);
  return payload["stopped"] === true;
}

export function taskOwnershipFields(ctx: ToolContext): JsonRecord {
  const fields: JsonRecord = {};
  const ac = ctx.agentContext;
  const sessionId = ac?.rootSessionId ?? ac?.sessionId ?? ctx.sessionId;
  if (sessionId) fields["caller_session_id"] = sessionId;
  const agentId = ac?.agentId ?? ctx.agentId;
  if (agentId) fields["caller_agent_id"] = agentId;
  const userId = ac?.userId;
  if (userId) fields["caller_user_id"] = userId;
  const channel = ac?.channel;
  if (channel) fields["caller_channel"] = channel;
  if (ac?.taskId) fields["parent_task_id"] = ac.taskId;
  return fields;
}

export async function submitAgentChatTask(
  ctx: ToolContext,
  requestPayload: JsonRecord,
  toAgent: string,
  timeoutSeconds: number,
  taskTimeout?: number | null,
): Promise<JsonRecord> {
  const endpoint = await resolveAgentApiEndpoint(workingDirFor(ctx));
  const payload: JsonRecord = { ...requestPayload };
  if (taskTimeout !== null && taskTimeout !== undefined) {
    payload["timeout"] = taskTimeout;
  }
  const res = await agentRequest(ctx, endpoint, "/console/chat/task", {
    method: "POST",
    body: payload,
    toAgent,
    timeoutSeconds,
    raise: false,
  });
  if (res.status === 409) {
    const detail = asRecord(res.json)["detail"];
    return {
      error:
        typeof detail === "string" && detail
          ? detail
          : "A task is already running for this chat",
    };
  }
  if (res.status >= 400) {
    throw new HttpStatusError(
      res.status,
      `HTTP ${res.status} for POST /console/chat/task`,
    );
  }
  return asRecord(res.json);
}

export async function getAgentChatTaskStatus(
  ctx: ToolContext,
  taskId: string,
  toAgent?: string | null,
): Promise<JsonRecord> {
  const endpoint = await resolveAgentApiEndpoint(workingDirFor(ctx));
  const res = await agentRequest(
    ctx,
    endpoint,
    `/console/chat/task/${encodeURIComponent(taskId)}`,
    { toAgent: toAgent ?? null, timeoutSeconds: 10 },
  );
  return asRecord(res.json);
}

export async function listAgentChatTasks(
  ctx: ToolContext,
  args: {
    callerSessionId: string;
    state?: string | null;
    parentTaskId?: string | null;
    rootTaskId?: string | null;
    limit?: number;
    cursor?: string | null;
    toAgent?: string | null;
  },
): Promise<JsonRecord> {
  const endpoint = await resolveAgentApiEndpoint(workingDirFor(ctx));
  const params: Record<string, string | number> = {
    caller_session_id: args.callerSessionId,
    limit: args.limit ?? 50,
  };
  if (args.state) params["state"] = args.state;
  if (args.parentTaskId) params["parent_task_id"] = args.parentTaskId;
  if (args.rootTaskId) params["root_task_id"] = args.rootTaskId;
  if (args.cursor) params["cursor"] = args.cursor;
  const res = await agentRequest(ctx, endpoint, "/console/chat/tasks", {
    params,
    toAgent: args.toAgent ?? null,
    timeoutSeconds: 10,
  });
  return asRecord(res.json);
}

export async function waitAgentChatTasks(
  ctx: ToolContext,
  args: {
    callerSessionId: string;
    taskIds: string[];
    mode?: string;
    timeout?: number;
    toAgent?: string | null;
  },
): Promise<JsonRecord> {
  const endpoint = await resolveAgentApiEndpoint(workingDirFor(ctx));
  const res = await agentRequest(ctx, endpoint, "/console/chat/tasks/wait", {
    method: "POST",
    body: {
      caller_session_id: args.callerSessionId,
      task_ids: args.taskIds,
      mode: args.mode ?? "all",
      timeout: args.timeout ?? 30,
    },
    toAgent: args.toAgent ?? null,
    timeoutSeconds: 70,
  });
  return asRecord(res.json);
}

export async function cancelAgentChatTask(
  ctx: ToolContext,
  args: {
    taskId: string;
    callerSessionId: string;
    cascade?: string;
    toAgent?: string | null;
  },
): Promise<JsonRecord> {
  const endpoint = await resolveAgentApiEndpoint(workingDirFor(ctx));
  const res = await agentRequest(
    ctx,
    endpoint,
    `/console/chat/task/${encodeURIComponent(args.taskId)}/cancel`,
    {
      method: "POST",
      params: {
        caller_session_id: args.callerSessionId,
        cascade: args.cascade ?? "request_cancel",
      },
      toAgent: args.toAgent ?? null,
      timeoutSeconds: 10,
    },
  );
  return asRecord(res.json);
}

export async function getAgentChatTaskArtifact(
  ctx: ToolContext,
  taskId: string,
  name: string,
  toAgent?: string | null,
): Promise<string> {
  const endpoint = await resolveAgentApiEndpoint(workingDirFor(ctx));
  const res = await agentRequest(
    ctx,
    endpoint,
    `/console/chat/task/${encodeURIComponent(taskId)}/artifacts/${encodeURIComponent(name)}`,
    { toAgent: toAgent ?? null, timeoutSeconds: 10 },
  );
  return res.text;
}

export function jsonText(data: unknown): string {
  return JSON.stringify(data, null, 2);
}

function canonicalCompact(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalCompact).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const rec = value as JsonRecord;
    const keys = Object.keys(rec).sort();
    return `{${keys
      .map((k) => `${JSON.stringify(k)}:${canonicalCompact(rec[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function formatTaskMetadata(metadata: unknown): string {
  if (
    typeof metadata !== "object" ||
    metadata === null ||
    Array.isArray(metadata) ||
    Object.keys(metadata as JsonRecord).length === 0
  ) {
    return "";
  }
  return canonicalCompact(metadata);
}

export function formatAgentChatText(
  responseData: JsonRecord,
  sessionId?: string | null,
): string {
  const text = extractAgentTextContent(responseData);
  const parts: string[] = [];
  if (sessionId) {
    parts.push(`[SESSION: ${sessionId}]`);
    parts.push("");
  }
  parts.push(text || "(No text content in response)");
  return parts.join("\n");
}

export function formatBackgroundSubmissionText(
  taskResult: JsonRecord,
  sessionId: string,
): string {
  const error = taskResult["error"];
  if (error) return `ERROR: ${String(error)}`;
  const taskId = taskResult["task_id"];
  if (!taskId) return "ERROR: No task_id returned from server";
  const lines = [`[TASK_ID: ${String(taskId)}]`, `[SESSION: ${sessionId}]`];
  const timeout = taskResult["timeout"];
  if (timeout !== null && timeout !== undefined) {
    lines.push(`[TIMEOUT: ${String(timeout)}s]`);
  }
  lines.push(
    "",
    "Task submitted successfully.",
    "The subagent is working autonomously \u2014 do NOT poll immediately.",
    "Wait at least 30 seconds, then check with:",
    `  check_agent_task(task_id='${String(taskId)}')`,
  );
  return lines.join("\n");
}

export function formatBackgroundStatusText(
  taskId: string,
  result: JsonRecord,
): string {
  const status =
    typeof result["status"] === "string" ? result["status"] : "unknown";
  const parts = [`[TASK_ID: ${taskId}]`, `[STATUS: ${status}]`];
  const metadataText = formatTaskMetadata(result["metadata"]);
  if (metadataText) parts.push(`[METADATA: ${metadataText}]`);
  parts.push("");

  if (status === "finished") {
    const taskResult = asRecord(result["result"]);
    const taskStatus = taskResult["status"];
    if (taskStatus === "completed") {
      parts.push("Task completed.");
      parts.push("");
      parts.push(
        formatAgentChatText(
          taskResult,
          typeof taskResult["session_id"] === "string"
            ? taskResult["session_id"]
            : null,
        ),
      );
    } else if (taskStatus === "failed") {
      const errorInfo = asRecord(taskResult["error"]);
      const errorMsg =
        typeof errorInfo["message"] === "string" && errorInfo["message"]
          ? errorInfo["message"]
          : "Unknown error";
      parts.push("Task failed.");
      parts.push("");
      parts.push(`Error: ${errorMsg}`);
    } else {
      parts.push(jsonText(result));
    }
    return parts.join("\n");
  }

  if (status === "running") {
    const startedAt = result["started_at"] ?? "N/A";
    parts.push("Task is still running...");
    parts.push(`Started at: ${String(startedAt)}`);
    parts.push("");
    parts.push(
      "Do NOT poll again immediately. Wait at least 30 seconds before next check.",
    );
  } else if (status === "pending") {
    parts.push("Task is pending in queue...");
  } else if (status === "submitted") {
    parts.push("Task submitted, waiting to start...");
  } else {
    parts.push(jsonText(result));
  }
  return parts.join("\n");
}

export function formatTaskListText(result: JsonRecord): string {
  const tasks = (Array.isArray(result["tasks"]) ? result["tasks"] : []).filter(
    (item): item is JsonRecord =>
      typeof item === "object" && item !== null && !Array.isArray(item),
  );
  const lines = [`[TASK_COUNT: ${tasks.length}]`];
  for (const item of tasks) {
    const parts = [
      `[TASK_ID: ${String(item["task_id"])}]`,
      `[STATE: ${String(item["state"])}]`,
    ];
    if (item["title"]) parts.push(`[TITLE: ${String(item["title"])}]`);
    if (item["parent_task_id"])
      parts.push(`[PARENT: ${String(item["parent_task_id"])}]`);
    if (item["result_summary"])
      parts.push(`[SUMMARY: ${String(item["result_summary"])}]`);
    const metadataText = formatTaskMetadata(item["metadata"]);
    if (metadataText) parts.push(`[METADATA: ${metadataText}]`);
    lines.push(parts.join(" "));
  }
  if (tasks.length === 0) lines.push("No background tasks.");
  if (result["next_cursor"]) {
    lines.push(`[NEXT_CURSOR: ${String(result["next_cursor"])}]`);
  }
  return lines.join("\n");
}

export function formatWaitText(result: JsonRecord): string {
  const lines = [
    `[SATISFIED: ${result["satisfied"] ? "yes" : "no"}]`,
    `[WAIT_TIMED_OUT: ${result["timed_out"] ? "yes" : "no"}]`,
    `[MODE: ${String(result["mode"] ?? "all")}]`,
  ];
  const tasks = Array.isArray(result["tasks"]) ? result["tasks"] : [];
  for (const item of tasks) {
    if (typeof item !== "object" || item === null || Array.isArray(item))
      continue;
    const rec = item as JsonRecord;
    const parts = [
      `[TASK_ID: ${String(rec["task_id"])}]`,
      `[STATE: ${String(rec["state"])}]`,
    ];
    if (rec["result_summary"])
      parts.push(`[SUMMARY: ${String(rec["result_summary"])}]`);
    const metadataText = formatTaskMetadata(rec["metadata"]);
    if (metadataText) parts.push(`[METADATA: ${metadataText}]`);
    lines.push(parts.join(" "));
  }
  return lines.join("\n");
}

export function formatCancelText(result: JsonRecord): string {
  const lines = [
    `[TASK_ID: ${String(result["task_id"])}]`,
    `[STATE: ${String(result["state"])}]`,
    `[CANCELLED: ${result["cancelled"] ? "yes" : "no"}]`,
    `[CASCADE: ${String(result["cascade"] ?? "request_cancel")}]`,
  ];
  const descendants = Array.isArray(result["descendants"])
    ? result["descendants"]
    : [];
  for (const item of descendants) {
    if (typeof item !== "object" || item === null || Array.isArray(item))
      continue;
    const rec = item as JsonRecord;
    lines.push(
      `[DESCENDANT: ${String(rec["task_id"])}] [STATE: ${String(rec["state"])}]`,
    );
  }
  return lines.join("\n");
}

export type CancelReason =
  "user" | "timeout" | "task_timeout" | "agent" | "shutdown";

export function formatCancelMessage(
  toolName: string,
  reason: CancelReason | null,
): string {
  if (reason === "user") {
    return (
      `Tool \`${toolName}\` was cancelled by the user. ` +
      "Do not retry this tool call unless the user explicitly asks."
    );
  }
  if (reason === "timeout") {
    return (
      `Tool \`${toolName}\` was cancelled due to timeout. ` +
      "Do not retry with the same timeout unless the user asks; " +
      "consider a longer timeout or a different approach."
    );
  }
  if (reason === "task_timeout") {
    return (
      `Tool \`${toolName}\` was cancelled because the task timed out. ` +
      "Do not retry this tool call unless a new task is started."
    );
  }
  return (
    `Tool \`${toolName}\` was cancelled (reason=${reason ?? "unknown"}). ` +
    "Do not retry unless appropriate for the new situation."
  );
}

// --- Fork agent API (agent_management._call_fork_api) ---

export async function callForkAgent(
  ctx: ToolContext,
  args: {
    agentId: string;
    parentSessionId: string;
    userId?: string | null;
    channel?: string | null;
  },
): Promise<JsonRecord | null> {
  const endpoint = await resolveAgentApiEndpoint(workingDirFor(ctx));
  try {
    const res = await agentRequest(ctx, endpoint, "/fork/agent", {
      method: "POST",
      body: {
        agent_id: args.agentId,
        parent_session_id: args.parentSessionId,
        user_id: args.userId ?? null,
        channel: args.channel ?? null,
      },
      timeoutSeconds: 30,
    });
    return asRecord(res.json);
  } catch (exc) {
    return { error: exc instanceof Error ? exc.message : String(exc) };
  }
}

export function foregroundWaitSeconds(timeout: number | null): number {
  return timeout ?? DEFAULT_SPAWN_FOREGROUND_TIMEOUT_SECONDS;
}

export function watchdogTimeoutFromSubmitResult(taskResult: unknown): number {
  if (isRecordValue(taskResult)) {
    const raw = taskResult["timeout"];
    if (raw !== null && raw !== undefined) {
      try {
        return parsePositiveTimeoutSeconds(raw, { fieldName: "timeout" });
      } catch {
        // fall through to the stream-task default
      }
    }
  }
  return DEFAULT_STREAM_TASK_TIMEOUT_SECONDS;
}

function isRecordValue(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
