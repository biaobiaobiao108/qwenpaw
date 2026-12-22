// Port of loop/gates/budget.py.
import {
  StopAction,
  type StopGateContext,
  type StopHandlerResult,
} from "./base.ts";
import { LoopGate } from "./loop-gate.ts";

interface BudgetState {
  tokensUsed: number;
  maxTokens: number;
}

export class BudgetGate extends LoopGate {
  private readonly defaultMax: number;

  constructor(maxTokens = 300_000) {
    super();
    this.defaultMax = maxTokens;
  }

  get name(): string {
    return "budget";
  }

  override readonly priority = 20;

  activate(maxTokens?: number | null): void {
    const limit = maxTokens || this.defaultMax;
    super.activate({ tokensUsed: 0, maxTokens: limit } satisfies BudgetState);
  }

  updateTokens(tokens: number): void {
    const state = this.state<BudgetState>();
    if (state !== undefined) state.tokensUsed = tokens;
  }

  override async check(_ctx: StopGateContext): Promise<StopHandlerResult> {
    const state = this.state<BudgetState>();
    if (state === undefined) {
      return { action: StopAction.Bypass };
    }
    if (state.tokensUsed >= state.maxTokens) {
      this.deactivate();
      return { action: StopAction.Terminate, reason: "Token budget exceeded" };
    }
    return { action: StopAction.Bypass };
  }
}
