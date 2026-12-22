// Port of tool_calls/_coordinator.py. Adaptations: Python
// ToolResponse/ToolChunk streamline to ToolFinalResponse
// {content, state, metadata}; the tool run is a caller-supplied
// async function returning ToolOutput (string | blocks), executed
// in a background promise raced against deadline/cancel signals.
// Chunk streaming to subscribers emits the final blocks once.
import type { ContentBlock } from "../agentscope/message.ts";
import { ToolResultError } from "../agentscope/toolkit.ts";
import {
  CancelReason,
  OffloadReason,
  ToolCallContext,
  formatCancelMessage,
  runWithCallContext,
} from "./context.ts";
import {
  ToolCallEntry,
  ToolCallStatus,
  type ToolFinalResponse,
} from "./entry.ts";
import { makeOffloadHintMsg } from "./hint.ts";
import { ToolHookRegistry } from "./hooks.ts";
import { ToolStream } from "./stream.ts";
import {
  MIN_BACKGROUND_WINDOW_SECS,
  OFFLOAD_TIMEOUT_RATIO,
} from "./timeout-helper.ts";
import type { Msg } from "../agentscope/message.ts";

const COMPLETED_CACHE_TTL_SECS = 60.0;
const COMPLETED_CACHE_MAX = 50;

export type CompletionHandler = (entry: ToolCallEntry) => Promise<void>;
export type OffloadedHandler = (entry: ToolCallEntry) => Promise<void>;
export type BackgroundResultProcessor = (
  response: ToolFinalResponse,
) => Promise<ToolFinalResponse>;

export interface ToolRunRequest {
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
  sessionId: string;
  agentId: string;
  rootSessionId: string;
  rootAgentId?: string;
  deadlineOverrideSecs?: number | null;
  allowOffload?: boolean;
  backgroundResultProcessor?: BackgroundResultProcessor | null;
  run: (
    input: Record<string, unknown>,
    ctx: ToolCallContext,
  ) => Promise<string | ContentBlock[]>;
}

type NextEvent =
  | { type: "done" }
  | { type: "cancelled" }
  | { type: "deadline_changed" }
  | { type: "deadline_reached" }
  | { type: "kill_deadline_reached" };

export class ToolCoordinator {
  readonly hooks = new ToolHookRegistry();
  private entries = new Map<string, ToolCallEntry>();
  private completedCache = new Map<
    string,
    { entry: ToolCallEntry; at: number }
  >();
  private pendingHints = new Map<string, Msg[]>();
  private completionHandlers: CompletionHandler[] = [];
  private offloadedHandlers: OffloadedHandler[] = [];
  private perAgentToolTimeouts = new Map<string, number>();
  private defaultTimeoutSecs: number | null;
  private cancelGraceSecs: number;
  private offloadOnDeadlineFlag: boolean;

  constructor(
    opts: {
      defaultTimeoutSecs?: number | null;
      cancelGracePeriodSecs?: number;
      offloadOnDeadline?: boolean;
    } = {},
  ) {
    this.defaultTimeoutSecs = opts.defaultTimeoutSecs ?? null;
    this.cancelGraceSecs = opts.cancelGracePeriodSecs ?? 5.0;
    this.offloadOnDeadlineFlag = opts.offloadOnDeadline ?? false;
  }

  get offloadOnDeadline(): boolean {
    return this.offloadOnDeadlineFlag;
  }

  set offloadOnDeadline(value: boolean) {
    this.offloadOnDeadlineFlag = value;
  }

  async execute(req: ToolRunRequest): Promise<ToolFinalResponse> {
    // Provider IDs may be local to one model response. Never replace a live call.
    if (this.entries.has(req.toolCallId)) {
      req = { ...req, toolCallId: crypto.randomUUID() };
    }
    const entry = this.createEntry(req);
    const ctx = entry.ctx;
    const allowOffload = req.allowOffload ?? true;
    if (!allowOffload && ctx.offloadDeadline !== null) {
      // A script awaits the real result, not a background placeholder.
      ctx.killDeadline =
        ctx.startedAt +
        ((ctx.offloadDeadline - ctx.startedAt) / OFFLOAD_TIMEOUT_RATIO) * 1000;
      ctx.offloadDeadline = null;
    }
    this.entries.set(ctx.toolCallId, entry);
    entry.backgroundRun = this.runToolWithHooks(req, entry);
    // Avoid unhandled rejection warnings; results read via entry.
    entry.backgroundRun.catch(() => undefined);

    let terminal: "completed" | "offload" = "completed";
    for (;;) {
      const event = await this.awaitNextEvent(entry, entry.backgroundRun);
      if (event.type === "done") {
        break;
      }
      if (event.type === "deadline_changed") {
        continue;
      }
      if (event.type === "deadline_reached") {
        if (
          allowOffload &&
          (this.offloadOnDeadlineFlag ||
            ctx.offloadReason === OffloadReason.User)
        ) {
          if (!this.ensureKillDeadlineForOffload(ctx)) {
            ctx.cancelEvent.set();
            ctx.cancelReason = CancelReason.Timeout;
            await this.awaitGraceOrForceCancel(entry);
            terminal = "completed";
            break;
          }
          ToolCoordinator.handleDeadlineReached(ctx);
          terminal = "offload";
          break;
        }
        if (ctx.killDeadline !== null) {
          // Keep foreground: clear offload only because kill still bounds.
          ctx.offloadDeadline = null;
          ctx.deadlineChangedEvent.set();
          continue;
        }
        ctx.cancelEvent.set();
        ctx.cancelReason = CancelReason.Timeout;
        await this.awaitGraceOrForceCancel(entry);
        terminal = "completed";
        break;
      }
      if (event.type === "kill_deadline_reached") {
        ctx.cancelEvent.set();
        ctx.cancelReason = CancelReason.Timeout;
        await this.awaitGraceOrForceCancel(entry);
        terminal = "completed";
        break;
      }
      if (event.type === "cancelled") {
        await this.awaitGraceOrForceCancel(entry);
        terminal = "completed";
        break;
      }
    }

    if (terminal === "completed") {
      await this.awaitBackground(entry);
      return this.finalizeCompleted(entry);
    }
    return this.beginOffload(entry, req.backgroundResultProcessor ?? null);
  }

  private static handleDeadlineReached(ctx: ToolCallContext): void {
    if (ctx.offloadReason === null) {
      ctx.offloadReason = OffloadReason.Timeout;
    }
  }

  private createEntry(req: ToolRunRequest): ToolCallEntry {
    const now = performance.now();
    const timeout = this.resolveTimeout(
      req.agentId,
      req.toolName,
      req.deadlineOverrideSecs ?? null,
    );
    let offloadDeadline: number | null = null;
    if (timeout !== null) {
      const offloadSecs = Math.max(0, timeout * OFFLOAD_TIMEOUT_RATIO);
      offloadDeadline = now + offloadSecs * 1000;
    }
    const ctx = new ToolCallContext({
      toolCallId: req.toolCallId,
      toolName: req.toolName,
      sessionId: req.sessionId,
      agentId: req.agentId,
      rootSessionId: req.rootSessionId,
      rootAgentId: req.rootAgentId || req.agentId,
      startedAt: now,
      offloadDeadline,
    });
    return new ToolCallEntry({
      ctx,
      stream: new ToolStream({
        toolCallId: req.toolCallId,
        sessionId: req.sessionId,
      }),
      finalResponse: { content: [], state: "success", id: req.toolCallId },
    });
  }

  private async beginOffload(
    entry: ToolCallEntry,
    backgroundResultProcessor: BackgroundResultProcessor | null,
  ): Promise<ToolFinalResponse> {
    const ctx = entry.ctx;
    entry.status = ToolCallStatus.Offloaded;
    ctx.offloadDeadline = null;
    void this.supervise(entry, backgroundResultProcessor).catch((err) => {
      console.warn("tool supervise failed", err);
    });
    for (const handler of [...this.offloadedHandlers]) {
      try {
        await handler(entry);
      } catch (err) {
        console.warn("on_offloaded handler failed", err);
      }
    }
    const reason = ctx.offloadReason ?? "unknown";
    const text =
      ctx.offloadReason === OffloadReason.User
        ? `The user moved tool \`${ctx.toolName}\` to the background ` +
          `(task=toolcall-${ctx.toolCallId}, reason=user). Continue other work; ` +
          `do not re-run the same tool. You will be notified when it finishes.`
        : `Tool \`${ctx.toolName}\` was automatically moved to the ` +
          `background (task=toolcall-${ctx.toolCallId}, reason=${reason}). ` +
          `Continue other work; do not re-run the same tool. ` +
          `You will be notified when it finishes.`;
    return {
      content: [{ type: "text", text }],
      state: "success",
      id: ctx.toolCallId,
      metadata: {
        offloaded: true,
        background_task_id: `toolcall-${ctx.toolCallId}`,
        offload_reason: reason,
        tool_name: ctx.toolName,
      },
    };
  }

  get(toolCallId: string): ToolCallEntry | null {
    return this.entries.get(toolCallId) ?? this.getCompleted(toolCallId);
  }

  listEntries(sessionId: string | null = null): ToolCallEntry[] {
    let entries = [...this.entries.values()];
    if (sessionId !== null) {
      entries = entries.filter((e) => e.ctx.sessionId === sessionId);
    }
    return entries;
  }

  private getCompleted(toolCallId: string): ToolCallEntry | null {
    this.purgeCompletedCache();
    return this.completedCache.get(toolCallId)?.entry ?? null;
  }

  private storeCompleted(entry: ToolCallEntry): void {
    this.purgeCompletedCache();
    const tcid = entry.ctx.toolCallId;
    this.completedCache.delete(tcid);
    this.completedCache.set(tcid, { entry, at: performance.now() });
    while (this.completedCache.size > COMPLETED_CACHE_MAX) {
      const oldest = this.completedCache.keys().next().value as string;
      this.completedCache.delete(oldest);
    }
  }

  private purgeCompletedCache(): void {
    const now = performance.now();
    for (const [tcid, cached] of this.completedCache) {
      if (now - cached.at > COMPLETED_CACHE_TTL_SECS * 1000) {
        this.completedCache.delete(tcid);
      }
    }
  }

  setAgentToolTimeout(
    agentId: string,
    toolName: string,
    timeoutSecs: number | null,
  ): boolean {
    if (timeoutSecs === null) {
      this.perAgentToolTimeouts.delete(`${agentId}::${toolName}`);
      return true;
    }
    if (timeoutSecs <= 0) return false;
    const hook = this.hooks.get(toolName);
    if (
      hook.maxInternalTimeoutSecs !== null &&
      timeoutSecs > hook.maxInternalTimeoutSecs
    ) {
      return false;
    }
    this.perAgentToolTimeouts.set(`${agentId}::${toolName}`, timeoutSecs);
    return true;
  }

  clearAgentToolTimeouts(agentId: string): void {
    for (const key of [...this.perAgentToolTimeouts.keys()]) {
      if (key.startsWith(`${agentId}::`)) {
        this.perAgentToolTimeouts.delete(key);
      }
    }
  }

  async requestOffload(
    toolCallId: string,
    opts: { reason?: OffloadReason } = {},
  ): Promise<boolean> {
    const entry = this.entries.get(toolCallId);
    if (!entry || entry.status !== ToolCallStatus.Running) return false;
    if (!this.ensureKillDeadlineForOffload(entry.ctx)) return false;
    entry.ctx.offloadReason = opts.reason ?? OffloadReason.User;
    entry.ctx.offloadDeadline = performance.now();
    entry.ctx.deadlineChangedEvent.set();
    return true;
  }

  async cancel(
    toolCallId: string,
    opts: { reason?: CancelReason; force?: boolean } = {},
  ): Promise<boolean> {
    const entry = this.entries.get(toolCallId);
    if (!entry) return false;
    entry.ctx.cancelReason = opts.reason ?? CancelReason.User;
    if (opts.force) {
      await this.applyForceCancel(entry);
      return true;
    }
    entry.ctx.cancelEvent.set();
    return true;
  }

  async cancelRunningForSession(
    sessionId: string,
    agentId: string,
    reason: CancelReason = CancelReason.User,
  ): Promise<number> {
    if (!sessionId || !agentId) return 0;
    let cancelled = 0;
    for (const entry of [...this.entries.values()]) {
      if (entry.status !== ToolCallStatus.Running) continue;
      const own =
        entry.ctx.sessionId === sessionId && entry.ctx.agentId === agentId;
      const root =
        entry.ctx.rootSessionId === sessionId &&
        entry.ctx.rootAgentId === agentId;
      if (!own && !root) continue;
      if (await this.cancel(entry.ctx.toolCallId, { reason, force: true })) {
        cancelled += 1;
      }
    }
    return cancelled;
  }

  async extendOffloadDeadline(
    toolCallId: string,
    opts: { seconds?: number | null; noDeadline?: boolean } = {},
  ): Promise<boolean> {
    const entry = this.entries.get(toolCallId);
    if (!entry || entry.status !== ToolCallStatus.Running) return false;
    if (opts.noDeadline) {
      entry.ctx.offloadDeadline = null;
      entry.ctx.deadlineChangedEvent.set();
      return true;
    }
    const seconds = opts.seconds ?? null;
    if (seconds === null || seconds <= 0) return false;
    const base = entry.ctx.offloadDeadline ?? performance.now();
    entry.ctx.offloadDeadline = base + seconds * 1000;
    entry.ctx.deadlineChangedEvent.set();
    return true;
  }

  async extendKillDeadline(
    toolCallId: string,
    opts: { seconds?: number | null; noDeadline?: boolean } = {},
  ): Promise<boolean> {
    const entry = this.entries.get(toolCallId);
    if (!entry) return false;
    const cap = this.hooks.get(entry.ctx.toolName).maxInternalTimeoutSecs;
    if (opts.noDeadline) {
      if (cap !== null || entry.status === ToolCallStatus.Offloaded) {
        return false;
      }
      entry.ctx.killDeadline = null;
      entry.ctx.deadlineChangedEvent.set();
      return true;
    }
    const seconds = opts.seconds ?? null;
    if (seconds === null || seconds <= 0) return false;
    const base = entry.ctx.killDeadline ?? performance.now();
    const newDeadline = base + seconds * 1000;
    if (cap !== null && newDeadline > entry.ctx.startedAt + cap * 1000) {
      return false;
    }
    entry.ctx.killDeadline = newDeadline;
    entry.ctx.deadlineChangedEvent.set();
    return true;
  }

  async extendDeadline(
    toolCallId: string,
    opts: { seconds?: number | null; noDeadline?: boolean } = {},
  ): Promise<boolean> {
    return this.extendOffloadDeadline(toolCallId, opts);
  }

  async popPendingHints(sessionId: string): Promise<Msg[]> {
    const hints = this.pendingHints.get(sessionId) ?? [];
    this.pendingHints.delete(sessionId);
    return hints;
  }

  onCompletion(handler: CompletionHandler): void {
    this.completionHandlers.push(handler);
  }

  onOffloaded(handler: OffloadedHandler): void {
    this.offloadedHandlers.push(handler);
  }

  async shutdown(): Promise<void> {
    const entries = [...this.entries.values()];
    for (const entry of entries) {
      entry.ctx.cancelEvent.set();
      entry.ctx.cancelReason = CancelReason.Shutdown;
    }
    for (const entry of entries) {
      await this.awaitGraceOrForceCancel(entry);
    }
  }

  private async awaitNextEvent(
    entry: ToolCallEntry,
    run: Promise<void>,
  ): Promise<NextEvent> {
    const ctx = entry.ctx;
    const now = performance.now();
    const remainingKill =
      ctx.killDeadline !== null ? ctx.killDeadline - now : null;
    const remainingOffload =
      ctx.offloadDeadline !== null ? ctx.offloadDeadline - now : null;
    if (remainingKill !== null && remainingKill <= 0) {
      return { type: "kill_deadline_reached" };
    }
    if (remainingOffload !== null && remainingOffload <= 0) {
      return { type: "deadline_reached" };
    }
    const candidates = [remainingOffload, remainingKill].filter(
      (v): v is number => v !== null,
    );
    const remaining = candidates.length ? Math.min(...candidates) : null;

    type Which = "run" | "cancel" | "changed" | "timeout";
    const racers: Array<Promise<Which>> = [
      run.then(() => "run" as const),
      ctx.cancelEvent.wait().then(() => "cancel" as const),
      ctx.deadlineChangedEvent.wait().then(() => "changed" as const),
    ];
    if (remaining !== null) {
      racers.push(
        Bun.sleep(Math.max(0, remaining)).then(() => "timeout" as const),
      );
    }
    const winner = await Promise.race(racers);
    if (winner === "run") return { type: "done" };
    if (winner === "cancel") return { type: "cancelled" };
    if (winner === "changed") {
      ctx.deadlineChangedEvent.clear();
      return { type: "deadline_changed" };
    }
    const now2 = performance.now();
    return {
      type:
        ctx.killDeadline !== null && now2 >= ctx.killDeadline
          ? "kill_deadline_reached"
          : "deadline_reached",
    };
  }

  private async runToolWithHooks(
    req: ToolRunRequest,
    entry: ToolCallEntry,
  ): Promise<void> {
    const ctx = entry.ctx;
    const hooks = this.hooks.get(ctx.toolName);
    try {
      await runWithCallContext(ctx, async () => {
        let input = req.input;
        if (hooks.before) {
          try {
            const modified = await hooks.before({ ...input }, ctx);
            if (modified !== null) input = { ...input, ...modified };
          } catch (err) {
            console.warn("before_call failed", err);
            entry.finalResponse = {
              content: [
                {
                  type: "text",
                  text: `before_call failed: ${err instanceof Error ? err.message : String(err)}`,
                },
              ],
              state: "error",
              id: ctx.toolCallId,
            };
            entry.endState = "error";
            return;
          }
        }
        if (ctx.isCancelled) {
          entry.finalResponse = this.cancelResponse(ctx);
          entry.endState = endStateOf(entry.finalResponse.state);
          return;
        }
        try {
          const raw = await req.run(input, ctx);
          if (entry.forceFinalized) return;
          const content: ContentBlock[] = Array.isArray(raw)
            ? raw
            : [{ type: "text", text: String(raw) }];
          entry.finalResponse = this.normalizeInterrupted(
            { content, state: "success", id: ctx.toolCallId },
            ctx,
          );
          entry.endState = endStateOf(entry.finalResponse.state);
          await entry.stream.append(entry.finalResponse.content);
        } catch (err) {
          if (entry.forceFinalized) return;
          if (err instanceof ToolResultError) {
            entry.finalResponse = this.normalizeInterrupted(
              {
                content: [{ type: "text", text: err.message }],
                state: "error",
                id: ctx.toolCallId,
              },
              ctx,
            );
            entry.endState = "error";
            await entry.stream.append(entry.finalResponse.content);
          } else if (
            err instanceof Error &&
            (err.name === "AbortError" || ctx.isCancelled)
          ) {
            entry.finalResponse = this.cancelResponse(ctx);
            entry.endState = endStateOf(entry.finalResponse.state);
          } else {
            entry.finalResponse = {
              content: [
                {
                  type: "text",
                  text: `Tool error: ${err instanceof Error ? err.message : String(err)}`,
                },
              ],
              state: "error",
              id: ctx.toolCallId,
            };
            entry.endState = "error";
          }
        }
        if (hooks.after) {
          try {
            if (entry.forceFinalized) return;
            const resp = await hooks.after(entry.finalResponse, ctx);
            if (resp !== null) entry.finalResponse = resp;
          } catch (err) {
            console.warn("after_call failed", err);
          }
        }
      });
    } finally {
      await entry.stream.close();
    }
  }

  private async supervise(
    entry: ToolCallEntry,
    backgroundResultProcessor: BackgroundResultProcessor | null,
  ): Promise<void> {
    const run = entry.backgroundRun;
    if (run === null) return;
    for (;;) {
      if (
        await Promise.race([
          run.then(() => true),
          Bun.sleep(0).then(() => false),
        ])
      ) {
        break;
      }
      const event = await this.awaitNextEvent(entry, run);
      if (event.type === "done") break;
      if (
        event.type === "deadline_changed" ||
        event.type === "deadline_reached"
      ) {
        continue;
      }
      if (
        event.type === "cancelled" ||
        event.type === "kill_deadline_reached"
      ) {
        if (
          event.type === "kill_deadline_reached" &&
          !entry.ctx.cancelEvent.isSet()
        ) {
          entry.ctx.cancelEvent.set();
          entry.ctx.cancelReason = CancelReason.Timeout;
        }
        await this.awaitGraceOrForceCancel(entry);
        break;
      }
    }
    await this.awaitBackground(entry);
    this.finalizeCompleted(entry);
    if (backgroundResultProcessor !== null) {
      try {
        entry.finalResponse = await backgroundResultProcessor(
          entry.finalResponse,
        );
      } catch (err) {
        console.warn("background result processor failed", err);
      }
    }
    const hint = makeOffloadHintMsg(entry);
    const list = this.pendingHints.get(entry.ctx.sessionId) ?? [];
    list.push(hint);
    this.pendingHints.set(entry.ctx.sessionId, list);
    for (const handler of [...this.completionHandlers]) {
      try {
        await handler(entry);
      } catch (err) {
        console.warn("completion handler failed", err);
      }
    }
  }

  private async awaitGraceOrForceCancel(entry: ToolCallEntry): Promise<void> {
    const run = entry.backgroundRun;
    if (run === null) return;
    const done = await Promise.race([
      run.then(() => true),
      Bun.sleep(this.cancelGraceSecs * 1000).then(() => false),
    ]);
    if (!done) {
      await this.applyForceCancel(entry);
      // The run promise itself is not abortable in JS; cooperative
      // tools observe cancelEvent. After grace, finalize the cancel
      // response now (Python task.cancel() equivalent) and ignore
      // the late completion.
      entry.forceFinalized = true;
      entry.finalResponse = this.normalizeInterrupted(
        this.cancelResponse(entry.ctx),
        entry.ctx,
      );
      entry.endState = endStateOf(entry.finalResponse.state);
    }
  }

  private async applyForceCancel(entry: ToolCallEntry): Promise<void> {
    if (entry.ctx.cancelReason === null) {
      entry.ctx.cancelReason = CancelReason.User;
    }
    entry.ctx.cancelEvent.set();
    entry.forceCancelled = true;
  }

  private async awaitBackground(entry: ToolCallEntry): Promise<void> {
    if (entry.forceFinalized) return;
    if (entry.backgroundRun === null) return;
    try {
      await entry.backgroundRun;
    } catch {
      // runToolWithHooks converts errors into finalResponse.
    }
  }

  private finalizeCompleted(entry: ToolCallEntry): ToolFinalResponse {
    if (entry.status === ToolCallStatus.Completed) {
      return entry.finalResponse;
    }
    if (entry.finalResponse.content.length === 0 && entry.endState === null) {
      entry.finalResponse = {
        content: [{ type: "text", text: "tool produced no response" }],
        state: "error",
        id: entry.ctx.toolCallId,
      };
    }
    entry.finalResponse = this.normalizeInterrupted(
      entry.finalResponse,
      entry.ctx,
    );
    entry.status = ToolCallStatus.Completed;
    if (entry.endState === null) {
      entry.endState = entry.ctx.cancelEvent.isSet()
        ? "interrupted"
        : "success";
    }
    this.entries.delete(entry.ctx.toolCallId);
    this.storeCompleted(entry);
    return entry.finalResponse;
  }

  private static cancelResultState(ctx: ToolCallContext): string {
    if (
      ctx.cancelReason === CancelReason.Timeout ||
      ctx.cancelReason === CancelReason.Agent
    ) {
      return "error";
    }
    return "interrupted";
  }

  private cancelResponse(ctx: ToolCallContext): ToolFinalResponse {
    return {
      content: [
        {
          type: "text",
          text: formatCancelMessage(ctx.toolName, ctx.cancelReason),
        },
      ],
      state: ToolCoordinator.cancelResultState(ctx),
      id: ctx.toolCallId,
      metadata: { cancel_reason: ctx.cancelReason ?? "unknown" },
    };
  }

  private normalizeInterrupted(
    result: ToolFinalResponse,
    ctx: ToolCallContext,
  ): ToolFinalResponse {
    if (result.state !== "interrupted") return result;
    const meta = result.metadata ?? {};
    if (
      ctx.cancelReason !== null &&
      meta["cancel_reason"] === ctx.cancelReason
    ) {
      return result;
    }
    if (
      ctx.cancelReason !== CancelReason.Timeout &&
      ctx.cancelReason !== CancelReason.TaskTimeout &&
      ctx.cancelReason !== CancelReason.Agent &&
      ctx.cancelReason !== CancelReason.Shutdown
    ) {
      return result;
    }
    const marker = "interrupted by the user";
    const content = result.content.filter(
      (b) =>
        !(
          b.type === "text" &&
          (b as { text: string }).text.toLowerCase().includes(marker)
        ),
    );
    content.push({
      type: "text",
      text: formatCancelMessage(ctx.toolName, ctx.cancelReason),
    });
    return {
      content,
      state: ToolCoordinator.cancelResultState(ctx),
      ...(result.id !== undefined ? { id: result.id } : {}),
      metadata: { ...meta, cancel_reason: ctx.cancelReason },
    };
  }

  private ensureKillDeadlineForOffload(ctx: ToolCallContext): boolean {
    const now = performance.now();
    const bound = this.resolveTimeout(ctx.agentId, ctx.toolName, null);
    if (ctx.killDeadline !== null) {
      const remainingMs = ctx.killDeadline - now;
      if (remainingMs >= MIN_BACKGROUND_WINDOW_SECS * 1000) return true;
      if (bound === null || bound <= 0) return false;
      const seed = Math.max(MIN_BACKGROUND_WINDOW_SECS, bound);
      ctx.killDeadline = now + seed * 1000;
      ctx.deadlineChangedEvent.set();
      return true;
    }
    if (bound === null || bound <= 0) return false;
    const seed = Math.max(MIN_BACKGROUND_WINDOW_SECS, bound);
    ctx.killDeadline = now + seed * 1000;
    ctx.deadlineChangedEvent.set();
    return true;
  }

  private resolveTimeout(
    agentId: string,
    toolName: string,
    deadlineOverrideSecs: number | null,
  ): number | null {
    if (deadlineOverrideSecs !== null) return deadlineOverrideSecs;
    const perAgent = this.perAgentToolTimeouts.get(`${agentId}::${toolName}`);
    if (perAgent !== undefined) return perAgent;
    const hook = this.hooks.get(toolName);
    if (hook.defaultTimeoutSecs !== null) return hook.defaultTimeoutSecs;
    return this.defaultTimeoutSecs;
  }
}

function endStateOf(state: string): string | null {
  if (state === "error") return "error";
  if (state === "interrupted") return "interrupted";
  return null;
}
