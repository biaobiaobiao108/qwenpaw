// Facade over the per-protocol model clients. Import paths and the
// streamChat/collectChat signatures stay stable for callers.
import type { ContentBlock, Msg, ToolUseBlock } from "../agentscope/message.ts";
import { msgText, textMsg } from "../agentscope/message.ts";
import type { ProviderPreset } from "./provider-catalog.ts";
import { streamOpenAIChat } from "./client/openai-chat.ts";
import { streamResponses } from "./client/responses.ts";
import { streamAnthropic } from "./client/anthropic.ts";
import type { ChatRequest, FetchFn, StreamEvent } from "./client/types.ts";

export type { ChatRequest, ToolDef, StreamEvent } from "./client/types.ts";
export { ModelStreamError } from "./client/types.ts";
export { msgText };

export async function* streamChat(
  preset: ProviderPreset,
  apiKey: string,
  req: ChatRequest,
  fetchFn: FetchFn = fetch,
  signal?: AbortSignal,
): AsyncGenerator<StreamEvent> {
  if (preset.protocol === "openai_responses") {
    yield* streamResponses(preset, apiKey, req, fetchFn, signal);
    return;
  }
  if (preset.protocol === "anthropic") {
    yield* streamAnthropic(preset, apiKey, req, fetchFn, signal);
    return;
  }
  yield* streamOpenAIChat(preset, apiKey, req, fetchFn, signal);
}

export async function collectChat(
  preset: ProviderPreset,
  apiKey: string,
  req: ChatRequest,
  fetchFn: FetchFn = fetch,
  signal?: AbortSignal,
): Promise<{
  text: string;
  toolCalls: ToolUseBlock[];
  usage?: StreamEvent["usage"];
}> {
  let text = "";
  const toolCalls: ToolUseBlock[] = [];
  let usage: StreamEvent["usage"];
  for await (const ev of streamChat(preset, apiKey, req, fetchFn, signal)) {
    if (ev.type === "text_delta") text += ev.text ?? "";
    else if (ev.type === "tool_call" && ev.toolCall)
      toolCalls.push(ev.toolCall);
    else if (ev.type === "done") usage = ev.usage;
  }
  return { text, toolCalls, usage };
}

export function assistantMsg(blocks: ContentBlock[]): Msg {
  return textMsg(
    "assistant",
    blocks
      .filter((b) => b.type === "text")
      .map((b) => (b as { text: string }).text)
      .join(""),
  );
}
