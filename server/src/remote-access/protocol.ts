// Port of remote_access/protocol.py: binary framing shared by
// QwenPaw nodes and Platform Relay. Header JSON is compact,
// sorted keys, ensure_ascii=False equivalent (Bun JSON.stringify
// does not escape non-ASCII).

export const RELAY_PROTOCOL_VERSION = 1;
const MAX_HEADER_BYTES = 64 * 1024;

export class RelayFrameError extends Error {}

export const RelayFrameType = {
  Hello: "hello",
  Open: "open",
  Data: "data",
  End: "end",
  ResultMeta: "result_meta",
  Cancel: "cancel",
  Error: "error",
  Ping: "ping",
  Pong: "pong",
  SessionEvent: "session_event",
  EventAck: "event_ack",
  Resume: "resume",
  WindowUpdate: "window_update",
} as const;
export type RelayFrameType =
  (typeof RelayFrameType)[keyof typeof RelayFrameType];

const FRAME_TYPE_VALUES = new Set<string>(Object.values(RelayFrameType));

export const RelayOperation = {
  ConsoleRequest: "console.request",
} as const;
export type RelayOperation =
  (typeof RelayOperation)[keyof typeof RelayOperation];

const OPERATION_VALUES = new Set<string>(Object.values(RelayOperation));
const STREAM_REQUIRED = new Set([
  "open",
  "data",
  "end",
  "result_meta",
  "cancel",
  "error",
  "window_update",
]);

export interface RelayFrame {
  frameType: RelayFrameType;
  streamId?: string | null;
  requestId?: string | null;
  sequence?: number | null;
  metadata: Record<string, unknown>;
  payload: Uint8Array;
  version: number;
}

export function validateFrame(frame: RelayFrame): void {
  if (frame.version !== RELAY_PROTOCOL_VERSION) {
    throw new RelayFrameError(
      `Unsupported Relay protocol version: ${frame.version}`,
    );
  }
  if (
    frame.sequence !== null &&
    frame.sequence !== undefined &&
    frame.sequence < 0
  ) {
    throw new RelayFrameError("Frame sequence must be non-negative");
  }
  if (STREAM_REQUIRED.has(frame.frameType) && !frame.streamId) {
    throw new RelayFrameError(`${frame.frameType} frame requires stream_id`);
  }
  if (frame.frameType === RelayFrameType.Open) {
    if (!frame.requestId) {
      throw new RelayFrameError("Open frame requires request_id");
    }
    validateOperation(frame.metadata["operation_id"]);
    const schemaVersion = frame.metadata["schema_version"];
    if (
      typeof schemaVersion !== "number" ||
      !Number.isInteger(schemaVersion) ||
      schemaVersion < 1
    ) {
      throw new RelayFrameError("Open frame schema_version is invalid");
    }
  }
  if (frame.frameType === RelayFrameType.SessionEvent) {
    const required = [
      "session_id",
      "session_revision",
      "event_id",
      "event_type",
    ];
    const missing = required.filter((k) => !(k in frame.metadata));
    if (frame.sequence === null || frame.sequence === undefined) {
      missing.push("sequence");
    }
    missing.sort();
    if (missing.length > 0) {
      throw new RelayFrameError(
        `Session event is missing: ${missing.join(", ")}`,
      );
    }
  }
  if (frame.frameType === RelayFrameType.EventAck) {
    if (
      frame.sequence === null ||
      frame.sequence === undefined ||
      !("session_id" in frame.metadata)
    ) {
      throw new RelayFrameError(
        "Event acknowledgement requires session_id and sequence",
      );
    }
  }
}

function frameHeader(frame: RelayFrame): Record<string, unknown> {
  const value: Record<string, unknown> = {
    v: frame.version,
    type: frame.frameType,
  };
  if (frame.streamId !== null && frame.streamId !== undefined) {
    value["stream_id"] = frame.streamId;
  }
  if (frame.requestId !== null && frame.requestId !== undefined) {
    value["request_id"] = frame.requestId;
  }
  if (frame.sequence !== null && frame.sequence !== undefined) {
    value["sequence"] = frame.sequence;
  }
  if (Object.keys(frame.metadata).length > 0) {
    value["metadata"] = { ...frame.metadata };
  }
  return value;
}

export function encodeFrame(frame: RelayFrame): Uint8Array {
  validateFrame(frame);
  let headerText: string;
  try {
    headerText = JSON.stringify(sortKeysDeep(frameHeader(frame)));
  } catch {
    throw new RelayFrameError("Relay metadata must be JSON serializable");
  }
  const header = new TextEncoder().encode(headerText);
  if (header.length > MAX_HEADER_BYTES) {
    throw new RelayFrameError("Relay frame header is too large");
  }
  const out = new Uint8Array(4 + header.length + frame.payload.length);
  new DataView(out.buffer).setUint32(0, header.length, false);
  out.set(header, 4);
  out.set(frame.payload, 4 + header.length);
  return out;
}

// Python json.dumps(sort_keys=True) sorts nested dict keys too.
function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (typeof value === "object" && value !== null) {
    const rec = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(rec).sort()) {
      out[key] = sortKeysDeep(rec[key]);
    }
    return out;
  }
  return value;
}

export function decodeFrame(rawInput: Uint8Array): RelayFrame {
  const raw = rawInput;
  if (raw.length < 4) {
    throw new RelayFrameError("Relay frame is missing its header length");
  }
  const headerLength = new DataView(
    raw.buffer,
    raw.byteOffset,
    raw.byteLength,
  ).getUint32(0, false);
  if (headerLength <= 0 || headerLength > MAX_HEADER_BYTES) {
    throw new RelayFrameError("Relay frame header length is invalid");
  }
  const headerEnd = 4 + headerLength;
  if (raw.length < headerEnd) {
    throw new RelayFrameError("Relay frame header is truncated");
  }
  let header: unknown;
  try {
    header = JSON.parse(new TextDecoder().decode(raw.subarray(4, headerEnd)));
  } catch {
    throw new RelayFrameError("Relay frame header is not valid JSON");
  }
  if (typeof header !== "object" || header === null || Array.isArray(header)) {
    throw new RelayFrameError("Relay frame header must be an object");
  }
  const rec = header as Record<string, unknown>;
  const rawType = rec["type"];
  if (typeof rawType !== "string" || !FRAME_TYPE_VALUES.has(rawType)) {
    throw new RelayFrameError("Relay frame type is unsupported");
  }
  const metadata = rec["metadata"] ?? {};
  if (
    typeof metadata !== "object" ||
    metadata === null ||
    Array.isArray(metadata)
  ) {
    throw new RelayFrameError("Relay frame metadata must be an object");
  }
  let version: number;
  let sequence: number | null;
  try {
    version = intField(rec["v"] ?? 0);
    sequence = optionalInt(rec["sequence"], "sequence");
  } catch {
    throw new RelayFrameError("Relay frame numeric field is invalid");
  }
  const frame: RelayFrame = {
    frameType: rawType as RelayFrameType,
    streamId: optionalString(rec["stream_id"], "stream_id"),
    requestId: optionalString(rec["request_id"], "request_id"),
    sequence,
    metadata: metadata as Record<string, unknown>,
    payload: raw.slice(headerEnd),
    version,
  };
  validateFrame(frame);
  return frame;
}

function intField(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new Error("not int");
  }
  return value;
}

function optionalString(value: unknown, name: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" || !value) {
    throw new RelayFrameError(`Relay frame ${name} must be a string`);
  }
  return value;
}

function optionalInt(value: unknown, name: string): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new RelayFrameError(`Relay frame ${name} must be an integer`);
  }
  return value;
}

function validateOperation(value: unknown): void {
  if (typeof value !== "string" || !OPERATION_VALUES.has(value)) {
    throw new RelayFrameError("Open frame operation_id is unsupported");
  }
}
