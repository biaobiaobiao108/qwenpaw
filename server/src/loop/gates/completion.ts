// Port of loop/gates/completion.py.
import type { Msg } from "../../agentscope/message.ts";
import { QWENPAW_MESSAGE_TAG_KEY } from "../../agents/context/scroll/manager.ts";
import {
  StopAction,
  type StopGateContext,
  type StopHandlerResult,
} from "./base.ts";
import { LoopGate } from "./loop-gate.ts";

export const RUBRIC_EVALUATION_MESSAGE_TAG = "rubric_evaluation";

interface CompletionState {
  evaluations: number;
  candidate: Msg | null;
  continuation: string;
}

export class CompletionRubricGate extends LoopGate {
  private readonly prompt: string;
  private readonly completionSignal: string;
  private readonly maxEvaluations: number;

  constructor(args: {
    prompt: string;
    completionSignal?: string;
    maxEvaluations?: number;
  }) {
    super();
    this.prompt = args.prompt;
    this.completionSignal = (args.completionSignal ?? "COMPLETED").trim();
    this.maxEvaluations = args.maxEvaluations ?? 3;
  }

  get name(): string {
    return "completion-rubric";
  }

  override readonly priority = 90;

  override resetTurn(): void {
    this.activate({ evaluations: 0, candidate: null, continuation: "" });
  }

  override async check(ctx: StopGateContext): Promise<StopHandlerResult> {
    if (ctx.has_tool_calls || ctx.final_msg == null) {
      return { action: StopAction.Bypass };
    }
    let state = this.state<CompletionState>();
    if (state === undefined) {
      state = { evaluations: 0, candidate: null, continuation: "" };
      this.activate(state);
    }
    return this.evaluateResponse(state, ctx.final_msg);
  }

  override buildContinuation(): string {
    const state = this.state<CompletionState>();
    return state !== undefined ? state.continuation : "";
  }

  private evaluateResponse(
    state: CompletionState,
    message: Msg,
  ): StopHandlerResult {
    const output = messageText(message).trim().toLowerCase();
    const signal = this.completionSignal.toLowerCase();
    if (state.candidate !== null && output === signal) {
      return {
        action: StopAction.Terminate,
        reason: "Completion rubric passed",
        finalMessage: state.candidate,
      };
    }
    state.candidate = message;
    if (state.evaluations >= this.maxEvaluations) {
      return {
        action: StopAction.Terminate,
        reason: `Completion rubric stopped after ${state.evaluations} evaluations`,
        finalMessage: state.candidate,
      };
    }
    state.evaluations += 1;
    state.continuation = this.evaluationPrompt();
    return {
      action: StopAction.InterruptAndContinue,
      reason: `completion rubric requested evaluation ${state.evaluations}`,
      resetPeers: true,
      continuationMetadata: {
        [QWENPAW_MESSAGE_TAG_KEY]: RUBRIC_EVALUATION_MESSAGE_TAG,
      },
    };
  }

  private evaluationPrompt(): string {
    return (
      `Evaluate your latest candidate against this completion rubric:\n` +
      `${this.prompt}\n` +
      `Do not invent unstated requirements. If the candidate is ` +
      `complete, output ${this.completionSignal} only, with no other ` +
      `text. If it is incomplete, continue working on every unmet ` +
      `requirement. Do not merely report that the task is incomplete.`
    );
  }
}

function messageText(message: Msg): string {
  const texts: string[] = [];
  for (const block of message.content ?? []) {
    if (block.type !== "text") continue;
    if (block.text) texts.push(block.text);
  }
  return texts.join("\n");
}
