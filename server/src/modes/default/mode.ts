// Port of modes/default/mode.py.
import {
  StopHandler,
  clearPendingGateState,
  type GatePendingAgentLike,
  type StopGate,
} from "../../loop/gates/index.ts";
import type { HookContext } from "../../runtime/hooks.ts";
import { findActiveExplicitMode, AgentMode } from "../base.ts";
import type { LoopModeInfo } from "../catalog.ts";
import type { LoopConfigValues } from "../loop-config.ts";
import type { ModeWorkspace } from "../workspace-plugins.ts";
import { DoomLoopGate } from "../../loop/gates/doom-loop.ts";
import { IterationGate } from "../../loop/gates/iteration.ts";
import { QualitativeRubricGate } from "../../loop/gates/rubric.ts";
import type { DecisionEvaluator } from "../../security/decision-model.ts";

export interface DefaultModeDeps {
  decisionEvaluator?: DecisionEvaluator | null;
}

export function resolveMaxIterations(args: {
  loop: LoopConfigValues;
  maxIters: number;
}): number {
  return args.loop.iteration.maxIterations ?? args.maxIters;
}

export class DefaultMode extends AgentMode {
  override readonly name = "default";
  private stopHandler = new StopHandler();
  private configKey: string | null = null;
  private readonly deps: DefaultModeDeps;

  constructor(deps: DefaultModeDeps = {}) {
    super();
    this.deps = deps;
  }

  get handler(): StopHandler {
    return this.stopHandler;
  }

  override describeLoop(_workspace: ModeWorkspace): LoopModeInfo | null {
    void _workspace;
    return {
      id: this.name,
      name: this.name,
      slash_command: "",
      description: "The standard guarded agent loop.",
      source: "builtin",
    };
  }

  override setup(workspace: ModeWorkspace): void {
    super.setup(workspace);
    workspace.plugins.registerStopHandler({
      pluginId: "__default_mode__",
      handler: this.stopHandler,
      priority: 0,
      name: "default-stop-handler",
      scope: "default",
    });
  }

  override async onTurnStart(ctx: HookContext): Promise<void> {
    const loop = ctxLoopConfig(ctx);
    const key = this.makeConfigKey(loop, maxItersOf(ctx));
    if (key !== this.configKey) {
      this.stopHandler.replace(this.buildGates(loop, maxItersOf(ctx)));
      this.configKey = key;
    }
    this.stopHandler.resetTurn();
  }

  override async onConversationReset(ctx: HookContext): Promise<void> {
    this.stopHandler.resetSession();
    clearPendingGateState(ctx.agent as GatePendingAgentLike | null);
  }

  override isActive(_ctx: HookContext): boolean {
    void _ctx;
    return true;
  }

  private makeConfigKey(loop: LoopConfigValues, maxIters: number): string {
    return `${JSON.stringify(loop)}:${resolveMaxIterations({ loop, maxIters })}`;
  }

  private buildGates(loop: LoopConfigValues, maxIters: number): StopGate[] {
    const gates: StopGate[] = [];
    if (loop.iteration.enabled) {
      gates.push(new IterationGate(resolveMaxIterations({ loop, maxIters })));
    }
    if (loop.doomLoop.enabled) {
      gates.push(
        new DoomLoopGate({
          windowSize: loop.doomLoop.windowSize,
          similarityThreshold: loop.doomLoop.similarityThreshold,
          stages: loop.doomLoop.stages,
        }),
      );
    }
    if (loop.rubric.enabled) {
      gates.push(
        new QualitativeRubricGate({
          rubric: loop.rubric.prompt,
          maxEvaluations: loop.rubric.maxInterventions,
          useDecisionModel: loop.rubric.useDecisionModel,
          decisionEvaluator: this.deps.decisionEvaluator ?? null,
        }),
      );
    }
    return gates;
  }
}

// The builder attaches the resolved LoopConfigValues and max iters to
// ctx.extras under these keys before mode turn-start hooks run.
export const LOOP_CONFIG_EXTRAS_KEY = "loop_config";
export const MAX_ITERS_EXTRAS_KEY = "loop_max_iters";

function ctxLoopConfig(ctx: HookContext): LoopConfigValues {
  const value = ctx.extras[LOOP_CONFIG_EXTRAS_KEY] as
    LoopConfigValues | undefined;
  if (!value) {
    throw new Error(
      "DefaultMode.onTurnStart requires loop config in ctx.extras (builder wiring missing)",
    );
  }
  return value;
}

function maxItersOf(ctx: HookContext): number {
  const value = ctx.extras[MAX_ITERS_EXTRAS_KEY];
  return typeof value === "number" ? value : 100;
}

export { findActiveExplicitMode };
