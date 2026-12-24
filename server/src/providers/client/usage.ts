import type { StreamEvent } from "./types.ts";

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

export function modelUsage(
  raw: Record<string, unknown>,
  protocol: "chat" | "responses" | "anthropic",
): StreamEvent["usage"] {
  const chat = protocol === "chat";
  const details = raw[chat ? "prompt_tokens_details" : "input_tokens_details"];
  const cached =
    details && typeof details === "object" && "cached_tokens" in details
      ? count(details.cached_tokens)
      : undefined;
  const read =
    protocol === "anthropic"
      ? count(raw.cache_read_input_tokens)
      : (cached ?? count(raw.prompt_cache_hit_tokens));
  const write =
    protocol === "anthropic"
      ? count(raw.cache_creation_input_tokens)
      : undefined;
  const input = count(raw[chat ? "prompt_tokens" : "input_tokens"]);
  // Anthropic reports uncached input separately. OpenAI already includes cache hits.
  const inputTokens =
    protocol === "anthropic" && input !== undefined
      ? input + (read ?? 0) + (write ?? 0)
      : input;
  return {
    inputTokens,
    outputTokens: count(raw[chat ? "completion_tokens" : "output_tokens"]),
    ...(read !== undefined || write !== undefined
      ? { cache: { read: read ?? 0, write: write ?? 0 } }
      : {}),
  };
}
