import type { ModelInfo } from "./model-info.ts";
import type { StoredProvider } from "./store.ts";
import { readResponseTextLimited } from "./client/sse.ts";
// Fetch-based port of the provider reachability probes: check_connection,
// check_model_connection, fetch_models and multimodal probing from
// providers/openai_provider.py, anthropic_provider.py and
// multimodal_prober.py. Python uses vendor SDKs; the wire requests here
// are the same HTTP calls those SDKs make.
export type FetchFn = typeof fetch;
export interface ConnectionSettings {
  baseUrl: string;
  apiKey: string;
  chatModel: string;
  customHeaders: Record<string, string>;
  authMode: string;
}
export function isAnthropicModel(chatModel: string): boolean {
  return chatModel === "AnthropicChatModel";
}
export function anthropicBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  return trimmed.endsWith("/v1") ? trimmed.slice(0, -3) : trimmed;
}
const REASONING_EFFORT_ORDER = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

// Derive a thinking declaration from the reasoning metadata gateways
// publish in /models rows (reasoning flag, reasoning_levels,
// supported_reasoning_levels, supported_parameters). Without this,
// discovered models stay "unknown" and the thinking control is locked.
export function thinkingControlFromModelRow(
  row: Record<string, unknown>,
  wire: string,
): Record<string, unknown> | undefined {
  const declared = new Set<string>();
  const collect = (value: unknown): void => {
    if (typeof value === "string") declared.add(value.toLowerCase());
    else if (Array.isArray(value)) value.forEach(collect);
    else if (value !== null && typeof value === "object") {
      const rec = value as Record<string, unknown>;
      collect(rec.effort ?? rec.level ?? rec.name);
    }
  };
  collect(row.supported_reasoning_levels);
  collect(row.reasoning_levels);
  collect(row.reasoning_efforts);
  collect(row.effort_levels);
  const reasoningObj =
    row.reasoning !== null && typeof row.reasoning === "object"
      ? (row.reasoning as Record<string, unknown>)
      : null;
  if (reasoningObj) {
    collect(reasoningObj.levels ?? reasoningObj.efforts);
  }
  const supportsOff = declared.has("none") || declared.has("off");
  const efforts = REASONING_EFFORT_ORDER.filter((level) => declared.has(level));
  if (efforts.length === 0) {
    const params = Array.isArray(row.supported_parameters)
      ? row.supported_parameters.map((p) => String(p).toLowerCase())
      : [];
    const reasoningDeclared =
      row.reasoning === true ||
      params.includes("reasoning") ||
      params.includes("reasoning_effort");
    if (!reasoningDeclared) return undefined;
    efforts.push("low", "medium", "high");
  }
  return {
    kind: "effort",
    efforts: [...efforts],
    supports_off: supportsOff,
    wire,
  };
}
export function settingsFromRecord(
  rec: StoredProvider,
  overrides: Partial<ConnectionSettings> = {},
): ConnectionSettings {
  return {
    baseUrl: overrides.baseUrl ?? String(rec.base_url ?? ""),
    apiKey: overrides.apiKey ?? String(rec.api_key ?? ""),
    chatModel:
      overrides.chatModel ?? String(rec.chat_model ?? "OpenAIChatModel"),
    customHeaders:
      overrides.customHeaders ??
      (typeof rec.custom_headers === "object" && rec.custom_headers !== null
        ? (rec.custom_headers as Record<string, string>)
        : {}),
    authMode: overrides.authMode ?? String(rec.auth_mode ?? "api_key"),
  };
}
export function sanitizeConnectionMessage(message: string): string {
  return message
    .replace(
      /(api[_ -]?key|x-api-key|access[_ -]?token|token)(\s*[=:]\s*)[^,;\s]+/gi,
      "$1$2[redacted]",
    )
    .replace(
      /(authorization\s*[:=]\s*(?:bearer\s+)?)[^,;\s]+/gi,
      "$1[redacted]",
    );
}
function errorDetail(status: number | null, bodyText: string): string {
  const detail = sanitizeConnectionMessage(
    (bodyText || "").trim() || `HTTP ${status ?? "unknown"}`,
  );
  return status !== null ? `status=${status}: ${detail}` : detail;
}
async function withTimeout(
  ms: number,
  fn: (signal: AbortSignal) => Promise<Response>,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fn(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}
function openAIHeaders(settings: ConnectionSettings): Record<string, string> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${settings.apiKey || "none"}`,
    ...settings.customHeaders,
  };
  return headers;
}
function anthropicHeaders(
  settings: ConnectionSettings,
): Record<string, string> {
  const headers: Record<string, string> = {
    "anthropic-version": "2023-06-01",
    "content-type": "application/json",
    ...settings.customHeaders,
  };
  if (settings.authMode === "auth_token")
    headers.authorization = `Bearer ${settings.apiKey}`;
  else headers["x-api-key"] = settings.apiKey;
  return headers;
}
function trimmedBase(settings: ConnectionSettings): string {
  return settings.baseUrl.replace(/\/+$/, "");
}
export async function checkConnection(
  settings: ConnectionSettings,
  fetchFn: FetchFn = fetch,
  timeoutMs = 5000,
): Promise<[boolean, string]> {
  const base = trimmedBase(settings);
  try {
    if (isAnthropicModel(settings.chatModel)) {
      const root = anthropicBaseUrl(base);
      const res = await withTimeout(timeoutMs, (signal) =>
        fetchFn(root + "/v1/models", {
          method: "GET",
          headers: anthropicHeaders(settings),
          signal,
        }),
      );
      if (res.ok) return [true, ""];
      if (res.status === 404 || res.status === 405) {
        return checkAnthropicViaMessages(settings, fetchFn, timeoutMs);
      }
      const text = await readResponseTextLimited(res).catch(() => "");
      return [false, `Anthropic API error: ${errorDetail(res.status, text)}`];
    }
    const res = await withTimeout(timeoutMs, (signal) =>
      fetchFn(base + "/models", {
        method: "GET",
        headers: openAIHeaders(settings),
        signal,
      }),
    );
    if (res.ok) return [true, ""];
    const text = await readResponseTextLimited(res).catch(() => "");
    return [
      false,
      `API error when connecting to \`${base}\` (status=${res.status}): ${sanitizeConnectionMessage(text)}`,
    ];
  } catch (exc) {
    const name = exc instanceof Error ? exc.name : "Error";
    if (isAnthropicModel(settings.chatModel)) {
      if (name === "AbortError")
        return [false, `Unknown exception when connecting to \`${base}\``];
      return [
        false,
        `Anthropic API error: ${sanitizeConnectionMessage(String(exc))}`,
      ];
    }
    return [
      false,
      `Unknown exception when connecting to \`${base}\`: ${sanitizeConnectionMessage(String(exc))}`,
    ];
  }
}
async function checkAnthropicViaMessages(
  settings: ConnectionSettings,
  fetchFn: FetchFn,
  timeoutMs: number,
): Promise<[boolean, string]> {
  const root = anthropicBaseUrl(trimmedBase(settings));
  try {
    const res = await withTimeout(timeoutMs, (signal) =>
      fetchFn(root + "/v1/messages", {
        method: "POST",
        headers: anthropicHeaders(settings),
        signal,
        body: JSON.stringify({
          model: "claude-opus-4-5",
          max_tokens: 1,
          messages: [{ role: "user", content: "ping" }],
        }),
      }),
    );
    if (res.ok) return [true, ""];
    if (res.status === 400 || res.status === 404 || res.status === 422)
      return [true, ""];
    const text = await readResponseTextLimited(res).catch(() => "");
    return [false, `Anthropic API error: ${errorDetail(res.status, text)}`];
  } catch (exc) {
    return [
      false,
      `Unknown exception when connecting to \`${trimmedBase(settings)}\``,
    ];
    void exc;
  }
}
export function releaseDate(value: unknown): string | null {
  try {
    let date: Date;
    if (typeof value === "number" && value > 0) date = new Date(value * 1000);
    else if (typeof value === "string" && value.trim())
      date = new Date(value.replace("Z", "+00:00"));
    else return null;
    if (Number.isNaN(date.getTime())) return null;
    return date.toISOString().replace(/Z$/, "+00:00");
  } catch {
    return null;
  }
}
function parsePricing(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const pricing = row.pricing;
  const freeFlag = row.isFree ?? row.is_free;
  if (pricing !== undefined || freeFlag !== undefined) {
    out.pricing =
      typeof pricing === "object" && pricing !== null ? pricing : null;
    let billing = "unknown";
    if (freeFlag === true) billing = "free";
    else if (
      typeof pricing === "object" &&
      pricing !== null &&
      !Array.isArray(pricing)
    ) {
      const numeric = Object.values(pricing as Record<string, unknown>).flatMap(
        (v) => {
          if (typeof v === "number" && Number.isFinite(v)) return [v];
          if (typeof v === "string" && v.trim() !== "") {
            const parsed = Number(v);
            return Number.isFinite(parsed) ? [parsed] : [];
          }
          return [];
        },
      );
      billing =
        numeric.length > 0 && numeric.every((v) => v === 0) ? "free" : "paid";
    }
    out.billing = billing;
    out.is_free = billing === "free";
    out.billing_source = "api";
  }
  return out;
}
function capabilitiesFromModelRow(
  row: Record<string, unknown>,
): Partial<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  const supported = Array.isArray(row.supported_parameters)
    ? row.supported_parameters.filter((v): v is string => typeof v === "string")
    : [];
  const caps =
    typeof row.capabilities === "object" && row.capabilities !== null
      ? (row.capabilities as Record<string, unknown>)
      : null;
  const toolFlag =
    row.tool_call ??
    row.supports_tool_calling ??
    caps?.function_calling ??
    caps?.tool_calling ??
    caps?.tools;
  if (typeof toolFlag === "boolean") out.supports_tool_calling = toolFlag;
  else if (supported.includes("tools")) out.supports_tool_calling = true;
  const modalities = row.modalities;
  const modalityInputs =
    typeof modalities === "object" && modalities !== null
      ? (modalities as Record<string, unknown>).input
      : undefined;
  if (Array.isArray(modalityInputs)) {
    const inputs = modalityInputs.filter(
      (v): v is string => typeof v === "string",
    );
    if (inputs.length > 0) {
      out.supports_image = inputs.includes("image");
      out.supports_video = inputs.includes("video");
      out.supports_audio = inputs.includes("audio");
      out.supports_multimodal = inputs.some((v) => v !== "text");
    }
  }
  if (typeof row.supports_image === "boolean")
    out.supports_image = row.supports_image;
  else if (row.vision === true || caps?.vision === true)
    out.supports_image = true;
  if (typeof row.supports_video === "boolean")
    out.supports_video = row.supports_video;
  if (typeof row.supports_audio === "boolean")
    out.supports_audio = row.supports_audio;
  if (typeof row.supports_multimodal === "boolean")
    out.supports_multimodal = row.supports_multimodal;
  return out;
}
export async function fetchRemoteModels(
  settings: ConnectionSettings,
  fetchFn: FetchFn = fetch,
  timeoutMs = 5000,
): Promise<ModelInfo[]> {
  const base = trimmedBase(settings);
  if (isAnthropicModel(settings.chatModel)) {
    const root = anthropicBaseUrl(base);
    const res = await withTimeout(timeoutMs, (signal) =>
      fetchFn(root + "/v1/models", {
        method: "GET",
        headers: anthropicHeaders(settings),
        signal,
      }),
    );
    if (!res.ok)
      throw new Error(
        `status=${res.status}: ${sanitizeConnectionMessage(await readResponseTextLimited(res).catch(() => ""))}`,
      );
    const payload = (await res.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;
    const rows = Array.isArray(payload.data) ? payload.data : [];
    const models: ModelInfo[] = [];
    const seen = new Set<string>();
    for (const rowRaw of rows) {
      const row = rowRaw as Record<string, unknown>;
      const id = String(row.id ?? "").trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const model: ModelInfo = {
        id,
        name: String(row.display_name ?? id).trim() || id,
        ...parsePricing(row),
        ...capabilitiesFromModelRow(row),
        released_at: releaseDate(row.created_at),
      };
      const thinking = thinkingControlFromModelRow(row, "anthropic_adaptive");
      if (thinking) model.thinking_control = thinking;
      const ctx = row.max_input_tokens;
      if (typeof ctx === "number" && ctx >= 1000)
        model.max_input_length_auto_detected = ctx;
      models.push(model);
    }
    return models;
  }
  const res = await withTimeout(timeoutMs, (signal) =>
    fetchFn(base + "/models", {
      method: "GET",
      headers: openAIHeaders(settings),
      signal,
    }),
  );
  if (!res.ok)
    throw new Error(
      `status=${res.status}: ${sanitizeConnectionMessage(await readResponseTextLimited(res).catch(() => ""))}`,
    );
  const payload = (await res.json().catch(() => ({}))) as Record<
    string,
    unknown
  >;
  const rows = Array.isArray(payload.data) ? payload.data : [];
  const models: ModelInfo[] = [];
  const seen = new Set<string>();
  for (const rowRaw of rows) {
    const row = rowRaw as Record<string, unknown>;
    const id = String(row.id ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const model: ModelInfo = {
      id,
      name: String(row.name ?? id).trim() || id,
      ...parsePricing(row),
      ...capabilitiesFromModelRow(row),
      released_at: releaseDate(row.created),
    };
    for (const field of [
      "context_length",
      "max_model_len",
      "max_context_length",
      "context_window",
    ]) {
      const value = row[field];
      if (typeof value === "number" && value >= 1000) {
        model.max_input_length_auto_detected = Math.trunc(value);
        break;
      }
    }
    const output = row.max_output_tokens;
    if (typeof output === "number" && output > 0) {
      model.max_output_length = Math.trunc(output);
      model.max_output_length_source = "api";
    }
    const thinking = thinkingControlFromModelRow(
      row,
      settings.chatModel === "OpenAIResponseModel" ? "native" : "compat_effort",
    );
    if (thinking) model.thinking_control = thinking;
    models.push(model);
  }
  return models;
}
function usesMaxCompletionTokens(modelId: string): boolean {
  const name = modelId.trim().toLowerCase().split("/").pop() ?? "";
  const match = /^gpt-([0-9]+)/.exec(name);
  if (match && Number(match[1]) >= 5) return true;
  return name.length > 1 && name[0] === "o" && /[0-9]/.test(name[1] ?? "");
}
const NON_CHAT_SUBSTRINGS = [
  "paraformer",
  "sensevoice",
  "gummy",
  "cosyvoice",
  "sambert",
  "whisper",
  "wanx",
  "embedding",
  "rerank",
  "qwen-image",
  "z-image",
  "gpt-image",
  "dall-e",
  "video-synthesis",
  "image-synthesis",
  "seedance",
  "seedream",
  "seededit",
];
const NON_CHAT_TOKENS = new Set([
  "asr",
  "tts",
  "t2v",
  "i2v",
  "s2v",
  "kf2v",
  "r2v",
  "t2i",
  "i2i",
  "sora",
]);
export function isNonChatModel(modelId: string): boolean {
  const name = modelId.trim().toLowerCase().split("/").pop() ?? "";
  if (NON_CHAT_SUBSTRINGS.some((s) => name.includes(s))) return true;
  const tokens = new Set(name.split(/[^a-z0-9]+/).filter(Boolean));
  return [...tokens].some((t) => NON_CHAT_TOKENS.has(t));
}
export interface ModelCheckRaw {
  success: boolean;
  message: string;
  httpStatus?: number | null;
  errorKind?: string | null;
  verification?: "live" | "provider_only" | "catalog" | "unverified";
}
async function consumeFirstEvent(res: Response): Promise<void> {
  if (!res.body) return;
  const reader = res.body.getReader();
  try {
    await reader.read();
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
export async function checkModelConnection(
  settings: ConnectionSettings,
  rec: StoredProvider,
  modelIdIn: string,
  fetchFn: FetchFn = fetch,
  timeoutMs = 5000,
): Promise<ModelCheckRaw> {
  const modelId = modelIdIn.trim();
  if (!modelId) return { success: false, message: "Empty model ID" };
  const all = [
    ...(Array.isArray(rec.models)
      ? (rec.models as Array<Record<string, unknown>>)
      : []),
    ...(Array.isArray(rec.extra_models)
      ? (rec.extra_models as Array<Record<string, unknown>>)
      : []),
    ...(Array.isArray(rec.discovered_models)
      ? (rec.discovered_models as Array<Record<string, unknown>>)
      : []),
  ];
  const model = all.find((m) => m.id === modelId);
  if (model && model.model_type === "decision") {
    const [ok, msg] = await checkConnection(settings, fetchFn, timeoutMs);
    return {
      success: ok,
      message: msg || "Only provider connectivity was checked",
      verification: "provider_only",
    };
  }
  if (!isAnthropicModel(settings.chatModel) && isNonChatModel(modelId)) {
    const [ok, msg] = await checkConnection(settings, fetchFn, timeoutMs);
    if (!ok)
      return { success: false, message: msg, verification: "provider_only" };
    return {
      success: true,
      message:
        `Model '${modelId}' is not a chat model; verified ` +
        "provider connectivity instead of a chat probe",
      verification: "provider_only",
    };
  }
  const base = trimmedBase(settings);
  try {
    if (isAnthropicModel(settings.chatModel)) {
      const root = anthropicBaseUrl(base);
      const res = await withTimeout(timeoutMs, (signal) =>
        fetchFn(root + "/v1/messages", {
          method: "POST",
          headers: anthropicHeaders(settings),
          signal,
          body: JSON.stringify({
            model: modelId,
            max_tokens: 1,
            messages: [{ role: "user", content: "ping" }],
            stream: true,
          }),
        }),
      );
      await consumeFirstEvent(res);
      if (res.ok) return { success: true, message: "" };
      const text = await readResponseTextLimited(res).catch(() => "");
      return {
        success: false,
        message: `Model '${modelId}' is not reachable or usable: ${errorDetail(res.status, text)}`,
        httpStatus: res.status,
        errorKind:
          res.status === 401 || res.status === 403
            ? "permission_denied"
            : res.status === 404
              ? "model_not_found"
              : null,
      };
    }
    const tokenKey = usesMaxCompletionTokens(modelId)
      ? "max_completion_tokens"
      : "max_tokens";
    const res = await withTimeout(timeoutMs, (signal) =>
      fetchFn(base + "/chat/completions", {
        method: "POST",
        headers: {
          ...openAIHeaders(settings),
          "content-type": "application/json",
        },
        signal,
        body: JSON.stringify({
          model: modelId,
          messages: [
            { role: "user", content: [{ type: "text", text: "ping" }] },
          ],
          stream: true,
          [tokenKey]: 20,
        }),
      }),
    );
    await consumeFirstEvent(res);
    if (res.ok) return { success: true, message: "" };
    const text = await readResponseTextLimited(res).catch(() => "");
    const detail = errorDetail(res.status, text);
    const dedicated = [
      "does not support asynchronous calls",
      "does not support synchronous calls",
    ].some((m) => detail.toLowerCase().includes(m));
    if (dedicated) {
      return {
        success: true,
        message:
          `Model '${modelId}' requires a dedicated non-chat API; ` +
          "endpoint and credentials verified",
      };
    }
    return {
      success: false,
      message: `API error when connecting to model '${modelId}' (status=${res.status}): ${detail}`,
      httpStatus: res.status,
    };
  } catch (exc) {
    return {
      success: false,
      message: `Unknown exception when connecting to model '${modelId}': ${sanitizeConnectionMessage(String(exc))}`,
    };
  }
}
export interface ModelCheckResult {
  success: boolean;
  status: string;
  message: string;
  http_status: number | null;
  retryable: boolean;
  checked_at: string;
  verification: string;
}
function extractHttpStatus(message: string): number | null {
  const patterns = [
    /\bstatus\s*[=:]\s*(\d{3})\b/i,
    /\bstatus[_ ]code\s*[=:]\s*(\d{3})\b/i,
    /\berror\s+code\s*:\s*(\d{3})\b/i,
    /\bhttp\s+(\d{3})\b/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(message);
    if (match) return Number(match[1]);
  }
  return null;
}
export function classifyModelCheck(
  success: boolean,
  messageIn: string,
  httpStatusIn: number | null = null,
  errorKind: string | null = null,
  verification: string = "unverified",
): ModelCheckResult {
  const checkedAt = new Date().toISOString().replace(/Z$/, "+00:00");
  const message = sanitizeConnectionMessage((messageIn || "").trim());
  const httpStatus = httpStatusIn ?? extractHttpStatus(message);
  const normalized = message.toLowerCase();
  if (success) {
    return {
      success: true,
      status: "available",
      message,
      http_status: httpStatus,
      retryable: false,
      checked_at: checkedAt,
      verification,
    };
  }
  const permissionMarkers = [
    "unauthorized",
    "forbidden",
    "permission denied",
    "permission_denied",
    "access denied",
    "invalid api key",
    "incorrect api key",
    "authentication",
    "not activated",
    "not enabled",
    "无权限",
    "未开通",
  ];
  const notFoundMarkers = [
    "model not found",
    "model_not_found",
    "unknown model",
    "does not exist",
    "no such model",
    "模型不存在",
    "模型已下线",
  ];
  const incompatibleMarkers = [
    "unsupported model",
    "does not support chat",
    "not support chat",
    "chat completions is not supported",
    "chat completion is not supported",
    "incompatible api",
    "incompatible endpoint",
    "unsupported endpoint",
    "不支持对话",
    "不支持chat",
  ];
  let status: string;
  let retryable: boolean;
  if (
    errorKind === "permission_denied" ||
    errorKind === "model_not_found" ||
    errorKind === "incompatible_api"
  ) {
    status = errorKind;
    retryable = false;
  } else if (
    httpStatus === 401 ||
    httpStatus === 403 ||
    permissionMarkers.some((m) => normalized.includes(m))
  ) {
    status = "permission_denied";
    retryable = false;
  } else if (notFoundMarkers.some((m) => normalized.includes(m))) {
    status = "model_not_found";
    retryable = false;
  } else if (incompatibleMarkers.some((m) => normalized.includes(m))) {
    status = "incompatible_api";
    retryable = false;
  } else if (httpStatus === 404) {
    status = "model_not_found";
    retryable = false;
  } else if (httpStatus === 429 || normalized.includes("rate limit")) {
    status = "rate_limited";
    retryable = true;
  } else {
    status = "transient_error";
    retryable = true;
  }
  return {
    success: false,
    status,
    message,
    http_status: httpStatus,
    retryable,
    checked_at: checkedAt,
    verification,
  };
}
export const PROBE_IMAGE_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAJ0lEQVR42u3NsQkAAAjAsP7/tF7hIASyp6lTCQQCgUAgEAgEgi/BAjLD/C5w/SM9AAAAAElFTkSuQmCC";
export const PROBE_VIDEO_URL =
  "https://help-static-aliyun-doc.aliyuncs.com/file-manage-files/zh-CN/20241115/cqqkru/1.mp4";
const PROBE_VIDEO_B64 =
  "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";
export const IMAGE_PROBE_PROMPT =
  "What is the single dominant color of this image? " +
  "Reply with ONLY the color name, nothing else.";
const VIDEO_PROBE_PROMPT =
  "What is the single dominant color shown in this video? " +
  "Reply with ONLY the color name, nothing else.";
const RED_KW = ["red", "scarlet", "crimson", "vermilion", "maroon", "红"];
const BLUE_KW = ["blue", "navy", "azure", "cobalt", "cyan", "indigo", "蓝"];
function isMediaKeywordError(text: string): boolean {
  const lower = text.toLowerCase();
  const media = [
    "image",
    "video",
    "vision",
    "multimodal",
    "image_url",
    "video_url",
  ];
  const markers = [
    "not support",
    "unsupported",
    "not allowed",
    "only support",
    "cannot process",
  ];
  return (
    media.some((k) => lower.includes(k)) &&
    markers.some((m) => lower.includes(m))
  );
}
export interface ProbeOutcome {
  supports_image: boolean | null;
  supports_video: boolean | null;
  supports_multimodal: boolean | null;
  image_message: string;
  video_message: string;
}
function finalizeProbe(
  image: [boolean | null, string],
  video: [boolean | null, string],
): ProbeOutcome {
  const inconclusive = (msg: string) =>
    [
      "inconclusive",
      "probe failed",
      "skipped:",
      "did not recognise",
      "401",
      "403",
      "429",
      "timeout",
      "timed out",
      "connection",
    ].some((w) => msg.toLowerCase().includes(w));
  const [supportsImage0, imageMessage] = image;
  const [supportsVideo0, videoMessage] = video;
  let supportsImage = supportsImage0;
  let supportsVideo = supportsVideo0;
  if (supportsImage !== null && inconclusive(imageMessage))
    supportsImage = null;
  if (supportsVideo !== null && inconclusive(videoMessage))
    supportsVideo = null;
  const values = [supportsImage, supportsVideo];
  const multimodal = values.includes(true)
    ? true
    : values.every((v) => v === false)
      ? false
      : null;
  return {
    supports_image: supportsImage,
    supports_video: supportsVideo,
    supports_multimodal: multimodal,
    image_message: imageMessage,
    video_message: videoMessage,
  };
}
async function chatText(
  settings: ConnectionSettings,
  modelId: string,
  content: unknown[],
  fetchFn: FetchFn,
  timeoutMs: number,
): Promise<{ text: string; reasoning: string }> {
  const base = trimmedBase(settings);
  if (isAnthropicModel(settings.chatModel)) {
    const root = anthropicBaseUrl(base);
    const res = await withTimeout(timeoutMs, (signal) =>
      fetchFn(root + "/v1/messages", {
        method: "POST",
        headers: anthropicHeaders(settings),
        signal,
        body: JSON.stringify({
          model: modelId,
          max_tokens: 200,
          messages: [{ role: "user", content }],
        }),
      }),
    );
    const bodyText = await readResponseTextLimited(res).catch(() => "");
    if (!res.ok) {
      const err = new Error(`status=${res.status}: ${bodyText}`) as Error & {
        status?: number;
      };
      err.status = res.status;
      throw err;
    }
    const payload = JSON.parse(bodyText) as Record<string, unknown>;
    const blocks = Array.isArray(payload.content) ? payload.content : [];
    let text = "";
    let reasoning = "";
    for (const blockRaw of blocks) {
      const block = blockRaw as Record<string, unknown>;
      if (block.type === "text") text += String(block.text ?? "");
      if (block.type === "thinking") reasoning += String(block.thinking ?? "");
    }
    return { text, reasoning };
  }
  const tokenKey = usesMaxCompletionTokens(modelId)
    ? "max_completion_tokens"
    : "max_tokens";
  const res = await withTimeout(timeoutMs, (signal) =>
    fetchFn(base + "/chat/completions", {
      method: "POST",
      headers: {
        ...openAIHeaders(settings),
        "content-type": "application/json",
      },
      signal,
      body: JSON.stringify({
        model: modelId,
        messages: [{ role: "user", content }],
        [tokenKey]: 200,
      }),
    }),
  );
  const bodyText = await readResponseTextLimited(res).catch(() => "");
  if (!res.ok) {
    const err = new Error(`status=${res.status}: ${bodyText}`) as Error & {
      status?: number;
    };
    err.status = res.status;
    throw err;
  }
  const payload = JSON.parse(bodyText) as Record<string, unknown>;
  const choices = Array.isArray(payload.choices) ? payload.choices : [];
  const first = (choices[0] ?? {}) as Record<string, unknown>;
  const message = (first.message ?? {}) as Record<string, unknown>;
  return {
    text: typeof message.content === "string" ? message.content : "",
    reasoning:
      typeof message.reasoning_content === "string"
        ? message.reasoning_content
        : "",
  };
}
function imageContent(settings: ConnectionSettings): unknown[] {
  if (isAnthropicModel(settings.chatModel)) {
    return [
      {
        type: "image",
        source: {
          type: "base64",
          media_type: "image/png",
          data: PROBE_IMAGE_B64,
        },
      },
      { type: "text", text: IMAGE_PROBE_PROMPT },
    ];
  }
  return [
    {
      type: "image_url",
      image_url: { url: "data:image/png;base64," + PROBE_IMAGE_B64 },
    },
    { type: "text", text: IMAGE_PROBE_PROMPT },
  ];
}
function videoContent(settings: ConnectionSettings, url: string): unknown[] {
  if (isAnthropicModel(settings.chatModel)) {
    if (url.startsWith("data:")) {
      return [
        {
          type: "video",
          source: {
            type: "base64",
            media_type: "video/mp4",
            data: url.slice("data:video/mp4;base64,".length),
          },
        },
        { type: "text", text: VIDEO_PROBE_PROMPT },
      ];
    }
    return [
      { type: "video", source: { type: "url", url } },
      { type: "text", text: VIDEO_PROBE_PROMPT },
    ];
  }
  return [
    { type: "video_url", video_url: { url } },
    { type: "text", text: VIDEO_PROBE_PROMPT },
  ];
}
async function probeImage(
  settings: ConnectionSettings,
  modelId: string,
  fetchFn: FetchFn,
): Promise<[boolean | null, string]> {
  try {
    const { text, reasoning } = await chatText(
      settings,
      modelId,
      imageContent(settings),
      fetchFn,
      // Image-capable gateways can take well over 15s on first
      // image requests; an abort here only yields "inconclusive".
      60000,
    );
    const answer = text.toLowerCase().trim();
    if (RED_KW.some((k) => answer.includes(k)))
      return [true, `Image supported (answer='${answer}')`];
    const reason = reasoning.toLowerCase().trim();
    if (reason && RED_KW.some((k) => reason.includes(k)))
      return [true, `Image supported (reasoning, answer='${answer}')`];
    return [false, `Model did not recognise image (answer='${answer}')`];
  } catch (exc) {
    const status = (exc as { status?: number }).status;
    const message = sanitizeConnectionMessage(String(exc));
    if ((status === 400 || status === 422) && isMediaKeywordError(message)) {
      return [false, `Image not supported: ${message}`];
    }
    if (status !== undefined) return [null, `Probe inconclusive: ${message}`];
    return [null, `Probe failed: ${message}`];
  }
}
async function probeVideoUrl(
  settings: ConnectionSettings,
  modelId: string,
  url: string,
  fetchFn: FetchFn,
  timeoutMs: number,
): Promise<[boolean | null, string] | null> {
  const isHttp = !url.startsWith("data:");
  try {
    const { text, reasoning } = await chatText(
      settings,
      modelId,
      videoContent(settings, url),
      fetchFn,
      timeoutMs,
    );
    const answer = text.toLowerCase().trim();
    if (BLUE_KW.some((k) => answer.includes(k)))
      return [true, `Video supported ('${answer}')`];
    const reason = reasoning.toLowerCase().trim();
    if (reason && BLUE_KW.some((k) => reason.includes(k)))
      return [true, `Video supported (reasoning, '${answer}')`];
    if (isHttp && answer) return [true, `Video supported (http, '${answer}')`];
    return [false, `Model did not recognise video (answer='${answer}')`];
  } catch (exc) {
    const status = (exc as { status?: number }).status;
    const message = sanitizeConnectionMessage(String(exc));
    if ((status === 400 || status === 422) && isMediaKeywordError(message)) {
      return null;
    }
    if (status !== undefined) return [null, `Probe inconclusive: ${message}`];
    return [null, `Probe failed: ${message}`];
  }
}
export async function probeMultimodal(
  settings: ConnectionSettings,
  modelId: string,
  fetchFn: FetchFn = fetch,
  imageOnly = false,
): Promise<ProbeOutcome> {
  const image = await probeImage(settings, modelId, fetchFn);
  if (image[0] !== true) {
    return finalizeProbe(image, [null, "Skipped: image probe failed"]);
  }
  if (imageOnly) {
    return finalizeProbe(image, [false, "Skipped: image_only=True"]);
  }
  const dataUrl = "data:video/mp4;base64," + PROBE_VIDEO_B64;
  let video = await probeVideoUrl(settings, modelId, dataUrl, fetchFn, 30000);
  if (video === null) {
    video = await probeVideoUrl(
      settings,
      modelId,
      PROBE_VIDEO_URL,
      fetchFn,
      90000,
    );
  }
  if (video === null) {
    return finalizeProbe(image, [
      false,
      "Video not supported: format rejected",
    ]);
  }
  return finalizeProbe(image, video);
}

export interface CapabilityProbeOutcome {
  supports_tool_calling: boolean | null;
  supports_native_search: boolean | null;
  native_search_adapter: string | null;
  tool_message: string;
  search_message: string;
  checked_at: string;
}

const PROBE_TOOL = {
  name: "probe_ping",
  description: "Return pong. Used only to check tool calling support.",
  parameters: {
    type: "object",
    properties: { value: { type: "string" } },
    required: ["value"],
  },
};

function classifyProbeError(
  status: number,
  bodyText: string,
  unsupportedMarkers: string[],
): [boolean | null, string] {
  const message = sanitizeConnectionMessage(bodyText);
  const lower = message.toLowerCase();
  if (status === 401 || status === 403)
    return [null, `Probe inconclusive: permission denied (status=${status})`];
  if (status === 429) return [null, "Probe inconclusive: rate limited"];
  if (unsupportedMarkers.some((m) => lower.includes(m)))
    return [false, `Not supported: ${message}`];
  if (status === 400 || status === 422)
    return [null, `Probe inconclusive: ${message}`];
  return [null, `Probe failed (status=${status}): ${message}`];
}

async function probeToolCalling(
  settings: ConnectionSettings,
  modelId: string,
  fetchFn: FetchFn,
): Promise<[boolean | null, string]> {
  const base = trimmedBase(settings);
  try {
    if (isAnthropicModel(settings.chatModel)) {
      const root = anthropicBaseUrl(base);
      const res = await withTimeout(20000, (signal) =>
        fetchFn(root + "/v1/messages", {
          method: "POST",
          headers: anthropicHeaders(settings),
          signal,
          body: JSON.stringify({
            model: modelId,
            max_tokens: 1024,
            tools: [
              {
                name: PROBE_TOOL.name,
                description: PROBE_TOOL.description,
                input_schema: PROBE_TOOL.parameters,
              },
            ],
            // No forced tool_choice: some gateways reject anything but
            // "auto". The instruction alone passes on compliant models.
            messages: [
              {
                role: "user",
                content: 'Call probe_ping with value "ping".',
              },
            ],
          }),
        }),
      );
      const bodyText = await readResponseTextLimited(res).catch(() => "");
      if (!res.ok)
        return classifyProbeError(res.status, bodyText, [
          "tool",
          "function",
          "unsupported",
          "not support",
        ]);
      const json = JSON.parse(bodyText) as {
        content?: Array<{ type?: string; name?: string }>;
        stop_reason?: string;
      };
      if (json.stop_reason === "max_tokens")
        return [null, "Probe inconclusive: output truncated at max_tokens"];
      const called = (json.content ?? []).some(
        (b) => b.type === "tool_use" && b.name === PROBE_TOOL.name,
      );
      return called
        ? [true, "Tool calling supported"]
        : [false, "Model replied without the requested tool call"];
    }
    if (settings.chatModel === "OpenAIResponseModel") {
      const res = await withTimeout(20000, (signal) =>
        fetchFn(base + "/responses", {
          method: "POST",
          headers: {
            ...openAIHeaders(settings),
            "content-type": "application/json",
          },
          signal,
          body: JSON.stringify({
            model: modelId,
            input: 'Call probe_ping with value "ping".',
            tools: [
              {
                type: "function",
                name: PROBE_TOOL.name,
                description: PROBE_TOOL.description,
                parameters: PROBE_TOOL.parameters,
              },
            ],
            // No forced tool_choice: some gateways reject anything but
            // "auto" (verified live). The instruction alone passes on
            // compliant models.
            max_output_tokens: 1024,
          }),
        }),
      );
      const bodyText = await readResponseTextLimited(res).catch(() => "");
      if (!res.ok)
        return classifyProbeError(res.status, bodyText, [
          "tool",
          "function",
          "unsupported",
          "not support",
        ]);
      const json = JSON.parse(bodyText) as {
        status?: string;
        incomplete_details?: { reason?: string } | null;
        output?: Array<{ type?: string; name?: string }>;
      };
      if (
        json.status === "incomplete" ||
        json.incomplete_details?.reason === "max_output_tokens"
      )
        return [null, "Probe inconclusive: output truncated at max_tokens"];
      const called = (json.output ?? []).some(
        (item) =>
          item.type === "function_call" && item.name === PROBE_TOOL.name,
      );
      return called
        ? [true, "Tool calling supported"]
        : [false, "Model replied without the requested tool call"];
    }
    const tokenKey = usesMaxCompletionTokens(modelId)
      ? "max_completion_tokens"
      : "max_tokens";
    const res = await withTimeout(20000, (signal) =>
      fetchFn(base + "/chat/completions", {
        method: "POST",
        headers: {
          ...openAIHeaders(settings),
          "content-type": "application/json",
        },
        signal,
        body: JSON.stringify({
          model: modelId,
          messages: [
            {
              role: "user",
              content: 'Call probe_ping with value "ping".',
            },
          ],
          tools: [
            {
              type: "function",
              function: {
                name: PROBE_TOOL.name,
                description: PROBE_TOOL.description,
                parameters: PROBE_TOOL.parameters,
              },
            },
          ],
          // No forced tool_choice: some gateways reject anything but
          // "auto" (verified live). The instruction alone passes on
          // compliant models.
          [tokenKey]: 1024,
        }),
      }),
    );
    const bodyText = await readResponseTextLimited(res).catch(() => "");
    if (!res.ok)
      return classifyProbeError(res.status, bodyText, [
        "tool",
        "function",
        "unsupported",
        "not support",
      ]);
    const json = JSON.parse(bodyText) as {
      choices?: Array<{
        finish_reason?: string;
        message?: { tool_calls?: Array<{ function?: { name?: string } }> };
      }>;
    };
    if (json.choices?.[0]?.finish_reason === "length")
      return [null, "Probe inconclusive: output truncated at max_tokens"];
    const called = (json.choices?.[0]?.message?.tool_calls ?? []).some(
      (c) => c.function?.name === PROBE_TOOL.name,
    );
    return called
      ? [true, "Tool calling supported"]
      : [false, "Model replied without the requested tool call"];
  } catch (exc) {
    return [null, `Probe failed: ${sanitizeConnectionMessage(String(exc))}`];
  }
}

async function probeNativeSearch(
  settings: ConnectionSettings,
  modelId: string,
  fetchFn: FetchFn,
  adapter: string,
): Promise<[boolean | null, string]> {
  const base = trimmedBase(settings);
  const prompt = "Search the web for the current UTC time and reply ok.";
  try {
    let res: Response;
    if (adapter === "responses") {
      res = await withTimeout(30000, (signal) =>
        fetchFn(base + "/responses", {
          method: "POST",
          headers: {
            ...openAIHeaders(settings),
            "content-type": "application/json",
          },
          signal,
          body: JSON.stringify({
            model: modelId,
            input: prompt,
            tools: [{ type: "web_search" }],
            max_output_tokens: 256,
          }),
        }),
      );
    } else if (adapter === "anthropic") {
      const root = anthropicBaseUrl(base);
      res = await withTimeout(30000, (signal) =>
        fetchFn(root + "/v1/messages", {
          method: "POST",
          headers: anthropicHeaders(settings),
          signal,
          body: JSON.stringify({
            model: modelId,
            max_tokens: 256,
            tools: [
              {
                type: "web_search_20250305",
                name: "web_search",
                max_uses: 1,
              },
            ],
            messages: [{ role: "user", content: prompt }],
          }),
        }),
      );
    } else if (adapter === "dashscope") {
      res = await withTimeout(30000, (signal) =>
        fetchFn(base + "/chat/completions", {
          method: "POST",
          headers: {
            ...openAIHeaders(settings),
            "content-type": "application/json",
          },
          signal,
          body: JSON.stringify({
            model: modelId,
            messages: [{ role: "user", content: prompt }],
            enable_search: true,
            search_options: { enable_source: true, enable_citation: true },
            max_tokens: 256,
          }),
        }),
      );
    } else {
      return [null, `Unknown native search adapter: ${adapter}`];
    }
    const bodyText = await readResponseTextLimited(res).catch(() => "");
    if (!res.ok)
      return classifyProbeError(res.status, bodyText, [
        "web_search",
        "search",
        "unsupported",
        "not support",
        "enable_search",
      ]);
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(bodyText) as Record<string, unknown>;
    } catch {
      return [null, "Probe inconclusive: non-JSON response"];
    }
    const used = hasNativeSearchEvidence(adapter, json);
    return used
      ? [true, "Native search supported"]
      : [false, "Model replied without native search evidence"];
  } catch (exc) {
    return [null, `Probe failed: ${sanitizeConnectionMessage(String(exc))}`];
  }
}

export function hasNativeSearchEvidence(
  adapter: string,
  json: Record<string, unknown>,
): boolean {
  if (adapter === "dashscope") {
    const info = json.search_info as Record<string, unknown> | undefined;
    return Array.isArray(info?.search_results);
  }
  if (adapter === "responses") {
    const output = json.output;
    return (
      Array.isArray(output) &&
      output.some(
        (item) =>
          item !== null &&
          typeof item === "object" &&
          (item as Record<string, unknown>).type === "web_search_call",
      )
    );
  }
  const content = json.content;
  return (
    Array.isArray(content) &&
    content.some(
      (item) =>
        item !== null &&
        typeof item === "object" &&
        String((item as Record<string, unknown>).type ?? "").startsWith(
          "web_search",
        ),
    )
  );
}

export async function probeCapabilities(
  settings: ConnectionSettings,
  modelId: string,
  fetchFn: FetchFn = fetch,
  searchAdapter: string | null = null,
): Promise<CapabilityProbeOutcome> {
  const [toolOk, toolMessage] = await probeToolCalling(
    settings,
    modelId,
    fetchFn,
  );
  let searchOk: boolean | null = null;
  let searchMessage = "Not checked";
  if (searchAdapter) {
    [searchOk, searchMessage] = await probeNativeSearch(
      settings,
      modelId,
      fetchFn,
      searchAdapter,
    );
  }
  return {
    supports_tool_calling: toolOk,
    supports_native_search: searchOk,
    native_search_adapter: searchAdapter,
    tool_message: toolMessage,
    search_message: searchMessage,
    checked_at: new Date().toISOString().replace(/Z$/, "+00:00"),
  };
}
