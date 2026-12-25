import { modelUsage } from "./usage.ts";
import { formatSourceLinks, sourceLink } from "../native-search.ts";
import type { ToolUseBlock } from "../../agentscope/message.ts";
import type { ProviderPreset } from "../provider-catalog.ts";
import {
  openAITools,
  promoteToolMedia,
  toOpenAIContent,
  toolResults,
} from "./content.ts";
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

export async function* streamOpenAIChat(
  preset: ProviderPreset,
  apiKey: string,
  req: ChatRequest,
  fetchFn: FetchFn = fetch,
  signal?: AbortSignal,
): AsyncGenerator<StreamEvent> {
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
    const content = toOpenAIContent(m);
    const hasContent =
      (typeof content === "string" && content.length > 0) ||
      (Array.isArray(content) && content.length > 0);
    // Tool-result messages are represented by the standalone role: "tool"
    // entries above. Sending their holder again as an empty user/assistant
    // message violates the Chat Completions schema and breaks tool follow-up
    // turns on stricter providers.
    if (!hasContent && uses.length === 0) continue;
    messages.push({
      role: m.role,
      ...(hasContent ? { content } : {}),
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
      stream_options: { include_usage: true },
      ...(req.temperature !== undefined
        ? { temperature: req.temperature }
        : {}),
      ...(req.maxTokens !== undefined ? { max_tokens: req.maxTokens } : {}),
      ...(req.tools ? { tools: openAITools(req.tools) } : {}),
      ...(req.thinking
        ? thinkingBodyParams(
            req.thinking,
            req.thinkingControl ?? defaultThinkingControl(),
            "openai_chat",
          )
        : {}),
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
      await readResponseTextLimited(res).catch(() => ""),
      res.headers?.get?.("retry-after"),
    );
  }
  const toolAcc = new Map<number, { id: string; name: string; args: string }>();
  const sources = new Set<string>();
  const toolStarted = new Set<number>();
  let usage: StreamEvent["usage"];
  let finished = false;
  const done = yield* parseSse(res.body, (data) => {
    const json = parseFrame(data);
    if (json.usage && typeof json.usage === "object") {
      usage = modelUsage(json.usage as Record<string, unknown>, "chat");
    }
    const info = json.search_info as Record<string, unknown> | undefined;
    if (
      req.nativeSearch === "dashscope" &&
      Array.isArray(info?.search_results)
    ) {
      for (const hit of info.search_results) {
        const link = sourceLink(hit?.url, hit?.title);
        if (link) sources.add(link);
      }
    }
    const choices = json.choices as Array<Record<string, unknown>> | undefined;
    const choice = choices?.[0];
    if (!choice) return undefined;
    if (choice.finish_reason != null) {
      if (!["stop", "tool_calls"].includes(String(choice.finish_reason)))
        throw new ModelStreamError("incomplete", String(choice.finish_reason));
      finished = true;
    }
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
  checkEnd(done || finished, signal);
  if (sources.size)
    yield { type: "text_delta", text: formatSourceLinks(sources) };
  yield* completedCalls(toolAcc.values());
  yield { type: "done", usage };
}
