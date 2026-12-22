// Port of the LLM exception converter in exceptions.py
// (convert_model_exception and helpers) plus the image pixel-limit
// hint from utils/image_resize.py. TS provider errors carry
// status_code (see providers/client.ts httpError), which the
// classifier reads the same way Python read SDK attributes.
type JsonRecord = Record<string, unknown>;

export class AgentRuntimeErrorException extends Error {
  readonly errorCode: string;
  readonly details: JsonRecord;
  constructor(args: {
    errorCode?: string | null;
    message?: string | null;
    details?: JsonRecord | null | undefined;
  }) {
    super(args.message ?? "");
    this.name = new.target.name;
    this.errorCode = args.errorCode ?? "";
    this.details = args.details ?? {};
  }
}

export class ModelExecutionException extends AgentRuntimeErrorException {
  readonly model: string;
  constructor(model: string, details?: JsonRecord | null) {
    super({
      errorCode: "MODEL_EXECUTION_ERROR",
      message: `Model '${model}' execution failed`,
      details,
    });
    this.model = model;
  }
}

export class ModelTimeoutException extends AgentRuntimeErrorException {
  readonly model: string;
  constructor(model: string, details?: JsonRecord | null) {
    super({
      errorCode: "MODEL_TIMEOUT",
      message: `Model '${model}' timed out`,
      details,
    });
    this.model = model;
  }
}

export class UnauthorizedModelAccessException extends AgentRuntimeErrorException {
  readonly model: string;
  constructor(model: string, details?: JsonRecord | null) {
    super({
      errorCode: "UNAUTHORIZED_MODEL_ACCESS",
      message: `Unauthorized access to model '${model}'`,
      details,
    });
    this.model = model;
  }
}

export class ModelQuotaExceededException extends AgentRuntimeErrorException {
  readonly model: string;
  constructor(model: string, details?: JsonRecord | null) {
    super({
      errorCode: "MODEL_QUOTA_EXCEEDED",
      message: `Quota exceeded for model '${model}'`,
      details,
    });
    this.model = model;
  }
}

export class ModelContextLengthExceededException extends AgentRuntimeErrorException {
  readonly model: string;
  constructor(model: string, details?: JsonRecord | null) {
    super({
      errorCode: "MODEL_CONTEXT_LENGTH_EXCEEDED",
      message: `Context length exceeded for model '${model}'`,
      details,
    });
    this.model = model;
  }
}

export class UnknownAgentException extends AgentRuntimeErrorException {
  readonly originalException: unknown;
  constructor(
    args: {
      originalException?: unknown;
      details?: JsonRecord | null;
    } = {},
  ) {
    super({
      errorCode: "UNKNOWN_AGENT_ERROR",
      message:
        args.originalException !== undefined && args.originalException !== null
          ? String(
              args.originalException instanceof Error
                ? args.originalException.message
                : args.originalException,
            )
          : "Unknown agent error",
      details: args.details,
    });
    this.originalException = args.originalException ?? null;
  }
}

export const MAX_IMAGE_PIXELS_ENV = "QWENPAW_MAX_IMAGE_PIXELS";

function providerMaxPixels(errorText: string): number | null {
  const patterns = [
    /maximum allowed(?: total)?(?: pixels)?\s*[:=]?\s*([0-9][0-9_,]*)/i,
    /max(?:imum)?(?: total)? pixels\s*[:=]?\s*([0-9][0-9_,]*)/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(errorText);
    if (match) {
      const value = Number((match[1] as string).replace(/[, _]/g, ""));
      if (Number.isFinite(value)) return value;
    }
  }
  return null;
}

export function getMaxImagePixels(
  envValue: string | undefined = process.env[MAX_IMAGE_PIXELS_ENV],
): number {
  const raw = (envValue ?? "").trim();
  if (!raw) return 0;
  if (!/^[+-]?\d+$/.test(raw)) {
    throw new Error(
      `${MAX_IMAGE_PIXELS_ENV} must be zero or a positive integer, got '${raw}'.`,
    );
  }
  const value = Number(raw);
  if (value < 0) {
    throw new Error(
      `${MAX_IMAGE_PIXELS_ENV} must be zero or a positive integer, got '${raw}'.`,
    );
  }
  return value;
}

export function imagePixelLimitHint(err: unknown): string | null {
  const errorText = String(err instanceof Error ? err.message : err)
    .split(/\s+/)
    .join(" ")
    .trim();
  const normalized = errorText.toLowerCase();
  if (!normalized.includes("image") || !normalized.includes("pixel")) {
    return null;
  }
  if (
    !["exceeds", "maximum allowed", "max pixels", "too many pixels"].some((m) =>
      normalized.includes(m),
    )
  ) {
    return null;
  }
  const providerLimit = providerMaxPixels(errorText);
  let configuredLimit: number;
  try {
    configuredLimit = getMaxImagePixels();
  } catch (exc) {
    return exc instanceof Error ? exc.message : String(exc);
  }
  if (providerLimit === null) {
    return (
      `Set ${MAX_IMAGE_PIXELS_ENV} to the provider's documented ` +
      "maximum pixel count and restart QwenPaw to enable " +
      "request-time image resizing."
    );
  }
  const setting = `${MAX_IMAGE_PIXELS_ENV}=${providerLimit}`;
  if (configuredLimit <= 0) {
    return (
      `Set ${setting} and restart QwenPaw to resize oversized images ` +
      "before model requests."
    );
  }
  if (configuredLimit > providerLimit) {
    return (
      `${MAX_IMAGE_PIXELS_ENV} is currently ${configuredLimit}; ` +
      `lower it to ${providerLimit} and restart QwenPaw.`
    );
  }
  return (
    `${MAX_IMAGE_PIXELS_ENV} is currently ${configuredLimit}; reduce it ` +
    "further and restart QwenPaw."
  );
}

const ERROR_SUMMARY_MAX_LEN = 200;

function extractErrorSummary(err: unknown): string {
  const rec =
    typeof err === "object" && err !== null ? (err as JsonRecord) : null;
  const body = rec?.["body"];
  if (typeof body === "object" && body !== null && !Array.isArray(body)) {
    const bodyRec = body as JsonRecord;
    const errObj = bodyRec["error"] ?? bodyRec;
    if (typeof errObj === "object" && errObj !== null) {
      const msg = (errObj as JsonRecord)["message"];
      if (typeof msg === "string" && msg) {
        return msg.slice(0, ERROR_SUMMARY_MAX_LEN);
      }
    }
  }
  const raw = err instanceof Error ? err.message : String(err ?? "");
  for (const line of raw.split("\n")) {
    const first = line.trim();
    if (first) return first.slice(0, ERROR_SUMMARY_MAX_LEN);
  }
  return raw.trim().slice(0, ERROR_SUMMARY_MAX_LEN);
}

function appendErrorDetail<T extends AgentRuntimeErrorException>(
  converted: T,
  err: unknown,
): T {
  const summary = extractErrorSummary(err);
  if (summary) {
    (converted as { message: string }).message =
      `${converted.message}. Reason: ${summary}`;
  }
  const hint = imagePixelLimitHint(err);
  if (hint) {
    (converted as { message: string }).message =
      `${converted.message}. ${hint}`;
  }
  return converted;
}

const MODEL_EXCEPTION_TYPE_KEYWORDS = [
  "api",
  "model",
  "openai",
  "anthropic",
  "completion",
  "chat",
  "generation",
  "inference",
  "llm",
];

const MODEL_MESSAGE_KEYWORDS = [
  "api",
  "model",
  "token",
  "completion",
  "chat",
  "openai",
  "anthropic",
  "rate limit",
  "quota",
  "context length",
  "context_length",
  "authentication",
  "unauthorized",
  "forbidden",
  "timeout",
  "timed out",
];

export function isModelRelatedError(err: unknown): boolean {
  const typeName =
    err instanceof Error ? err.constructor.name.toLowerCase() : "";
  if (MODEL_EXCEPTION_TYPE_KEYWORDS.some((k) => typeName.includes(k))) {
    return true;
  }
  const rec =
    typeof err === "object" && err !== null ? (err as JsonRecord) : null;
  if (rec && "status_code" in rec) return true;
  const message = (
    err instanceof Error ? err.message : String(err ?? "")
  ).toLowerCase();
  return MODEL_MESSAGE_KEYWORDS.some((k) => message.includes(k));
}

function statusCodeOf(err: unknown): unknown {
  const rec =
    typeof err === "object" && err !== null ? (err as JsonRecord) : null;
  return rec?.["status_code"];
}

export function convertModelException(
  err: unknown,
  modelName?: string | null,
): AgentRuntimeErrorException {
  const originalMessage =
    err instanceof Error ? err.message : String(err ?? "");
  const details: JsonRecord = {
    original_error_type:
      err instanceof Error ? err.constructor.name : typeof err,
    original_error_message: originalMessage,
  };
  if (!isModelRelatedError(err)) {
    return new UnknownAgentException({
      originalException: err,
      details,
    });
  }
  const typeName = err instanceof Error ? err.constructor.name : "";
  // Python also checks the defining module starts with "pydantic";
  // TS validation errors carry no module marker, so the class name
  // alone selects this path.
  if (typeName === "ValidationError") {
    const model = modelName || "unknown";
    details["model_name"] = model;
    return appendErrorDetail(new ModelExecutionException(model, details), err);
  }
  const statusCode = statusCodeOf(err);
  const errorMessage = originalMessage.toLowerCase();
  const model = modelName || "unknown";
  details["model_name"] = model;
  if (statusCode !== undefined && statusCode !== null) {
    details["status_code"] = statusCode;
  }
  if (statusCode === 401 || statusCode === 403) {
    return appendErrorDetail(
      new UnauthorizedModelAccessException(model, details),
      err,
    );
  }
  if (statusCode === 429) {
    return appendErrorDetail(
      new ModelQuotaExceededException(model, details),
      err,
    );
  }
  if (
    [
      "unauthorized",
      "authentication",
      "api key",
      "invalid key",
      "forbidden",
    ].some((kw) => errorMessage.includes(kw))
  ) {
    return appendErrorDetail(
      new UnauthorizedModelAccessException(model, details),
      err,
    );
  }
  if (
    ["rate limit", "quota", "too many requests"].some((kw) =>
      errorMessage.includes(kw),
    )
  ) {
    return appendErrorDetail(
      new ModelQuotaExceededException(model, details),
      err,
    );
  }
  if (
    ["timeout", "timed out", "deadline exceeded"].some((kw) =>
      errorMessage.includes(kw),
    )
  ) {
    return appendErrorDetail(new ModelTimeoutException(model, details), err);
  }
  if (
    [
      "context length",
      "context_length",
      "context limit",
      "maximum context",
      "context window",
      "too many tokens",
    ].some((kw) => errorMessage.includes(kw))
  ) {
    return appendErrorDetail(
      new ModelContextLengthExceededException(model, details),
      err,
    );
  }
  return appendErrorDetail(new ModelExecutionException(model, details), err);
}
