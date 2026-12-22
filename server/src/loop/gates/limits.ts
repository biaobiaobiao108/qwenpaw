// Port of loop/gates/limits.py: TokenBudgetGate, TimeoutGate,
// ToolCallBudgetGate. Differences: session usage and latest tool
// names come from the runner context (usage / agent state) instead
// of Python context vars and the token wrapper registry; the
// agent-like shape is { state: { context: Msg[] } }.
import type { Msg } from "../../agentscope/message.ts";
import {
  StopAction,
  type StopGateContext,
  type StopHandlerResult,
} from "./base.ts";
import { LoopGate } from "./loop-gate.ts";

function bypass(): StopHandlerResult {
  return { action: StopAction.Bypass };
}

interface TokenBudgetState {
  promptTokens: number;
  completionTokens: number;
  lastIteration: number;
}

export class TokenBudgetGate extends LoopGate {
  private readonly maxTotal: number | null;
  private readonly maxPrompt: number | null;
  private readonly maxCompletion: number | null;

  constructor(args: {
    maxTotalTokens?: number | null;
    maxPromptTokens?: number | null;
    maxCompletionTokens?: number | null;
  }) {
    super();
    this.maxTotal = args.maxTotalTokens ?? null;
    this.maxPrompt = args.maxPromptTokens ?? null;
    this.maxCompletion = args.maxCompletionTokens ?? null;
  }

  get name(): string {
    return "token-budget";
  }

  override readonly priority = 20;

  override resetTurn(): void {
    this.activate({ promptTokens: 0, completionTokens: 0, lastIteration: -1 });
  }

  override async check(ctx: StopGateContext): Promise<StopHandlerResult> {
    let state = this.state<TokenBudgetState>();
    if (state === undefined) {
      state = { promptTokens: 0, completionTokens: 0, lastIteration: -1 };
      this.activate(state);
    }
    const iteration = Math.trunc(ctx.iteration ?? 0);
    if (state.lastIteration !== iteration) {
      // Usage accumulates for the entire user turn, including rubric
      // continuations, and is cleared by the channel at turn boundaries.
      state.promptTokens = Math.trunc(ctx.usage?.prompt_tokens ?? 0);
      state.completionTokens = Math.trunc(ctx.usage?.completion_tokens ?? 0);
      state.lastIteration = iteration;
    }
    const total = state.promptTokens + state.completionTokens;
    const exceeded =
      reached(total, this.maxTotal) ||
      reached(state.promptTokens, this.maxPrompt) ||
      reached(state.completionTokens, this.maxCompletion);
    if (!exceeded) return bypass();
    return {
      action: StopAction.Terminate,
      reason: `Token budget reached (${total} tokens used)`,
    };
  }
}

function reached(value: number, limit: number | null): boolean {
  return limit !== null && value >= limit;
}

interface TimeoutState {
  startedAt: number;
}

export class TimeoutGate extends LoopGate {
  private readonly maxSeconds: number;

  constructor(maxSeconds: number) {
    super();
    this.maxSeconds = maxSeconds;
  }

  get name(): string {
    return "timeout";
  }

  override readonly priority = 30;

  override resetTurn(): void {
    this.activate({ startedAt: performance.now() });
  }

  override async check(_ctx: StopGateContext): Promise<StopHandlerResult> {
    void _ctx;
    let state = this.state<TimeoutState>();
    if (state === undefined) {
      state = { startedAt: performance.now() };
      this.activate(state);
    }
    const elapsed = (performance.now() - state.startedAt) / 1000;
    if (elapsed < this.maxSeconds) return bypass();
    // Python formats with %g.
    return {
      action: StopAction.Terminate,
      reason: `Loop time limit reached (${formatG(this.maxSeconds)}s)`,
    };
  }
}

// Python "%g" % value: up to 6 significant digits, trailing zeros cut.
export function formatG(value: number): string {
  return String(Number(value.toPrecision(6)));
}

interface ToolCallBudgetState {
  total: number;
  byTool: Map<string, number>;
  lastIteration: number;
}

export class ToolCallBudgetGate extends LoopGate {
  private readonly maxCalls: number | null;
  private readonly perTool: Record<string, number>;

  constructor(args: {
    maxCalls?: number | null;
    perTool?: Record<string, number>;
  }) {
    super();
    this.maxCalls = args.maxCalls ?? null;
    this.perTool = args.perTool ?? {};
  }

  get name(): string {
    return "tool-call-budget";
  }

  override readonly priority = 40;

  override resetTurn(): void {
    this.activate({ total: 0, byTool: new Map(), lastIteration: -1 });
  }

  override async check(ctx: StopGateContext): Promise<StopHandlerResult> {
    let state = this.state<ToolCallBudgetState>();
    if (state === undefined) {
      state = { total: 0, byTool: new Map(), lastIteration: -1 };
      this.activate(state);
    }
    const iteration = Math.trunc(ctx.iteration ?? 0);
    if (iteration !== state.lastIteration) {
      const names = latestToolNames(ctx.agent);
      state.total += names.length;
      for (const n of names)
        state.byTool.set(n, (state.byTool.get(n) ?? 0) + 1);
      state.lastIteration = iteration;
    }
    if (this.maxCalls !== null && state.total >= this.maxCalls) {
      return {
        action: StopAction.Terminate,
        reason: `Tool call budget reached (${state.total} calls)`,
      };
    }
    for (const [name, limit] of Object.entries(this.perTool)) {
      if ((state.byTool.get(name) ?? 0) >= limit) {
        return {
          action: StopAction.Terminate,
          reason: `Tool '${name}' call budget reached (${limit})`,
        };
      }
    }
    return bypass();
  }
}

function latestToolNames(agent: unknown): string[] {
  const context = (agent as { state?: { context?: Msg[] } } | null)?.state
    ?.context;
  if (!context) return [];
  for (let i = context.length - 1; i >= 0; i--) {
    const names: string[] = [];
    for (const block of context[i]?.content ?? []) {
      const blockType = block.type as string;
      if (blockType !== "tool_use" && blockType !== "tool_call") continue;
      const name = (block as { name?: unknown }).name;
      if (typeof name === "string" && name) names.push(name);
    }
    if (names.length > 0) return names;
  }
  return [];
}
