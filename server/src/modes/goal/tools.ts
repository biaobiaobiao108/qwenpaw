// Port of modes/goal/tools.py. JSON key order matches Python dicts;
// Python json.dumps uses ", " / ": " separators, mirrored here.
import { trackSessionTokens } from "../../token-usage/counter.ts";
import { getCurrentSessionId } from "../../runtime/turn-context.ts";
import { GoalSession, type GoalMode } from "./goal-mode.ts";

function dumps(obj: Record<string, unknown>): string {
  const parts = Object.entries(obj).map(
    ([k, v]) => `${JSON.stringify(k)}: ${pythonValue(v)}`,
  );
  return `{${parts.join(", ")}}`;
}

function pythonValue(v: unknown): string {
  if (v === null) return "null";
  if (typeof v === "number" && Number.isInteger(v)) return String(v);
  return JSON.stringify(v);
}

export function makeGetGoal(owner: GoalMode): () => string {
  return () => {
    const session = owner.activeSession();
    if (session === undefined) {
      return dumps({ status: "no_active_goal" });
    }
    const elapsed = Date.now() / 1000 - session.startedAtSec;
    return dumps({
      status: "active",
      goal: session.goal,
      iteration: session.iteration,
      max_iterations: session.maxIterations,
      tokens_used: session.tokensUsed,
      token_budget: session.maxTokens,
      remaining_tokens: session.remainingTokens,
      elapsed_seconds: Math.round(elapsed * 10) / 10,
      last_verdict: session.lastVerdict,
    });
  };
}

export function makeUpdateGoal(owner: GoalMode): (status: string) => string {
  return (status: string) => {
    if (status !== "complete" && status !== "blocked") {
      return `Invalid status '${status}'. Must be 'complete' or 'blocked'.`;
    }
    const session = owner.activeSession();
    if (session === undefined) {
      return "No active goal to update.";
    }
    if (status === "complete") {
      session.active = false;
      session.lastVerdict = "satisfied";
      owner.deactivate();
      return `Goal marked as complete. Iterations used: ${session.iteration}`;
    }
    session.active = false;
    session.lastVerdict = "blocked";
    return "Goal marked as blocked. The user will be notified.";
  };
}

export function makeCreateGoal(
  owner: GoalMode,
): (objective: string, tokenBudget?: number | null) => string {
  return (objective: string, tokenBudget?: number | null) => {
    if (!objective || !objective.trim()) {
      return "Objective is required.";
    }
    const existing = owner.activeSession();
    if (existing !== undefined) {
      return "A goal is already active. Cancel it first with /cancel.";
    }
    const key = getCurrentSessionId();
    if (!key) {
      return "An active conversation is required to create a goal.";
    }
    if (tokenBudget !== undefined && tokenBudget !== null && tokenBudget < -1) {
      return "Token budget must be -1 or greater.";
    }
    const budget =
      tokenBudget === undefined || tokenBudget === null
        ? owner.defaultMaxTokens
        : Math.max(0, tokenBudget);
    const session = new GoalSession({
      goal: objective.trim(),
      tokenCounter: trackSessionTokens(key),
      maxIterations: owner.defaultMaxIterations,
      maxTokens: budget,
    });
    owner.sessions.set(key, session);
    return (
      `Goal created: ${objective.trim()}\n` +
      `Budget: ${session.maxIterations} iterations, ${session.tokenBudgetDisplay} tokens`
    );
  };
}
