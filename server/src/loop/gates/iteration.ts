// Port of loop/gates/iteration.py.
import {
  StopAction,
  type StopGateContext,
  type StopHandlerResult,
} from "./base.ts";
import { LoopGate } from "./loop-gate.ts";

interface IterState {
  iteration: number;
  maxIterations: number;
}

export class IterationGate extends LoopGate {
  private readonly defaultMax: number;

  constructor(maxIterations = 20) {
    super();
    this.defaultMax = maxIterations;
  }

  get name(): string {
    return "iteration";
  }

  override readonly priority = 10;

  activate(maxIterations?: number | null): void {
    const limit = maxIterations || this.defaultMax;
    super.activate({ iteration: 0, maxIterations: limit } satisfies IterState);
  }

  override async check(_ctx: StopGateContext): Promise<StopHandlerResult> {
    const state = this.state<IterState>();
    if (state === undefined) {
      return { action: StopAction.Bypass };
    }
    state.iteration += 1;
    if (state.iteration >= state.maxIterations) {
      this.deactivate();
      return {
        action: StopAction.Terminate,
        reason: `Max iterations (${state.maxIterations}) reached`,
      };
    }
    return { action: StopAction.Bypass };
  }

  override resetTurn(): void {
    const state = this.state<IterState>();
    if (state === undefined) {
      this.activate();
      return;
    }
    state.iteration = 0;
  }
}
