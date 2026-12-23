import { formatSourceLinks, sourceLink } from "../native-search.ts";
import { toolResultText } from "../../agentscope/message.ts";
import type { Msg } from "../../agentscope/message.ts";
import type { ProviderPreset } from "../provider-catalog.ts";
import { promoteToolMediaResponses, toolResults } from "./content.ts";
import {
  checkEnd,
  completedCalls,
  parseFrame,
  parseSse,
  readResponseTextLimited,
} from "./sse.ts";
import { defaultThinkingControl, thinkingBodyParams } from "../thinking.ts";
import {
  httpError,
  ModelStreamError,
  type ChatRequest,
  type FetchFn,
  type StreamEvent,
} from "./types.ts";

// Responses input items use Responses-native content types:
// `input_text` for text and `input_image` with a plain string
// `image_url`. The Chat Completions shapes (`text`, `image_url`
// objects) are rejected by strict Responses endpoints with
// "this content type requires a native Responses target".
function toResponsesContent(msg: Msg): unknown {
  const parts: unknown[] = [];
  for (const b of msg.content) {
    switch (b.type) {
      case "text":
        parts.push({ type: "input_text", text: b.text });
        break;
      case "hint":
        parts.push({ type: "input_text", text: b.hint });
        break;
      case "image":
        parts.push({
          type: "input_image",
          image_url:
            b.source.type === "url"
              ? b.source.url
              : `data:${b.source.media_type ?? "image/png"};base64,${b.source.data}`,
        });
        break;
      default:
        break;
    }
  }
  if (
    parts.length === 1 &&
    (parts[0] as { type: string }).type === "input_text"
  ) {
    return (parts[0] as { text: string }).text;
  }
  return parts;
}

export function toResponsesInput(req: ChatRequest): unknown[] {
  const out: unknown[] = [];
  for (const m of req.messages) {
    const content = toResponsesContent(m);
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
        // Tool-result images cannot ride in function_call_output on
        // strict gateways, so promote them to a following user
        // message (mirrors the Chat client's promoteToolMedia).
        const part = toolResults({ ...m, content: [b] })[0];
        const promo = part ? promoteToolMediaResponses(part.media) : [];
        if (promo.length > 0) {
          out.push({ role: "user", content: promo });
        }
      }
    }
  }
  return out;
}

export async function* streamResponses(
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
      ...(req.temperature !== undefined
        ? { temperature: req.temperature }
        : {}),
      ...(req.thinking
        ? thinkingBodyParams(
            req.thinking,
            req.thinkingControl ?? defaultThinkingControl(),
            "openai_responses",
          )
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
      await readResponseTextLimited(res).catch(() => ""),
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
  let finished = false;
  const searchSources = new Set<string>();
  let annotationEmitted = false;
  const collectSources = (item: Record<string, unknown>): void => {
    const action = item.action as Record<string, unknown> | undefined;
    const sources = action?.sources;
    if (!Array.isArray(sources)) return;
    for (const s of sources) {
      const src = s as Record<string, unknown>;
      const link = sourceLink(src?.url, src?.title);
      if (link) searchSources.add(link);
    }
  };
  const done = yield* parseSse(res.body, (data) => {
    const json = parseFrame(data);
    const type = String(json.type ?? "");
    if (
      type === "response.output_text.delta" &&
      typeof json.delta === "string"
    ) {
      return { type: "text_delta", text: json.delta };
    }
    if (
      type === "response.reasoning_summary_text.delta" &&
      typeof json.delta === "string" &&
      json.delta
    ) {
      return { type: "thinking_delta", text: json.delta };
    }
    if (type === "response.completed") {
      const status = (json.response as Record<string, unknown>)?.status;
      if (status && status !== "completed")
        throw new ModelStreamError("incomplete", String(status));
      finished = true;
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
      const link = sourceLink(citation?.url, citation?.title);
      if (link) {
        annotationEmitted = true;
        return { type: "text_delta", text: link };
      }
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
      const empty = !cur.args;
      cur.args = json.arguments;
      if (empty) {
        return {
          type: "tool_call_delta",
          toolCallDelta: {
            id: cur.callId || key,
            argumentsDelta: json.arguments,
          },
        } satisfies StreamEvent;
      }
    }
    if (type === "response.output_item.done") {
      const item = json.item as Record<string, unknown>;
      if (item?.type === "web_search_call") collectSources(item);
      if (item?.type === "function_call") {
        if (item.status && item.status !== "completed")
          throw new ModelStreamError("incomplete", "unfinished function call");
        const key = callFor(
          String(item.id ?? ""),
          String(item.call_id ?? ""),
          String(item.name ?? ""),
        );
        if (typeof item.arguments === "string")
          calls.get(key)!.args = item.arguments;
      }
    }
    if (type === "response.output_item.added") {
      const item = (json.item ?? {}) as Record<string, unknown>;
      if (item.type === "web_search_call") collectSources(item);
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
  checkEnd(done || finished, signal);
  if (searchSources.size > 0 && !annotationEmitted) {
    yield {
      type: "text_delta",
      text: formatSourceLinks(searchSources),
    };
  }
  yield* completedCalls(
    Array.from(calls.values(), (c) => ({
      id: c.callId,
      name: c.name,
      args: c.args,
    })),
  );
  yield { type: "done", usage: responseUsage };
}
