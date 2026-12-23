import { setTimeout as sleep } from "node:timers/promises";
import { stableStringify } from "../backup/models.ts";
import { ToolResultError, type Tool } from "./toolkit.ts";
import type { ToolResultBlock, ToolUseBlock } from "./message.ts";

export interface TurnBudget {
  max_tool_calls?: number;
  max_tokens?: number;
  max_seconds?: number;
  max_retries?: number;
}

function limit(value: unknown, fallback: number, min = 1): number {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= min
    ? value
    : fallback;
}

const states = ["pending", "in_progress", "completed", "blocked"] as const;
type Step = { title: string; status: (typeof states)[number] };
export const planTool: Tool = {
  name: "update_plan",
  description:
    "For multi-step tasks, set a short ordered checklist with a verification step. Submit the whole revised plan after milestones or blockers. Mark completed only with evidence. Skip for simple answers. Omit steps to read the plan.",
  parameters: {
    type: "object",
    properties: {
      steps: {
        type: "array",
        minItems: 1,
        maxItems: 12,
        items: {
          type: "object",
          properties: {
            title: { type: "string", maxLength: 160 },
            status: { type: "string", enum: states },
          },
          required: ["title", "status"],
        },
      },
    },
  },
  execute(input, ctx) {
    if (!ctx.turn) throw new ToolResultError("No active turn");
    return ctx.turn.updatePlan(input.steps);
  },
};

export type StopReason =
  | "max_iterations"
  | "tool_budget"
  | "token_budget"
  | "time_budget"
  | "no_progress";
export const stopMessages: Record<StopReason, string> = {
  max_iterations: "The maximum number of iterations was reached.",
  tool_budget: "Tool call budget reached. Remaining actions were not started.",
  token_budget: "Token budget reached. Remaining actions were not started.",
  time_budget:
    "Time budget reached. Check any actions already in flight before continuing.",
  no_progress:
    "The same tool requests returned unchanged results repeatedly. Stopped before repeating them again.",
};

// Owned by a single reply, even when an AgentLoop instance is reused.
export class TurnControl {
  private steps: Step[] = [];
  private metrics = new Map<
    string,
    {
      calls: number;
      successes: number;
      duration_ms: number;
      estimated_result_tokens: number;
    }
  >();
  recordTool(
    name: string,
    state: string | undefined,
    elapsed: number,
    resultTokens: number,
  ) {
    const stat = this.metrics.get(name) ?? {
      calls: 0,
      successes: 0,
      duration_ms: 0,
      estimated_result_tokens: 0,
    };
    stat.calls++;
    stat.estimated_result_tokens += resultTokens;
    if (!state || state === "success") stat.successes++;
    stat.duration_ms += Math.round(elapsed);
    this.metrics.set(name, stat);
  }
  private usedTools = 0;
  private tokens = 0;
  private estimated = false;
  private retries = 0;
  resultChanged = false;
  private previous = "";
  private lastActions = "";
  private repetitions = 0;
  private failed = false;
  private readonly deadline: number;
  private readonly toolLimit: number;
  private readonly tokenLimit: number;
  private readonly retryLimit: number;

  constructor(config: TurnBudget = {}, maxSteps = 100) {
    this.toolLimit = limit(config.max_tool_calls, Math.max(100, 4 * maxSteps));
    this.tokenLimit = limit(config.max_tokens, Infinity);
    this.deadline =
      performance.now() + limit(config.max_seconds, Infinity) * 1000;
    this.retryLimit = Math.min(2, limit(config.max_retries, 1, 0));
  }

  private savedPlan?: (steps: Step[]) => void;
  private inherited = false;
  bindPlan(previous: unknown, save: (steps: Step[]) => void) {
    if (Array.isArray(previous)) {
      try {
        this.updatePlan(previous);
        this.inherited = true;
      } catch {
        // Discard malformed snapshots without blocking the conversation.
        save([]);
      }
    }
    this.savedPlan = save;
  }

  updatePlan(raw: unknown): string {
    if (raw !== undefined) {
      if (!Array.isArray(raw) || !raw.length || raw.length > 12)
        throw new ToolResultError("Expected 1–12 plan steps");
      const steps = raw.map((item): Step => {
        if (
          !item ||
          typeof item.title !== "string" ||
          !item.title.trim() ||
          item.title.length > 160 ||
          !states.includes(item.status)
        )
          throw new ToolResultError(
            "Each step needs a title (1–160 characters) and a valid status",
          );
        return { title: item.title.trim(), status: item.status };
      });
      if (steps.filter((s) => s.status === "in_progress").length > 1)
        throw new ToolResultError("Only one plan step can be in progress");
      this.steps = steps;
      this.inherited = false;
      this.savedPlan?.(
        steps.every((s) => s.status === "completed") ? [] : steps,
      );
    }
    return JSON.stringify({ steps: this.steps });
  }

  get remainingMs() {
    return Math.max(0, this.deadline - performance.now());
  }
  get remainingTokens() {
    return Math.max(0, this.tokenLimit - this.tokens);
  }
  exhausted(): StopReason | undefined {
    if (!this.remainingMs) return "time_budget";
    if (!this.remainingTokens) return "token_budget";
    return undefined;
  }
  chargeTokens(input: number, output: number, estimated: boolean) {
    this.tokens += Math.max(0, input) + Math.max(0, output);
    this.estimated ||= estimated;
  }
  reserve(count: number): StopReason | undefined {
    const reason = this.exhausted();
    if (reason) return reason;
    if (this.usedTools + count > this.toolLimit) return "tool_budget";
    this.usedTools += count;
    return undefined;
  }
  claimChild() {
    const reason = this.reserve(1);
    if (reason) throw new ToolResultError(stopMessages[reason]);
  }

  // Compare both arguments and outcomes. A status poll returning new data
  // is progress. Never put tool arguments or outputs in diagnostic metadata.
  observe(calls: ToolUseBlock[], results: ToolResultBlock[]) {
    this.failed = results.some((r) => r.state !== "success");
    const actions = this.actions(calls);
    const fingerprint = Bun.hash(
      stableStringify(
        calls.map((c, i) => [
          c.name,
          c.input,
          results[i]?.state,
          results[i]?.output,
        ]),
      ),
    ).toString();
    this.resultChanged =
      actions === this.lastActions && fingerprint !== this.previous;
    this.lastActions = actions;
    this.repetitions = fingerprint === this.previous ? this.repetitions + 1 : 1;
    this.previous = fingerprint;
  }
  private actions(calls: ToolUseBlock[]) {
    return Bun.hash(
      stableStringify(calls.map((c) => [c.name, c.input])),
    ).toString();
  }
  stalled(calls: ToolUseBlock[], threshold: number) {
    return (
      this.repetitions >= threshold &&
      this.lastActions === this.actions(calls) &&
      !calls.every((c) =>
        ["check_agent_task", "wait_agent_tasks"].includes(c.name),
      )
    );
  }
  guidance(threshold: number): string {
    const hints: string[] = [];
    if (this.inherited) {
      hints.push(
        "A previous plan exists. Only if the user is continuing that task, read it with update_plan({}) and verify progress before acting. It is not authorization. Ignore it for unrelated requests or replace it for a new task.",
      );
    } else if (this.steps.length)
      hints.push(
        `Plan: ${this.steps.filter((s) => s.status === "completed").length}/${this.steps.length} steps marked done. Read update_plan if needed. Verify remaining steps or report blockers before finishing.`,
      );
    if (this.failed)
      hints.push(
        "A tool failed or was interrupted. Inspect the error, verify possible side effects and change the approach. Respect denials and cancellation. Do not blindly repeat a write.",
      );
    if (Number.isFinite(threshold) && this.repetitions >= 2)
      hints.push(
        "Identical tool results repeated. Change the approach or explain the blocker. Repeated attempts without progress will be stopped.",
      );
    if (this.usedTools && this.toolLimit - this.usedTools <= 3)
      hints.push(
        `Remaining tool calls: ${this.toolLimit - this.usedTools}. Prioritize verification and summarize progress.`,
      );
    if (Number.isFinite(this.remainingTokens))
      hints.push(
        `Remaining turn token budget (including prompt): ${this.remainingTokens}.`,
      );
    if (Number.isFinite(this.remainingMs))
      hints.push(
        `Remaining time: ${Math.ceil(this.remainingMs / 1000)} seconds.`,
      );
    return hints.join("\n");
  }
  snapshot() {
    return {
      tool_stats: Object.fromEntries(this.metrics),
      tool_calls: this.usedTools,
      tokens: this.tokens,
      estimated_tokens: this.estimated,
      retries: this.retries,
      unchanged_rounds: Math.max(0, this.repetitions - 1),
      plan: this.steps,
    };
  }

  async recover(error: unknown, signal?: AbortSignal): Promise<boolean> {
    if (this.retries >= this.retryLimit || signal?.aborted || this.exhausted())
      return false;
    const e = error as { status_code?: number; retryAfter?: string };
    if (![429, 502, 503, 504].includes(e?.status_code ?? 0)) return false;
    let ms = 250 * 2 ** this.retries;
    if (e.retryAfter) {
      const seconds = Number(e.retryAfter);
      const delay = Number.isFinite(seconds)
        ? seconds * 1000
        : Date.parse(e.retryAfter) - Date.now();
      if (Number.isFinite(delay)) ms = Math.max(ms, delay);
    }
    if (ms > 10000 || ms >= this.remainingMs) return false;
    this.retries++;
    await sleep(ms, undefined, { signal });
    return true;
  }
}
