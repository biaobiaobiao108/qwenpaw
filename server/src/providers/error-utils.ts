// Port of providers/error_utils.py (status extraction + body-size
// classification) and the context-overflow classifier from
// agents/react_agent.py QwenPawAgent._is_context_overflow_error.
type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

function asHttpStatus(value: unknown): number | null {
  if (typeof value === "boolean") return null;
  let status: number;
  if (typeof value === "number") status = value;
  else if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return null;
    status = parsed;
  } else return null;
  if (!Number.isInteger(status)) return null;
  return status >= 100 && status <= 599 ? status : null;
}

const STREAMING_ERROR_STATUS_RE =
  /Streaming response failed\s*:\s*\[\s*([1-5]\d{2})\s*\]/i;
const GATEWAY_STATUS_CODE_RE = /\bstatus_code\s*=\s*([45]\d{2})\b/i;

function statusFromMessage(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const streaming = STREAMING_ERROR_STATUS_RE.exec(value);
  if (streaming) return asHttpStatus(streaming[1]);
  const gateway = GATEWAY_STATUS_CODE_RE.exec(value);
  if (gateway) return asHttpStatus(gateway[1]);
  return null;
}

function statusFromErrorMessages(err: JsonRecord): number | null {
  const messages: unknown[] = [
    err["message"],
    err instanceof Error ? err.message : undefined,
  ];
  for (const payload of [err["body"], err["details"]]) {
    if (typeof payload === "string") {
      messages.push(payload);
      continue;
    }
    const rec = asRecord(payload);
    if (!rec) continue;
    for (const container of [rec, asRecord(rec["error"])]) {
      if (container) messages.push(container["message"]);
    }
  }
  for (const message of messages) {
    const status = statusFromMessage(message);
    if (status !== null) return status;
  }
  return null;
}

export function extractStatusCode(err: unknown): number | null {
  const rec = asRecord(err) ?? {};
  for (const value of [rec["status_code"], rec["code"], rec["status"]]) {
    const status = asHttpStatus(value);
    if (status !== null) return status;
  }
  const response = asRecord(rec["response"]);
  if (response) {
    for (const value of [response["status_code"], response["status"]]) {
      const status = asHttpStatus(value);
      if (status !== null) return status;
    }
  }
  for (const payload of [rec["body"], rec["details"]]) {
    const payloadRec = asRecord(payload);
    if (!payloadRec) continue;
    for (const container of [payloadRec, asRecord(payloadRec["error"])]) {
      if (!container) continue;
      for (const key of ["status_code", "code"]) {
        const status = asHttpStatus(container[key]);
        if (status !== null) return status;
      }
    }
  }
  return statusFromErrorMessages(rec);
}

export function errorMessageText(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  const rec = asRecord(err);
  if (rec && typeof rec["message"] === "string")
    return rec["message"] as string;
  return String(err);
}

export function isRequestBodyTooLarge(err: unknown): boolean {
  const status = extractStatusCode(err);
  if (status === 413) return true;
  if (status !== null && status < 400) return false;
  const message = errorMessageText(err)
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
  return [
    "error code: 413",
    "request entity too large",
    "request body too large",
    "request body is too large",
    "payload too large",
    "failed to buffer the request body: length limit exceeded",
  ].some((m) => message.includes(m));
}

const OVERFLOW_MARKERS = [
  "range of input length",
  "context length exceeded",
  "context_length_exceeded",
  "maximum context length",
  "maximum context window",
  "max input length",
  "input length should be",
  "input is too long",
  "prompt is too long",
  "prompt too long",
  "too many input tokens",
];

const OVERFLOW_MARKER_GROUPS: string[][] = [
  ["the input (", "tokens)", "is longer than the model's context length"],
  ["tokens", "exceeds the available context size"],
  ["input token count", "exceeds the maximum number of tokens allowed"],
  ["input token count", "model only supports up to"],
  ["max tokens", "exceeds the context"],
];

export function isContextOverflowError(err: unknown): boolean {
  const status = extractStatusCode(err);
  const errorStr = errorMessageText(err).toLowerCase();
  if (status !== 400 && !errorStr.includes("error code: 400")) return false;
  if (OVERFLOW_MARKERS.some((m) => errorStr.includes(m))) return true;
  return OVERFLOW_MARKER_GROUPS.some((group) =>
    group.every((m) => errorStr.includes(m)),
  );
}
