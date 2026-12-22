// Port of agents/utils/context_stats.py + as_msg_handler.py +
// as_msg_stat.py: per-message token statistics for /history.
// Python operates on AgentScope dump blocks (tool_call/data); TS
// messages are internal blocks (tool_use/media kinds), with the
// legacy "data" dump shape tolerated for stored payloads.
import type { ContentBlock, Msg } from "../../agentscope/message.ts";
import { TRUNCATION_NOTICE_MARKER } from "../tools/utils.ts";
import {
  estimateDataUrlTokens,
  estimateInlineMediaTokensAsync,
  iterDataUrlSpans,
} from "./media-token-estimate.ts";

type JsonRecord = Record<string, unknown>;

export class EstimatedTokenCounter {
  readonly estimateDivisor: number;
  constructor(estimateDivisor = 4) {
    if (estimateDivisor <= 0) {
      throw new Error("estimate_divisor cannot be zero");
    }
    this.estimateDivisor = estimateDivisor;
  }

  count(text: string): number {
    if (!text) return 0;
    return Math.trunc(
      Buffer.byteLength(text, "utf8") / this.estimateDivisor + 0.5,
    );
  }
}

export interface BlockStat {
  blockType: string;
  text: string;
  tokenCount: number;
  toolName: string;
  toolInput: string;
  toolOutput: string;
  mediaUrl: string;
}

export interface MsgStat {
  name: string;
  role: string;
  content: BlockStat[];
  timestamp: string;
  metadata: Record<string, unknown>;
}

const MAX_BLOCK_TEXT_PREVIEW_LENGTH = 100;

function truncateText(text: string, maxLength: number): string {
  const flat = text.replace(/\n/g, " ");
  if (flat.length <= maxLength) return flat;
  return `${flat.slice(0, maxLength)}...`;
}

function formatBlock(stat: BlockStat, maxLength: number): string {
  if (stat.blockType === "text") {
    if (!stat.text) return "";
    return `[text]: ${truncateText(stat.text, maxLength)}`;
  }
  if (stat.blockType === "thinking") {
    if (!stat.text) return "";
    return `[think]: ${truncateText(stat.text, maxLength)}`;
  }
  if (["image", "audio", "video", "file"].includes(stat.blockType)) {
    return `[${stat.blockType}]: ${stat.mediaUrl}`;
  }
  if (stat.blockType === "tool_use" || stat.blockType === "tool_call") {
    return `[tool_call]: ${stat.toolName} params=${truncateText(stat.toolInput, maxLength)}`;
  }
  if (stat.blockType === "tool_result") {
    if (!stat.toolOutput) return "";
    const display = stat.toolOutput.split(TRUNCATION_NOTICE_MARKER)[0] ?? "";
    return `[tool_result]: ${stat.toolName} output=${truncateText(display, maxLength)}`;
  }
  return "";
}

export function msgStatPreview(stat: MsgStat): string {
  const blocks = stat.content
    .map((block) => formatBlock(block, MAX_BLOCK_TEXT_PREVIEW_LENGTH))
    .filter((text) => text !== "");
  const header = `${stat.name || stat.role}:`;
  return [header, ...blocks].join("\n");
}

export function msgStatTotalTokens(stat: MsgStat): number {
  return stat.content.reduce((sum, block) => sum + block.tokenCount, 0);
}

function emptyBlock(blockType: string): BlockStat {
  return {
    blockType,
    text: "",
    tokenCount: 0,
    toolName: "",
    toolInput: "",
    toolOutput: "",
    mediaUrl: "",
  };
}

async function countTextWithDataUrls(
  text: string,
  counter: EstimatedTokenCounter,
): Promise<number> {
  const spans = iterDataUrlSpans(text);
  if (spans.length === 0) return counter.count(text);
  let total = 0;
  let last = 0;
  for (const span of spans) {
    if (span.start > last) {
      total += counter.count(text.slice(last, span.start));
    }
    total += await estimateInlineMediaTokensAsync(span.mediaType, span.payload);
    last = span.end;
  }
  if (last < text.length) total += counter.count(text.slice(last));
  return total;
}

function asRecord(value: unknown): JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : {};
}

async function tokensFromSource(source: unknown): Promise<number> {
  if (typeof source !== "object" || source === null || Array.isArray(source)) {
    return 10;
  }
  const rec = source as JsonRecord;
  if (rec["type"] === "base64") {
    return await estimateInlineMediaTokensAsync(
      String(rec["media_type"] ?? ""),
      String(rec["data"] ?? ""),
    );
  }
  const url = String(rec["url"] ?? "");
  if (!url) return 10;
  const dataUrlTokens = estimateDataUrlTokens(url);
  if (dataUrlTokens !== null) return dataUrlTokens;
  return countTextWithDataUrls(url, new EstimatedTokenCounter());
}

function displayMediaType(blockType: string, source: JsonRecord): string {
  if (blockType !== "data") return blockType;
  const mediaType = String(source["media_type"] ?? "");
  for (const prefix of ["image", "audio", "video"]) {
    if (mediaType.startsWith(`${prefix}/`)) return prefix;
  }
  return blockType;
}

async function formatToolResultOutput(
  output: unknown,
  counter: EstimatedTokenCounter,
): Promise<[string, number]> {
  if (typeof output === "string") {
    return [output, await countTextWithDataUrls(output, counter)];
  }
  if (!Array.isArray(output)) return ["", 0];
  const textualParts: string[] = [];
  let totalTokenCount = 0;
  for (const rawBlock of output) {
    if (
      typeof rawBlock !== "object" ||
      rawBlock === null ||
      Array.isArray(rawBlock) ||
      !("type" in rawBlock)
    ) {
      console.warn(
        `Invalid block: ${JSON.stringify(rawBlock)}, expected a dict with 'type' key, skipped.`,
      );
      continue;
    }
    const block = rawBlock as JsonRecord;
    const blockType = String(block["type"]);
    try {
      if (blockType === "text") {
        const text = String(block["text"] ?? "");
        textualParts.push(text);
        totalTokenCount += await countTextWithDataUrls(text, counter);
      } else if (
        ["image", "audio", "video", "file", "data"].includes(blockType)
      ) {
        const source = asRecord(block["source"]);
        totalTokenCount += await tokensFromSource(source);
        const url = String(source["url"] ?? "");
        const shown = displayMediaType(blockType, source);
        textualParts.push(`[${shown}] ${url}`);
      } else {
        console.warn(
          `Unsupported block type '${blockType}' in tool result, skipped.`,
        );
      }
    } catch (err) {
      console.warn(
        `Failed to process block ${JSON.stringify(block)}: ${err instanceof Error ? err.message : String(err)}, skipped.`,
      );
    }
  }
  return [textualParts.join("\n"), totalTokenCount];
}

export async function statMessage(
  message: Msg,
  counter: EstimatedTokenCounter,
): Promise<MsgStat> {
  const blocks: BlockStat[] = [];
  const content = message.content as Array<ContentBlock | JsonRecord>;
  for (const rawBlock of content) {
    const block = rawBlock as JsonRecord;
    const blockType = String(block["type"] ?? "unknown");
    if (blockType === "text") {
      const text = String(block["text"] ?? "");
      blocks.push({
        ...emptyBlock(blockType),
        text,
        tokenCount: counter.count(text),
      });
    } else if (blockType === "thinking") {
      const text = String(block["thinking"] ?? "");
      blocks.push({
        ...emptyBlock(blockType),
        text,
        tokenCount: counter.count(text),
      });
    } else if (
      ["image", "audio", "video", "file", "data"].includes(blockType)
    ) {
      const source = asRecord(block["source"]);
      const url = String(source["url"] ?? "");
      blocks.push({
        ...emptyBlock(displayMediaType(blockType, source)),
        tokenCount: await tokensFromSource(source),
        mediaUrl: url,
      });
    } else if (blockType === "tool_use" || blockType === "tool_call") {
      const toolName = String(block["name"] ?? "");
      let inputStr: string;
      try {
        inputStr = JSON.stringify(block["input"] ?? "");
      } catch {
        inputStr = String(block["input"] ?? "");
      }
      blocks.push({
        ...emptyBlock(blockType),
        tokenCount: counter.count(toolName + inputStr),
        toolName,
        toolInput: inputStr,
      });
    } else if (blockType === "tool_result") {
      const toolName = String(block["name"] ?? "");
      const [formattedOutput, tokenCount] = await formatToolResultOutput(
        block["output"] ?? "",
        counter,
      );
      blocks.push({
        ...emptyBlock(blockType),
        tokenCount,
        toolName,
        toolOutput: formattedOutput,
      });
    } else {
      console.warn(`Unsupported block type ${blockType}, skipped.`);
    }
  }
  return {
    name: message.name || message.role,
    role: message.role,
    content: blocks,
    timestamp: message.timestamp ?? "",
    metadata: message.metadata ?? {},
  };
}

export async function formatHistoryStr(args: {
  context: Msg[];
  summary: string;
  counter: EstimatedTokenCounter;
  maxInputLength: number;
}): Promise<string> {
  const summaryTokens = args.counter.count(args.summary);
  const messagesDetail: MsgStat[] = [];
  for (const msg of args.context) {
    messagesDetail.push(await statMessage(msg, args.counter));
  }
  const messagesTokens = messagesDetail.reduce(
    (sum, stat) => sum + msgStatTotalTokens(stat),
    0,
  );
  const estimatedTokens = messagesTokens + summaryTokens;
  const usageRatio =
    args.maxInputLength > 0 ? (estimatedTokens / args.maxInputLength) * 100 : 0;
  const lines = messagesDetail.map((stat, index) => {
    const blocksInfo =
      stat.content.length > 0
        ? `\n    content: [${stat.content
            .map((b) => `${b.blockType}(tokens=${b.tokenCount})`)
            .join(", ")}]`
        : "";
    return (
      `[${index + 1}] **${stat.role}** (total_tokens=${msgStatTotalTokens(stat)})` +
      `${blocksInfo}\n    preview: ${msgStatPreview(stat)}`
    );
  });
  return (
    `**Conversation History**\n\n` +
    `- Total messages: ${args.context.length}\n` +
    `- Estimated tokens: ${estimatedTokens}\n` +
    `- Max input length: ${args.maxInputLength}\n` +
    `- Context usage: ${usageRatio.toFixed(1)}%\n` +
    `- Compressed summary tokens: ${summaryTokens}\n\n` +
    lines.join("\n\n")
  );
}

export function msgContentToString(msg: Msg): string {
  // Python _process_message uses str(msg.content) (repr of the block
  // list). TS equivalent: JSON of the content blocks.
  return JSON.stringify(msg.content);
}
