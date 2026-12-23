import { sourceLink, type SearchAdapter } from "./native-search.ts";
import { readFileSync } from "node:fs";
import type {
  ContentBlock,
  DataBlock,
  Msg,
  ToolUseBlock,
} from "../agentscope/message.ts";
import { msgText, textMsg, toolResultText } from "../agentscope/message.ts";
import type { ProviderPreset } from "./provider-catalog.ts";

// Model clients over fetch for the three wire protocols behind the
// builtin presets: OpenAI Chat Completions, OpenAI Responses, and the
// Anthropic Messages API (MiniMax). Streaming is the primary path;
// non-streaming callers collect the generator.

export interface ChatRequest {
  model: string;
  system?: string;
  messages: Msg[];
  temperature?: number;
  maxTokens?: number;
  tools?: ToolDef[];
  nativeSearch?: SearchAdapter | null;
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
    | { inputTokens?: number | undefined; outputTokens?: number | undefined }
    | undefined;
}

type FetchFn = typeof fetch;

function toOpenAIContent(msg: Msg): unknown {
  const parts: unknown[] = [];
  for (const b of msg.content) {
    switch (b.type) {
      case "text":
        parts.push({ type: "text", text: b.text });
        break;
      case "thinking":
        break;
      case "hint":
        parts.push({ type: "text", text: b.hint });
        break;
      case "image":
        parts.push({
          type: "image_url",
          image_url: {
            url:
              b.source.type === "url"
                ? b.source.url
                : `data:${b.source.media_type ?? "image/png"};base64,${b.source.data}`,
          },
        });
        break;
      case "tool_use":
      case "tool_result":
      case "audio":
      case "video":
      case "file":
        break;
    }
  }
  if (parts.length === 1 && (parts[0] as { type: string }).type === "text") {
    return (parts[0] as { text: string }).text;
  }
  return parts;
}

interface ToolResultParts {
  tool_call_id: string;
  content: string;
  media: DataBlock[];
}

function toolResults(msg: Msg): ToolResultParts[] {
  const out: ToolResultParts[] = [];
  for (const b of msg.content) {
    if (b.type !== "tool_result") continue;
    const media: DataBlock[] = [];
    if (Array.isArray(b.output)) {
      for (const block of b.output) {
        if (
          block.type === "image" ||
          block.type === "audio" ||
          block.type === "video" ||
          block.type === "file"
        ) {
          media.push(block);
        }
      }
    }
    out.push({
      tool_call_id: b.id,
      content: toolResultText(b.output),
      media,
    });
  }
  return out;
}

// OpenAI promotion of tool-result media, mirroring AgentScope's
// formatter: image blocks become a following user message. Local
// file:// images are inlined as base64 data URLs. Audio/video/file
// blocks are skipped here (Python formats audio/pdf per model
// support, which TS provider presets do not declare yet).
function promoteToolMedia(media: DataBlock[]): unknown[] {
  const parts: unknown[] = [];
  for (const block of media) {
    if (block.type !== "image") continue;
    const source = block.source;
    if (source.type === "base64") {
      parts.push({
        type: "image_url",
        image_url: {
          url: `data:${source.media_type ?? "image/png"};base64,${source.data}`,
        },
      });
      continue;
    }
    let url = source.url;
    if (url.startsWith("file://")) {
      try {
        const path = decodeURIComponent(url.slice("file://".length));
        const bytes = readFileSync(path);
        const mediaType = source.media_type ?? "image/png";
        url = `data:${mediaType};base64,${bytes.toString("base64")}`;
      } catch {
        // Keep the file URL; the API call will surface any failure.
      }
    }
    parts.push({ type: "image_url", image_url: { url } });
  }
  return parts;
}

function openAITools(tools?: ToolDef[]) {
  return tools?.map((t) => ({
    type: "function" as const,
    function: {
      name: t.name,
      description: t.description ?? "",
      parameters: t.parameters,
    },
  }));
}

async function* parseSse(
  body: ReadableStream<Uint8Array>,
  onData: (data: string) => StreamEvent | StreamEvent[] | undefined,
): AsyncGenerator<StreamEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  // SSE frames are separated by a blank line, which may be CRLF.
  // One frame may carry several data: lines, joined with "\n"
  // before parsing (per the SSE spec). The final frame may have
  // no trailing blank line when the stream ends.
  const frameEnd = /\r?\n\r?\n/;
  const dispatch = (chunk: string): StreamEvent[] | "done" => {
    const dataLines: string[] = [];
    for (const line of chunk.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      dataLines.push(trimmed.slice(5).trim());
    }
    if (dataLines.length === 0) return [];
    const data = dataLines.join("\n");
    if (data === "[DONE]") return "done";
    const ev = onData(data);
    if (Array.isArray(ev)) return ev;
    return ev ? [ev] : [];
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let match: RegExpExecArray | null;
      while ((match = frameEnd.exec(buffer)) !== null) {
        const chunk = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        const events = dispatch(chunk);
        if (events === "done") return;
        yield* events;
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      const events = dispatch(buffer);
      if (events !== "done") yield* events;
    }
  } finally {
    // The consumer may stop early (overflow recovery, abort);
    // release the connection instead of waiting for server close.
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

// HTTP failures carry the structured status the Python SDK exposed
// (status_code), so overflow/body-size classifiers can read it
// without parsing the rendered message.
function httpError(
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
  const messages: Array<Record<string, unknown>> = [];
  if (req.system) messages.push({ role: "system", content: req.system });
  for (const m of req.messages) {
    for (const tr of toolResults(m)) {
      messages.push({
        role: "tool",
        tool_call_id: tr.tool_call_id,
        content: tr.content,
      });
      const promo = promoteToolMedia(tr.media);
      if (promo.length > 0) {
        messages.push({
          role: "user",
          name: "system-reminder",
          content: promo,
        });
      }
    }
    const uses = m.content.filter(
      (b) => b.type === "tool_use",
    ) as ToolUseBlock[];
    messages.push({
      role: m.role,
      content: toOpenAIContent(m),
      ...(uses.length
        ? {
            tool_calls: uses.map((u) => ({
              id: u.id,
              type: "function",
              function: { name: u.name, arguments: JSON.stringify(u.input) },
            })),
          }
        : {}),
    });
  }
  const res = await fetchFn(`${preset.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: req.model,
      messages,
      stream: true,
      ...(req.temperature !== undefined
        ? { temperature: req.temperature }
        : {}),
      ...(req.maxTokens !== undefined ? { max_tokens: req.maxTokens } : {}),
      ...(req.tools ? { tools: openAITools(req.tools) } : {}),
      ...(req.nativeSearch === "dashscope"
        ? {
            enable_search: true,
            search_options: { enable_source: true, enable_citation: true },
          }
        : {}),
    }),
    ...(signal ? { signal } : {}),
  });
  if (!res.ok || !res.body) {
    throw httpError(
      "chat completions failed",
      res.status,
      await res.text().catch(() => ""),
      res.headers?.get?.("retry-after"),
    );
  }
  const toolAcc = new Map<number, { id: string; name: string; args: string }>();
  const sources = new Set<string>();
  const toolStarted = new Set<number>();
  let usage: StreamEvent["usage"];
  yield* parseSse(res.body, (data) => {
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(data) as Record<string, unknown>;
    } catch {
      return undefined;
    }
    if (json.usage && typeof json.usage === "object") {
      const u = json.usage as Record<string, number>;
      usage = {
        inputTokens: u.prompt_tokens,
        outputTokens: u.completion_tokens,
      };
    }
    const info = json.search_info as Record<string, unknown> | undefined;
    if (
      req.nativeSearch === "dashscope" &&
      Array.isArray(info?.search_results)
    ) {
      for (const hit of info.search_results) {
        const link = sourceLink(hit?.url);
        if (link) sources.add(link);
      }
    }
    const choices = json.choices as Array<Record<string, unknown>> | undefined;
    const choice = choices?.[0];
    if (!choice) return undefined;
    const delta = (choice.delta ?? {}) as Record<string, unknown>;
    const text = typeof delta.content === "string" ? delta.content : "";
    const events: StreamEvent[] = [];
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls as Array<Record<string, unknown>>) {
        const i = Number(tc.index ?? 0);
        const cur = toolAcc.get(i) ?? { id: "", name: "", args: "" };
        if (typeof tc.id === "string") cur.id = tc.id;
        const fn = (tc.function ?? {}) as Record<string, unknown>;
        if (typeof fn.name === "string") cur.name = fn.name;
        const argsFrag = typeof fn.arguments === "string" ? fn.arguments : "";
        if (argsFrag) cur.args += argsFrag;
        toolAcc.set(i, cur);
        if (!toolStarted.has(i)) {
          toolStarted.add(i);
          events.push({
            type: "tool_call_start",
            toolCallStart: { id: cur.id, name: cur.name },
          });
        }
        if (argsFrag) {
          events.push({
            type: "tool_call_delta",
            toolCallDelta: { id: cur.id, argumentsDelta: argsFrag },
          });
        }
      }
    }
    if (text) events.push({ type: "text_delta", text });
    return events.length > 0 ? events : undefined;
  });
  if (sources.size)
    yield { type: "text_delta", text: "\n\n" + [...sources].join(" ") };
  for (const tc of toolAcc.values()) {
    let input: Record<string, unknown>;
    try {
      input = JSON.parse(tc.args || "{}") as Record<string, unknown>;
    } catch {
      input = { raw: tc.args };
    }
    yield {
      type: "tool_call",
      toolCall: { type: "tool_use", id: tc.id, name: tc.name, input },
    };
  }
  yield { type: "done", usage };
}

function toResponsesInput(req: ChatRequest): unknown[] {
  const out: unknown[] = [];
  for (const m of req.messages) {
    const content = toOpenAIContent(m);
    const hasContent = !(Array.isArray(content) && content.length === 0);
    if (hasContent) out.push({ role: m.role, content });
    // tool_use blocks become function_call items and tool_result
    // blocks become function_call_output items. Dropping either
    // (the old behavior) erases the tool round-trip.
    for (const b of m.content) {
      if (b.type === "tool_use") {
        out.push({
          type: "function_call",
          call_id: b.id,
          name: b.name,
          arguments: JSON.stringify(b.input),
        });
      } else if (b.type === "tool_result") {
        out.push({
          type: "function_call_output",
          call_id: b.id,
          output: toolResultText(b.output),
        });
      }
    }
  }
  return out;
}

async function* streamResponses(
  preset: ProviderPreset,
  apiKey: string,
  req: ChatRequest,
  fetchFn: FetchFn,
  signal?: AbortSignal,
): AsyncGenerator<StreamEvent> {
  const input = toResponsesInput(req);
  const res = await fetchFn(`${preset.baseUrl}/responses`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: req.model,
      ...(req.system ? { instructions: req.system } : {}),
      input,
      ...(req.maxTokens !== undefined
        ? { max_output_tokens: req.maxTokens }
        : {}),
      stream: true,
      ...(req.tools || req.nativeSearch === "responses"
        ? {
            tools: [
              ...(req.tools ?? []).map((t) => ({
                type: "function",
                name: t.name,
                description: t.description ?? "",
                parameters: t.parameters,
              })),
              ...(req.nativeSearch === "responses"
                ? [{ type: "web_search" }]
                : []),
            ],
          }
        : {}),
    }),
    ...(signal ? { signal } : {}),
  });
  if (!res.ok || !res.body) {
    throw httpError(
      "responses failed",
      res.status,
      await res.text().catch(() => ""),
      res.headers?.get?.("retry-after"),
    );
  }
  // A function_call item is identified by its item id (fc_...): the
  // arguments.delta events carry only that item_id, while
  // output_item.added carries call_id + name. Keying the two events
  // by different ids split one call into a named, empty call and an
  // unnamed call holding the arguments (both executed).
  const calls = new Map<
    string,
    { callId: string; name: string; args: string }
  >();
  let responseUsage: StreamEvent["usage"];
  const byItemId = new Map<string, string>();
  const callFor = (itemId: string, callId: string, name: string): string => {
    const existing = byItemId.get(itemId) ?? byItemId.get(callId);
    if (existing !== undefined) {
      if (itemId) byItemId.set(itemId, existing);
      if (callId) byItemId.set(callId, existing);
      const entry = calls.get(existing)!;
      if (name) entry.name = name;
      if (callId) entry.callId = callId;
      return existing;
    }
    const key = itemId || callId;
    calls.set(key, { callId, name, args: "" });
    if (itemId) byItemId.set(itemId, key);
    if (callId) byItemId.set(callId, key);
    return key;
  };
  yield* parseSse(res.body, (data) => {
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(data) as Record<string, unknown>;
    } catch {
      return undefined;
    }
    const type = String(json.type ?? "");
    if (
      type === "response.output_text.delta" &&
      typeof json.delta === "string"
    ) {
      return { type: "text_delta", text: json.delta };
    }
    if (type === "response.completed") {
      const usage = (json.response as { usage?: Record<string, number> })
        ?.usage;
      if (usage)
        responseUsage = {
          inputTokens: usage.input_tokens,
          outputTokens: usage.output_tokens,
        };
    }
    if (type === "response.output_text.annotation.added") {
      const citation = json.annotation as Record<string, unknown> | undefined;
      const link = sourceLink(citation?.url);
      if (link) return { type: "text_delta", text: link };
    }
    if (type === "response.function_call_arguments.delta") {
      const key = callFor(
        String(json.item_id ?? ""),
        String(json.call_id ?? ""),
        "",
      );
      const cur = calls.get(key)!;
      const frag = String(json.delta ?? "");
      cur.args += frag;
      if (frag) {
        return {
          type: "tool_call_delta",
          toolCallDelta: { id: cur.callId || key, argumentsDelta: frag },
        } satisfies StreamEvent;
      }
    }
    if (
      type === "response.function_call_arguments.done" &&
      typeof json.arguments === "string" &&
      json.arguments
    ) {
      const key = callFor(
        String(json.item_id ?? ""),
        String(json.call_id ?? ""),
        "",
      );
      const cur = calls.get(key)!;
      if (!cur.args) {
        cur.args = json.arguments;
        return {
          type: "tool_call_delta",
          toolCallDelta: {
            id: cur.callId || key,
            argumentsDelta: json.arguments,
          },
        } satisfies StreamEvent;
      }
    }
    if (type === "response.output_item.added") {
      const item = (json.item ?? {}) as Record<string, unknown>;
      if (item.type === "function_call") {
        const key = callFor(
          String(item.id ?? ""),
          String(item.call_id ?? ""),
          String(item.name ?? ""),
        );
        const cur = calls.get(key)!;
        const initialArgs =
          typeof item.arguments === "string" ? item.arguments : "";
        if (initialArgs && !cur.args) cur.args = initialArgs;
        const startId = cur.callId || key;
        const events: StreamEvent[] = [
          {
            type: "tool_call_start",
            toolCallStart: {
              id: startId,
              name: cur.name,
            },
          },
        ];
        if (initialArgs) {
          events.push({
            type: "tool_call_delta",
            toolCallDelta: { id: startId, argumentsDelta: initialArgs },
          });
        }
        return events;
      }
    }
    return undefined;
  });
  for (const [key, c] of calls) {
    let input: Record<string, unknown>;
    try {
      input = JSON.parse(c.args || "{}") as Record<string, unknown>;
    } catch {
      input = { raw: c.args };
    }
    yield {
      type: "tool_call",
      toolCall: { type: "tool_use", id: c.callId || key, name: c.name, input },
    };
  }
  yield { type: "done", usage: responseUsage };
}

async function* streamAnthropic(
  preset: ProviderPreset,
  apiKey: string,
  req: ChatRequest,
  fetchFn: FetchFn,
  signal?: AbortSignal,
): AsyncGenerator<StreamEvent> {
  const toAnthropic = (m: Msg): Record<string, unknown> => {
    const blocks: unknown[] = [];
    for (const b of m.content) {
      if (b.type === "text") blocks.push({ type: "text", text: b.text });
      else if (b.type === "hint") blocks.push({ type: "text", text: b.hint });
      else if (b.type === "tool_use")
        blocks.push({
          type: "tool_use",
          id: b.id,
          name: b.name,
          input: b.input,
        });
      else if (b.type === "tool_result") {
        if (typeof b.output === "string") {
          blocks.push({
            type: "tool_result",
            tool_use_id: b.id,
            content: b.output,
          });
        } else {
          const content: unknown[] = [];
          for (const sub of b.output) {
            if (sub.type === "text") {
              if (sub.text) content.push({ type: "text", text: sub.text });
            } else if (sub.type === "image") {
              const src = sub.source;
              content.push({
                type: "image",
                source:
                  src.type === "url"
                    ? { type: "url", url: src.url }
                    : {
                        type: "base64",
                        media_type: src.media_type ?? "image/png",
                        data: src.data,
                      },
              });
            }
          }
          blocks.push({
            type: "tool_result",
            tool_use_id: b.id,
            content,
          });
        }
      }
    }
    return {
      role: m.role === "system" ? "user" : m.role,
      content:
        blocks.length === 1 && (blocks[0] as { type: string }).type === "text"
          ? (blocks[0] as { text: string }).text
          : blocks,
    };
  };
  const res = await fetchFn(
    `${preset.baseUrl.replace(/\/$/, "")}/v1/messages`,
    {
      method: "POST",
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: req.model,
        ...(req.system ? { system: req.system } : {}),
        messages: req.messages
          .filter((m) => m.role !== "system")
          .map(toAnthropic),
        max_tokens: req.maxTokens ?? 4096,
        stream: true,
        ...(req.tools || req.nativeSearch === "anthropic"
          ? {
              tools: [
                ...(req.tools ?? []).map((t) => ({
                  name: t.name,
                  description: t.description ?? "",
                  input_schema: t.parameters,
                })),
                ...(req.nativeSearch === "anthropic"
                  ? [
                      {
                        type: "web_search_20250305",
                        name: "web_search",
                        max_uses: 3,
                      },
                    ]
                  : []),
              ],
            }
          : {}),
      }),
      ...(signal ? { signal } : {}),
    },
  );
  if (!res.ok || !res.body) {
    throw httpError(
      "anthropic messages failed",
      res.status,
      await res.text().catch(() => ""),
      res.headers?.get?.("retry-after"),
    );
  }
  const blocks = new Map<number, { id: string; name: string; json: string }>();
  let usage: StreamEvent["usage"];
  yield* parseSse(res.body, (data) => {
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(data) as Record<string, unknown>;
    } catch {
      return undefined;
    }
    const type = String(json.type ?? "");
    if (type === "content_block_delta") {
      const delta = (json.delta ?? {}) as Record<string, unknown>;
      const idx = Number(json.index ?? 0);
      if (delta.type === "citations_delta") {
        const link = sourceLink(
          (delta.citation as Record<string, unknown> | undefined)?.url,
        );
        if (link) return { type: "text_delta", text: link };
      }
      if (delta.type === "text_delta" && typeof delta.text === "string") {
        return { type: "text_delta", text: delta.text };
      }
      if (
        delta.type === "thinking_delta" &&
        typeof delta.thinking === "string"
      ) {
        return { type: "thinking_delta", text: delta.thinking };
      }
      if (
        delta.type === "input_json_delta" &&
        typeof delta.partial_json === "string"
      ) {
        const cur = blocks.get(idx);
        if (!cur) return undefined; // Hosted tool inputs never run locally.
        cur.json += delta.partial_json;
        blocks.set(idx, cur);
        if (delta.partial_json) {
          return {
            type: "tool_call_delta",
            toolCallDelta: {
              id: cur.id,
              argumentsDelta: delta.partial_json,
            },
          } satisfies StreamEvent;
        }
      }
    }
    if (type === "content_block_start") {
      const block = (json.content_block ?? {}) as Record<string, unknown>;
      if (block.type === "tool_use") {
        blocks.set(Number(json.index ?? 0), {
          id: String(block.id ?? ""),
          name: String(block.name ?? ""),
          json: "",
        });
        return {
          type: "tool_call_start",
          toolCallStart: {
            id: String(block.id ?? ""),
            name: String(block.name ?? ""),
          },
        } satisfies StreamEvent;
      }
    }
    if (type === "message_start") {
      const u = ((json.message ?? {}) as Record<string, unknown>).usage as
        Record<string, number> | undefined;
      if (u)
        usage = { inputTokens: u.input_tokens, outputTokens: u.output_tokens };
    }
    return undefined;
  });
  for (const b of blocks.values()) {
    if (!b.id) continue;
    let input: Record<string, unknown>;
    try {
      input = JSON.parse(b.json || "{}") as Record<string, unknown>;
    } catch {
      input = { raw: b.json };
    }
    yield {
      type: "tool_call",
      toolCall: { type: "tool_use", id: b.id, name: b.name, input },
    };
  }
  yield { type: "done", usage };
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

export { msgText };
