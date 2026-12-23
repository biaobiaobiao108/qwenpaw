import type { Msg } from "./message.ts";

export interface EstimateDeps {
  system?: string | undefined;
  summary: string | null;
  toolDefinitions: unknown;
  divisor: number;
}

function byteEstimate(parts: string[], divisor: number): number {
  const bytes = parts.reduce(
    (sum, part) => sum + Buffer.byteLength(part, "utf8"),
    0,
  );
  return Math.ceil(bytes / divisor);
}

export function estimateTokensFor(deps: EstimateDeps, messages: Msg[]): number {
  const parts: string[] = [];
  if (deps.system) parts.push(deps.system);
  if (deps.summary) parts.push(deps.summary);
  for (const m of messages) parts.push(JSON.stringify(m));
  parts.push(JSON.stringify(deps.toolDefinitions));
  return byteEstimate(parts, deps.divisor);
}

export function sanitizeToolMessagesIn(context: Msg[]): Msg[] {
  const pending = new Map<string, number>();
  for (const msg of context) {
    for (const block of msg.content) {
      if (block.type === "tool_use") {
        pending.set(block.id, (pending.get(block.id) ?? 0) + 1);
      }
    }
    msg.content = msg.content.filter((block) => {
      if (block.type !== "tool_result") return true;
      const count = pending.get(block.id) ?? 0;
      if (count <= 0) return false;
      pending.set(block.id, count - 1);
      return true;
    });
  }
  return context.filter((msg) => msg.content.length > 0);
}

export function splitContextForCompression(
  deps: EstimateDeps & { context: Msg[] },
  reserveTokens: number,
): [Msg[], Msg[]] {
  const baseEstimate = Math.ceil(
    Buffer.byteLength(
      JSON.stringify([
        deps.system ?? "",
        deps.summary ?? "",
        deps.toolDefinitions,
      ]),
      "utf8",
    ) / deps.divisor,
  );
  let msgIndex = deps.context.length - 1;
  while (msgIndex >= 0) {
    const tailBytes = deps.context
      .slice(msgIndex)
      .reduce(
        (sum, m) => sum + Buffer.byteLength(JSON.stringify(m), "utf8"),
        0,
      );
    const tailEstimate = baseEstimate + Math.ceil(tailBytes / deps.divisor);
    if (tailEstimate >= reserveTokens) break;
    msgIndex -= 1;
  }
  if (msgIndex < 0) return [[], [...deps.context]];
  return [deps.context.slice(0, msgIndex), deps.context.slice(msgIndex + 1)];
}

export function omitThinkingBlocks(
  messages: Msg[],
  omittedIds: ReadonlySet<string>,
): Msg[] {
  if (omittedIds.size === 0) return messages;
  return messages.map((msg) => ({
    ...msg,
    content: msg.content.filter(
      (b) =>
        !(b.type === "thinking" && b.id !== undefined && omittedIds.has(b.id)),
    ),
  }));
}
