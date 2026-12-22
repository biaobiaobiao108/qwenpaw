// Port of ToolResultPruner (agents/tools/utils.py) and the
// ToolResultPruningMiddleware history pass
// (agents/middlewares.py): fresh tool outputs are capped per text
// block only when the full text was saved to the tool-results
// cache; historical results are re-pruned by tier (recent N
// tool-bearing messages at the recent byte limit, older ones at
// the old limit), with read_file .md and exempt tools keeping the
// recent limit.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  ContentBlock,
  Msg,
  ToolResultBlock,
} from "../../agentscope/message.ts";
import {
  TRUNCATION_METADATA_KEY,
  TRUNCATION_NOTICE_MARKER,
  truncateTextOutput,
} from "../tools/utils.ts";
import type { ToolResultPruningSettings } from "./light-context-config.ts";

export const TOOL_RESULT_METADATA_KEY = "qwenpaw_tool_result_metadata";

type JsonRecord = Record<string, unknown>;

export function safeFilenamePart(value: string | null | undefined): string {
  const safe = String(value ?? "")
    .replace(/[^A-Za-z0-9_.-]+/g, "_")
    .slice(0, 64)
    .replace(/^._-]+|._-]+$/g, "");
  return safe || "tool-result";
}

export function saveTextOutput(
  text: string,
  outputDir: string | null,
  nameHint?: string | null,
): string | null {
  if (!outputDir) return null;
  mkdirSync(outputDir, { recursive: true });
  const safeId = safeFilenamePart(nameHint);
  const path = join(
    outputDir,
    `${safeId}-${crypto.randomUUID().replace(/-/g, "")}.txt`,
  );
  writeFileSync(path, text, "utf8");
  return path;
}

function utf8Length(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

export class ToolResultPruner {
  private readonly outputDir: string | null;
  constructor(outputDir: string | null) {
    this.outputDir = outputDir || null;
  }

  private saveFreshText(text: string): string | null {
    try {
      const saved = saveTextOutput(text, this.outputDir);
      if (saved === null) {
        console.warn(
          "Tool result exceeds the pruning limit but no artifact " +
            "directory is configured; returning the original result",
        );
      }
      return saved;
    } catch (exc) {
      console.warn(
        `Failed to save tool result to file; returning the original result: ${exc instanceof Error ? exc.message : String(exc)}`,
      );
      return null;
    }
  }

  pruneText(
    text: string,
    args: {
      maxBytes: number;
      metadata?: JsonRecord | null;
      blockIndex?: number;
    },
  ): [string, Record<string, unknown>] {
    const blockIndex = args.blockIndex ?? 0;
    if (!text) return [text, {}];
    if (text.includes(TRUNCATION_NOTICE_MARKER)) {
      const [pruned, patch] = truncateTextOutput(text, {
        maxBytes: args.maxBytes,
        metadata: args.metadata ?? null,
        blockIndex,
      });
      return [pruned, patch as unknown as Record<string, unknown>];
    }
    const bytes = utf8Length(text);
    if (bytes <= args.maxBytes) return [text, {}];
    const savedPath = this.saveFreshText(text);
    if (savedPath === null) return [text, {}];
    const totalLines = text.split("\n").length;
    const [candidate, patch] = truncateTextOutput(text, {
      startLine: 1,
      totalLines,
      maxBytes: args.maxBytes,
      filePath: savedPath,
      fileSizeBytes: bytes,
      blockIndex,
    });
    if (!candidate.includes(TRUNCATION_NOTICE_MARKER)) return [text, {}];
    return [candidate, patch as unknown as Record<string, unknown>];
  }

  pruneOutput(
    output: string | ContentBlock[],
    args: { maxBytes: number; metadata: JsonRecord },
  ): [string | ContentBlock[], boolean] {
    if (typeof output === "string") {
      const [pruned, patch] = this.pruneText(output, args);
      mergeMetadata(args.metadata, patch);
      return [pruned, pruned !== output];
    }
    let changed = false;
    output.forEach((block, index) => {
      if (block.type !== "text") return;
      const text = block.text;
      const [pruned, patch] = this.pruneText(text, {
        ...args,
        blockIndex: index,
      });
      mergeMetadata(args.metadata, patch);
      if (pruned !== text) {
        block.text = pruned;
        changed = true;
      }
    });
    return [output, changed];
  }
}

function mergeMetadata(
  metadata: JsonRecord,
  patch: Record<string, unknown>,
): void {
  const patchByBlock = patch[TRUNCATION_METADATA_KEY];
  if (typeof patchByBlock !== "object" || patchByBlock === null) return;
  const current = metadata[TRUNCATION_METADATA_KEY];
  if (typeof current === "object" && current !== null) {
    Object.assign(current as JsonRecord, patchByBlock as JsonRecord);
  } else {
    metadata[TRUNCATION_METADATA_KEY] = { ...(patchByBlock as JsonRecord) };
  }
}

export interface PruningRuntimeConfig {
  enabled: boolean;
  recentN: number;
  oldMaxBytes: number;
  recentMaxBytes: number;
  exemptExtensions: Set<string>;
  exemptTools: Set<string>;
  pruner: ToolResultPruner;
}

export function pruningConfigFromSettings(
  settings: ToolResultPruningSettings,
  toolResultsDir: string,
  strategy: string,
): PruningRuntimeConfig {
  return {
    enabled: settings.enabled,
    recentN: settings.recentN,
    oldMaxBytes:
      strategy === "scroll" ? settings.recentMaxBytes : settings.oldMaxBytes,
    recentMaxBytes: settings.recentMaxBytes,
    exemptExtensions: new Set(settings.exemptFileExtensions),
    exemptTools: new Set(settings.exemptToolNames),
    pruner: new ToolResultPruner(toolResultsDir || null),
  };
}

function blockMetadataFor(msg: Msg, block: ToolResultBlock): JsonRecord {
  const carrier = block as unknown as JsonRecord;
  if (
    typeof carrier["metadata"] !== "object" ||
    carrier["metadata"] === null ||
    Array.isArray(carrier["metadata"])
  ) {
    const msgRec = msg as unknown as JsonRecord;
    if (typeof msgRec["metadata"] !== "object" || msgRec["metadata"] === null) {
      msgRec["metadata"] = {};
    }
    const msgMeta = msgRec["metadata"] as JsonRecord;
    if (
      typeof msgMeta[TOOL_RESULT_METADATA_KEY] !== "object" ||
      msgMeta[TOOL_RESULT_METADATA_KEY] === null
    ) {
      msgMeta[TOOL_RESULT_METADATA_KEY] = {};
    }
    const byTool = msgMeta[TOOL_RESULT_METADATA_KEY] as JsonRecord;
    if (typeof byTool[block.id] !== "object" || byTool[block.id] === null) {
      byTool[block.id] = {};
    }
    return byTool[block.id] as JsonRecord;
  }
  return carrier["metadata"] as JsonRecord;
}

function detectExemptToolIds(
  messages: Msg[],
  config: PruningRuntimeConfig,
): Set<string> {
  const exempt = new Set<string>();
  for (const msg of messages) {
    for (const block of msg.content) {
      if (block.type !== "tool_use") continue;
      if (!block.id) continue;
      const toolName = (block.name ?? "").toLowerCase();
      const rawInput = JSON.stringify(block.input ?? {}).toLowerCase();
      if (config.exemptTools.has(toolName)) {
        exempt.add(block.id);
        continue;
      }
      if (toolName === "read_file") {
        for (const ext of config.exemptExtensions) {
          if (rawInput.includes(ext)) {
            exempt.add(block.id);
            break;
          }
        }
      }
    }
  }
  return exempt;
}

export function pruneHistoryToolResults(
  messages: Msg[],
  config: PruningRuntimeConfig,
): void {
  if (!config.enabled || messages.length === 0) return;
  let recentCount = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as Msg;
    if (!msg.content.some((b) => b.type === "tool_result")) break;
    recentCount += 1;
  }
  const splitIndex = Math.max(
    0,
    messages.length - Math.max(recentCount, config.recentN),
  );
  const exemptIds = detectExemptToolIds(messages, config);
  messages.forEach((msg, idx) => {
    const isRecent = idx >= splitIndex;
    const maxBytes = isRecent ? config.recentMaxBytes : config.oldMaxBytes;
    for (const block of msg.content) {
      if (block.type !== "tool_result") continue;
      if (!block.output) continue;
      const effectiveMax = exemptIds.has(block.id)
        ? config.recentMaxBytes
        : maxBytes;
      const metadata = blockMetadataFor(msg, block);
      const [pruned] = config.pruner.pruneOutput(block.output, {
        maxBytes: effectiveMax,
        metadata,
      });
      block.output = pruned;
    }
  });
}

export function pruneFreshToolOutput(
  output: string | ContentBlock[],
  config: PruningRuntimeConfig,
  metadata: JsonRecord,
): string | ContentBlock[] {
  if (!config.enabled) return output;
  const [pruned] = config.pruner.pruneOutput(output, {
    maxBytes: config.recentMaxBytes,
    metadata,
  });
  return pruned;
}
