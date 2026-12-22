// Minimal AgentScope message subset: only the shapes QwenPaw's Python
// code uses (Msg with role + content blocks, TextBlock, HintBlock-shaped
// hint blocks, tool use/result blocks). This is the internal model the
// TS agent loop will speak; channel wire format stays in
// channel-protocol/content-part.ts.

export type Role = "system" | "user" | "assistant";

export interface TextBlock {
  type: "text";
  text: string;
}

export interface HintBlock {
  type: "hint";
  hint: string;
}

export interface ThinkingBlock {
  type: "thinking";
  thinking: string;
  id?: string;
}

export interface ToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
  // AgentScope ToolCallBlock state ("pending" while awaiting
  // execution, "finished" once a result exists). Decision
  // compaction only considers finished calls.
  state?: string;
}

export type ToolResultState =
  "success" | "error" | "interrupted" | "denied" | string;

export interface ToolResultBlock {
  type: "tool_result";
  id: string;
  name?: string;
  // String for plain-text tools; block list when a tool returns
  // multimodal content, mirroring AgentScope's ToolResultBlock.
  output: string | ContentBlock[];
  state?: ToolResultState;
  metadata?: Record<string, unknown>;
}

// Joined text of a tool-result output (string or block list).
export function toolResultText(output: string | ContentBlock[]): string {
  if (typeof output === "string") return output;
  let text = "";
  for (const block of output) {
    if (block.type === "text") text += block.text;
  }
  return text;
}

export interface DataBlock {
  type: "image" | "audio" | "video" | "file";
  source:
    | { type: "url"; url: string; media_type?: string }
    | { type: "base64"; data: string; media_type?: string };
  filename?: string;
}

export type ContentBlock =
  | TextBlock
  | HintBlock
  | ThinkingBlock
  | ToolUseBlock
  | ToolResultBlock
  | DataBlock;

export interface Msg {
  id: string;
  role: Role;
  content: ContentBlock[];
  name?: string;
  timestamp?: string;
  metadata?: Record<string, unknown>;
}

let counter = 0;

export function textMsg(role: Role, text: string, name?: string): Msg {
  counter += 1;
  return {
    id: `msg-${Date.now()}-${counter}`,
    role,
    content: [{ type: "text", text }],
    ...(name ? { name } : {}),
    timestamp: new Date().toISOString(),
  };
}

export function msgText(msg: Msg): string {
  return msg.content
    .filter((b): b is TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
}

export function dropEmptyTextBlocks(blocks: ContentBlock[]): ContentBlock[] {
  return blocks.filter((b) => !(b.type === "text" && b.text.trim() === ""));
}
