import { sourceLink } from "../native-search.ts";
import type { Msg } from "../../agentscope/message.ts";
import type { ProviderPreset } from "../provider-catalog.ts";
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

export async function* streamAnthropic(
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
  const thinkingParams = req.thinking
    ? thinkingBodyParams(
        req.thinking,
        req.thinkingControl ?? defaultThinkingControl(),
        "anthropic",
      )
    : {};
  const thinkingBudget = (
    thinkingParams["thinking"] as { budget_tokens?: number } | undefined
  )?.budget_tokens;
  const maxTokens =
    thinkingBudget !== undefined
      ? Math.max(req.maxTokens ?? 4096, thinkingBudget + 1024)
      : (req.maxTokens ?? 4096);
  const res = await fetchFn(
    // Mirror anthropicBaseUrl in probe.ts: a base URL already ending in
    // /v1 (the common OpenAI-style shape users paste) must not double up.
    `${preset.baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "")}/v1/messages`,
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
        max_tokens: maxTokens,
        stream: true,
        ...thinkingParams,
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
      await readResponseTextLimited(res).catch(() => ""),
      res.headers?.get?.("retry-after"),
    );
  }
  const blocks = new Map<number, { id: string; name: string; json: string }>();
  const openTools = new Set<number>();
  let usage: StreamEvent["usage"];
  let finished = false;
  const done = yield* parseSse(res.body, (data) => {
    const json = parseFrame(data);
    const type = String(json.type ?? "");
    if (type === "content_block_delta") {
      const delta = (json.delta ?? {}) as Record<string, unknown>;
      const idx = Number(json.index ?? 0);
      if (delta.type === "citations_delta") {
        const citation = delta.citation as Record<string, unknown> | undefined;
        const link = sourceLink(citation?.url, citation?.title);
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
    if (type === "content_block_stop")
      openTools.delete(Number(json.index ?? 0));
    if (type === "content_block_start") {
      const block = (json.content_block ?? {}) as Record<string, unknown>;
      if (block.type === "tool_use") {
        openTools.add(Number(json.index ?? 0));
        blocks.set(Number(json.index ?? 0), {
          id: String(block.id ?? ""),
          name: String(block.name ?? ""),
          json:
            block.input && Object.keys(block.input).length
              ? JSON.stringify(block.input)
              : "",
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
    if (type === "message_stop") finished = true;
    if (type === "message_delta") {
      const reason = (json.delta as Record<string, unknown>)?.stop_reason;
      if (
        reason &&
        !["end_turn", "tool_use", "stop_sequence"].includes(String(reason))
      )
        throw new ModelStreamError("incomplete", String(reason));
      const u = json.usage as Record<string, number> | undefined;
      if (u)
        usage = {
          inputTokens: u.input_tokens ?? usage?.inputTokens,
          outputTokens: u.output_tokens ?? usage?.outputTokens,
        };
    }
    if (type === "message_start") {
      const u = ((json.message ?? {}) as Record<string, unknown>).usage as
        Record<string, number> | undefined;
      if (u)
        usage = { inputTokens: u.input_tokens, outputTokens: u.output_tokens };
    }
    return undefined;
  });
  checkEnd((done || finished) && !openTools.size, signal);
  yield* completedCalls(
    Array.from(blocks.values(), (b) => ({
      id: b.id,
      name: b.name,
      args: b.json || "{}",
    })),
  );
  yield { type: "done", usage };
}
