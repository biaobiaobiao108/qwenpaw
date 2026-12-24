import type { SearchAdapter } from "../native-search.ts";
import type { ToolUseBlock } from "../../agentscope/message.ts";
import type { Msg } from "../../agentscope/message.ts";
import type { ThinkingControl, ThinkingPreference } from "../thinking.ts";

export interface ChatRequest {
  model: string;
  system?: string;
  messages: Msg[];
  temperature?: number;
  maxTokens?: number;
  tools?: ToolDef[];
  nativeSearch?: SearchAdapter | null;
  thinking?: ThinkingPreference;
  thinkingControl?: ThinkingControl;
  stream?: boolean;
}

export interface ToolDef {
  name: string;
  description?: string;
  parameters: Record<string, unknown>;
}

export interface StreamEvent {
  type:
    | "text_delta"
    | "thinking_delta"
    | "tool_call_start"
    | "tool_call_delta"
    | "tool_call"
    | "done";
  toolCallStart?: { id: string; name: string };
  toolCallDelta?: { id: string; argumentsDelta: string };
  text?: string;
  toolCall?: ToolUseBlock;
  finishReason?: string;
  usage?:
    | {
        inputTokens?: number | undefined;
        outputTokens?: number | undefined;
        cache?: { read: number; write: number };
      }
    | undefined;
}

export type FetchFn = typeof fetch;

export class ModelStreamError extends Error {
  constructor(
    readonly reason: "failed" | "incomplete" | "invalid" | "cancelled",
    detail: string,
  ) {
    super("Model stream " + reason + ": " + detail);
    this.name = "ModelStreamError";
  }
}

// HTTP failures carry the structured status
// (status_code), so overflow/body-size classifiers can read it
// without parsing the rendered message.
export function httpError(
  prefix: string,
  status: number,
  body: string,
  retryAfter?: string | null,
): Error {
  const err = new Error(`${prefix}: ${status} ${body}`.trim()) as Error & {
    status_code: number;
    retryAfter?: string;
    status: number;
  };
  if (retryAfter) err.retryAfter = retryAfter;
  err.status_code = status;
  err.status = status;
  return err;
}
