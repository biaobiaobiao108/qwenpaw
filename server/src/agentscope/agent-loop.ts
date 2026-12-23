// TS ReAct loop replacing the AgentScope ReActAgent surface:
// streams provider output as AgentScope-shaped events
// (TEXT_BLOCK_*, THINKING_BLOCK_*, TOOL_CALL_*, TOOL_RESULT_*,
// MODEL_CALL_END, REPLY_END, EXCEED_MAX_ITERS) so the runtime
// Envelope can translate them unchanged. Steer middleware hooks
// (onReasoning before each model step, onReply continuation) are
// honored when a SteerControl is supplied.
import { toolResultText } from "./message.ts";
import { fallbackSummary, PLAN_KEY } from "./continuity.ts";
import { redactSecrets } from "../agents/context/scroll/continuation-summary.ts";
import type {
  ContentBlock,
  Msg,
  ToolResultBlock,
  ToolUseBlock,
} from "./message.ts";
import {
  TurnControl,
  stopMessages,
  type TurnBudget,
  type StopReason,
} from "./turn-control.ts";
import { executeCoordinatedTool } from "../tool-calls/dispatch.ts";
import { textMsg } from "./message.ts";
import { streamChat, type ChatRequest } from "../providers/client.ts";
import type { ProviderPreset } from "../providers/provider-catalog.ts";
import type { Toolkit, ToolContext } from "./toolkit.ts";
import type { AgentScopeEvent } from "../runtime/envelope.ts";
import type { SteerControl } from "../runtime/steer.ts";
import { SteerOutput } from "../runtime/steer.ts";
import type { SteerAgentLike } from "../runtime/steer.ts";
import {
  pruneFreshToolOutput,
  pruneHistoryToolResults,
  TOOL_RESULT_METADATA_KEY,
  type PruningRuntimeConfig,
} from "../agents/context/tool-result-pruner.ts";
import {
  chatEventHasMeaningfulContent,
  streamWithOverflowRecovery,
} from "../agents/context/overflow-recovery.ts";
import {
  DecisionCompactor,
  type DecisionCompactConfigValues,
  type DecisionFn,
} from "../agents/context/decision-compaction.ts";
import {
  isContextOverflowError,
  isRequestBodyTooLarge,
} from "../providers/error-utils.ts";
import type { QwenPawOffloader } from "../agents/offloader.ts";
import type {
  ScrollAgentLike,
  ScrollContextManager,
} from "../agents/context/scroll/manager.ts";
import {
  applyVisualCompression,
  type VisualCompactOptions,
} from "../agents/context/visual-compression/runtime/middleware.ts";
import {
  StopAction,
  applyStopResult,
  checkPendingGates,
  runStopHandlers,
  type GatePendingAgentLike,
  type StopHandlerRegistration,
  type StopHandlerResult,
} from "../loop/gates/index.ts";
import { LOOP_CONTINUATION_MESSAGE_TAG } from "../loop/gates/runner.ts";
import { QWENPAW_MESSAGE_TAG_KEY } from "../agents/context/scroll/manager.ts";
import { recordSessionTokens } from "../token-usage/counter.ts";
import type { ToolCoordinator } from "../tool-calls/coordinator.ts";
import type { ToolFinalResponse } from "../tool-calls/entry.ts";
import type {
  MemoryLoopState,
  MemoryMiddlewareLogic,
} from "../agents/memory/memory-middleware.ts";

export type AgentLoopEvent = AgentScopeEvent | SteerOutput;

export interface AgentLoopOptions {
  preset: ProviderPreset;
  apiKey: string;
  model: string;
  system?: string;
  toolkit: Toolkit;
  maxSteps?: number;
  turnBudget?: TurnBudget;
  nativeSearch?: ChatRequest["nativeSearch"];
  unchangedRoundLimit?: number;
  sessionId?: string;
  rootSessionId?: string;
  rootAgentId?: string;
  agentId?: string;
  toolCoordinator?: ToolCoordinator | null;
  stopHandlers?: StopHandlerRegistration[];
  temperature?: number;
  fetchFn?: typeof fetch;
  context?: ToolContext;
  steerControl?: SteerControl | null;
  agentName?: string;
  contextSize?: number;
  compactEnabled?: boolean;
  triggerRatio?: number;
  reserveRatio?: number;
  tokenEstimateDivisor?: number;
  pruning?: PruningRuntimeConfig;
  summarizeFn?: (messages: Msg[]) => Promise<string | null>;
  offloader?: QwenPawOffloader;
  decisionCompaction?: {
    config: DecisionCompactConfigValues;
    decisionFn: DecisionFn;
  };
  scrollManager?: ScrollContextManager;
  scrollLanguage?: string;
  visualCompact?: VisualCompactOptions;
  memoryMiddleware?: MemoryMiddlewareLogic | null;
  takeBrowserHandoff?: (sessionId: string) => { reason?: string } | null;
}

export interface AgentLoopState {
  context: Msg[];
  middle_context: Record<string, unknown>;
  cur_iter: number;
  reply_context: { structured_schema: unknown };
  summary: string | null;
}

const COMPRESSION_INSTRUCTION = (currentTime: string) =>
  "<system-hint>You have been working on the task described above. " +
  "Now write a continuation summary that will allow you to resume " +
  "work efficiently in a future context window where the " +
  "conversation history will be replaced with this summary. " +
  "Your summary should be structured, concise, and actionable.\n" +
  `The current time is ${currentTime}.\n` +
  "This summary may itself be summarized again later, and the " +
  "conversation history it refers to will be gone, so every " +
  "reference must be self-contained — resolve anything that " +
  "depends on the vanished context into an absolute, " +
  "fully-qualified form:\n" +
  "- Time: convert relative expressions ('today', 'now', " +
  "'yesterday', 'tomorrow', 'recently') to absolute dates using " +
  "the current time above; re-anchor them even if an earlier " +
  "summary already wrote them relatively.\n" +
  "- Names & pointers: use file paths, symbol names, PR/issue " +
  "numbers, IDs, URLs, and exact commands/error strings verbatim " +
  "instead of 'this file', 'the above', 'the second approach', " +
  "'the 5 failing tests'.\n" +
  "- In-flight work: record everything still pending, especially " +
  "tools launched in the background whose results you are still " +
  "waiting on — give each one's id and a short note of what it is " +
  "doing — and mark each item's owner (user request vs your own " +
  "decision) and status (done / pending / blocked).\n" +
  "Write the summary with these sections: # Task Overview, " +
  "# Current State, # Important Discoveries, # Next Steps, " +
  "# Context to Preserve.\n" +
  "</system-hint>";

function dataBlockMediaType(
  blockType: "image" | "audio" | "video" | "file",
): string {
  switch (blockType) {
    case "image":
      return "image/*";
    case "audio":
      return "audio/*";
    case "video":
      return "video/*";
    case "file":
      return "application/octet-stream";
  }
}

export class AgentLoop implements SteerAgentLike, GatePendingAgentLike {
  readonly name: string;
  readonly reactConfig: { max_iters: number };
  readonly state: AgentLoopState & {
    hasAwaitingToolCalls: (agentName: string) => boolean;
  };
  gatePendingStop: StopHandlerResult | null = null;
  gatePendingContinue: StopHandlerResult | null = null;
  private readonly sessionId: string;
  private readonly rootSessionId: string;
  private readonly rootAgentId: string;
  private readonly toolCoordinator: ToolCoordinator | null;
  private readonly stopHandlers: StopHandlerRegistration[];
  private turnUsage = { promptTokens: 0, completionTokens: 0 };
  private readonly preset: ProviderPreset;
  private readonly apiKey: string;
  private readonly modelId: string;
  private readonly system: string | undefined;
  private readonly toolkitRef: Toolkit;
  private readonly maxSteps: number;
  private readonly turnBudget: TurnBudget;
  private readonly nativeSearch: ChatRequest["nativeSearch"];
  private readonly unchangedRoundLimit: number;
  previousToolResultChanged = false;
  private readonly temperature: number | undefined;
  private readonly fetchFn: typeof fetch;
  private readonly context: ToolContext;
  private readonly steerControl: SteerControl | null;
  private readonly contextSize: number | undefined;
  private readonly compactEnabled: boolean;
  private readonly triggerRatio: number;
  private readonly reserveRatio: number;
  private readonly tokenEstimateDivisor: number;
  private readonly pruning: PruningRuntimeConfig | undefined;
  private readonly summarizeFn:
    ((messages: Msg[]) => Promise<string | null>) | undefined;
  private readonly offloader: QwenPawOffloader | undefined;
  private readonly decisionCompaction:
    { config: DecisionCompactConfigValues; decisionFn: DecisionFn } | undefined;
  private decisionCompactor: DecisionCompactor | null = null;
  private readonly scrollManager: ScrollContextManager | undefined;
  private readonly scrollLanguage: string | undefined;
  private readonly visualCompact: VisualCompactOptions | undefined;
  private readonly memoryMiddleware: MemoryMiddlewareLogic | null;
  private readonly takeBrowserHandoff:
    ((sessionId: string) => { reason?: string } | null) | undefined;
  private omittedThinkingIds = new Set<string>();
  private scrollLikeCache: ScrollAgentLike | null = null;
  private awaitingTools = false;
  private blockCounter = 0;

  constructor(opts: AgentLoopOptions) {
    this.preset = opts.preset;
    this.apiKey = opts.apiKey;
    this.modelId = opts.model;
    this.system = opts.system;
    this.toolkitRef = opts.toolkit;
    this.maxSteps = opts.maxSteps ?? 25;
    this.turnBudget = opts.turnBudget ?? {};
    this.nativeSearch = opts.nativeSearch;
    this.unchangedRoundLimit = opts.unchangedRoundLimit ?? 3;
    this.temperature = opts.temperature;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.context = {
      ...(opts.context ?? {}),
      toolkit: opts.context?.toolkit ?? opts.toolkit,
    };
    this.steerControl = opts.steerControl ?? null;
    this.contextSize = opts.contextSize;
    this.compactEnabled = opts.compactEnabled ?? true;
    this.triggerRatio = opts.triggerRatio ?? 0.8;
    this.reserveRatio = opts.reserveRatio ?? 0.1;
    this.tokenEstimateDivisor = opts.tokenEstimateDivisor ?? 4;
    this.pruning = opts.pruning;
    this.summarizeFn = opts.summarizeFn;
    this.offloader = opts.offloader;
    this.decisionCompaction = opts.decisionCompaction;
    this.scrollManager = opts.scrollManager;
    this.scrollLanguage = opts.scrollLanguage;
    this.visualCompact = opts.visualCompact;
    this.memoryMiddleware = opts.memoryMiddleware ?? null;
    this.takeBrowserHandoff = opts.takeBrowserHandoff;
    this.sessionId = opts.sessionId ?? "";
    this.rootSessionId = opts.rootSessionId ?? this.sessionId;
    this.rootAgentId = opts.rootAgentId ?? opts.agentId ?? "";
    this.toolCoordinator = opts.toolCoordinator ?? null;
    this.stopHandlers = opts.stopHandlers ?? [];
    this.name = opts.agentName ?? "assistant";
    this.reactConfig = { max_iters: this.maxSteps };
    this.state = {
      context: [],
      middle_context: {},
      cur_iter: 0,
      reply_context: { structured_schema: null },
      summary: null,
      hasAwaitingToolCalls: () => this.awaitingTools,
    };
    if (this.steerControl) this.steerControl.agent = this;
  }

  stateDict(): Record<string, unknown> {
    return {
      state: {
        context: this.state.context.map((m) => ({
          ...m,
          content: m.content.map((b) => ({ ...b })),
        })),
        middle_context: { ...this.state.middle_context },
        cur_iter: this.state.cur_iter,
        reply_context: { structured_schema: null },
        summary: this.state.summary,
      },
    };
  }

  get model(): string {
    return this.modelId;
  }

  get toolkit(): Toolkit {
    return this.toolkitRef;
  }

  private nextBlockId(kind: string): string {
    this.blockCounter += 1;
    return `${kind}-${this.blockCounter}`;
  }

  private estimateForMessages(messages: Msg[]): number {
    const parts: string[] = [];
    if (this.system) parts.push(this.system);
    if (this.state.summary) parts.push(this.state.summary);
    for (const m of messages) parts.push(JSON.stringify(m));
    parts.push(JSON.stringify(this.toolkitRef.definitions()));
    const bytes = parts.reduce(
      (sum, part) => sum + Buffer.byteLength(part, "utf8"),
      0,
    );
    return Math.ceil(bytes / this.tokenEstimateDivisor);
  }

  private estimateTokens(extraMessages: Msg[] = []): number {
    const parts: string[] = [];
    if (this.system) parts.push(this.system);
    if (this.state.summary) parts.push(this.state.summary);
    for (const m of this.state.context) parts.push(JSON.stringify(m));
    for (const m of extraMessages) parts.push(JSON.stringify(m));
    parts.push(JSON.stringify(this.toolkitRef.definitions()));
    const bytes = parts.reduce(
      (sum, part) => sum + Buffer.byteLength(part, "utf8"),
      0,
    );
    return Math.ceil(bytes / this.tokenEstimateDivisor);
  }

  private sanitizeToolMessages(): void {
    const pending = new Map<string, number>();
    for (const msg of this.state.context) {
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
    this.state.context = this.state.context.filter(
      (msg) => msg.content.length > 0,
    );
  }

  private splitForCompression(reserveTokens: number): [Msg[], Msg[]] {
    const baseEstimate = Math.ceil(
      Buffer.byteLength(
        JSON.stringify([
          this.system ?? "",
          this.state.summary ?? "",
          this.toolkitRef.definitions(),
        ]),
        "utf8",
      ) / this.tokenEstimateDivisor,
    );
    let msgIndex = this.state.context.length - 1;
    while (msgIndex >= 0) {
      const tailBytes = this.state.context
        .slice(msgIndex)
        .reduce(
          (sum, m) => sum + Buffer.byteLength(JSON.stringify(m), "utf8"),
          0,
        );
      const tailEstimate =
        baseEstimate + Math.ceil(tailBytes / this.tokenEstimateDivisor);
      if (tailEstimate >= reserveTokens) break;
      msgIndex -= 1;
    }
    if (msgIndex < 0) return [[], [...this.state.context]];
    return [
      this.state.context.slice(0, msgIndex),
      this.state.context.slice(msgIndex + 1),
    ];
  }

  private scrollAgentLike(): ScrollAgentLike {
    if (this.scrollLikeCache) return this.scrollLikeCache;
    const like: ScrollAgentLike = {
      state: this.state,
      model: {
        contextSize: this.contextSize ?? 0,
        modelKey: `${this.preset.id}:${this.modelId}`,
        ...(this.summarizeFn
          ? {
              chat: async ({ messages }: { messages: Msg[] }) =>
                (await this.summarizeFn?.(messages)) ?? "",
            }
          : {}),
      },
      contextConfig: {
        triggerRatio: this.triggerRatio,
        reserveRatio: this.reserveRatio,
      },
      language: this.scrollLanguage ?? "en",
      decisionCompactionEnabled: this.decisionCompaction !== undefined,
      tryDecisionCompact: async ({ tokens }) =>
        this.tryDecisionCompactFull(tokens),
      setFormatterThinkingOmitIds: (ids) => {
        this.omittedThinkingIds = new Set(ids);
        return true;
      },
      prepareModelInput: async () => ({
        tools: this.toolkitRef.definitions(),
        messages: this.state.context,
      }),
      countInputTokens: async () => this.estimateTokens(),
      splitForCompression: async (reserveTokens) =>
        this.splitForCompression(reserveTokens),
    };
    this.scrollLikeCache = like;
    return like;
  }

  private saveThroughScroll(): void {
    if (this.scrollManager) {
      this.scrollManager.onSave(this.scrollAgentLike());
    }
  }

  private omitThinkingFromRequest(messages: Msg[]): Msg[] {
    if (this.omittedThinkingIds.size === 0) return messages;
    return messages.map((msg) => ({
      ...msg,
      content: msg.content.filter(
        (b) =>
          !(
            b.type === "thinking" &&
            b.id !== undefined &&
            this.omittedThinkingIds.has(b.id)
          ),
      ),
    }));
  }

  private applyVisualCompact(messages: Msg[]): Msg[] {
    if (!this.visualCompact) return messages;
    return applyVisualCompression(
      messages,
      new Set(this.state.context.map((m) => m.id)),
      this.visualCompact,
    );
  }

  // Public entry for standalone /compact (Python
  // Agent.compress_context): forces one native or scroll
  // compaction pass over the current state. Returns whether
  // anything was evicted or folded.
  async compressContext(
    opts: { instructions?: string } = {},
  ): Promise<boolean> {
    return this.maybeCompressContext({
      force: true,
      ...(opts.instructions !== undefined
        ? { instructions: opts.instructions }
        : {}),
    });
  }

  private async maybeCompressContext(
    opts: { force?: boolean; instructions?: string } = {},
  ): Promise<boolean> {
    const logic = this.memoryMiddleware;
    if (logic === null) return this.maybeCompressContextInner(opts);
    const state = this.memoryLoopState();
    const before = logic.snapshotPendingTurns(state);
    const statsNow = (): { scrollStats?: Record<string, number> } =>
      this.scrollManager
        ? { scrollStats: { ...this.scrollManager.lastCompress } }
        : {};
    let result: boolean;
    try {
      result = await this.maybeCompressContextInner(opts);
    } catch (err) {
      logic.afterCompressFailure({ state, before, ...statsNow() });
      throw err;
    }
    await logic.afterCompress({
      state,
      before,
      sessionIdHint: this.sessionId,
      ...statsNow(),
    });
    return result;
  }

  private memoryLoopState(): MemoryLoopState {
    const state = this.state;
    return {
      get context(): Msg[] {
        return state.context;
      },
      set context(value: Msg[]) {
        state.context = value;
      },
      get summary(): string | null {
        return state.summary;
      },
      set summary(value: string | null) {
        state.summary = value;
      },
      get middleContext(): Record<string, unknown> {
        return state.middle_context;
      },
      set middleContext(value: Record<string, unknown>) {
        state.middle_context = value;
      },
    };
  }

  private async maybeCompressContextInner(
    opts: { force?: boolean; instructions?: string } = {},
  ): Promise<boolean> {
    this.sanitizeToolMessages();
    const force = opts.force ?? false;
    if (this.scrollManager) {
      const like = this.scrollAgentLike();
      this.scrollManager.onSave(like);
      if (!this.compactEnabled) return false;
      if (this.contextSize === undefined && !force) return false;
      const scrollThreshold =
        this.contextSize === undefined
          ? 0
          : this.triggerRatio * this.contextSize;
      if (!force && this.estimateTokens() < scrollThreshold) return false;
      await this.scrollManager.compress(
        like,
        force
          ? { triggerRatio: 0, reserveRatio: this.reserveRatio }
          : undefined,
        opts.instructions !== undefined
          ? { hint: opts.instructions }
          : undefined,
      );
      return (
        (this.scrollManager.lastCompress["evicted"] ?? 0) > 0 ||
        (this.scrollManager.lastCompress["folded"] ?? 0) > 0
      );
    }
    if (!this.compactEnabled) return false;
    if (this.contextSize === undefined && !force) return false;
    const threshold =
      this.contextSize === undefined ? 0 : this.triggerRatio * this.contextSize;
    const estimated = this.estimateTokens();
    if (!force && estimated < threshold) return false;
    if (!force && this.state.context.length === 0) {
      const suffix = this.state.summary ? "and the compression summary " : "";
      const shown = Number.isInteger(threshold)
        ? `${threshold}.0`
        : String(threshold);
      throw new Error(
        `The system prompt ${suffix}exceed(s) the compression ` +
          `threshold (${shown} tokens), cannot be compressed.`,
      );
    }
    // Decision-model compaction first (Python react_agent
    // _compress_context_impl): commit validated tool-result
    // previews when they bring the input under the trigger; a
    // committed-but-still-large result falls through to native
    // compression on the new context.
    if (this.decisionCompaction && this.contextSize !== undefined) {
      const decisionResult = await this.tryDecisionCompactFull(estimated);
      if (decisionResult.changed) {
        const after = this.estimateTokens();
        if (after <= threshold) return true;
        if (after >= estimated && !force) return false;
      }
    }
    const split = (reserveTokens: number): [Msg[], Msg[]] =>
      this.splitForCompression(reserveTokens);

    let reserveTarget =
      this.contextSize === undefined ? 0 : this.reserveRatio * this.contextSize;
    if (force) reserveTarget = 0;
    let [toCompress, toReserve] = split(reserveTarget);
    if (toCompress.length === 0 && !force) {
      [toCompress, toReserve] = split(0);
    }
    if (toCompress.length === 0) return false;
    const systemMsg = textMsg("system", this.system ?? "");
    systemMsg.name = "system";
    const summaryMsg = this.state.summary
      ? textMsg("user", this.state.summary)
      : null;
    const userInstruction = opts.instructions?.trim()
      ? textMsg("user", opts.instructions.trim())
      : null;
    const instruction = textMsg(
      "user",
      COMPRESSION_INSTRUCTION(new Date().toISOString()),
    );
    const messages = [
      systemMsg,
      ...(summaryMsg ? [summaryMsg] : []),
      ...toCompress,
      ...(userInstruction ? [userInstruction] : []),
      instruction,
    ];
    let summary: string | null = null;
    if (this.summarizeFn) {
      try {
        const candidate = (await this.summarizeFn(messages))?.trim();
        if (
          candidate &&
          Buffer.byteLength(candidate) <=
            Math.min(
              32000,
              Math.max(
                256,
                (this.contextSize ?? 32000) * this.tokenEstimateDivisor * 0.3,
              ),
            )
        ) {
          summary = redactSecrets(candidate);
        }
      } catch (exc) {
        console.warn(
          `Context summarization failed, falling back to truncation: ${exc instanceof Error ? exc.message : String(exc)}`,
        );
        summary = null;
      }
    }
    if (summary) {
      this.state.summary = summary;
    } else {
      this.state.summary = fallbackSummary(
        toCompress,
        this.state.summary,
        Math.min(
          3000,
          Math.max(128, Math.floor((this.contextSize ?? 16000) * 0.25)),
        ),
      );
      console.warn(
        "Summary generation failed: Falling back to context truncation.",
      );
    }
    if (this.offloader && toCompress.length > 0) {
      try {
        this.offloader.offloadContext(toCompress);
      } catch (exc) {
        console.warn(
          `Failed to offload compressed context: ${exc instanceof Error ? exc.message : String(exc)}`,
        );
      }
    }
    this.state.context = toReserve;
    return true;
  }

  private async tryDecisionCompactFull(tokens: number): Promise<{
    changed: boolean;
    tokensAfter: number;
  }> {
    if (!this.decisionCompaction)
      return { changed: false, tokensAfter: tokens };
    if (!this.decisionCompactor) {
      this.decisionCompactor = new DecisionCompactor({
        config: this.decisionCompaction.config,
        decisionFn: this.decisionCompaction.decisionFn,
        offloader: this.offloader ?? null,
      });
    }
    const result = await this.decisionCompactor.compact({
      messages: this.state.context,
      tokens,
      host: {
        countCandidateTokens: (candidate) =>
          this.estimateForMessages(candidate),
        liveSnapshot: () => JSON.stringify(this.state.context),
        commitCandidate: (candidate) => {
          this.state.context = candidate;
        },
        rollbackCandidate: (candidate, original) => {
          if (this.state.context === candidate) {
            this.state.context = original;
          }
        },
        sessionId: () =>
          this.context.agentContext?.sessionId ?? this.context.sessionId ?? "",
      },
    });
    return result;
  }

  private async recoverFromOverflow(err: unknown): Promise<boolean> {
    if (!isContextOverflowError(err) && !isRequestBodyTooLarge(err)) {
      return false;
    }
    if (this.scrollManager) {
      try {
        return await this.scrollManager.recoverFromContextOverflow(
          this.scrollAgentLike(),
        );
      } catch (exc) {
        console.warn(
          `Scroll context-overflow recovery failed: ${exc instanceof Error ? exc.message : String(exc)}`,
        );
        return false;
      }
    }
    console.warn(
      "Model input exceeded a size limit; attempting a context recovery step.",
    );
    const before = JSON.stringify(this.state.context);
    try {
      await this.maybeCompressContext({ force: true });
    } catch (exc) {
      console.warn(
        `Context-overflow recovery failed: ${exc instanceof Error ? exc.message : String(exc)}`,
      );
      return false;
    }
    const changed = JSON.stringify(this.state.context) !== before;
    if (!changed) {
      console.warn(
        "Context-overflow recovery did not change the model input; skipping the retry.",
      );
    } else {
      console.info("Context-overflow recovery rebuilt model input; retrying.");
    }
    return changed;
  }

  async *replyStream(
    inputs: Msg[],
    signal?: AbortSignal,
  ): AsyncGenerator<AgentLoopEvent> {
    this.previousToolResultChanged = false;
    const turn = new TurnControl(this.turnBudget, this.maxSteps);
    if (this.toolkitRef.get("update_plan")) {
      turn.bindPlan(this.state.middle_context[PLAN_KEY], (steps) => {
        if (steps.length) this.state.middle_context[PLAN_KEY] = steps;
        else delete this.state.middle_context[PLAN_KEY];
      });
    }
    const replyId = "reply-" + crypto.randomUUID().replace(/-/g, "");
    const remaining = turn.remainingMs;
    const controller = new AbortController();
    const timer =
      remaining <= 2147483647
        ? setTimeout(
            () =>
              controller.abort(
                new DOMException("Turn deadline reached", "TimeoutError"),
              ),
            Math.ceil(remaining),
          )
        : undefined;
    const deadline = timer ? controller.signal : undefined;
    const combined =
      deadline && signal
        ? AbortSignal.any([signal, deadline])
        : (deadline ?? signal);
    try {
      yield* this.runReply(inputs, replyId, turn, combined);
    } catch (error) {
      if (signal?.aborted || !deadline?.aborted) throw error;
      yield* this.endLimited(replyId, turn, "time_budget");
    } finally {
      clearTimeout(timer);
    }
  }

  private async *endLimited(
    replyId: string,
    turn: TurnControl,
    reason: StopReason,
  ): AsyncGenerator<AgentLoopEvent> {
    const message = stopMessages[reason];
    this.state.context.push(textMsg("assistant", message, this.name));
    this.saveThroughScroll();
    yield {
      type: reason === "max_iterations" ? "EXCEED_MAX_ITERS" : "TURN_LIMIT",
      name: this.name,
      reason,
      message,
    };
    await this.memoryMiddleware?.afterReply({ state: this.memoryLoopState() });
    yield {
      type: "REPLY_END",
      reply_id: replyId,
      finished_reason: reason,
      metadata: { turn_progress: turn.snapshot() },
    };
  }

  private async *runReply(
    inputs: Msg[],
    replyId: string,
    turn: TurnControl,
    signal?: AbortSignal,
  ): AsyncGenerator<AgentLoopEvent> {
    this.toolkitRef.startReply(
      inputs
        .flatMap((m) => m.content.map((b) => (b.type === "text" ? b.text : "")))
        .join(" "),
    );
    const toolContext = { ...this.context, turn };
    this.state.context.push(...inputs);
    this.saveThroughScroll();

    yield { type: "REPLY_START", reply_id: replyId };
    this.state.cur_iter = 0;
    this.turnUsage = { promptTokens: 0, completionTokens: 0 };
    for (;;) {
      signal?.throwIfAborted();
      const exhausted =
        turn.exhausted() ??
        (this.state.cur_iter >= this.maxSteps ? "max_iterations" : undefined);
      if (exhausted) {
        yield* this.endLimited(replyId, turn, exhausted);
        return;
      }
      this.state.cur_iter += 1;
      // Pre-check: pending gate actions deferred from the previous
      // tool-call iteration (Python _reasoning pre-check).
      if (this.stopHandlers.length > 0) {
        const pendingStop = checkPendingGates(this, {
          ...(this.takeBrowserHandoff !== undefined
            ? { takeBrowserHandoff: this.takeBrowserHandoff }
            : {}),
        });
        if (pendingStop !== null) {
          const stopText = pendingStop.reason || "Stopped by loop gate.";
          const blockId = this.nextBlockId("text");
          yield { type: "TEXT_BLOCK_START", block_id: blockId };
          yield {
            type: "TEXT_BLOCK_DELTA",
            block_id: blockId,
            delta: stopText,
          };
          yield { type: "TEXT_BLOCK_END", block_id: blockId };
          const stopMsg = textMsg("assistant", stopText, this.name);
          this.state.context.push(stopMsg);
          this.saveThroughScroll();
          yield {
            type: "REPLY_END",
            reply_id: replyId,
            finished_reason: "completed",
            metadata: { turn_progress: turn.snapshot() },
          };
          return;
        }
      }
      // SteerMiddleware.on_reasoning: apply pending inputs before
      // the model step that can still consume them.
      if (this.steerControl) {
        yield* this.steerControl.apply(this);
      }
      // Inject background-tool results before each reasoning step
      // (Python _inject_pending_hints).
      if (this.toolCoordinator !== null && this.sessionId) {
        const hints = await this.toolCoordinator.popPendingHints(
          this.sessionId,
        );
        for (const hint of hints) {
          this.state.context.push(hint);
        }
        if (hints.length > 0) this.saveThroughScroll();
      }
      await this.maybeCompressContext();
      const ackSnapshot = this.scrollManager
        ? {
            tools: this.scrollManager.modelInputToolResultIds(
              this.scrollAgentLike(),
            ),
            thinking: this.scrollManager.modelInputThinkingBlockIds(
              this.scrollAgentLike(),
            ),
          }
        : null;
      const planGuidance = this.toolkitRef.get("update_plan")
        ? "For complex tasks, use update_plan to track concrete milestones and validation. Revise the plan after new evidence. Report incomplete or blocked work honestly. Answer simple requests directly."
        : "";
      signal?.throwIfAborted();
      const system = [
        this.system,
        planGuidance,
        this.toolkitRef.selectForReply
          ? "If a task needs an unavailable tool, inspect load_tools and load its schema first."
          : "",
        turn.guidance(this.unchangedRoundLimit),
      ]
        .filter(Boolean)
        .join("\n\n");
      const buildRequest = (messages?: Msg[] | null): ChatRequest => ({
        model: this.modelId,
        ...(this.nativeSearch ? { nativeSearch: this.nativeSearch } : {}),
        ...(system ? { system } : {}),
        messages: this.applyVisualCompact(
          this.omitThinkingFromRequest(
            messages ??
              (this.state.summary
                ? [textMsg("user", this.state.summary), ...this.state.context]
                : this.state.context),
          ),
        ),
        tools: this.toolkitRef.definitions(),
        ...(this.temperature !== undefined
          ? { temperature: this.temperature }
          : {}),
      });
      let requestMessages: Msg[] | null = null;
      if (this.memoryMiddleware !== null) {
        const base: Msg[] = this.state.summary
          ? [textMsg("user", this.state.summary), ...this.state.context]
          : [...this.state.context];
        requestMessages = await this.memoryMiddleware.prepareSearchInjection({
          state: this.memoryLoopState(),
          requestMessages: base,
        });
      }
      const textParts: string[] = [];
      const thinkingParts: string[] = [];
      const calls: ToolUseBlock[] = [];
      const argFragments = new Map<string, string>();
      const startedCalls = new Set<string>();
      let usage:
        | {
            inputTokens?: number | undefined;
            outputTokens?: number | undefined;
          }
        | undefined;
      let openTextBlock: string | null = null;
      let openThinkingBlock: string | null = null;
      let firstThinkingBlockId: string | null = null;
      const closeThinking = function* (
        this: AgentLoop,
      ): Generator<AgentScopeEvent> {
        if (openThinkingBlock !== null) {
          yield { type: "THINKING_BLOCK_END", block_id: openThinkingBlock };
          openThinkingBlock = null;
        }
      };
      let estimatedInput = 0;
      const prepareRequest = () => {
        const req = buildRequest(requestMessages);
        estimatedInput = Math.ceil(
          Buffer.byteLength(JSON.stringify(req)) / this.tokenEstimateDivisor,
        );
        if (Number.isFinite(turn.remainingTokens)) {
          const remaining = turn.remainingTokens - estimatedInput;
          if (remaining <= 0) return null;
          req.maxTokens = Math.min(remaining, 4096);
        }
        return req;
      };
      signal?.throwIfAborted();
      let request = prepareRequest();
      if (!request) {
        yield* this.endLimited(replyId, turn, "token_budget");
        return;
      }
      for await (const ev of streamWithOverflowRecovery(
        () =>
          streamChat(this.preset, this.apiKey, request!, this.fetchFn, signal),
        async (err) => {
          signal?.throwIfAborted();
          if (await turn.recover(err, signal)) return true;
          if (!(await this.recoverFromOverflow(err))) return false;
          // The old memory injection includes the oversized context.
          requestMessages = null;
          request = prepareRequest();
          return request !== null;
        },
        { meaningful: chatEventHasMeaningfulContent },
      )) {
        signal?.throwIfAborted();
        if (ev.type === "thinking_delta") {
          const text = ev.text ?? "";
          thinkingParts.push(text);
          if (openThinkingBlock === null) {
            openThinkingBlock = this.nextBlockId("thinking");
            if (firstThinkingBlockId === null) {
              firstThinkingBlockId = openThinkingBlock;
            }
            yield {
              type: "THINKING_BLOCK_START",
              block_id: openThinkingBlock,
            };
          }
          yield {
            type: "THINKING_BLOCK_DELTA",
            block_id: openThinkingBlock,
            delta: text,
          };
        } else if (ev.type === "text_delta") {
          const text = ev.text ?? "";
          textParts.push(text);
          yield* closeThinking.call(this);
          if (openTextBlock === null) {
            openTextBlock = this.nextBlockId("text");
            yield { type: "TEXT_BLOCK_START", block_id: openTextBlock };
          }
          yield {
            type: "TEXT_BLOCK_DELTA",
            block_id: openTextBlock,
            delta: text,
          };
        } else if (ev.type === "tool_call_start" && ev.toolCallStart) {
          yield* closeThinking.call(this);
          yield {
            type: "TOOL_CALL_START",
            tool_call_id: ev.toolCallStart.id,
            tool_call_name: ev.toolCallStart.name,
          };
          startedCalls.add(ev.toolCallStart.id);
          if (!argFragments.has(ev.toolCallStart.id))
            argFragments.set(ev.toolCallStart.id, "");
        } else if (ev.type === "tool_call_delta" && ev.toolCallDelta) {
          const { id, argumentsDelta } = ev.toolCallDelta;
          if (!startedCalls.has(id)) {
            startedCalls.add(id);
            yield {
              type: "TOOL_CALL_START",
              tool_call_id: id,
              tool_call_name: "",
            };
          }
          argFragments.set(id, (argFragments.get(id) ?? "") + argumentsDelta);
          yield {
            type: "TOOL_CALL_DELTA",
            tool_call_id: id,
            delta: argumentsDelta,
          };
        } else if (ev.type === "tool_call" && ev.toolCall) {
          calls.push(ev.toolCall);
        } else if (ev.type === "done") {
          usage = ev.usage;
        }
      }
      yield* closeThinking.call(this);
      if (ackSnapshot && this.scrollManager) {
        this.scrollManager.acknowledgeModelInputToolResults(ackSnapshot.tools);
        this.scrollManager.acknowledgeModelInputThinkingBlocks(
          ackSnapshot.thinking,
        );
      }
      if (openTextBlock !== null) {
        yield { type: "TEXT_BLOCK_END", block_id: openTextBlock };
      }
      yield {
        type: "MODEL_CALL_END",
        input_tokens: usage?.inputTokens ?? 0,
        output_tokens: usage?.outputTokens ?? 0,
      };
      const estimatedOutput = Math.ceil(
        Buffer.byteLength(JSON.stringify([textParts, thinkingParts, calls])) /
          this.tokenEstimateDivisor,
      );
      turn.chargeTokens(
        usage?.inputTokens ?? estimatedInput,
        usage?.outputTokens ?? estimatedOutput,
        usage?.inputTokens === undefined || usage?.outputTokens === undefined,
      );
      this.turnUsage.promptTokens += usage?.inputTokens ?? 0;
      this.turnUsage.completionTokens += usage?.outputTokens ?? 0;
      if (this.sessionId) {
        recordSessionTokens(
          this.sessionId,
          (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0),
        );
      }
      for (const call of calls) {
        if (!startedCalls.has(call.id)) {
          startedCalls.add(call.id);
          yield {
            type: "TOOL_CALL_START",
            tool_call_id: call.id,
            tool_call_name: call.name,
          };
        }
        const frag = argFragments.get(call.id) ?? "";
        if (!frag && Object.keys(call.input).length > 0) {
          argFragments.set(call.id, JSON.stringify(call.input));
          yield {
            type: "TOOL_CALL_DELTA",
            tool_call_id: call.id,
            delta: JSON.stringify(call.input),
          };
        }
        yield {
          type: "TOOL_CALL_END",
          tool_call_id: call.id,
          tool_call_name: call.name,
        };
      }
      const assistantBlocks: ContentBlock[] = [
        ...(thinkingParts.join("")
          ? [
              {
                type: "thinking" as const,
                thinking: thinkingParts.join(""),
                ...(firstThinkingBlockId !== null
                  ? { id: firstThinkingBlockId }
                  : {}),
              },
            ]
          : []),
        ...(textParts.join("")
          ? [{ type: "text" as const, text: textParts.join("") }]
          : []),
        ...calls,
      ];
      const assistant = textMsg("assistant", textParts.join(""));
      assistant.content = assistantBlocks.length
        ? assistantBlocks
        : [{ type: "text", text: "" }];

      if (calls.length === 0) {
        this.state.context.push(assistant);
        this.saveThroughScroll();
        // Stop Hook: run every iteration (Python _reasoning tail).
        if (this.stopHandlers.length > 0) {
          const stopResult = await runStopHandlers(this.stopHandlers, {
            agent: this,
            finalMsg: assistant,
            iteration: this.state.cur_iter,
            usage: {
              prompt_tokens: this.turnUsage.promptTokens,
              completion_tokens: this.turnUsage.completionTokens,
            },
          });
          if (stopResult.action === StopAction.InterruptAndContinue) {
            const continuation =
              stopResult.continuationMessage || "Continue working on the task.";
            const contMsg = textMsg("user", continuation);
            contMsg.metadata = stopResult.continuationMetadata ?? {
              [QWENPAW_MESSAGE_TAG_KEY]: LOOP_CONTINUATION_MESSAGE_TAG,
            };
            this.state.context.push(contMsg);
            this.saveThroughScroll();
            continue;
          }
          if (
            stopResult.finalMessage &&
            stopResult.finalMessage !== assistant
          ) {
            const idx = this.state.context.lastIndexOf(assistant);
            if (idx >= 0) this.state.context[idx] = stopResult.finalMessage;
            this.saveThroughScroll();
          }
        }
        // SteerMiddleware.on_reply: a pending steer with budget
        // continues the reply instead of ending it.
        if (this.steerControl) {
          this.steerControl.agent = this;
          if (await this.steerControl.continueReply("completed")) {
            continue;
          }
        }
        const blocker = turn.completionBlocker();
        if (blocker && turn.claimCompletion()) {
          const contMsg = textMsg("user", blocker);
          contMsg.metadata = {
            [QWENPAW_MESSAGE_TAG_KEY]: "completion_verification",
          };
          this.state.context.push(contMsg);
          this.saveThroughScroll();
          continue;
        }
        await this.memoryMiddleware?.afterReply({
          state: this.memoryLoopState(),
        });
        if (blocker) {
          yield* this.endLimited(replyId, turn, "verification_failed");
          return;
        }
        yield {
          type: "REPLY_END",
          reply_id: replyId,
          finished_reason: "completed",
          metadata: { turn_progress: turn.snapshot() },
        };
        return;
      }

      const limitReason =
        this.state.cur_iter >= this.maxSteps
          ? "max_iterations"
          : turn.stalled(calls, this.unchangedRoundLimit)
            ? "no_progress"
            : turn.reserve(calls.length);
      if (limitReason) {
        // No tools will run. Do not persist unpaired tool_use blocks into
        // the next model request.
        const remaining = assistant.content.filter(
          (block) => block.type !== "tool_use",
        );
        if (remaining.length)
          this.state.context.push({ ...assistant, content: remaining });
        yield* this.endLimited(replyId, turn, limitReason);
        return;
      }

      this.state.context.push(assistant);
      this.saveThroughScroll();
      // Stop Hook (tool-call iteration): defer the decision until
      // tool results are processed (Python apply_stop_result).
      if (this.stopHandlers.length > 0) {
        const stopResult = await runStopHandlers(this.stopHandlers, {
          agent: this,
          finalMsg: null,
          iteration: this.state.cur_iter,
          usage: {
            prompt_tokens: this.turnUsage.promptTokens,
            completion_tokens: this.turnUsage.completionTokens,
          },
        });
        applyStopResult(this, stopResult, { isToolCall: true });
      }
      const results: ToolResultBlock[] = [];
      const freshMetadataByToolId = new Map<string, Record<string, unknown>>();
      this.awaitingTools = true;
      turn.notePhase("tools_running", calls.map((c) => c.name).join(", "));
      yield {
        type: "TURN_PROGRESS",
        metadata: { turn_progress: turn.progressSnapshot() },
      };
      try {
        for (const call of calls) {
          signal?.throwIfAborted();
          yield {
            type: "TOOL_RESULT_START",
            tool_call_id: call.id,
            tool_call_name: call.name,
          };
          signal?.throwIfAborted();
          const startedAt = performance.now();
          const tool = this.toolkitRef.get(call.name);
          let result: ToolResultBlock;
          if (!tool) {
            result = {
              type: "tool_result",
              id: call.id,
              name: call.name,
              output: `unknown tool: ${call.name}`,
              state: "error",
            };
          } else {
            try {
              let finalResponse: ToolFinalResponse | null = null;
              if (this.toolCoordinator !== null) {
                finalResponse = await this.toolCoordinator.execute({
                  toolCallId: call.id,
                  toolName: call.name,
                  input: call.input,
                  sessionId: this.sessionId,
                  agentId:
                    this.context.agentContext?.agentId ?? this.rootAgentId,
                  rootSessionId: this.rootSessionId,
                  rootAgentId: this.rootAgentId,
                  backgroundResultProcessor: this.pruning
                    ? async (resp) => ({
                        ...resp,
                        content: pruneFreshToolOutput(
                          resp.content,
                          this.pruning!,
                          {},
                        ) as ContentBlock[],
                      })
                    : null,
                  run: (input, parent) =>
                    executeCoordinatedTool(
                      this.toolCoordinator!,
                      parent,
                      tool,
                      input,
                      toolContext,
                      signal,
                    ),
                });
              }
              let output: string | ContentBlock[];
              let state = "success";
              if (finalResponse !== null) {
                output = finalResponse.content;
                state = finalResponse.state;
              } else {
                const rawOutput = await tool.execute(call.input, {
                  ...toolContext,
                  toolCallId: call.id,
                  ...(signal ? { signal } : {}),
                });
                output = Array.isArray(rawOutput)
                  ? rawOutput
                  : String(rawOutput);
              }
              if (this.pruning) {
                const freshMetadata: Record<string, unknown> = {};
                output = pruneFreshToolOutput(
                  output,
                  this.pruning,
                  freshMetadata,
                );
                freshMetadataByToolId.set(call.id, freshMetadata);
              }
              result = {
                type: "tool_result",
                id: call.id,
                name: call.name,
                output,
                state,
                ...(finalResponse?.metadata
                  ? { metadata: finalResponse.metadata }
                  : {}),
              };
              // Tools may attach page metadata to their first returned
              // block (scroll recall pages); lift it onto the result
              // block so pressure folding can read next_cursor, matching
              // Python's ToolChunk.metadata -> block metadata flow.
              if (Array.isArray(output)) {
                for (const block of output) {
                  const meta = (block as { metadata?: unknown }).metadata;
                  if (
                    meta !== null &&
                    typeof meta === "object" &&
                    !Array.isArray(meta) &&
                    "qwenpaw_recall_page" in (meta as Record<string, unknown>)
                  ) {
                    result.metadata = {
                      qwenpaw_recall_page: (meta as Record<string, unknown>)[
                        "qwenpaw_recall_page"
                      ],
                    };
                    break;
                  }
                }
              }
            } catch (err) {
              result = {
                type: "tool_result",
                id: call.id,
                name: call.name,
                output: err instanceof Error ? err.message : String(err),
                state: "error",
              };
            }
          }
          (call as ToolUseBlock).state = "finished";
          turn.recordTool(
            call.name,
            result.state,
            performance.now() - startedAt,
            Math.ceil(
              Buffer.byteLength(toolResultText(result.output)) /
                this.tokenEstimateDivisor,
            ),
          );
          results.push(result);
          if (Array.isArray(result.output)) {
            // Block-list output: emit text and data deltas in block
            // order so the envelope rebuilds the same sequence.
            let dataIndex = 0;
            for (const block of result.output) {
              if (block.type === "text") {
                if (block.text) {
                  yield {
                    type: "TOOL_RESULT_TEXT_DELTA",
                    tool_call_id: call.id,
                    delta: block.text,
                  };
                }
              } else if (
                block.type === "image" ||
                block.type === "audio" ||
                block.type === "video" ||
                block.type === "file"
              ) {
                const source = block.source;
                yield {
                  type: "TOOL_RESULT_DATA_DELTA",
                  tool_call_id: call.id,
                  block_id: `${call.id}-data-${dataIndex}`,
                  media_type:
                    ("media_type" in source ? source.media_type : undefined) ??
                    dataBlockMediaType(block.type),
                  ...(source.type === "url"
                    ? { url: source.url }
                    : { data: source.data }),
                };
                dataIndex += 1;
              }
            }
          } else if (result.output) {
            yield {
              type: "TOOL_RESULT_TEXT_DELTA",
              tool_call_id: call.id,
              delta: result.output,
            };
          }
          yield {
            type: "TOOL_RESULT_END",
            tool_call_id: call.id,
            state: result.state ?? "success",
          };
        }
      } finally {
        this.awaitingTools = false;
        if (signal?.aborted && results.length < calls.length) {
          // Preserve call/result pairing if the deadline lands between tools.
          const interrupted = textMsg("user", "");
          interrupted.content = [
            ...results,
            ...calls.slice(results.length).map((call) => ({
              type: "tool_result" as const,
              id: call.id,
              name: call.name,
              state: "interrupted",
              output: "Interrupted. Verify external effects before retrying.",
            })),
          ];
          this.state.context.push(interrupted);
          this.saveThroughScroll();
        }
      }
      const resultMsg = textMsg("user", "");
      resultMsg.content = results;
      if (this.pruning) {
        const msgRec = resultMsg as unknown as Record<string, unknown>;
        for (const block of results) {
          const fresh = freshMetadataByToolId.get(block.id);
          if (!fresh) continue;
          if (
            typeof msgRec["metadata"] !== "object" ||
            msgRec["metadata"] === null
          ) {
            msgRec["metadata"] = {};
          }
          const msgMeta = msgRec["metadata"] as Record<string, unknown>;
          if (
            typeof msgMeta[TOOL_RESULT_METADATA_KEY] !== "object" ||
            msgMeta[TOOL_RESULT_METADATA_KEY] === null
          ) {
            msgMeta[TOOL_RESULT_METADATA_KEY] = {};
          }
          (msgMeta[TOOL_RESULT_METADATA_KEY] as Record<string, unknown>)[
            block.id
          ] = fresh;
        }
      }
      turn.observe(calls, results);
      this.previousToolResultChanged = turn.resultChanged;
      turn.notePhase(
        calls.some((c) => c.name === "update_plan")
          ? "plan_updated"
          : "tools_done",
        calls.map((c) => c.name).join(", "),
      );
      yield {
        type: "TURN_PROGRESS",
        metadata: { turn_progress: turn.progressSnapshot() },
      };
      this.state.context.push(resultMsg);
      this.saveThroughScroll();
      if (this.pruning) {
        try {
          pruneHistoryToolResults(this.state.context, this.pruning);
        } catch (exc) {
          console.error(
            `ToolResultPruningMiddleware failed: ${exc instanceof Error ? exc.message : String(exc)}`,
            exc,
          );
        }
      }
    }
  }
}
