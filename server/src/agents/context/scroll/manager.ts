// Port of agents/context/scroll/manager.py (ScrollContextManager):
// write-through persistence to conversation_history plus
// eviction-index context management. ``compress`` runs a graduated
// pressure pipeline: persist, trigger check, pre-fold completed
// tool results (or decision compaction), split middle/tail,
// update the continuation summary, fold the middle into the
// eviction index, then pressure-fold live/active results and
// seen active thinking blocks.
//
// TS adaptations: the agent is an injected ScrollAgentLike seam
// (state.context, model, contextConfig, optional prepare/count/
// split/decision-compact hooks) instead of an AgentScope agent.
// Model token accounting defaults to a byte/divisor estimate when
// the agent provides no counter. Summary generation goes through
// the model's chat seam returning plain text (no streaming delta
// assembly). Tool-call blocks accept both AS "tool_call" and TS
// "tool_use" spellings. SQLite writes are synchronous, so the
// worker-thread offload collapses away.
import type {
  Msg,
  TextBlock,
  ToolResultBlock,
} from "../../../agentscope/message.ts";
import { textMsg } from "../../../agentscope/message.ts";
import {
  DECISION_COMPACTED,
  ContextWindowUnfitError,
  type LogEntry,
} from "../types.ts";
import {
  EvictionIndex,
  renderLiveTurnBanner,
  type Leaf,
} from "./eviction-index.ts";
import type { HistoryStore } from "./history.ts";
import { msgToEntries } from "./serialize.ts";
import {
  ContinuationSummary,
  buildUpdatePrompt,
  parsePlainMarkdown,
  redactSecrets,
  validateSummaryQuality,
  type SummaryMode,
} from "./continuation-summary.ts";
import { pyRepr } from "../../tools/agent-api.ts";
import { pythonJsonDumps } from "../../../runtime/schemas.ts";

export const SCROLL_MEMORY_MESSAGE_TAG = "scroll_memory";
export const QWENPAW_MESSAGE_TAG_KEY = "qwenpaw_tag";
const AUTO_MEMORY_SEARCH_BLOCK_IDS_KEY = "auto_memory_search_block_ids";
const SYNTHETIC_USER_MESSAGE_TAGS = new Set([
  "auto_continue",
  "loop_continuation",
  "rubric_evaluation",
  "task_notification",
]);

const FOLD_MARK = "[scroll folded]";
const RECALL_FOLD_MARK = "[scroll recall folded]";
const PRE_TRIM_MIN_CHARS = 200;
const PROTECTED_RECENT_TOOL_RESULTS = 5;
const OUTPUT_RESERVE_RATIO = 0.05;
const MAX_OUTPUT_RESERVE_TOKENS = 4096;
const OVERFLOW_FORCE_TRIGGER_RATIO = 1e-6;

export interface ScrollContextConfigLike {
  triggerRatio: number;
  reserveRatio: number;
}

export interface ScrollModelLike {
  contextSize: number;
  modelKey?: string;
  countTokens?: (messages: Msg[]) => Promise<number>;
  chat?: (args: { messages: Msg[]; maxTokens: number }) => Promise<string>;
}

export interface ScrollAgentLike {
  state: { context: Msg[] };
  model: ScrollModelLike;
  contextConfig: ScrollContextConfigLike;
  language?: string;
  decisionCompactionEnabled?: boolean;
  tryDecisionCompact?: (args: {
    tokens: number;
    sourceRefs: Record<string, string>;
  }) => Promise<{ changed: boolean; tokensAfter: number }>;
  setFormatterThinkingOmitIds?: (ids: Set<string>) => boolean | void;
  prepareModelInput?: () => Promise<unknown>;
  countInputTokens?: (kwargs: unknown) => Promise<number>;
  splitForCompression?: (
    reserveTokens: number,
    tools: unknown[],
  ) => Promise<[Msg[], Msg[]]> | [Msg[], Msg[]];
  estimateTokens?: () => number;
}

export interface RecallLoopGuardLike {
  beginTurn(turnId: string | null): void;
}

export interface ScrollOffloaderLike {
  offloadContext(
    sessionId: string,
    messages: Msg[],
  ): Promise<unknown> | unknown;
}

export interface ScrollManagerDeps {
  history: HistoryStore;
  sessionId: string;
  archiveSessionId?: string | null;
  agentId?: string | null;
  offloader?: ScrollOffloaderLike | null;
  recallLoopGuard?: RecallLoopGuardLike | null;
  ownsHistory?: boolean;
  summaryTimeoutSeconds?: number;
}

function blockType(block: unknown): string | null {
  if (block !== null && typeof block === "object") {
    const t = (block as { type?: unknown }).type;
    return typeof t === "string" ? t : null;
  }
  return null;
}

function blockMetadata(block: unknown): Record<string, unknown> {
  if (block !== null && typeof block === "object") {
    const m = (block as { metadata?: unknown }).metadata;
    if (m !== null && typeof m === "object" && !Array.isArray(m)) {
      return m as Record<string, unknown>;
    }
  }
  return {};
}

function blockId(block: unknown): string | null {
  if (block !== null && typeof block === "object") {
    const id = (block as { id?: unknown }).id;
    return typeof id === "string" && id !== "" ? id : null;
  }
  return null;
}

function isToolCallBlock(block: unknown): boolean {
  const t = blockType(block);
  return t === "tool_call" || t === "tool_use";
}

function extractToolIds(msg: Msg): [Set<string>, Set<string>] {
  const uses = new Set<string>();
  const results = new Set<string>();
  for (const block of msg.content) {
    const bid = blockId(block);
    if (!bid) continue;
    if (isToolCallBlock(block)) uses.add(bid);
    else if (blockType(block) === "tool_result") results.add(bid);
  }
  return [uses, results];
}

export function removeUnpairedToolMessages(msgs: Msg[]): Msg[] {
  const toRemove = new Set<number>();
  let i = 0;
  while (i < msgs.length) {
    const [useIds, ownResults] = extractToolIds(msgs[i] as Msg);
    if (useIds.size === 0) {
      i += 1;
      continue;
    }
    const required = new Set([...useIds].filter((id) => !ownResults.has(id)));
    let j = i + 1;
    const resultIndices: number[] = [];
    while (j < msgs.length && required.size > 0) {
      const [uj, r] = extractToolIds(msgs[j] as Msg);
      if (r.size === 0) break;
      if (uj.size > 0) break;
      for (const id of r) required.delete(id);
      resultIndices.push(j);
      j += 1;
    }
    if (required.size > 0) {
      toRemove.add(i);
      for (const idx of resultIndices) toRemove.add(idx);
      i += 1;
    } else {
      i = j;
    }
  }
  const survivingUseIds = new Set<string>();
  msgs.forEach((msg, idx) => {
    if (!toRemove.has(idx)) {
      const [u] = extractToolIds(msg);
      for (const id of u) survivingUseIds.add(id);
    }
  });
  msgs.forEach((msg, idx) => {
    if (toRemove.has(idx)) return;
    const [u, r] = extractToolIds(msg);
    if (
      r.size > 0 &&
      ![...r].every((id) => survivingUseIds.has(id) || u.has(id))
    ) {
      toRemove.add(idx);
    }
  });
  return msgs.filter((_, idx) => !toRemove.has(idx));
}

function messageWithoutAutoMemorySearch(msg: Msg): Msg | null {
  const metadata = msg.metadata;
  if (!metadata) return msg;
  const rawIds: unknown = metadata[AUTO_MEMORY_SEARCH_BLOCK_IDS_KEY];
  if (!Array.isArray(rawIds) || rawIds.length === 0) return msg;
  const blockIds = new Set(rawIds.map(String));
  const kept = msg.content.filter((b) => {
    const id = blockId(b);
    return id === null || !blockIds.has(id);
  });
  if (kept.length === 0) return null;
  const sanitized: Msg = { ...msg, content: kept };
  const meta = { ...metadata };
  delete meta[AUTO_MEMORY_SEARCH_BLOCK_IDS_KEY];
  sanitized.metadata = meta;
  return sanitized;
}

function codePointLen(text: string): number {
  return Array.from(text).length;
}

function boundedSummaryText(value: unknown, limit: number): string {
  const text = redactSecrets(
    String(value ?? "")
      .trim()
      .split(/\s+/)
      .join(" "),
  );
  if (limit <= 0) return "";
  if (codePointLen(text) <= limit) return text;
  const marker = " [\u2026 omitted \u2026] ";
  if (limit <= codePointLen(marker) + 1)
    return Array.from(text).slice(0, limit).join("");
  const contentBudget = limit - codePointLen(marker);
  const head = Math.floor(contentBudget / 2);
  const tail = contentBudget - head;
  const chars = Array.from(text);
  return `${chars.slice(0, head).join("")}${marker}${chars.slice(chars.length - tail).join("")}`;
}

function summaryTimestamp(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const raw = value.trim();
  const parsed = new Date(/[Zz]$/.test(raw) ? raw : raw);
  if (Number.isNaN(parsed.getTime())) return null;
  const hasTz = /(?:[Zz]|[+-]\d{2}:?\d{2})$/.test(raw);
  const iso = parsed.toISOString().replace(/\.\d{3}Z$/, "Z");
  if (!hasTz) {
    // Naive local wall clock: format from local components, seconds precision.
    const p = (n: number) => String(n).padStart(2, "0");
    const local = `${parsed.getFullYear()}-${p(parsed.getMonth() + 1)}-${p(parsed.getDate())}T${p(parsed.getHours())}:${p(parsed.getMinutes())}:${p(parsed.getSeconds())}`;
    return `${local} timezone=unspecified`;
  }
  return iso.replace(/Z$/, "Z");
}

class SummaryCandidateError extends Error {}
class SummaryInputBudgetError extends Error {}

function isSqliteOrOsError(err: unknown): boolean {
  if (err instanceof Error) {
    const msg = err.message.toLowerCase();
    return (
      msg.includes("sqlite") ||
      msg.includes("database") ||
      (err as NodeJS.ErrnoException).code !== undefined
    );
  }
  return false;
}

type SummaryRecords = [
  Array<[number, string]>,
  Array<[number, string]>,
  Array<[number, string]>,
];

export class ScrollContextManager {
  lastCompress: Record<string, number> = {
    evicted: 0,
    pre_folded: 0,
    live_folded: 0,
    active_folded: 0,
    active_thinking_folded: 0,
    folded: 0,
  };
  private readonly history: HistoryStore;
  private readonly ownsHistory: boolean;
  private closedFlag = false;
  private historyAcquired = false;
  private readonly sessionId: string;
  private readonly archiveSessionId: string;
  private readonly agentId: string | null;
  private readonly summaryTimeoutSeconds: number;
  private readonly recallLoopGuard: RecallLoopGuardLike | null;
  private readonly offloader: ScrollOffloaderLike | null;
  private persistedIds = new Set<string>();
  private persistedTcids = new Set<string>();
  private seenToolResultIds = new Set<string>();
  private seenThinkingBlockIds = new Set<string>();
  private foldedThinkingBlockIds = new Set<string>();
  private seqByTcid = new Map<string, number>();
  private syntheticIds = new Set<string>();
  private seqById = new Map<string, [number, number]>();
  private modelTurnSeq = new Map<string, number>();
  private modelTurnNblk = new Map<string, number>();
  private leafById = new Map<string, Leaf>();
  private index: EvictionIndex;
  private continuationSummary: ContinuationSummary | null = null;
  private summaryUpdateFailed = false;
  private summaryGaps: [number, number][] = [];
  private overflowWarned = false;
  private tokenEstimateMargin = 0;
  private tokenEstimateModelKey: string | null = null;
  private tokenEstimateContextSize: number | null = null;
  private tokenEstimateModelRef: unknown = null;

  constructor(deps: ScrollManagerDeps) {
    this.history = deps.history;
    this.ownsHistory = deps.ownsHistory ?? true;
    this.sessionId = deps.sessionId;
    this.archiveSessionId = deps.archiveSessionId || deps.sessionId;
    this.agentId = deps.agentId ?? null;
    this.summaryTimeoutSeconds = deps.summaryTimeoutSeconds ?? 300;
    this.recallLoopGuard = deps.recallLoopGuard ?? null;
    this.offloader = deps.offloader ?? null;
    if (!this.ownsHistory) {
      this.history.acquire();
      this.historyAcquired = true;
    }
    this.index = new EvictionIndex(this.sessionId, this.agentId);
  }

  static shouldCompress(tokens: number, trigger: number): boolean {
    return tokens > trigger;
  }

  private toolResultPointerStub(block: unknown): string {
    const tcid = blockId(block);
    const where = tcid
      ? `recall_history(op="recall_tool", tool_call_id=${pyRepr(tcid)})`
      : 'recall_history(op="search", query=...)';
    return `${FOLD_MARK} old tool result content cleared; recover with ${where}`;
  }

  private recallPageStub(
    block: unknown,
    callInput: Record<string, unknown> | null,
  ): string {
    const page: unknown = blockMetadata(block)["qwenpaw_recall_page"];
    const nextCursor =
      page !== null && typeof page === "object" && !Array.isArray(page)
        ? (page as Record<string, unknown>)["next_cursor"]
        : null;
    if (nextCursor && callInput) {
      const continuation = { ...callInput, cursor: nextCursor };
      const argumentsText = pythonJsonDumps(continuation);
      return (
        `${RECALL_FOLD_MARK} consumed recall page cleared. Continue ` +
        "from the next page by calling recall_history with arguments " +
        `${argumentsText}. ` +
        "Do not repeat the previous cursor."
      );
    }
    return (
      `${RECALL_FOLD_MARK} consumed recall page cleared. The exact ` +
      "page must not be repeated; use a narrower seq range or a more " +
      "specific keyword search if more evidence is needed."
    );
  }

  private toolCallInputs(
    agent: ScrollAgentLike,
  ): Map<string, Record<string, unknown>> {
    const calls = new Map<string, Record<string, unknown>>();
    for (const msg of agent.state.context) {
      for (const block of msg.content) {
        if (!isToolCallBlock(block)) continue;
        const rec = block as unknown as Record<string, unknown>;
        if (rec["name"] !== "recall_history") continue;
        let raw: unknown = rec["input"];
        if (typeof raw === "string") {
          try {
            raw = JSON.parse(raw) as unknown;
          } catch {
            raw = {};
          }
        }
        if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
          calls.set(String(rec["id"] ?? ""), raw as Record<string, unknown>);
        }
      }
    }
    return calls;
  }

  onSave(_agent: ScrollAgentLike, _blocks?: unknown): void {
    this.persistGuarded(_agent);
  }

  modelInputToolResultIds(agent: ScrollAgentLike): Set<string> {
    const ids = new Set<string>();
    for (const [, block] of this.liveToolResults(agent)) {
      const tcid = blockId(block);
      if (tcid) ids.add(tcid);
    }
    return ids;
  }

  modelInputThinkingBlockIds(agent: ScrollAgentLike): Set<string> {
    this.applyFoldedThinkingFilter(agent);
    const out = new Set<string>();
    for (const [blockIdValue] of this.activeThinkingBlocks(agent)) {
      if (!this.foldedThinkingBlockIds.has(blockIdValue)) out.add(blockIdValue);
    }
    return out;
  }

  acknowledgeModelInputToolResults(ids: Set<string>): void {
    for (const id of ids) this.seenToolResultIds.add(String(id));
  }

  acknowledgeModelInputThinkingBlocks(ids: Set<string>): void {
    for (const id of ids) this.seenThinkingBlockIds.add(String(id));
  }

  persistGuarded(agent: ScrollAgentLike): boolean {
    if (this.recallLoopGuard) {
      const active = this.activeTurnTail(agent);
      const turnId = active.length > 0 ? (active[0]?.id ?? null) : null;
      this.recallLoopGuard.beginTurn(turnId);
    }
    if (this.closedFlag || this.history.closed) return true;
    try {
      this.persistNew(agent);
      return true;
    } catch (err) {
      if (!isSqliteOrOsError(err)) throw err;
      this.history.noteWriteFailure(err);
      console.error("ScrollContextManager write-through failed", err);
      return false;
    }
  }

  private async persistGuardedAsync(agent: ScrollAgentLike): Promise<boolean> {
    return this.persistGuarded(agent);
  }

  private async offloadDialog(middle: Msg[]): Promise<void> {
    if (!this.offloader || middle.length === 0) return;
    try {
      await this.offloader.offloadContext(this.archiveSessionId, middle);
    } catch (err) {
      console.warn("scroll dialog offload failed", err);
    }
  }

  async recoverFromContextOverflow(agent: ScrollAgentLike): Promise<boolean> {
    const baseConfig = agent.contextConfig;
    if (!baseConfig) return false;
    const forcedConfig: ScrollContextConfigLike = {
      ...baseConfig,
      triggerRatio: OVERFLOW_FORCE_TRIGGER_RATIO,
    };
    this.applyFoldedThinkingFilter(agent);
    const before0 = await this.liveTokens(agent);
    const target = baseConfig.triggerRatio * agent.model.contextSize;
    const baseline = Math.max(before0, Math.ceil(target));
    const margin = baseline - before0;
    this.tokenEstimateMargin += margin;
    if (margin) {
      console.warn(
        "scroll: provider rejected locally underestimated input; " +
          `raising recovery baseline from ${before0} to ${before0 + margin} tokens`,
      );
    }
    const before = baseline;
    await this.compress(agent, forcedConfig);
    const candidates = this.toolResultFoldCandidates(agent, true).filter(
      ([, , block]) => ScrollContextManager.toolResultHasInlineMedia(block),
    );
    if (candidates.length > 0 && (await this.persistGuardedAsync(agent))) {
      for (const [, , block, text] of candidates) {
        ScrollContextManager.replaceToolResultWithPointer(block, text);
      }
      this.lastCompress["active_folded"] =
        (this.lastCompress["active_folded"] ?? 0) + candidates.length;
      this.lastCompress["folded"] =
        (this.lastCompress["folded"] ?? 0) + candidates.length;
    }
    const changed = Boolean(
      this.lastCompress["evicted"] || this.lastCompress["folded"],
    );
    if (!changed) return false;
    const after = await this.liveTokens(agent);
    if (after >= before || after > target) {
      console.warn(
        `scroll: overflow recovery cannot safely retry (tokens ${before} -> ${after}, target ${target.toFixed(0)})`,
      );
      return false;
    }
    return true;
  }

  async compress(
    agent: ScrollAgentLike,
    contextConfig?: ScrollContextConfigLike | null,
    instructions?: unknown,
  ): Promise<void> {
    const cfg = contextConfig ?? agent.contextConfig;
    this.lastCompress = {
      evicted: 0,
      pre_folded: 0,
      live_folded: 0,
      active_folded: 0,
      active_thinking_folded: 0,
      folded: 0,
    };
    this.applyFoldedThinkingFilter(agent);
    const hardLimit = Math.trunc(agent.model.contextSize);
    const outputReserve = Math.min(
      MAX_OUTPUT_RESERVE_TOKENS,
      Math.max(1, Math.trunc(hardLimit * OUTPUT_RESERVE_RATIO)),
    );
    const effectiveHardLimit = hardLimit - outputReserve;

    if (!(await this.persistGuardedAsync(agent))) {
      const kwargs = await this.prepareModelInput(agent);
      const tokens = await this.countInputTokens(agent, kwargs);
      if (tokens > effectiveHardLimit) {
        throw new ContextWindowUnfitError({
          tokens,
          hardLimit: effectiveHardLimit,
        });
      }
      return;
    }

    const kwargs: Record<string, unknown> = await this.prepareModelInput(agent);
    const trigger = cfg.triggerRatio * agent.model.contextSize;
    let tokens = await this.countInputTokens(agent, kwargs);
    if (!ScrollContextManager.shouldCompress(tokens, trigger)) {
      this.overflowWarned = false;
      return;
    }

    const baseTriggerRatio = agent.contextConfig.triggerRatio;
    const isForcedCompaction = cfg.triggerRatio < baseTriggerRatio;
    if (!isForcedCompaction) {
      if (agent.decisionCompactionEnabled) {
        const results: LogEntry[] = [];
        for (const msg of agent.state.context) {
          for (const entry of msgToEntries(msg)) {
            if (
              entry.kind === "tool_result" &&
              entry.toolCallId !== null &&
              this.seqByTcid.has(entry.toolCallId) &&
              !entry.metadata[DECISION_COMPACTED] &&
              !String(entry.content ?? "").startsWith(FOLD_MARK) &&
              !String(entry.content ?? "").startsWith(RECALL_FOLD_MARK)
            ) {
              results.push(entry);
            }
          }
        }
        const seqSet = new Set<number>();
        for (const entry of results) {
          if (entry.toolCallId) {
            const seq = this.seqByTcid.get(entry.toolCallId);
            if (seq !== undefined) seqSet.add(seq);
          }
        }
        const contents = this.history.contentsBySeqs(seqSet);
        const refs: Record<string, string> = {};
        for (const entry of results) {
          const tcid = entry.toolCallId;
          if (!tcid) continue;
          const seq = this.seqByTcid.get(tcid);
          if (
            seq !== undefined &&
            contents.has(seq) &&
            contents.get(seq) === entry.content
          ) {
            refs[tcid] =
              `recall_history(op='recall_tool', tool_call_id=${pyRepr(tcid)})`;
          }
        }
        if (agent.tryDecisionCompact) {
          const result = await agent.tryDecisionCompact({
            tokens: tokens - this.tokenEstimateMargin,
            sourceRefs: refs,
          });
          tokens = result.changed
            ? this.adjustTokenEstimate(result.tokensAfter)
            : await this.liveTokens(agent);
          if (result.changed && tokens <= trigger) {
            this.overflowWarned = false;
            return;
          }
        }
      }
      const [preFolded, afterPreFold] =
        await this.batchFoldCompletedToolResults(agent, tokens);
      tokens = afterPreFold;
      if (preFolded) {
        this.lastCompress["pre_folded"] = preFolded;
        this.lastCompress["folded"] =
          (this.lastCompress["folded"] ?? 0) + preFolded;
        if (tokens <= trigger) {
          this.overflowWarned = false;
          return;
        }
      }
    }

    const requestedReserve = cfg.reserveRatio * agent.model.contextSize;
    const minimumRecent = Math.min(10_000, agent.model.contextSize * 0.1);
    const reserve = Math.min(40_000, Math.max(requestedReserve, minimumRecent));

    const real = (msgs: Msg[]): Msg[] =>
      msgs.filter((m) => !this.syntheticIds.has(m.id));
    let middle: Msg[] = [];
    let tail = real([...agent.state.context]);
    if (agent.state.context.length > 1) {
      const tools: unknown[] = Array.isArray(kwargs["tools"])
        ? (kwargs["tools"] as unknown[])
        : [];
      const [toCompress, toReserve] = agent.splitForCompression
        ? await agent.splitForCompression(reserve, tools)
        : this.defaultSplit(agent, reserve);
      tail = real(toReserve);
      tail = this.restoreFullTailMessages(agent, tail);
      const tailIds = new Set(tail.map((m) => m.id));
      const activeTail = this.activeTurnTail(agent);
      const activeIds = new Set(activeTail.map((m) => m.id));
      middle = real(toCompress).filter(
        (m) => !tailIds.has(m.id) && !activeIds.has(m.id),
      );
      if (activeTail.length > 0) {
        tail = tail.filter((m) => !activeIds.has(m.id));
        tail.push(...activeTail);
      }
      [middle, tail] = this.repairDanglingUserBoundary(middle, tail, activeIds);
    }

    tail = removeUnpairedToolMessages(tail);

    if (middle.length > 0) {
      await this.offloadDialog(middle);
      await this.updateContinuationSummary(agent, middle, {
        focusHint: ScrollContextManager.summaryFocusHint(instructions),
      });
      if (this.summaryUpdateFailed) {
        const gap = this.evictedSpan(middle);
        if (gap) this.summaryGaps = [...this.summaryGaps, gap].slice(-4);
      }
      this.indexEvicted(middle);
      this.rebuildContext(agent, tail);
      this.pruneBookkeepingToLiveContext(agent);
      this.lastCompress["evicted"] = middle.length;
      tokens = await this.liveTokens(agent);
    }

    const pressureThreshold = Math.max(trigger, reserve);
    if (tokens > pressureThreshold) {
      const [folded, afterFold] = await this.foldToolResultsUnderPressure(
        agent,
        tokens,
        pressureThreshold,
      );
      tokens = afterFold;
      if (folded) {
        this.lastCompress["live_folded"] = folded;
        this.lastCompress["folded"] =
          (this.lastCompress["folded"] ?? 0) + folded;
      }
    }
    if (tokens > pressureThreshold) {
      const [thinkingFolded, afterThinking] =
        await this.batchFoldSeenActiveThinking(agent, tokens);
      tokens = afterThinking;
      if (thinkingFolded) {
        this.lastCompress["active_thinking_folded"] = thinkingFolded;
        this.lastCompress["folded"] =
          (this.lastCompress["folded"] ?? 0) + thinkingFolded;
      }
    }
    if (tokens > pressureThreshold) {
      const [activeFolded, afterActive] = await this.batchFoldSeenActiveResults(
        agent,
        tokens,
      );
      tokens = afterActive;
      if (activeFolded) {
        this.lastCompress["active_folded"] = activeFolded;
        this.lastCompress["folded"] =
          (this.lastCompress["folded"] ?? 0) + activeFolded;
      }
    }

    if (tokens > effectiveHardLimit) {
      throw new ContextWindowUnfitError({
        tokens,
        hardLimit: effectiveHardLimit,
      });
    }
    if (tokens > pressureThreshold) {
      if (!this.overflowWarned) {
        this.overflowWarned = true;
        console.warn(
          `scroll: context still over the compression trigger (${tokens} > ${pressureThreshold.toFixed(0)}) after compaction and tool-result folding`,
        );
      }
    } else {
      this.overflowWarned = false;
    }
  }

  private async prepareModelInput(
    agent: ScrollAgentLike,
  ): Promise<Record<string, unknown>> {
    if (agent.prepareModelInput) {
      const kwargs = await agent.prepareModelInput();
      if (
        kwargs !== null &&
        typeof kwargs === "object" &&
        !Array.isArray(kwargs)
      ) {
        return kwargs as Record<string, unknown>;
      }
      return {};
    }
    return { messages: agent.state.context };
  }

  private estimateLiveTokens(agent: ScrollAgentLike): number {
    if (agent.estimateTokens) return agent.estimateTokens();
    const bytes = Buffer.byteLength(
      JSON.stringify(agent.state.context),
      "utf8",
    );
    return Math.ceil(bytes / 4);
  }

  private async countInputTokens(
    agent: ScrollAgentLike,
    kwargs: Record<string, unknown>,
  ): Promise<number> {
    const modelKey: unknown = agent.model.modelKey ?? agent.model;
    const keyChanged =
      this.tokenEstimateModelKey !== null &&
      this.tokenEstimateModelRef !== modelKey;
    if (
      (this.tokenEstimateModelKey === null &&
        this.tokenEstimateModelRef !== modelKey) ||
      keyChanged ||
      this.tokenEstimateContextSize !== agent.model.contextSize
    ) {
      this.tokenEstimateMargin = 0;
      this.tokenEstimateModelRef = modelKey;
      this.tokenEstimateModelKey =
        typeof modelKey === "string" ? modelKey : null;
      this.tokenEstimateContextSize = agent.model.contextSize;
    }
    let tokens: number;
    if (agent.countInputTokens) {
      tokens = await agent.countInputTokens(kwargs);
    } else if (agent.model.countTokens) {
      const msgs = Array.isArray(kwargs["messages"])
        ? (kwargs["messages"] as Msg[])
        : agent.state.context;
      tokens = await agent.model.countTokens(msgs);
    } else {
      tokens = this.estimateLiveTokens(agent);
    }
    return this.adjustTokenEstimate(tokens);
  }

  private adjustTokenEstimate(current: number): number {
    return current + this.tokenEstimateMargin;
  }

  private async liveTokens(agent: ScrollAgentLike): Promise<number> {
    return this.countInputTokens(agent, await this.prepareModelInput(agent));
  }

  private defaultSplit(
    agent: ScrollAgentLike,
    reserveTokens: number,
  ): [Msg[], Msg[]] {
    const ctx = agent.state.context;
    if (reserveTokens <= 0) return [ctx.slice(0, -1), ctx.slice(-1)];
    let acc = 0;
    let idx = ctx.length;
    while (idx > 0) {
      idx -= 1;
      const msg = ctx[idx] as Msg;
      acc += Math.ceil(Buffer.byteLength(JSON.stringify(msg), "utf8") / 4);
      if (acc >= reserveTokens) {
        idx += 1;
        break;
      }
    }
    if (idx <= 0) return [[], [...ctx]];
    return [ctx.slice(0, idx), ctx.slice(idx)];
  }

  private static summaryMetadataPointers(value: unknown): string[] {
    const found: string[] = [];
    const walk = (v: unknown): void => {
      if (Array.isArray(v)) {
        for (const item of v) walk(item);
        return;
      }
      if (v !== null && typeof v === "object") {
        for (const [key, item] of Object.entries(
          v as Record<string, unknown>,
        )) {
          const lowered = key.toLowerCase();
          if (typeof item === "string" && item.trim()) {
            if (lowered === "file_path" || lowered === "path") {
              found.push(`[file:${item.trim()}]`);
            } else if (lowered.includes("artifact")) {
              found.push(`[artifact:${item.trim()}]`);
            }
          }
          walk(item);
        }
      }
    };
    walk(value);
    return [...new Set(found)];
  }

  private evictedSpan(messages: Msg[]): [number, number] | null {
    const known: Array<[number, number]> = [];
    for (const msg of messages) {
      const span = this.seqById.get(msg.id || String(msg));
      if (span) known.push(span);
    }
    if (known.length === 0) return null;
    return [
      Math.min(...known.map((s) => s[0])),
      Math.max(...known.map((s) => s[1])),
    ];
  }

  private durableFoldedResultContents(
    messages: Msg[],
  ): Map<string, string | null> {
    const resultSeqs = new Map<string, number>();
    for (const msg of messages) {
      const mid = msg.id || String(msg);
      let anonymousPosition = 0;
      let resultPosition = 0;
      for (const entry of msgToEntries(msg)) {
        if (entry.kind !== "tool_result") continue;
        let durableKey = entry.toolCallId ?? "";
        if (!durableKey) {
          durableKey = `${mid}#anon${anonymousPosition}`;
          anonymousPosition += 1;
        }
        const content = String(entry.content ?? "");
        if (
          entry.metadata[DECISION_COMPACTED] ||
          content.startsWith(FOLD_MARK) ||
          content.startsWith(RECALL_FOLD_MARK)
        ) {
          const seq = this.seqByTcid.get(durableKey);
          if (seq !== undefined)
            resultSeqs.set(`${mid}\u0000${resultPosition}`, seq);
        }
        resultPosition += 1;
      }
    }
    const contents = this.history.contentsBySeqs(new Set(resultSeqs.values()));
    const out = new Map<string, string | null>();
    for (const [key, seq] of resultSeqs) {
      if (contents.has(seq)) out.set(key, contents.get(seq) ?? null);
    }
    return out;
  }

  private summaryArchivedRecords(
    middle: Msg[],
    durableContents: Map<string, string | null>,
  ): SummaryRecords {
    const essential: Array<[number, string]> = [];
    const supporting: Array<[number, string]> = [];
    const toolResults: Array<[number, string]> = [];
    let order = 0;
    for (const msg of middle) {
      const mid = msg.id || String(msg);
      const span = this.seqById.get(mid);
      const pointer = span ? `[seq:${span[0]}-${span[1]}]` : "[seq:unknown]";
      const role = msg.role ?? "unknown";
      let prefix = `${pointer} role=${role}`;
      const timestamp = summaryTimestamp(msg.timestamp ?? null);
      if (timestamp) prefix += ` created_at=${timestamp}`;
      let resultPosition = 0;
      for (const entry of msgToEntries(msg)) {
        if (entry.kind === "tool_result") {
          const durable = durableContents.get(`${mid}\u0000${resultPosition}`);
          const resultContent =
            durable !== undefined && durable !== null ? durable : entry.content;
          const preview = boundedSummaryText(resultContent, 600);
          let chunk =
            `${prefix}\n  tool_result ` +
            `name=${pyRepr(entry.name)} id=${pyRepr(entry.toolCallId)} ` +
            `state=${pyRepr(entry.toolState)} preview=${pyRepr(preview)}`;
          const pointers = ScrollContextManager.summaryMetadataPointers(
            entry.metadata,
          );
          if (pointers.length > 0)
            chunk += `\n  recovery=${pointers.join(" ")}`;
          toolResults.push([order, chunk]);
          order += 1;
          resultPosition += 1;
          continue;
        }
        const textLimit = role === "user" ? 8000 : 2000;
        const text = boundedSummaryText(entry.content, textLimit);
        if (text) {
          const target = role === "user" ? essential : supporting;
          target.push([order, `${prefix}\n  text=${pyRepr(text)}`]);
          order += 1;
        }
        if (entry.headline) {
          const headline = boundedSummaryText(entry.headline, 2000);
          essential.push([order, `${prefix}\n  headline=${pyRepr(headline)}`]);
          order += 1;
        }
        if (entry.name || entry.toolCallId) {
          const toolInput = boundedSummaryText(
            typeof entry.toolInput === "string"
              ? entry.toolInput
              : pythonJsonDumps(entry.toolInput ?? null),
            600,
          );
          supporting.push([
            order,
            `${prefix}\n  tool_call name=${pyRepr(entry.name)} ` +
              `id=${pyRepr(entry.toolCallId)} input=${pyRepr(toolInput)}`,
          ]);
          order += 1;
        }
      }
    }
    return [essential, supporting, toolResults];
  }

  private static fitSummaryRecords(
    records: Array<[number, string]>,
    budget: number,
  ): Array<[number, string]> {
    if (records.length === 0 || budget <= 0) return [];
    const total = records.reduce(
      (n, [, text]) => n + codePointLen(text) + 1,
      0,
    );
    if (total <= budget) return [...records];
    const maxRecords = Math.max(1, Math.floor((budget + 1) / 2));
    let sampled = records;
    if (records.length > maxRecords) {
      if (maxRecords === 1) {
        sampled = [records[records.length - 1] as [number, string]];
      } else {
        const last = records.length - 1;
        sampled = Array.from(
          { length: maxRecords },
          (_, index) =>
            records[Math.round((index * last) / (maxRecords - 1))] as [
              number,
              string,
            ],
        );
      }
    }
    const textBudget = Math.max(1, budget - (sampled.length - 1));
    const share = Math.floor(textBudget / sampled.length);
    const extra = textBudget % sampled.length;
    return sampled.map(([order, text], index) => [
      order,
      boundedSummaryText(text, share + (index < extra ? 1 : 0)),
    ]);
  }

  private renderSummaryRecords(
    records: SummaryRecords,
    maxChars: number,
  ): string {
    const [essential, supporting, toolResults] = records;
    const selected = ScrollContextManager.fitSummaryRecords(
      essential,
      maxChars,
    );
    const used = selected.reduce(
      (n, [, text]) => n + codePointLen(text) + 1,
      0,
    );
    let remaining = Math.max(0, maxChars - used);
    if (supporting.length > 0 && toolResults.length > 0 && remaining > 0) {
      remaining -= 1;
    }
    const toolTotal = toolResults.reduce(
      (n, [, text]) => n + codePointLen(text) + 1,
      0,
    );
    const toolBudget = Math.min(toolTotal, Math.floor(remaining / 3));
    const supportBudget = remaining - toolBudget;
    selected.push(
      ...ScrollContextManager.fitSummaryRecords(supporting, supportBudget),
    );
    selected.push(
      ...ScrollContextManager.fitSummaryRecords(toolResults, toolBudget),
    );
    selected.sort((a, b) => a[0] - b[0]);
    return selected.map(([, text]) => text).join("\n");
  }

  private static summaryFocusHint(instructions: unknown): string {
    let value: unknown = instructions;
    if (
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      "hint" in (value as Record<string, unknown>)
    ) {
      value = (value as Record<string, unknown>)["hint"];
    }
    if (typeof value === "string") return value;
    if (!Array.isArray(value)) return "";
    const parts: string[] = [];
    for (const block of value) {
      if (blockType(block) !== "text") continue;
      const text = (block as Record<string, unknown>)["text"];
      if (text) parts.push(String(text));
    }
    return parts.join("\n");
  }

  private static summaryMessages(prompt: string, language: string): Msg[] {
    const systemContent = String(language).toLowerCase().startsWith("zh")
      ? "\u4f60\u8d1f\u8d23\u66f4\u65b0\u4e00\u4efd\u7d27\u51d1\u7684 continuation summary\u3002\u4e25\u683c\u9075\u5faa\u6307\u5b9a\u7684 Markdown headings\uff0c\u5e76\u4f7f\u7528\u4e2d\u6587\u586b\u5199\u81ea\u7136\u8bed\u8a00\u5185\u5bb9\u3002"
      : "You update a compact continuation summary. Follow the requested Markdown headings exactly and write natural-language content in English.";
    return [
      textMsg("system", systemContent, "system"),
      textMsg("user", prompt, "user"),
    ];
  }

  private async generatePlainSummary(
    agent: ScrollAgentLike,
    prompt: string,
    opts: { maxTokens: number; language?: string },
  ): Promise<string> {
    if (!agent.model.chat) return "";
    const messages = ScrollContextManager.summaryMessages(
      prompt,
      opts.language ?? "en",
    );
    const text = await agent.model.chat({
      messages,
      maxTokens: opts.maxTokens,
    });
    return String(text ?? "").trim();
  }

  private async fitSummaryPrompt(
    agent: ScrollAgentLike,
    records: SummaryRecords,
    opts: {
      mode: SummaryMode;
      previous: ContinuationSummary | null;
      covered: [number, number];
      repairIssues: string[];
      focusHint: string;
      language: string;
      outputTokens: number;
    },
  ): Promise<[string, string]> {
    const contextSize = Math.max(1, Math.trunc(agent.model.contextSize || 0));
    const safetyTokens = Math.max(
      32,
      Math.min(1024, Math.floor(contextSize / 50)),
    );
    const inputBudget = contextSize - opts.outputTokens - safetyTokens;
    if (inputBudget <= 0) {
      throw new SummaryInputBudgetError(
        "no input tokens remain after summary output reserve",
      );
    }
    const buildAndCount = async (
      maxChars: number,
    ): Promise<[string, string, number]> => {
      const archivedContext = this.renderSummaryRecords(records, maxChars);
      const prompt = buildUpdatePrompt({
        mode: opts.mode,
        previous: opts.previous,
        archivedContext,
        coveredSeq: opts.covered,
        repairIssues: opts.repairIssues,
        focusHint: opts.focusHint,
        language: opts.language,
      });
      const messages = ScrollContextManager.summaryMessages(
        prompt,
        opts.language,
      );
      let tokens: number;
      if (agent.model.countTokens) {
        tokens = await agent.model.countTokens(messages);
      } else {
        tokens = Math.ceil(
          Buffer.byteLength(JSON.stringify(messages), "utf8") / 4,
        );
      }
      return [prompt, archivedContext, tokens];
    };
    const [emptyPrompt, , emptyTokens] = await buildAndCount(0);
    if (emptyTokens > inputBudget) {
      throw new SummaryInputBudgetError(
        "summary instructions and previous state exceed input budget",
      );
    }
    let high = 80_000;
    let [prompt, archivedContext, tokens] = await buildAndCount(high);
    if (tokens <= inputBudget) return [prompt, archivedContext];
    let bestPrompt = emptyPrompt;
    let bestContext = "";
    let low = 1;
    high -= 1;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      [prompt, archivedContext, tokens] = await buildAndCount(mid);
      if (tokens <= inputBudget) {
        bestPrompt = prompt;
        bestContext = archivedContext;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    if (!bestContext) {
      throw new SummaryInputBudgetError(
        "no archived evidence fits the summary input budget",
      );
    }
    return [bestPrompt, bestContext];
  }

  private sourceBackedPreviousSummary(
    existingEndpoints?: Set<number>,
  ): ContinuationSummary | null {
    const previous = this.continuationSummary;
    if (!previous) return null;
    const endpoints = new Set(previous.coveredSeq);
    const existing = existingEndpoints ?? this.history.existingSeqs(endpoints);
    if (
      existing.size === endpoints.size &&
      [...endpoints].every((s) => existing.has(s))
    ) {
      return previous;
    }
    this.continuationSummary = null;
    return null;
  }

  reconcileLoadedContext(agent: ScrollAgentLike): boolean {
    const previous = this.continuationSummary;
    if (!previous || this.sourceBackedPreviousSummary() !== null) return false;
    const tail: Msg[] = [];
    for (const msg of agent.state.context) {
      const metadata = msg.metadata;
      const isMemory =
        metadata !== undefined &&
        metadata[QWENPAW_MESSAGE_TAG_KEY] === SCROLL_MEMORY_MESSAGE_TAG;
      if (isMemory) {
        this.syntheticIds.delete(msg.id);
        continue;
      }
      tail.push(msg);
    }
    this.summaryUpdateFailed = false;
    this.rebuildContext(agent, tail);
    return true;
  }

  private async validatedSummaryAttempt(
    agent: ScrollAgentLike,
    prompt: string,
    opts: {
      outputTokens: number;
      language: string;
      covered: [number, number];
      evidenceText: string;
      timeoutMs: number;
    },
  ): Promise<ContinuationSummary> {
    if (opts.timeoutMs <= 0)
      throw new Error("continuation summary generation timed out");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("continuation summary generation timed out")),
        opts.timeoutMs,
      );
    });
    let plainText: string;
    try {
      plainText = await Promise.race([
        this.generatePlainSummary(agent, prompt, {
          maxTokens: opts.outputTokens,
          language: opts.language,
        }),
        timeoutPromise,
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    if (codePointLen(plainText) > 16_000) {
      throw new SummaryCandidateError(
        "plain Markdown summary exceeds hard limit",
      );
    }
    const candidate = parsePlainMarkdown(plainText, opts.covered);
    if (!candidate) {
      throw new SummaryCandidateError(
        "empty or malformed plain Markdown summary",
      );
    }
    const endpoints = new Set<number>();
    for (const [lo, hi] of candidate.seqSpans()) {
      endpoints.add(lo);
      endpoints.add(hi);
    }
    const existingSeqs = this.history.existingSeqs(endpoints);
    const issues = validateSummaryQuality(
      candidate,
      opts.evidenceText,
      existingSeqs,
    );
    if (issues.length > 0) {
      throw new SummaryCandidateError(issues.join("; "));
    }
    return candidate;
  }

  private async updateContinuationSummary(
    agent: ScrollAgentLike,
    middle: Msg[],
    opts: { focusHint?: string } = {},
  ): Promise<void> {
    const controller = new AbortController();
    try {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("continuation summary update timed out")),
          this.summaryTimeoutSeconds * 1000,
        );
      });
      try {
        await Promise.race([
          this.updateContinuationSummaryInner(
            agent,
            middle,
            controller.signal,
            opts,
          ),
          timeoutPromise,
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    } catch (err) {
      controller.abort();
      this.summaryUpdateFailed = true;
      console.warn(
        `scroll: continuation summary update timed out after ${this.summaryTimeoutSeconds} seconds; preserving the previous valid summary`,
        err,
      );
    }
  }

  private async updateContinuationSummaryInner(
    agent: ScrollAgentLike,
    middle: Msg[],
    signal: AbortSignal,
    opts: { focusHint?: string } = {},
  ): Promise<void> {
    const newSpan = this.evictedSpan(middle);
    if (!newSpan || !agent.model.chat) return;
    let previous = this.continuationSummary;
    if (previous) {
      const existing = this.history.existingSeqs(new Set(previous.coveredSeq));
      previous = this.sourceBackedPreviousSummary(existing);
    }
    const language = agent.language || "en";
    const covered: [number, number] = previous
      ? [
          Math.min(previous.coveredSeq[0], newSpan[0]),
          Math.max(previous.coveredSeq[1], newSpan[1]),
        ]
      : newSpan;
    const contextSize = Math.max(1, Math.trunc(agent.model.contextSize || 0));
    const outputTokens = Math.max(
      256,
      Math.min(4000, Math.floor(contextSize / 4)),
    );
    const durableContents = this.durableFoldedResultContents(middle);
    const summaryRecords = this.summaryArchivedRecords(middle, durableContents);
    let repairIssues: string[] = [];
    let updated: ContinuationSummary | null = null;
    const deadline = Date.now() + this.summaryTimeoutSeconds * 1000;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const mode: SummaryMode = previous ? "update" : "initial";
      try {
        const [prompt, newContext] = await this.fitSummaryPrompt(
          agent,
          summaryRecords,
          {
            mode,
            previous,
            covered,
            repairIssues,
            focusHint: opts.focusHint ?? "",
            language,
            outputTokens,
          },
        );
        if (signal.aborted) return;
        const evidenceText = previous
          ? `${previous.render()}\n${newContext}`
          : newContext;
        updated = await this.validatedSummaryAttempt(agent, prompt, {
          outputTokens,
          language,
          covered,
          evidenceText,
          timeoutMs: deadline - Date.now(),
        });
        break;
      } catch (err) {
        if (signal.aborted) return;
        if (err instanceof SummaryCandidateError) {
          repairIssues = [err.message || err.name];
          if (attempt === 0) this.lastCompress["summary_retries"] = 1;
          continue;
        }
        break;
      }
    }
    if (signal.aborted) return;
    if (!updated) {
      this.summaryUpdateFailed = true;
      console.warn(
        "scroll: continuation summary update failed; preserving the previous valid summary",
      );
      return;
    }
    this.continuationSummary = updated;
    this.summaryUpdateFailed = false;
  }

  private liveToolResults(agent: ScrollAgentLike): Array<[Msg, unknown]> {
    const results: Array<[Msg, unknown]> = [];
    for (const msg of agent.state.context) {
      if (this.syntheticIds.has(msg.id)) continue;
      for (const block of msg.content) {
        if (blockType(block) === "tool_result") results.push([msg, block]);
      }
    }
    return results;
  }

  private static toolResultTextChars(block: unknown): number {
    const output = (block as ToolResultBlock).output;
    if (typeof output === "string") return codePointLen(output);
    if (!Array.isArray(output)) return 0;
    let total = 0;
    for (const item of output) {
      if (blockType(item) !== "text") continue;
      total += codePointLen(String((item as TextBlock).text ?? ""));
    }
    return total;
  }

  static toolResultHasInlineMedia(block: unknown): boolean {
    const output = (block as ToolResultBlock).output;
    if (!Array.isArray(output)) return false;
    for (const item of output) {
      if (blockType(item) !== "data") continue;
      const source = (item as { source?: unknown }).source;
      if (
        source !== null &&
        typeof source === "object" &&
        (source as Record<string, unknown>)["type"] === "base64" &&
        (source as Record<string, unknown>)["data"]
      ) {
        return true;
      }
    }
    return false;
  }

  static replaceToolResultWithPointer(block: unknown, text: string): void {
    (block as ToolResultBlock).output = [{ type: "text", text }];
  }

  private static isFoldedStub(block: unknown): boolean {
    if (blockMetadata(block)[DECISION_COMPACTED]) return true;
    const out = (block as ToolResultBlock).output;
    if (typeof out === "string") {
      return out.startsWith(FOLD_MARK) || out.startsWith(RECALL_FOLD_MARK);
    }
    if (Array.isArray(out) && out.length > 0) {
      const first = out[0] as TextBlock;
      const text = String(first?.text ?? "");
      return text.startsWith(FOLD_MARK) || text.startsWith(RECALL_FOLD_MARK);
    }
    return false;
  }

  private toolResultFoldCandidates(
    agent: ScrollAgentLike,
    seenActiveOnly = false,
  ): Array<[number, number, unknown, string]> {
    const results = this.liveToolResults(agent);
    const activeMessages = new Set(this.activeTurnTail(agent).map((m) => m));
    const recallInputs = this.toolCallInputs(agent);
    const protectedResults = new Set(
      results.slice(-PROTECTED_RECENT_TOOL_RESULTS).map(([, block]) => block),
    );
    const candidates: Array<[number, number, unknown, string]> = [];
    results.forEach(([msg, block], ordinal) => {
      const isActive = activeMessages.has(msg);
      if (protectedResults.has(block)) return;
      if (ScrollContextManager.isFoldedStub(block)) return;
      const hasMedia = ScrollContextManager.toolResultHasInlineMedia(block);
      if (
        !hasMedia &&
        ScrollContextManager.toolResultTextChars(block) <= PRE_TRIM_MIN_CHARS
      ) {
        return;
      }
      const rec = block as unknown as Record<string, unknown>;
      const name = typeof rec["name"] === "string" ? rec["name"] : null;
      const toolCallId = String(rec["id"] ?? "");
      if (
        hasMedia &&
        (!this.seenToolResultIds.has(toolCallId) ||
          !this.persistedTcids.has(toolCallId))
      ) {
        return;
      }
      if (seenActiveOnly) {
        if (
          !isActive ||
          !this.seenToolResultIds.has(toolCallId) ||
          !this.persistedTcids.has(toolCallId)
        ) {
          return;
        }
      } else if (isActive) {
        return;
      }
      const existingOutput: unknown = rec["output"];
      let text: string;
      if (name === "recall_history" && !hasMedia) {
        text = this.recallPageStub(block, recallInputs.get(toolCallId) ?? null);
      } else {
        text = this.toolResultPointerStub(block);
      }
      const replacement: TextBlock[] = [{ type: "text", text }];
      let savings =
        Buffer.byteLength(pythonJsonDumps(existingOutput ?? null), "utf8") -
        Buffer.byteLength(pythonJsonDumps(replacement), "utf8");
      // Python sizes with str(existing_output) (repr-ish), not JSON. Sizes
      // only rank candidates, so the JSON approximation preserves order in
      // practice; media clamps to a positive rank either way.
      if (hasMedia) {
        savings = Math.max(1, savings);
      } else if (savings <= 0) {
        return;
      }
      candidates.push([-savings, ordinal, block, text]);
    });
    candidates.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    return candidates;
  }

  private async batchFoldCompletedToolResults(
    agent: ScrollAgentLike,
    tokens: number,
  ): Promise<[number, number]> {
    const candidates = this.toolResultFoldCandidates(agent);
    for (const [, , block, text] of candidates) {
      ScrollContextManager.replaceToolResultWithPointer(block, text);
    }
    if (candidates.length === 0) return [0, tokens];
    return [candidates.length, await this.liveTokens(agent)];
  }

  private async batchFoldSeenActiveResults(
    agent: ScrollAgentLike,
    tokens: number,
  ): Promise<[number, number]> {
    const candidates = this.toolResultFoldCandidates(agent, true);
    for (const [, , block, text] of candidates) {
      ScrollContextManager.replaceToolResultWithPointer(block, text);
    }
    if (candidates.length === 0) return [0, tokens];
    return [candidates.length, await this.liveTokens(agent)];
  }

  private activeThinkingBlocks(
    agent: ScrollAgentLike,
  ): Array<[string, unknown]> {
    const blocks: Array<[string, unknown]> = [];
    for (const msg of this.activeTurnTail(agent)) {
      for (const block of msg.content) {
        if (blockType(block) !== "thinking") continue;
        const rec = block as unknown as Record<string, unknown>;
        const blockIdValue = rec["id"];
        const thinking = rec["thinking"];
        if (blockIdValue && thinking)
          blocks.push([String(blockIdValue), block]);
      }
    }
    return blocks;
  }

  private applyFoldedThinkingFilter(agent: ScrollAgentLike): boolean {
    const setter = agent.setFormatterThinkingOmitIds;
    if (!setter) return false;
    const applied = setter(new Set(this.foldedThinkingBlockIds));
    return applied !== false;
  }

  private async batchFoldSeenActiveThinking(
    agent: ScrollAgentLike,
    tokens: number,
  ): Promise<[number, number]> {
    const candidates = new Set<string>();
    for (const [blockIdValue] of this.activeThinkingBlocks(agent)) {
      if (
        this.seenThinkingBlockIds.has(blockIdValue) &&
        !this.foldedThinkingBlockIds.has(blockIdValue)
      ) {
        candidates.add(blockIdValue);
      }
    }
    if (candidates.size === 0) return [0, tokens];
    for (const id of candidates) this.foldedThinkingBlockIds.add(id);
    if (!this.applyFoldedThinkingFilter(agent)) {
      for (const id of candidates) this.foldedThinkingBlockIds.delete(id);
      return [0, tokens];
    }
    let compactedTokens: number;
    try {
      compactedTokens = await this.liveTokens(agent);
    } catch (err) {
      for (const id of candidates) this.foldedThinkingBlockIds.delete(id);
      this.applyFoldedThinkingFilter(agent);
      throw err;
    }
    if (compactedTokens >= tokens) {
      for (const id of candidates) this.foldedThinkingBlockIds.delete(id);
      this.applyFoldedThinkingFilter(agent);
      return [0, tokens];
    }
    return [candidates.size, compactedTokens];
  }

  private async foldToolResultsUnderPressure(
    agent: ScrollAgentLike,
    tokens: number,
    target: number,
  ): Promise<[number, number]> {
    const candidates = this.toolResultFoldCandidates(agent);
    let folded = 0;
    for (const [, , block, text] of candidates) {
      ScrollContextManager.replaceToolResultWithPointer(block, text);
      folded += 1;
      tokens = await this.liveTokens(agent);
      if (tokens <= target) break;
    }
    return [folded, tokens];
  }

  private persistNew(agent: ScrollAgentLike): void {
    for (const rawMsg of agent.state.context) {
      const msg = messageWithoutAutoMemorySearch(rawMsg);
      if (msg === null) continue;
      const mid = msg.id || String(msg);
      if (this.syntheticIds.has(mid)) continue;
      let anonPos = 0;
      for (const entry of msgToEntries(msg)) {
        let seq: number;
        if (entry.kind === "tool_result") {
          const tcid = entry.toolCallId || `${mid}#anon${anonPos}`;
          anonPos += 1;
          if (this.persistedTcids.has(tcid)) continue;
          seq = this.history.append({
            sessionId: this.sessionId,
            agentId: this.agentId,
            entry,
            dedupKey: tcid,
          });
          this.persistedTcids.add(tcid);
          this.seqByTcid.set(tcid, seq);
        } else {
          const nblk = Array.isArray(entry.blocks) ? entry.blocks.length : 0;
          if (this.persistedIds.has(mid)) {
            const prevSeq = this.modelTurnSeq.get(mid);
            if (prevSeq === undefined) continue;
            const newHeadline =
              Boolean(entry.headline) && !this.leafById.has(mid);
            if (nblk <= (this.modelTurnNblk.get(mid) ?? 0) && !newHeadline) {
              continue;
            }
            this.history.updateEntry(prevSeq, {
              content: entry.content,
              headline: entry.headline,
              blocks: entry.blocks,
              toolCallId: entry.toolCallId,
              name: entry.name,
              toolState: entry.toolState,
              toolInput: entry.toolInput,
              metadata: entry.metadata,
              hasMetadata: true,
            });
            this.modelTurnNblk.set(mid, nblk);
            if (newHeadline) {
              this.leafById.set(mid, {
                seq: prevSeq,
                headline: entry.headline ?? "",
              });
            }
            continue;
          }
          seq = this.history.append({
            sessionId: this.sessionId,
            agentId: this.agentId,
            entry,
            dedupKey: mid,
          });
          this.persistedIds.add(mid);
          this.modelTurnSeq.set(mid, seq);
          this.modelTurnNblk.set(mid, nblk);
          if (entry.headline) {
            this.leafById.set(mid, { seq, headline: entry.headline });
          }
        }
        const prev = this.seqById.get(mid) ?? [seq, seq];
        this.seqById.set(mid, [Math.min(prev[0], seq), Math.max(prev[1], seq)]);
      }
    }
  }

  private static isContinuationStub(msg: Msg): boolean {
    const metadata = msg.metadata;
    if (!metadata) return false;
    const tag = metadata[QWENPAW_MESSAGE_TAG_KEY];
    return typeof tag === "string" && SYNTHETIC_USER_MESSAGE_TAGS.has(tag);
  }

  private activeTurnTail(agent: ScrollAgentLike): Msg[] {
    const context = agent.state.context;
    for (let idx = context.length - 1; idx >= 0; idx -= 1) {
      const msg = context[idx] as Msg;
      if (this.syntheticIds.has(msg.id)) continue;
      if (msg.role !== "user") continue;
      if (ScrollContextManager.isContinuationStub(msg)) continue;
      return context.slice(idx).filter((m) => !this.syntheticIds.has(m.id));
    }
    return [];
  }

  private restoreFullTailMessages(agent: ScrollAgentLike, tail: Msg[]): Msg[] {
    const liveById = new Map<string, Msg>();
    for (const msg of agent.state.context) {
      if (!this.syntheticIds.has(msg.id)) liveById.set(msg.id, msg);
    }
    return tail.map((m) => liveById.get(m.id) ?? m);
  }

  private repairDanglingUserBoundary(
    middle: Msg[],
    tail: Msg[],
    activeIds: Set<string>,
  ): [Msg[], Msg[]] {
    if (middle.length === 0 || tail.length === 0) return [middle, tail];
    if (middle[middle.length - 1]?.role !== "user") return [middle, tail];
    let moveCount = 0;
    for (const msg of tail) {
      if (activeIds.has(msg.id) || msg.role === "user") break;
      moveCount += 1;
    }
    if (moveCount === 0) return [middle, tail];
    const moved = tail.slice(0, moveCount);
    const rest = tail.slice(moveCount);
    return [[...middle, ...moved], rest];
  }

  private rebuildContext(agent: ScrollAgentLike, tail: Msg[]): void {
    const contextSize = Math.trunc(agent.model.contextSize || 0);
    const indexDetailBudget = Math.max(
      512,
      Math.min(16_000, Math.trunc(contextSize * 0.05)),
    );
    let memory = this.index.render({ detailCharBudget: indexDetailBudget });
    if (this.continuationSummary) {
      const body =
        this.index.render({
          includeEnvelope: false,
          includeLiveBanner: false,
          detailCharBudget: indexDetailBudget,
        }) +
        "\n\n" +
        this.continuationSummary.renderBackground({
          stale: this.summaryUpdateFailed,
          includeEnvelope: false,
        }) +
        "\n" +
        renderLiveTurnBanner();
      memory = `<system-info>\n${body}\n</system-info>`;
    }
    if (this.summaryGaps.length) {
      const spans = this.summaryGaps
        .map(([lo, hi]) => JSON.stringify({ op: "expand", lo, hi }))
        .join(", ");
      memory +=
        "\n<system-info>Summary gaps from earlier failures. If relevant, verify these archived turns with recall_history before relying on the summary: " +
        spans +
        "</system-info>";
    }
    const placeholder = textMsg("user", memory, "memory");
    placeholder.metadata = {
      [QWENPAW_MESSAGE_TAG_KEY]: SCROLL_MEMORY_MESSAGE_TAG,
    };
    this.syntheticIds.add(placeholder.id);
    agent.state.context = [placeholder, ...tail];
  }

  private pruneBookkeepingToLiveContext(agent: ScrollAgentLike): void {
    const liveMsgIds = new Set<string>();
    const liveToolIds = new Set<string>();
    const liveThinkingIds = new Set<string>();
    for (const msg of agent.state.context) {
      liveMsgIds.add(String(msg.id));
      for (const block of msg.content) {
        const btype = blockType(block);
        if (btype === "thinking") {
          const bid = blockId(block);
          if (bid) liveThinkingIds.add(bid);
          continue;
        }
        if (
          btype !== "tool_call" &&
          btype !== "tool_use" &&
          btype !== "tool_result"
        )
          continue;
        const tcid = blockId(block);
        if (tcid) liveToolIds.add(tcid);
      }
    }
    this.persistedIds = new Set(
      [...this.persistedIds].filter((id) => liveMsgIds.has(id)),
    );
    this.persistedTcids = new Set(
      [...this.persistedTcids].filter((id) => liveToolIds.has(id)),
    );
    this.seenToolResultIds = new Set(
      [...this.seenToolResultIds].filter((id) => liveToolIds.has(id)),
    );
    this.seenThinkingBlockIds = new Set(
      [...this.seenThinkingBlockIds].filter((id) => liveThinkingIds.has(id)),
    );
    this.foldedThinkingBlockIds = new Set(
      [...this.foldedThinkingBlockIds].filter((id) => liveThinkingIds.has(id)),
    );
    this.applyFoldedThinkingFilter(agent);
    this.syntheticIds = new Set(
      [...this.syntheticIds].filter((id) => liveMsgIds.has(id)),
    );
    this.seqById = new Map(
      [...this.seqById].filter(([k]) => liveMsgIds.has(k)),
    );
    this.modelTurnSeq = new Map(
      [...this.modelTurnSeq].filter(([k]) => liveMsgIds.has(k)),
    );
    this.modelTurnNblk = new Map(
      [...this.modelTurnNblk].filter(([k]) => liveMsgIds.has(k)),
    );
    this.leafById = new Map(
      [...this.leafById].filter(([k]) => liveMsgIds.has(k)),
    );
    this.seqByTcid = new Map(
      [...this.seqByTcid].filter(([k]) => liveToolIds.has(k)),
    );
  }

  private indexEvicted(middle: Msg[]): void {
    const leaves: Leaf[] = [];
    let lo: number | null = null;
    let hi: number | null = null;
    for (const m of middle) {
      const mid = m.id || String(m);
      const rng = this.seqById.get(mid);
      if (rng) {
        lo = lo === null ? rng[0] : Math.min(lo, rng[0]);
        hi = hi === null ? rng[1] : Math.max(hi, rng[1]);
      }
      const leaf = this.leafById.get(mid);
      if (leaf) leaves.push(leaf);
    }
    if (lo === null || hi === null) return;
    this.index.addEviction(leaves, { seqLo: lo, seqHi: hi });
  }

  describeIndex(): string {
    return this.index.describe();
  }

  describeSummary(): string {
    return this.continuationSummary ? this.continuationSummary.render() : "";
  }

  toDict(): Record<string, unknown> {
    const seqById: Record<string, [number, number]> = {};
    for (const [k, v] of this.seqById) seqById[k] = [v[0], v[1]];
    const leafById: Record<string, [number, string]> = {};
    for (const [k, v] of this.leafById) leafById[k] = [v.seq, v.headline];
    return {
      token_estimate:
        typeof this.tokenEstimateModelKey === "string"
          ? {
              margin: this.tokenEstimateMargin,
              model_key: this.tokenEstimateModelKey,
              context_size: this.tokenEstimateContextSize,
            }
          : null,
      persisted_ids: [...this.persistedIds].sort(),
      persisted_tcids: [...this.persistedTcids].sort(),
      seen_tool_result_ids: [...this.seenToolResultIds].sort(),
      seen_thinking_block_ids: [...this.seenThinkingBlockIds].sort(),
      folded_thinking_block_ids: [...this.foldedThinkingBlockIds].sort(),
      seq_by_tcid: Object.fromEntries(this.seqByTcid),
      synthetic_ids: [...this.syntheticIds].sort(),
      seq_by_id: seqById,
      model_turn_seq: Object.fromEntries(this.modelTurnSeq),
      model_turn_nblk: Object.fromEntries(this.modelTurnNblk),
      leaf_by_id: leafById,
      index: this.index.toDict(),
      continuation_summary: this.continuationSummary
        ? this.continuationSummary.toDict()
        : null,
      summary_update_failed: this.summaryUpdateFailed,
      summary_gaps: this.summaryGaps,
    };
  }

  loadState(data: unknown): void {
    if (data === null || typeof data !== "object" || Array.isArray(data))
      return;
    const rec = data as Record<string, unknown>;
    this.tokenEstimateMargin = 0;
    this.tokenEstimateModelKey = null;
    this.tokenEstimateModelRef = null;
    this.tokenEstimateContextSize = null;
    const estimate = rec["token_estimate"];
    if (
      estimate !== null &&
      typeof estimate === "object" &&
      !Array.isArray(estimate)
    ) {
      const e = estimate as Record<string, unknown>;
      if (
        Number.isInteger(e["margin"]) &&
        (e["margin"] as number) >= 0 &&
        typeof e["model_key"] === "string" &&
        Number.isInteger(e["context_size"]) &&
        (e["context_size"] as number) > 0
      ) {
        this.tokenEstimateMargin = e["margin"] as number;
        this.tokenEstimateModelKey = e["model_key"];
        this.tokenEstimateModelRef = e["model_key"];
        this.tokenEstimateContextSize = e["context_size"] as number;
      }
    }
    const strSet = (key: string): Set<string> => {
      const raw: unknown = rec[key];
      return new Set(Array.isArray(raw) ? raw.map(String) : []);
    };
    this.persistedIds = strSet("persisted_ids");
    this.persistedTcids = strSet("persisted_tcids");
    this.seenToolResultIds = strSet("seen_tool_result_ids");
    this.seenThinkingBlockIds = strSet("seen_thinking_block_ids");
    this.foldedThinkingBlockIds = strSet("folded_thinking_block_ids");
    const numMap = (key: string): Map<string, number> => {
      const raw: unknown = rec[key];
      const out = new Map<string, number>();
      if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
        for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
          out.set(k, Number(v));
        }
      }
      return out;
    };
    this.seqByTcid = numMap("seq_by_tcid");
    this.syntheticIds = strSet("synthetic_ids");
    {
      const raw: unknown = rec["seq_by_id"];
      const out = new Map<string, [number, number]>();
      if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
        for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
          if (Array.isArray(v) && v.length >= 2) {
            out.set(k, [Number(v[0]), Number(v[1])]);
          }
        }
      }
      this.seqById = out;
    }
    this.modelTurnSeq = numMap("model_turn_seq");
    this.modelTurnNblk = numMap("model_turn_nblk");
    {
      const raw: unknown = rec["leaf_by_id"];
      const out = new Map<string, Leaf>();
      if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
        for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
          if (Array.isArray(v) && v.length >= 2) {
            out.set(k, { seq: Number(v[0]), headline: String(v[1]) });
          }
        }
      }
      this.leafById = out;
    }
    const indexRaw: unknown = rec["index"];
    this.index =
      indexRaw !== null &&
      typeof indexRaw === "object" &&
      !Array.isArray(indexRaw)
        ? EvictionIndex.fromDict(indexRaw as Record<string, unknown>)
        : new EvictionIndex(this.sessionId, this.agentId);
    const rawSummary: unknown = rec["continuation_summary"];
    this.continuationSummary =
      rawSummary !== null &&
      typeof rawSummary === "object" &&
      !Array.isArray(rawSummary)
        ? ContinuationSummary.fromDict(rawSummary as Record<string, unknown>)
        : null;
    this.summaryUpdateFailed = Boolean(rec["summary_update_failed"] ?? false);
    const gaps = rec["summary_gaps"];
    this.summaryGaps = [];
    if (Array.isArray(gaps))
      for (const span of gaps.slice(-4)) {
        if (
          Array.isArray(span) &&
          Number.isSafeInteger(span[0]) &&
          Number.isSafeInteger(span[1]) &&
          span[0] > 0 &&
          span[1] >= span[0]
        )
          this.summaryGaps.push([span[0], span[1]]);
      }
  }

  purgeOld(retentionDays: number, opts: { dryRun?: boolean } = {}): number {
    if (retentionDays <= 0) return 0;
    const cutoff = new Date(Date.now() - retentionDays * 86400000)
      .toISOString()
      .replace(/Z$/, "+00:00");
    return this.history.purge({ before: cutoff, dryRun: opts.dryRun ?? false });
  }

  close(): void {
    this.closedFlag = true;
    if (this.historyAcquired) {
      this.history.release();
      this.historyAcquired = false;
    } else if (this.ownsHistory) {
      this.history.close();
    }
  }
}
