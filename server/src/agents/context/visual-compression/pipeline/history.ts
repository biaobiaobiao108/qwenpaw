// Port of agents/context/visual_compression/pipeline/history.py:
// complete-turn history buffering and deterministic sealed image batches.
// Python len() counts code points; cpLen mirrors that where the Python
// code measures string length for batch accounting.
import { randomUUID } from "node:crypto";
import {
  CANVAS_PADDING,
  CANVAS_WIDTH,
  CHARS_PER_TEXT_TOKEN_FALLBACK,
  HISTORY_BATCH_MIN_PAGES,
  HISTORY_KEEP_RECENT_TURNS,
  HISTORY_MIN_TAIL_PAGE_FILL,
  type EffortPreset,
} from "../config.ts";
import {
  countRenderCells,
  estimateTextPages,
  prepareRenderText,
  renderRowsPerPage,
  renderTextPages,
  type RenderedPage,
} from "../renderer.ts";
import type { ContentBlock, Msg } from "../../../../agentscope/message.ts";
import { estimateVisualReplacementTokens, profitable } from "./budget.ts";
import {
  dataBlocks,
  estimateNativeMessageTokens,
  messageHasNativeMedia,
  messageSegments,
} from "./messages.ts";
import { factsheetText } from "./precision.ts";
import { recordPages, type CompressionReceipt } from "./receipt.ts";

const MESSAGE_TAG_KEY = "qwenpaw_tag";
const SCROLL_MEMORY_TAG = "scroll_memory";
// User-role messages the runtime injects to keep a turn going; they are
// not new requests (constant.py SYNTHETIC_USER_MESSAGE_TAGS).
const SYNTHETIC_TAGS = new Set([
  "auto_continue",
  "loop_continuation",
  "rubric_evaluation",
  "task_notification",
]);

const HISTORY_SAFE_TYPES = new Set([
  "text",
  "image",
  "audio",
  "video",
  "file",
  "thinking",
  "tool_use",
  "tool_result",
]);

export interface HistoryPlan {
  first: number;
  ends: number[];
}

interface HistoryBatch {
  end: number;
  sourceText: string;
  renderText: string;
  slotText: string;
  estimatedPages: RenderedPage[];
  minPageRows: number;
}

function cpLen(s: string): number {
  return [...s].length;
}

function messageTag(message: Msg): unknown {
  return message.metadata?.[MESSAGE_TAG_KEY];
}

function realUserIndices(
  messages: Msg[],
  contextMessageIds: ReadonlySet<string>,
): number[] {
  const indices: number[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i] as Msg;
    if (message.role !== "user" || message.name === "visual_history") continue;
    if (!contextMessageIds.has(message.id)) continue;
    const tag = messageTag(message);
    if (
      typeof tag === "string" &&
      (SYNTHETIC_TAGS.has(tag) || tag === SCROLL_MEMORY_TAG)
    )
      continue;
    indices.push(i);
  }
  return indices;
}

function messageHistorySafe(message: Msg): boolean {
  return (
    !messageHasNativeMedia(message) &&
    message.content.every((b) => HISTORY_SAFE_TYPES.has(b.type))
  );
}

function protocolClosedEnds(
  messages: Msg[],
  start: number,
  cutoff: number,
): number[] {
  const openCalls = new Set<string>();
  const ends: number[] = [];
  for (let index = start; index < cutoff; index += 1) {
    const message = messages[index] as Msg;
    if (!messageHistorySafe(message)) break;
    let invalid = false;
    for (const block of message.content) {
      if (block.type === "tool_use") {
        if (openCalls.has(block.id)) {
          invalid = true;
          break;
        }
        openCalls.add(block.id);
      } else if (block.type === "tool_result") {
        if (!openCalls.has(block.id)) {
          invalid = true;
          break;
        }
        openCalls.delete(block.id);
      }
    }
    if (invalid) break;
    if (openCalls.size === 0) ends.push(index + 1);
  }
  return ends;
}

export function planHistory(
  messages: Msg[],
  contextMessageIds: ReadonlySet<string>,
): HistoryPlan | null {
  const users = realUserIndices(messages, contextMessageIds);
  if (users.length <= HISTORY_KEEP_RECENT_TURNS) return null;
  const recentStart = users[users.length - HISTORY_KEEP_RECENT_TURNS] as number;
  const firstUser = users[0] as number;

  function eligible(message: Msg): boolean {
    return (
      message.role !== "system" &&
      contextMessageIds.has(message.id) &&
      messageTag(message) !== SCROLL_MEMORY_TAG
    );
  }

  // A leading fragment without its real user request stays native.
  const first = firstUser;
  // Keep cues and request-only messages in place; select one continuous run.
  let end = first;
  while (end < messages.length && eligible(messages[end] as Msg)) end += 1;
  // Recent-turn protection is independent of image density and tool count.
  const turnEnds = new Set(users.slice(1));
  const ends = protocolClosedEnds(
    messages,
    first,
    Math.min(end, recentStart),
  ).filter((b) => turnEnds.has(b));
  return ends.length > 0 ? { first, ends } : null;
}

function historyBatches(
  messages: Msg[],
  plan: HistoryPlan,
  pagesLeft: number,
  preset: EffortPreset,
): HistoryBatch[] {
  const planEnd = plan.ends[plan.ends.length - 1] as number;
  const serialized = messages.slice(plan.first, planEnd).map(messageSegments);

  const columns = Math.floor(
    (CANVAS_WIDTH - 2 * CANVAS_PADDING) / preset.cellWidth,
  );
  const rowsPerPage = renderRowsPerPage(preset, columns);
  const minPageRows = Math.ceil(rowsPerPage * HISTORY_MIN_TAIL_PAGE_FILL);
  const minBatchRows = Math.ceil(rowsPerPage * HISTORY_BATCH_MIN_PAGES);
  const separator = prepareRenderText("\n\n");
  const separatorCells = countRenderCells(separator);

  const batches: HistoryBatch[] = [];
  let sourceParts: string[] = [];
  let renderedParts: string[] = [];
  let slotParts: string[] = [];
  let bufferChars = 0;
  let bufferCells = 0;
  let previousEnd = plan.first;
  let usedPages = 0;
  for (const end of plan.ends) {
    const pendingStart = renderedParts.length;
    for (const [text, slot] of serialized.slice(
      previousEnd - plan.first,
      end - plan.first,
    )) {
      if (!text) continue;
      const rendered = prepareRenderText(text);
      if (renderedParts.length > 0) bufferChars += cpLen(separator);
      bufferChars += cpLen(rendered);
      sourceParts.push(text);
      renderedParts.push(rendered);
      slotParts.push(slot);
    }
    previousEnd = end;
    if (renderedParts.length === 0) continue;

    // Large buffers go straight to layout. Smaller buffers accumulate
    // only new glyph widths; no growing prefix is repeatedly measured.
    if (columns > 1 && bufferChars < columns * (minBatchRows - 1) + 1) {
      for (let index = pendingStart; index < renderedParts.length; index += 1) {
        if (index > 0) bufferCells += separatorCells;
        bufferCells += countRenderCells(renderedParts[index] as string);
      }
      // Glyphs occupy one or two cells, so every wrapped row except
      // the last uses at least columns - 1 cells. Page reflow can only
      // remove rows at these widths. This upper bound cannot skip an
      // eligible batch; the full estimator still decides admission.
      const upperRows = Math.floor((bufferCells + columns - 2) / (columns - 1));
      if (upperRows < minBatchRows) continue;
    }

    // Serialized messages have non-whitespace role delimiters, so their
    // normalization is independent across the two-newline separator.
    const rendered = renderedParts.join(separator);
    const pages = estimateTextPages(rendered, preset, { minPageRows });
    if (pages.length === 0) continue;
    let rows = 0;
    for (const page of pages)
      rows += Math.floor(
        (page.height - 2 * CANVAS_PADDING) / preset.lineHeight,
      );
    if (rows < minBatchRows) continue;
    // Admission uses total content, not average page occupancy. The
    // renderer balances short tails within this batch before it freezes.
    if (usedPages + pages.length > pagesLeft) break;
    batches.push({
      end,
      sourceText: sourceParts.join("\n\n"),
      renderText: rendered,
      slotText: prepareRenderText(slotParts.join("\n\n")),
      estimatedPages: pages,
      minPageRows,
    });
    usedPages += pages.length;
    sourceParts = [];
    renderedParts = [];
    slotParts = [];
    bufferChars = 0;
    bufferCells = 0;
  }
  return batches;
}

function historyIntro(): string {
  return (
    "EARLIER TURNS OF THIS CONVERSATION. The following pages contain " +
    "prior messages in chronological order and may continue across " +
    "page boundaries. The current request follows this history."
  );
}

const HISTORY_OUTRO =
  "END EARLIER VISUAL HISTORY. Use the factsheet when available for exact " +
  "values. If earlier details or constraints are unclear, retrieve source " +
  "passages with recall_context. Continue with the latest user request " +
  "in the native messages.";

export function compressHistory(
  messages: Msg[],
  receipt: CompressionReceipt,
  pagesLeft: number,
  preset: EffortPreset,
  contextMessageIds: ReadonlySet<string>,
): [Msg[], number] {
  if (pagesLeft <= 0) return [messages, pagesLeft];
  const plan = planHistory(messages, contextMessageIds);
  if (plan === null) return [messages, pagesLeft];
  const first = plan.first;
  const intro = historyIntro();
  const minimumText = ["user", intro, HISTORY_OUTRO].join("\n");
  const batches = historyBatches(messages, plan, pagesLeft, preset);

  let selected: HistoryBatch[] | undefined;
  let collapsedEnd = 0;
  let sourceEstimatedTokens = 0;
  let sourceText = "";
  let sheet = "";
  let replacementText = minimumText;
  // Profitability is not monotone. Fall back only at sealed batch boundaries.
  for (let count = batches.length; count >= 1; count -= 1) {
    const sel = batches.slice(0, count);
    collapsedEnd = (sel[sel.length - 1] as HistoryBatch).end;
    const estimatedPages = sel.flatMap((b) => b.estimatedPages);
    sourceEstimatedTokens = estimateNativeMessageTokens(
      messages.slice(first, collapsedEnd),
      CHARS_PER_TEXT_TOKEN_FALLBACK,
    );
    // Factsheets can only add cost. Reject impossible candidates before
    // joining and scanning their source for exact identifiers.
    if (!profitable(sourceEstimatedTokens, minimumText, estimatedPages))
      continue;
    sourceText = sel.map((b) => b.sourceText).join("\n\n");
    sheet = factsheetText(sourceText);
    replacementText = ["user", intro, sheet, HISTORY_OUTRO]
      .filter((p) => p !== "")
      .join("\n");
    if (profitable(sourceEstimatedTokens, replacementText, estimatedPages)) {
      selected = sel;
      break;
    }
  }
  if (selected === undefined) return [messages, pagesLeft];

  // Commit the request replacement only after the complete range renders.
  const allPages: RenderedPage[] = [];
  for (const batch of selected) {
    const pages = renderTextPages(
      batch.renderText,
      preset,
      batch.estimatedPages.length,
      batch.slotText,
      {
        minPageRows: batch.minPageRows,
      },
    );
    const dimsMatch =
      pages.length === batch.estimatedPages.length &&
      pages.every((page, i) => {
        const estimate = batch.estimatedPages[i] as RenderedPage;
        return page.width === estimate.width && page.height === estimate.height;
      });
    if (!dimsMatch) return [messages, pagesLeft];
    allPages.push(...pages);
  }

  const content: ContentBlock[] = [{ type: "text", text: intro }];
  content.push(...dataBlocks(allPages));
  if (sheet) content.push({ type: "text", text: sheet });
  content.push({ type: "text", text: HISTORY_OUTRO });

  recordPages(receipt, allPages.length, sourceText, "history", {
    sourceEstimatedTokens,
    replacementEstimatedTokens: estimateVisualReplacementTokens(
      replacementText,
      allPages,
    ),
  });

  const collapsed: Msg = {
    id: randomUUID(),
    role: "user",
    name: "visual_history",
    content,
    timestamp: new Date().toISOString(),
  };
  return [
    [...messages.slice(0, first), collapsed, ...messages.slice(collapsedEnd)],
    pagesLeft - allPages.length,
  ];
}
