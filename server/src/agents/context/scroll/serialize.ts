// Port of agents/context/scroll/serialize.py, plus the
// tool_message_utils helpers it uses (dump_block / flatten_output /
// media_ref). Stored blocks use AgentScope dump shapes
// (tool_call / data) so history databases stay interop-compatible
// with the Python writer.
import type {
  ContentBlock,
  Msg,
  ToolResultBlock,
} from "../../../agentscope/message.ts";
import { emptyLogEntry, type LogEntry } from "../types.ts";

type JsonRecord = Record<string, unknown>;

export const MESSAGE_TAG_KEY = "qwenpaw_tag";
export const TOOL_CALL_EXTRAS_METADATA_KEY = "_qwenpaw_tool_call_extras";

const OPEN = "[⟦〚]";
const CLOSE = "[⟧〛]";
const HEADLINE_RE = new RegExp(
  `^[ \\t]*(?:<!--)?[ \\t]*${OPEN}[ \\t]*(.+?)[ \\t]*${CLOSE}[ \\t]*(?:-->)?[ \\t]*$`,
  "m",
);
const TRAILING_HEADLINE_RE = new RegExp(
  `(?:<!--[ \t]*${OPEN}|(?:^|\n)[ \t]*${OPEN})[^\r\n]*(?![\\s\\S])`,
);
const LEGACY_START_RE = new RegExp(`<!--\\s*${OPEN}`);
const PLAIN_START_RE = new RegExp(`(?:^|\\n)[ \\t]*${OPEN}`);
const LEGACY_CLOSE_RE = new RegExp(`${CLOSE}\\s*-->`);
const PLAIN_CLOSE_RE = new RegExp(CLOSE);
const HEADLINE_MAX = 2000;

export interface HeadlineDeltaState {
  pending: string;
  suppressing: boolean;
  legacyComment: boolean;
}

export function newHeadlineDeltaState(): HeadlineDeltaState {
  return { pending: "", suppressing: false, legacyComment: false };
}

export function extractHeadline(
  text: string | null | undefined,
): string | null {
  if (text) {
    const match = HEADLINE_RE.exec(text);
    if (match && match[1]!.trim()) {
      return Array.from(match[1]!.trim()).slice(0, HEADLINE_MAX).join("");
    }
  }
  return null;
}

export function stripHeadline(
  text: string | null | undefined,
): string | null | undefined {
  if (!text) return text;
  let match = HEADLINE_RE.exec(text);
  if (!match || !match[1]!.trim()) {
    match = TRAILING_HEADLINE_RE.exec(text);
    if (!match) return text;
  }
  const start = match.index;
  const end = start + match[0].length;
  const cleaned = (text.slice(0, start) + text.slice(end)).replace(
    /\n{3,}/g,
    "\n\n",
  );
  return cleaned.trim();
}

function possibleLegacyStartPrefix(value: string): boolean {
  const marker = "<!--";
  if (value.length < marker.length) return marker.startsWith(value);
  return value.startsWith(marker) && !value.slice(marker.length).trim();
}

function possibleLegacyClosePrefix(value: string): boolean {
  if (!value || (!value.startsWith("⟧") && !value.startsWith("〛"))) {
    return false;
  }
  const suffix = value.slice(1);
  let markerStart = suffix.length;
  for (let i = 0; i < suffix.length; i++) {
    if (!/\s/.test(suffix[i] as string)) {
      markerStart = i;
      break;
    }
  }
  return "-->".startsWith(suffix.slice(markerStart));
}

export function stripHeadlineDelta(
  text: string,
  stateIn?: HeadlineDeltaState,
): [string, HeadlineDeltaState] {
  const state = stateIn ?? newHeadlineDeltaState();
  text = state.pending + text;
  state.pending = "";
  const visible: string[] = [];
  while (text) {
    if (state.suppressing) {
      const closeRe = state.legacyComment ? LEGACY_CLOSE_RE : PLAIN_CLOSE_RE;
      const close = closeRe.exec(text);
      if (close !== null) {
        text = text.slice(close.index + close[0].length);
        state.suppressing = false;
        state.legacyComment = false;
        continue;
      }
      if (state.legacyComment) {
        const closeStart = Math.max(
          text.lastIndexOf("⟧"),
          text.lastIndexOf("〛"),
        );
        if (
          closeStart >= 0 &&
          possibleLegacyClosePrefix(text.slice(closeStart))
        ) {
          state.pending = text.slice(closeStart);
        }
      }
      return [visible.join(""), state];
    }
    const legacy = LEGACY_START_RE.exec(text);
    const plain = PLAIN_START_RE.exec(text);
    const starts: Array<{ start: number; end: number; isLegacy: boolean }> = [];
    if (legacy)
      starts.push({
        start: legacy.index,
        end: legacy.index + legacy[0].length,
        isLegacy: true,
      });
    if (plain)
      starts.push({
        start: plain.index,
        end: plain.index + plain[0].length,
        isLegacy: false,
      });
    if (starts.length > 0) {
      starts.sort((a, b) => a.start - b.start);
      const chosen = starts[0]!;
      visible.push(text.slice(0, chosen.start));
      text = text.slice(chosen.end);
      state.suppressing = true;
      state.legacyComment = chosen.isLegacy;
      continue;
    }
    const prefixStart = text.lastIndexOf("<");
    if (
      prefixStart >= 0 &&
      possibleLegacyStartPrefix(text.slice(prefixStart))
    ) {
      visible.push(text.slice(0, prefixStart));
      state.pending = text.slice(prefixStart);
      return [visible.join(""), state];
    }
    visible.push(text);
    break;
  }
  return [visible.join(""), state];
}

export function flushHeadlineDelta(state: HeadlineDeltaState): string {
  const visible = state.suppressing ? "" : state.pending;
  state.pending = "";
  state.suppressing = false;
  state.legacyComment = false;
  return visible;
}

// --- tool_message_utils dump helpers (AgentScope shapes) ---

function dumpSource(source: unknown): JsonRecord {
  if (typeof source === "string") {
    return { type: "url", url: source };
  }
  if (typeof source !== "object" || source === null) return {};
  const rec = source as JsonRecord;
  const out: JsonRecord = { type: rec["type"] };
  if (rec["type"] === "url") out["url"] = rec["url"];
  if (rec["type"] === "base64") out["data"] = rec["data"];
  if (rec["media_type"] !== undefined) out["media_type"] = rec["media_type"];
  return out;
}

export function dumpBlock(block: ContentBlock): JsonRecord {
  switch (block.type) {
    case "text":
      return { type: "text", text: block.text };
    case "thinking":
      return { type: "thinking", thinking: block.thinking };
    case "hint":
      return { type: "hint", hint: block.hint };
    case "tool_use": {
      const out: JsonRecord = {
        type: "tool_call",
        id: block.id,
        name: block.name,
        input: block.input,
      };
      if (block.state !== undefined) out["state"] = block.state;
      return out;
    }
    case "tool_result": {
      const out: JsonRecord = dumpToolResult(block);
      return out;
    }
    case "image":
    case "audio":
    case "video":
    case "file": {
      const out: JsonRecord = {
        type: "data",
        source: dumpSource(block.source),
      };
      if (block.filename) out["name"] = block.filename;
      return out;
    }
  }
}

function dumpToolResult(block: ToolResultBlock): JsonRecord {
  const metadata = (block as unknown as JsonRecord)["metadata"] as
    JsonRecord | undefined;
  const out: JsonRecord = {
    type: "tool_result",
    id: block.id,
  };
  if (block.name !== undefined) out["name"] = block.name;
  out["output"] = Array.isArray(block.output)
    ? block.output.map((b) => dumpBlock(b))
    : block.output;
  if (block.state !== undefined) out["state"] = block.state;
  if (metadata !== undefined) out["metadata"] = metadata;
  return out;
}

export function mediaRef(dump: JsonRecord): string | null {
  if (dump["type"] !== "data") return null;
  const src = (dump["source"] as JsonRecord | undefined) ?? {};
  const mediaType =
    typeof src["media_type"] === "string" ? (src["media_type"] as string) : "";
  let kind = mediaType.includes("/") ? mediaType.split("/")[0]! : "file";
  if (!["image", "audio", "video"].includes(kind)) kind = "file";
  const url = src["url"];
  const ref =
    src["type"] === "url" &&
    !(typeof url === "string" && url.slice(0, 5).toLowerCase() === "data:")
      ? String(url ?? "")
      : `<${mediaType || "binary"}>`;
  const name = dump["name"];
  if (typeof name === "string" && name && ref) {
    return `[${kind}: ${name} — ${ref}]`;
  }
  return `[${kind}: ${typeof name === "string" && name ? name : ref || "?"}]`;
}

export function flattenOutput(
  output: string | ContentBlock[] | null | undefined,
): string | null {
  if (output === null || output === undefined) return null;
  if (typeof output === "string") return output;
  const parts: string[] = [];
  for (const block of output) {
    const dump = dumpBlock(block);
    const text = dump["text"];
    if (typeof text === "string" && text) {
      parts.push(text);
    } else {
      const ref = mediaRef(dump);
      if (ref) parts.push(ref);
    }
  }
  return parts.length > 0 ? parts.join("\n") : null;
}

function stateValue(state: unknown): string | null {
  if (state === null || state === undefined) return null;
  if (typeof state === "string") return state;
  const rec = state as JsonRecord;
  const value = rec["value"] ?? rec["name"];
  return value === undefined || value === null ? String(state) : String(value);
}

function msgTextContent(msg: Msg): string {
  let text = "";
  for (const block of msg.content) {
    if (block.type === "text") text += block.text;
  }
  return text;
}

export function msgToEntries(msg: Msg): LogEntry[] {
  const nonResult = msg.content.filter((b) => b.type !== "tool_result");
  const results = msg.content.filter(
    (b): b is ToolResultBlock => b.type === "tool_result",
  );
  const createdAt = msg.timestamp ?? null;
  const entries: LogEntry[] = [];
  if (nonResult.length > 0 || results.length === 0) {
    let name: string | null = null;
    let toolCallId: string | null = null;
    let toolInput: unknown = null;
    for (const block of nonResult) {
      if (block.type === "tool_use") {
        name = block.name ?? null;
        toolCallId = block.id ?? null;
        toolInput = block.input ?? null;
      }
    }
    const dumped = nonResult.map((b) => dumpBlock(b));
    let text = msgTextContent(msg);
    const headline = msg.role === "assistant" ? extractHeadline(text) : null;
    const media = dumped
      .map((d) => mediaRef(d))
      .filter((r): r is string => r !== null);
    if (media.length > 0) {
      const joined = media.join("\n");
      text = text ? `${text}\n${joined}`.trim() : joined;
    }
    const persistedMetadata: JsonRecord = {};
    const msgMeta = msg.metadata;
    if (msgMeta) {
      const tag = msgMeta[MESSAGE_TAG_KEY];
      if (tag) persistedMetadata[MESSAGE_TAG_KEY] = String(tag);
      const extras = msgMeta[TOOL_CALL_EXTRAS_METADATA_KEY];
      if (
        typeof extras === "object" &&
        extras !== null &&
        !Array.isArray(extras)
      ) {
        persistedMetadata[TOOL_CALL_EXTRAS_METADATA_KEY] = JSON.parse(
          JSON.stringify(extras),
        ) as JsonRecord;
      }
    }
    entries.push(
      emptyLogEntry({
        kind: msg.role === "assistant" ? "model_turn" : "context_msg",
        role: msg.role,
        name,
        content: text,
        toolCallId,
        toolInput,
        headline,
        blocks: dumped.length > 0 ? dumped : null,
        metadata: persistedMetadata,
        createdAt,
      }),
    );
  }
  for (const block of results) {
    const blockMetadata = (block as unknown as JsonRecord)["metadata"] as
      JsonRecord | undefined;
    entries.push(
      emptyLogEntry({
        kind: "tool_result",
        role: msg.role,
        name: block.name ?? null,
        content: flattenOutput(block.output),
        toolCallId: block.id ?? null,
        toolState: stateValue(block.state),
        blocks: [dumpBlock(block)],
        metadata:
          typeof blockMetadata === "object" &&
          blockMetadata !== null &&
          !Array.isArray(blockMetadata)
            ? { ...blockMetadata }
            : {},
        createdAt,
      }),
    );
  }
  return entries;
}
