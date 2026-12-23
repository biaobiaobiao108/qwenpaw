import { redactSecrets } from "../agents/context/scroll/continuation-summary.ts";
import type { Msg } from "./message.ts";

export const PLAN_KEY = "qwenpaw_pending_plan";

// Keep original requests and tool outcomes when the summary model is unavailable.
// Never replay raw tool output, arguments, or hidden reasoning as user text.
export function fallbackSummary(
  messages: Msg[],
  previous: string | null,
  budget: number,
): string {
  const label =
    "Truncated history, background only. Follow the latest live request.\n";
  const entries: string[] = [];
  let used = 0;
  const prior = previous
    ? redactSecrets(previous).slice(0, Math.floor(budget / 3))
    : "";
  const available = budget - label.length - prior.length - 2;
  for (let i = messages.length - 1; i >= 0 && used < available; i--) {
    const msg = messages[i]!;
    if (msg.role !== "user" || msg.name === "memory") continue;
    for (const block of msg.content) {
      const line =
        block.type === "text"
          ? "User: " + redactSecrets(block.text).trim()
          : block.type === "tool_result"
            ? "Tool: " +
              redactSecrets(block.name ?? "unknown") +
              " " +
              (block.state ?? "unknown")
            : "";
      if (!line) continue;
      const size = Math.min(640, available - used - 1);
      if (size < 12) break;
      const excerpt = line.length > size ? line.slice(0, size - 1) + "…" : line;
      entries.unshift(excerpt);
      used += excerpt.length + 1;
    }
  }
  return [label, prior, ...entries].filter(Boolean).join("\n").slice(0, budget);
}
