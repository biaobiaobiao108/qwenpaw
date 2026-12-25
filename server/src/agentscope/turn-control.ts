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
type Step = {
  title: string;
  status: (typeof states)[number];
  verified?: boolean;
};
const VERIFICATION_TITLE = /verif|test|check|validate|校验|验证|测试|检查/i;
// The shell tool reports non-zero exits as result text with a success
// state (process ran, command failed). Treat those as failures so a
// failed verification run cannot pass as evidence.
export function resultFailedText(output: unknown): boolean {
  let text: string;
  if (typeof output === "string") text = output;
  else if (Array.isArray(output))
    text = output
      .map((b) =>
        b && typeof b === "object" && "text" in b
          ? String((b as { text: unknown }).text ?? "")
          : "",
      )
      .join("");
  else text = JSON.stringify(output ?? "");
  return (
    /^Command failed with exit code -?\d+\./.test(text) ||
    text.startsWith("Error: Shell command execution failed")
  );
}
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
  | "no_progress"
  | "verification_failed";
export const stopMessages: Record<StopReason, string> = {
  max_iterations: "The maximum number of iterations was reached.",
  tool_budget: "Tool call budget reached. Remaining actions were not started.",
  token_budget: "Token budget reached. Remaining actions were not started.",
  time_budget:
    "Time budget reached. Check any actions already in flight before continuing.",
  no_progress:
    "The same tool requests returned unchanged results repeatedly. Stopped before repeating them again.",
  verification_failed:
    "Work ended without successful verification evidence. Completed items are not confirmed; check the failed or unverified steps before relying on this result.",
};

// Owned by a single reply, even when an AgentLoop instance is reused.
export class TurnControl {
  private steps: Step[] = [];
  private evidence: { tool: string; toolCallId: string; ok: boolean }[] = [];
  private evidenceStartByTitle = new Map<string, number>();
  private unresolvedFailures = new Map<string, string>();
  private planTouched = false;
  private completionClaims = 0;
  private binding = false;
  private progressSeq = 0;
  private phase: string | null = null;
  private phaseDetail: string | null = null;
  private metrics = new Map<
    string,
    {
      calls: number;
      successes: number;
      duration_ms: number;
      estimated_result_tokens: number;
    }
  >();
  notePhase(phase: string, detail?: string) {
    this.phase = phase;
    this.phaseDetail = detail ?? null;
  }
  progressSnapshot() {
    this.progressSeq += 1;
    return {
      ...this.snapshot(),
      seq: this.progressSeq,
      phase: this.phase,
      phase_detail: this.phaseDetail,
    };
  }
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
        this.binding = true;
        this.updatePlan(previous);
        this.inherited = true;
        // An inherited plan is not this turn's commitment; only a plan
        // the model sets or revises in this turn gates completion.
        this.planTouched = false;
      } catch {
        // Discard malformed snapshots without blocking the conversation.
        save([]);
      } finally {
        this.binding = false;
      }
    }
    this.savedPlan = save;
  }

  updatePlan(raw: unknown): string {
    if (raw !== undefined) {
      if (!Array.isArray(raw) || !raw.length || raw.length > 12)
        throw new ToolResultError("Expected 1–12 plan steps");
      const previous = new Map(this.steps.map((s) => [s.title, s]));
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
        const title = item.title.trim();
        const status = item.status as Step["status"];
        const prior = previous.get(title);
        if (status !== "completed" && !this.evidenceStartByTitle.has(title)) {
          this.evidenceStartByTitle.set(title, this.evidence.length);
        }
        let verified = prior?.verified;
        if (this.binding && typeof item.verified === "boolean")
          verified = item.verified;
        if (status === "completed" && prior?.status !== "completed") {
          const start = this.evidenceStartByTitle.get(title) ?? 0;
          verified =
            verified ??
            this.evidence
              .slice(start)
              .some((e) => e.ok && e.tool !== "update_plan");
        }
        return {
          title,
          status,
          ...(verified !== undefined ? { verified } : {}),
        };
      });
      if (steps.filter((s) => s.status === "in_progress").length > 1)
        throw new ToolResultError("Only one plan step can be in progress");
      this.steps = steps;
      this.inherited = false;
      this.planTouched = true;
      this.savedPlan?.(
        steps.every((s) => s.status === "completed") ? [] : steps,
      );
    }
    return JSON.stringify({ steps: this.steps });
  }

  completionBlocker(): string | null {
    const parts: string[] = [];
    if (this.unresolvedFailures.size) {
      parts.push(
        `Tool(s) failed without a later successful run: ${[...this.unresolvedFailures.values()].join(", ")}.`,
      );
    }
    if (this.planTouched) {
      const incomplete = this.steps
        .filter((s) => s.status === "pending" || s.status === "in_progress")
        .map((s) => s.title);
      if (incomplete.length)
        parts.push(`Plan steps not finished: ${incomplete.join(", ")}.`);
      const unverified = this.steps
        .filter(
          (s) =>
            s.status === "completed" &&
            VERIFICATION_TITLE.test(s.title) &&
            !s.verified,
        )
        .map((s) => s.title);
      if (unverified.length)
        parts.push(
          `Verification step(s) completed without successful tool evidence: ${unverified.join(", ")}.`,
        );
    }
    return parts.length
      ? `Completion is not verified. ${parts.join(" ")} Run the verification, fix the failure, or report the blocked work honestly. Do not claim success.`
      : null;
  }

  claimCompletion(): boolean {
    this.completionClaims += 1;
    return this.completionClaims <= 2;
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
    results.forEach((r, i) => {
      const ok = r.state === "success" && !resultFailedText(r.output);
      const name = calls[i]?.name ?? r.name ?? "tool";
      if (name !== "update_plan")
        this.evidence.push({ tool: name, toolCallId: r.id, ok });
      if (ok) this.unresolvedFailures.delete(name);
      else if (name !== "update_plan") this.unresolvedFailures.set(name, name);
    });
    this.failed = this.unresolvedFailures.size > 0;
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
    if (this.metrics.size) {
      const counts = [...this.metrics].map(([name, stat]) => [
        name,
        stat.successes,
        stat.calls,
      ]);
      hints.push(
        "Local tool executions this turn [name, succeeded, total]: " +
          JSON.stringify(counts) +
          ". Execution success does not establish a match or task completion. Report outcomes from the results.",
      );
    }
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
      completion_blocker: this.completionBlocker(),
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
