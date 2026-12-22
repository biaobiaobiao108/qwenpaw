// Port of agents/context/visual_compression/pipeline/messages.py: message
// serialization and text normalization for rendered history.
// TS adaptations: AgentScope ToolCallBlock maps to ToolUseBlock (input is an
// object, serialized with Python-default-separator JSON here), and a
// DataBlock's TS type is
// the media kind itself; media_kind falls back to that type when the source
// carries no media_type.
import { ROLE_MARK_ASSISTANT, ROLE_MARK_USER } from "../config.ts";
import type { RenderedPage } from "../renderer.ts";
import { countTextTokens } from "./budget.ts";
import type {
  ContentBlock,
  DataBlock,
  Msg,
  ToolResultBlock,
} from "../../../../agentscope/message.ts";

const FRESHNESS_HINT =
  /\(file state is current in your\s+context \u2014 no need to Read it back\)/g;
const STALE_FRESHNESS_NOTE =
  "(state as of this PRIOR turn \u2014 the file may have changed since; " +
  "Read it again before editing)";

export interface MediaInventory {
  images: number;
  audio: number;
  video: number;
  files: number;
  unknown: number;
}

export function mediaKind(block: DataBlock): string {
  const mediaType = (block.source.media_type ?? "").toLowerCase();
  if (mediaType.startsWith("image/")) return "image";
  if (mediaType.startsWith("audio/")) return "audio";
  if (mediaType.startsWith("video/")) return "video";
  if (mediaType.startsWith("application/") || mediaType.startsWith("text/"))
    return "file";
  if (mediaType !== "") return "unknown";
  return block.type;
}

function isDataBlock(block: ContentBlock): block is DataBlock {
  return (
    block.type === "image" ||
    block.type === "audio" ||
    block.type === "video" ||
    block.type === "file"
  );
}

export function messageDataBlocks(message: Msg): DataBlock[] {
  const result: DataBlock[] = [];
  for (const block of message.content) {
    if (isDataBlock(block)) {
      result.push(block);
    } else if (block.type === "tool_result" && Array.isArray(block.output)) {
      for (const item of block.output) {
        if (isDataBlock(item)) result.push(item);
      }
    }
  }
  return result;
}

export function inspectMedia(messages: Iterable<Msg>): MediaInventory {
  const counts: Record<string, number> = {
    image: 0,
    audio: 0,
    video: 0,
    file: 0,
    unknown: 0,
  };
  for (const message of messages) {
    for (const block of messageDataBlocks(message)) {
      const kind = mediaKind(block);
      counts[kind] = (counts[kind] ?? 0) + 1;
    }
  }
  return {
    images: counts["image"] ?? 0,
    audio: counts["audio"] ?? 0,
    video: counts["video"] ?? 0,
    files: counts["file"] ?? 0,
    unknown: counts["unknown"] ?? 0,
  };
}

export function messageHasNativeMedia(message: Msg): boolean {
  return messageDataBlocks(message).length > 0;
}

export function dataBlocks(pages: Iterable<RenderedPage>): DataBlock[] {
  const result: DataBlock[] = [];
  let idx = 0;
  for (const page of pages) {
    result.push({
      type: "image",
      source: {
        type: "base64",
        data: Buffer.from(page.png).toString("base64"),
        media_type: "image/png",
      },
      filename: `visual-context-${idx + 1}.png`,
    });
    idx += 1;
  }
  return result;
}

function stateValue(state: string | undefined, fallback: string): string {
  return state ?? fallback;
}

// Python json.dumps default separators (", ", ": ") keep the rendered
// tool input byte-identical to the AgentScope string form.
export function pythonStyleJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(pythonStyleJson).join(", ")}]`;
  }
  if (value !== null && typeof value === "object") {
    const parts: string[] = [];
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined)
        parts.push(`${JSON.stringify(k)}: ${pythonStyleJson(v)}`);
    }
    return `{${parts.join(", ")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function blockText(block: ContentBlock): string {
  if (block.type === "text") return block.text;
  if (isDataBlock(block)) return `[${mediaKind(block)}]`;
  if (block.type === "tool_use") {
    return (
      `[tool_call id=${block.id} name=${block.name} ` +
      `state=${stateValue(block.state, "pending")}]\n${pythonStyleJson(block.input)}`
    );
  }
  if (block.type === "tool_result") {
    const result: ToolResultBlock = block;
    let inner: string;
    if (typeof result.output === "string") {
      inner = result.output.replace(FRESHNESS_HINT, STALE_FRESHNESS_NOTE);
    } else {
      const parts: string[] = [];
      for (const item of result.output) {
        if (item.type === "text") parts.push(item.text);
        else if (isDataBlock(item)) parts.push(`[${mediaKind(item)}]`);
      }
      inner = parts.join("\n").replace(FRESHNESS_HINT, STALE_FRESHNESS_NOTE);
    }
    return (
      `[tool_result id=${result.id} name=${result.name ?? ""} ` +
      `state=${stateValue(result.state, "running")}]\n${inner}`
    );
  }
  // Old thinking/reasoning is deliberately absent from rendered history;
  // the recent native tail retains protocol-relevant reasoning state.
  return "";
}

export function messageBody(msg: Msg): string {
  return msg.content
    .map(blockText)
    .filter((t) => t !== "")
    .join("\n\n");
}

export function messageSegments(msg: Msg): [string, string] {
  const groups: Array<[string, string[]]> = [];
  for (const block of msg.content) {
    const text = blockText(block);
    if (!text) continue;
    const role =
      block.type === "tool_result"
        ? "user"
        : msg.role === "assistant"
          ? "assistant"
          : "user";
    const last = groups[groups.length - 1];
    if (!last || last[0] !== role) groups.push([role, [text]]);
    else last[1].push(text);
  }
  const textSegments: string[] = [];
  const slotSegments: string[] = [];
  for (const [role, parts] of groups) {
    const body = parts.join("\n\n");
    const opening = `<${role}>`;
    const closing = `</${role}>`;
    const mark = role === "assistant" ? ROLE_MARK_ASSISTANT : ROLE_MARK_USER;
    textSegments.push(`${opening}\n${body}\n${closing}`);
    const slotBody = body
      .replaceAll(ROLE_MARK_USER, "\u0003")
      .replaceAll(ROLE_MARK_ASSISTANT, "\u0003");
    slotSegments.push(
      `${mark.repeat(opening.length)}\n${slotBody}\n${mark.repeat(closing.length)}`,
    );
  }
  return [textSegments.join("\n\n"), slotSegments.join("\n\n")];
}

export function estimateNativeMessageTokens(
  messages: Msg[],
  charsPerToken: number = 4.0,
): number {
  const parts: string[] = [];
  for (const msg of messages) {
    parts.push(msg.role);
    for (const block of msg.content) parts.push(blockText(block));
  }
  return countTextTokens(parts.join("\n"), charsPerToken);
}
