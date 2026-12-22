// Port of modes/goal/goal_mode.py (helpers in gates/tools/contributor
// modules). Differences: the current session comes from the
// currentSessionId AsyncLocalStorage slot instead of the Python
// context var; governance registration of goal tools is a no-op here
// because TS tool governance is descriptor-based (see
// runtime/tool-registry.ts DEFAULT_GOVERNANCE).
import { textMsg, type Msg } from "../../agentscope/message.ts";
import {
  GoalStatusRubric,
  QualitativeRubricGate,
  StopHandler,
} from "../../loop/gates/index.ts";
import { DoomLoopGate } from "../../loop/gates/doom-loop.ts";
import type { DecisionEvaluator } from "../../security/decision-model.ts";
import { getCurrentSessionId } from "../../runtime/turn-context.ts";
import type { HookContext } from "../../runtime/hooks.ts";
import { SyncPromptContributor } from "../../runtime/prompt-manager.ts";
import type { CommandSpec } from "../../runtime/slash-command-registry.ts";
import {
  defineToolDescriptor,
  type ToolDescriptor,
} from "../../runtime/tool-registry.ts";
import {
  trackSessionTokens,
  type TokenCounter,
} from "../../token-usage/counter.ts";
import { AgentMode, findActiveExplicitMode } from "../base.ts";
import type { LoopModeInfo } from "../catalog.ts";
import type { LoopConfigValues } from "../loop-config.ts";
import type { ModeWorkspace } from "../workspace-plugins.ts";
import {
  GoalBudgetGate,
  GoalTurnGate,
  RubricGate,
  continuationText,
} from "./gates.ts";
import { INITIAL_GOAL_PROMPT, formatGoalPrompt } from "./prompts.ts";
import { makeCreateGoal, makeGetGoal, makeUpdateGoal } from "./tools.ts";

export const DEFAULT_MAX_ITERATIONS = 20;
export const DEFAULT_MAX_TOKENS = 0;

export class GoalSession {
  goal: string;
  active = true;
  iteration = 0;
  maxIterations: number;
  maxTokens: number;
  tokenCounter: TokenCounter;
  lastVerdict = "";
  startedAtSec = Date.now() / 1000;

  constructor(args: {
    goal: string;
    tokenCounter: TokenCounter;
    maxIterations?: number;
    maxTokens?: number;
  }) {
    this.goal = args.goal;
    this.tokenCounter = args.tokenCounter;
    this.maxIterations = args.maxIterations ?? DEFAULT_MAX_ITERATIONS;
    this.maxTokens = args.maxTokens ?? DEFAULT_MAX_TOKENS;
  }

  get tokensUsed(): number {
    return this.tokenCounter.tokens;
  }

  get remainingTokens(): number | null {
    if (this.maxTokens <= 0) return null;
    return Math.max(0, this.maxTokens - this.tokensUsed);
  }

  get tokenBudgetDisplay(): string {
    return this.maxTokens > 0 ? `${this.maxTokens}` : "unlimited";
  }
}

export interface GoalModeDeps {
  decisionEvaluator?: DecisionEvaluator | null;
}

export class GoalMode extends AgentMode {
  override readonly name = "goal";
  readonly sessions = new Map<string, GoalSession>();
  private defaultMaxIterationsValue = DEFAULT_MAX_ITERATIONS;
  private defaultMaxTokensValue = DEFAULT_MAX_TOKENS;
  private stopHandler: StopHandler | null = null;
  private readonly deps: GoalModeDeps;

  constructor(deps: GoalModeDeps = {}) {
    super();
    this.deps = deps;
  }

  get defaultMaxTokens(): number {
    return this.defaultMaxTokensValue;
  }

  set defaultMaxTokens(value: number) {
    if (value < -1) {
      throw new Error("Goal token budget must be -1 or greater");
    }
    this.defaultMaxTokensValue = Math.max(0, value);
  }

  get defaultMaxIterations(): number {
    return this.defaultMaxIterationsValue;
  }

  override describeLoop(_workspace: ModeWorkspace): LoopModeInfo | null {
    void _workspace;
    return {
      id: this.name,
      name: this.name,
      slash_command: this.name,
      description: "Set a goal and work until it is done.",
      source: "builtin",
    };
  }

  activeSession(): GoalSession | undefined {
    const key = getCurrentSessionId();
    const session = this.sessions.get(key);
    return session !== undefined && session.active ? session : undefined;
  }

  sessionByCurrentSession(): GoalSession | undefined {
    return this.sessions.get(getCurrentSessionId());
  }

  deactivate(): void {
    this.sessions.delete(getCurrentSessionId());
  }

  override async onConversationReset(ctx: HookContext): Promise<void> {
    this.sessions.delete(ctx.session_id);
    this.stopHandler?.resetSession();
  }

  override commands(): CommandSpec[] {
    return [
      {
        name: "goal",
        handler: (ctx, args) => this.activateHandler(ctx, args),
        category: "builtin",
        helpText: "Set a goal \u2014 agent works until done.",
        metadata: { builtin: true },
      },
    ];
  }

  override tools(): ToolDescriptor[] {
    return [
      defineToolDescriptor(makeGetGoal(this), {
        name: "get_goal",
        description: "Get the current goal status, budgets, and usage.",
        requires_modes: ["goal"],
        metadata: {
          wireKeys: [],
          parameters: {
            type: "object",
            properties: {},
            additionalProperties: false,
          },
        },
      }),
      defineToolDescriptor(makeCreateGoal(this), {
        name: "create_goal",
        description: "Create a goal only when explicitly requested.",
        requires_modes: ["goal"],
        metadata: {
          wireKeys: ["objective", "token_budget"],
          parameters: {
            type: "object",
            properties: {
              objective: { type: "string" },
              token_budget: { type: ["integer", "null"] },
            },
            required: ["objective"],
            additionalProperties: false,
          },
        },
      }),
      defineToolDescriptor(makeUpdateGoal(this), {
        name: "update_goal",
        description: "Mark goal as complete or blocked.",
        requires_modes: ["goal"],
        metadata: {
          wireKeys: ["status"],
          parameters: {
            type: "object",
            properties: { status: { type: "string" } },
            required: ["status"],
            additionalProperties: false,
          },
        },
      }),
    ];
  }

  override promptContributors() {
    return [new GoalPromptContributor(this)];
  }

  override setup(workspace: ModeWorkspace): void {
    super.setup(workspace);
    const loop = workspaceLoopConfig(workspace);
    this.defaultMaxIterationsValue = loop.goal.maxIterations;
    this.defaultMaxTokens = loop.goal.maxTokens;

    const handler = new StopHandler();
    this.stopHandler = handler;
    workspace.plugins.registerStopHandler({
      pluginId: "__goal_mode__",
      handler,
      priority: 0,
      name: "goal-stop-handler",
      scope: "goal",
      isActive: () => this.activeSession() !== undefined,
    });
    const rubric = new GoalStatusRubric(
      () => this.sessionByCurrentSession() ?? null,
    );
    if (loop.doomLoop.enabled) {
      handler.register(
        new DoomLoopGate({
          windowSize: loop.doomLoop.windowSize,
          similarityThreshold: loop.doomLoop.similarityThreshold,
          stages: loop.doomLoop.stages,
        }),
      );
    }
    handler.register(new GoalTurnGate(this, this.defaultMaxIterationsValue));
    handler.register(new GoalBudgetGate(this));
    handler.register(new RubricGate(this, rubric));
    if (loop.rubric.enabled) {
      handler.register(
        new QualitativeRubricGate({
          rubric: loop.rubric.prompt,
          maxEvaluations: loop.rubric.maxInterventions,
          useDecisionModel: loop.rubric.useDecisionModel,
          decisionEvaluator: this.deps.decisionEvaluator ?? null,
        }),
      );
    }
  }

  override isActive(_ctx: HookContext): boolean {
    void _ctx;
    return this.activeSession() !== undefined;
  }

  private async activateHandler(
    ctx: HookContext,
    args: string,
  ): Promise<Msg | null> {
    if (!args || !args.trim()) {
      return textMsg(
        "system",
        "Usage: /goal <description>\nExample: /goal fix all failing tests",
      );
    }
    const conflict = findActiveExplicitMode(ctx);
    if (conflict !== null) {
      return textMsg(
        "system",
        `End the active ${conflict} mode before starting /goal.`,
      );
    }
    const goalText = args.trim();
    const sessionKey = ctx.session_id || "default";
    const session = new GoalSession({
      goal: goalText,
      tokenCounter: trackSessionTokens(sessionKey),
      maxIterations: this.defaultMaxIterationsValue,
      maxTokens: this.defaultMaxTokensValue,
    });
    this.sessions.set(sessionKey, session);
    rewriteUserMsg(ctx, goalText);
    return null;
  }

  promptProvider(): string {
    const session = this.activeSession();
    if (session === undefined) return "";
    if (session.iteration === 0) {
      return formatGoalPrompt(INITIAL_GOAL_PROMPT, {
        objective: session.goal,
        max_iterations: session.maxIterations,
        token_budget: session.tokenBudgetDisplay,
      });
    }
    return continuationText(session);
  }
}

class GoalPromptContributor extends SyncPromptContributor {
  constructor(owner: GoalMode) {
    super({ name: "goal-mode-skill", priority: 120 });
    this.owner = owner;
  }

  private readonly owner: GoalMode;

  override contributeSync(_ctx: HookContext): string | null {
    void _ctx;
    const text = this.owner.promptProvider();
    return text ? text : null;
  }
}

export function rewriteUserMsg(ctx: HookContext, text: string): void {
  const msgs = ctx.input_msgs as Msg[] | undefined;
  if (!msgs || msgs.length === 0) return;
  const last = msgs[msgs.length - 1]!;
  last.content = [{ type: "text", text }];
}

function workspaceLoopConfig(workspace: ModeWorkspace): LoopConfigValues {
  const config = workspace.config as
    { loopConfig?: LoopConfigValues } | undefined;
  if (!config?.loopConfig) {
    throw new Error(
      "GoalMode.setup requires workspace.config.loopConfig (builder wiring missing)",
    );
  }
  return config.loopConfig;
}
