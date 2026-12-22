// Port of modes/goal/gates.py.
import {
  StopAction,
  type StopGateContext,
  type StopHandlerResult,
} from "../../loop/gates/index.ts";
import { RubricVerdict, type RubricStrategy } from "../../loop/gates/rubric.ts";
import { LoopGate } from "../../loop/gates/loop-gate.ts";
import { CONTINUATION_PROMPT, formatGoalPrompt } from "./prompts.ts";
import type { GoalMode, GoalSession } from "./goal-mode.ts";

export class GoalTurnGate extends LoopGate {
  private readonly mode: GoalMode;
  private readonly maxIterations: number;

  constructor(mode: GoalMode, maxIterations = 20) {
    super();
    this.mode = mode;
    this.maxIterations = maxIterations;
  }

  get name(): string {
    return "goal-turn";
  }

  override readonly priority = 10;

  override async check(ctx: StopGateContext): Promise<StopHandlerResult> {
    const session = this.mode.sessionByCurrentSession();
    if (session === undefined) {
      return { action: StopAction.Bypass };
    }
    if (!session.active) {
      return {
        action: StopAction.Terminate,
        reason: `Goal completed: ${session.lastVerdict}`,
      };
    }
    if (ctx.has_tool_calls) {
      return { action: StopAction.Bypass };
    }
    session.iteration += 1;
    if (session.iteration >= this.maxIterations) {
      session.active = false;
      return { action: StopAction.Terminate, reason: "Max iterations reached" };
    }
    return { action: StopAction.InterruptAndContinue };
  }

  override buildContinuation(): string {
    const session = this.mode.sessionByCurrentSession();
    if (session === undefined) return "";
    return continuationText(session);
  }
}

export function continuationText(session: GoalSession): string {
  const remaining = session.remainingTokens;
  return formatGoalPrompt(CONTINUATION_PROMPT, {
    objective: session.goal,
    iteration: session.iteration,
    max_iterations: session.maxIterations,
    tokens_used: session.tokensUsed,
    token_budget: session.tokenBudgetDisplay,
    remaining_tokens: remaining !== null ? remaining : "unlimited",
  });
}

export class GoalBudgetGate extends LoopGate {
  private readonly mode: GoalMode;

  constructor(mode: GoalMode) {
    super();
    this.mode = mode;
  }

  get name(): string {
    return "goal-budget";
  }

  override readonly priority = 20;

  override async check(_ctx: StopGateContext): Promise<StopHandlerResult> {
    void _ctx;
    const session = this.mode.sessionByCurrentSession();
    if (session === undefined || !session.active) {
      return { action: StopAction.Bypass };
    }
    if (session.maxTokens <= 0 || session.tokensUsed < session.maxTokens) {
      return { action: StopAction.Bypass };
    }
    session.active = false;
    return { action: StopAction.Terminate, reason: "Token budget exceeded" };
  }
}

export class RubricGate extends LoopGate {
  private readonly mode: GoalMode;
  private readonly rubric: RubricStrategy;

  constructor(mode: GoalMode, rubric: RubricStrategy) {
    super();
    this.mode = mode;
    this.rubric = rubric;
  }

  get name(): string {
    return "goal-rubric";
  }

  override readonly priority = 30;

  override async check(_ctx: StopGateContext): Promise<StopHandlerResult> {
    void _ctx;
    const session = this.mode.sessionByCurrentSession();
    if (session === undefined) {
      return { action: StopAction.Bypass };
    }
    const evaluation = await this.rubric.evaluate(
      session.goal,
      "",
      session.iteration,
    );
    session.lastVerdict = String(evaluation.verdict);
    if (evaluation.verdict === RubricVerdict.Satisfied) {
      return {
        action: StopAction.Terminate,
        reason: evaluation.explanation,
      };
    }
    return { action: StopAction.Bypass };
  }
}
