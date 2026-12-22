// TS mirrors of the pydantic wire models in src/qwenpaw/schemas.py
// that the runtime envelope emits. Plain objects: the SSE layer
// serializes them directly, and transcript storage reads the same
// shapes back.

export type RunStatus =
  "created" | "in_progress" | "completed" | "failed" | "cancelled";

export type MessageType =
  | "message"
  | "reasoning"
  | "plugin_call"
  | "plugin_call_output"
  | "function_call"
  | "function_call_output"
  | "mcp_tool_call"
  | "mcp_tool_call_output"
  | "progress"
  | "result";

export type ContentType =
  "text" | "image" | "audio" | "video" | "data" | "file" | "refusal";

export type WireRole = "user" | "assistant" | "tool" | "system" | string;

export interface WireContent {
  type: ContentType | string;
  delta?: boolean;
  index?: number | null;
  status?: RunStatus | null;
  object?: string;
  msg_id?: string | null;
  text?: string;
  image_url?: string | null;
  data?: unknown;
  format?: string | null;
  video_url?: string | null;
  filename?: string | null;
  file_url?: string | null;
  refusal?: string;
  sequence_number?: number;
  [key: string]: unknown;
}

export interface WireMessage {
  id: string;
  type: MessageType | string;
  role: WireRole;
  content: WireContent[];
  status?: RunStatus;
  metadata?: Record<string, unknown> | null;
  name?: string | null;
  object?: string;
  sequence_number?: number;
  usage?: Record<string, unknown> | null;
  [key: string]: unknown;
}

export interface AgentResponse {
  id?: string | null;
  object?: string;
  output: WireMessage[];
  status: RunStatus;
  created_at?: string | null;
  completed_at?: string | null;
  session_id?: string | null;
  metadata?: Record<string, unknown> | null;
  usage?: Record<string, unknown> | null;
  error?: Record<string, unknown> | null;
  sequence_number?: number;
  [key: string]: unknown;
}

export function makeContent(args: {
  type: ContentType | string;
  delta?: boolean;
  index?: number | null;
  msg_id?: string | null;
  status?: RunStatus | null;
  [key: string]: unknown;
}): WireContent {
  const { type, delta, index, msg_id, status, ...rest } = args;
  const content: WireContent = { type, object: "content" };
  if (delta !== undefined) content.delta = delta;
  if (index !== undefined) content.index = index;
  if (msg_id !== undefined && msg_id !== null) content.msg_id = msg_id;
  if (status !== undefined) content.status = status;
  Object.assign(content, rest);
  return content;
}

export function textContent(args: {
  text: string;
  delta?: boolean;
  index?: number | null;
  msg_id?: string | null;
  status?: RunStatus | null;
}): WireContent {
  return makeContent({ type: "text", ...args });
}

export function dataContent(args: {
  data: unknown;
  delta?: boolean;
  index?: number | null;
  msg_id?: string | null;
  status?: RunStatus | null;
}): WireContent {
  return makeContent({ type: "data", ...args });
}

export function inProgress<T extends WireContent>(content: T): T {
  content.status = "in_progress";
  return content;
}

export function completedContent<T extends WireContent>(content: T): T {
  content.status = "completed";
  return content;
}

export function makeMessage(args: {
  id: string;
  type: MessageType | string;
  role: WireRole;
  status?: RunStatus;
  content?: WireContent[];
}): WireMessage {
  return {
    id: args.id,
    type: args.type,
    role: args.role,
    content: args.content ?? [],
    status: args.status ?? "in_progress",
  };
}

export function messageCompleted(message: WireMessage): WireMessage {
  message.status = "completed";
  return message;
}

export function messageInProgress(message: WireMessage): WireMessage {
  message.status = "in_progress";
  return message;
}

export interface FunctionCallDump {
  call_id?: string | null;
  name?: string | null;
  arguments?: string | null;
}

export function functionCallDump(
  call: FunctionCallDump,
  excludeNone = false,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of ["call_id", "name", "arguments"] as const) {
    const value = call[key] ?? null;
    if (excludeNone && value === null) continue;
    out[key] = value;
  }
  return out;
}

export interface FunctionCallOutputDump {
  call_id?: string | null;
  name?: string | null;
  output?: string | null;
}

export function functionCallOutputDump(
  call: FunctionCallOutputDump,
): Record<string, unknown> {
  return {
    call_id: call.call_id ?? null,
    name: call.name ?? null,
    output: call.output ?? null,
  };
}

// Python json.dumps(value, ensure_ascii=False) with the default
// separators (", ", ": "), for byte-identical embedded payloads.
export function pythonJsonDumps(value: unknown): string {
  if (value === null || typeof value !== "object")
    return JSON.stringify(value) ?? "null";
  if (Array.isArray(value))
    return `[${value.map((v) => pythonJsonDumps(v)).join(", ")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${JSON.stringify(k)}: ${pythonJsonDumps(v)}`);
  return `{${entries.join(", ")}}`;
}
