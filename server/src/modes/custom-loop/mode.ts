// Port of modes/custom_loop/mode.py.
import { textMsg, type Msg } from "../../agentscope/message.ts";
import { compileLoopMode } from "../../loop/compiler.ts";
import { StopHandler } from "../../loop/gates/index.ts";
import { getCurrentSessionId } from "../../runtime/turn-context.ts";
import type { HookContext } from "../../runtime/hooks.ts";
import type { CommandSpec } from "../../runtime/slash-command-registry.ts";
import { AgentMode, findActiveExplicitMode } from "../base.ts";
import type { LoopModeInfo } from "../catalog.ts";
import type { CustomLoopModeConfig } from "../loop-config.ts";
import type { ModeWorkspace } from "../workspace-plugins.ts";

export class LoopModeActivationStore {
  readonly activeModes = new Map<string, string>();

  activate(sessionId: string, modeId: string): string | null {
    const previous = this.activeModes.get(sessionId) ?? null;
    this.activeModes.set(sessionId, modeId);
    return previous;
  }

  deactivate(sessionId: string): string | null {
    const previous = this.activeModes.get(sessionId) ?? null;
    this.activeModes.delete(sessionId);
    return previous;
  }

  current(sessionId: string): string | null {
    return this.activeModes.get(sessionId) ?? null;
  }
}

function resetModeHandler(ctx: HookContext, modeId: string): void {
  const workspace = ctx.workspace as ModeWorkspace | null;
  const targetName = `custom:${modeId}`;
  const mode = workspace?.plugins.modes.find((m) => m.name === targetName);
  if (mode instanceof DeclarativeLoopMode) {
    mode.handler.resetSession();
  }
}

export class DeclarativeLoopMode extends AgentMode {
  readonly config: CustomLoopModeConfig;
  private readonly activationStore: LoopModeActivationStore;
  private stopHandler: StopHandler;

  constructor(
    config: CustomLoopModeConfig,
    activationStore: LoopModeActivationStore,
  ) {
    super();
    this.config = config;
    this.activationStore = activationStore;
    this.stopHandler = compileLoopMode(config);
  }

  override get name(): string {
    return `custom:${this.config.id}`;
  }

  get handler(): StopHandler {
    return this.stopHandler;
  }

  override describeLoop(_workspace: ModeWorkspace): LoopModeInfo | null {
    void _workspace;
    if (!this.config.enabled) return null;
    return {
      id: this.name,
      name: this.config.name,
      slash_command: this.config.slash_command,
      description: this.config.description,
      source: "custom",
    };
  }

  override commands(): CommandSpec[] {
    return [
      {
        name: this.config.slash_command,
        handler: (ctx, args) => this.activateHandler(ctx, args),
        category: "custom_loop",
        helpText: this.config.description,
        metadata: { loop_name: this.config.name, custom_loop: true },
      },
    ];
  }

  override setup(workspace: ModeWorkspace): void {
    super.setup(workspace);
    workspace.plugins.registerStopHandler({
      pluginId: "__custom_loop_mode__",
      handler: this.stopHandler,
      priority: 0,
      name: `custom-loop-${this.config.id}`,
      scope: `custom:${this.config.id}`,
      isActive: () => this.isCurrentSessionActive(),
    });
  }

  override isActive(ctx: HookContext): boolean {
    return this.activationStore.current(ctx.session_id) === this.config.id;
  }

  override async onTurnStart(ctx: HookContext): Promise<void> {
    if (this.isActive(ctx)) {
      this.stopHandler.resetTurn();
    }
  }

  override async onConversationReset(_ctx: HookContext): Promise<void> {
    void _ctx;
    this.stopHandler.resetSession();
  }

  private isCurrentSessionActive(): boolean {
    const sessionId = getCurrentSessionId() || "default";
    return this.activationStore.current(sessionId) === this.config.id;
  }

  private async activateHandler(
    ctx: HookContext,
    args: string,
  ): Promise<Msg | null> {
    const conflict = findActiveExplicitMode(ctx);
    if (conflict !== null) {
      return textMsg(
        "system",
        `End the active ${conflict} mode before switching to /${this.config.slash_command}.`,
      );
    }
    const previous = this.activationStore.activate(
      ctx.session_id,
      this.config.id,
    );
    if (previous !== null && previous !== this.config.id) {
      resetModeHandler(ctx, previous);
    }
    const task = args.trim();
    if (!task) {
      return textMsg(
        "system",
        `Custom loop mode '${this.config.name}' is active.`,
      );
    }
    const msgs = ctx.input_msgs as Msg[] | undefined;
    if (msgs && msgs.length > 0) {
      msgs[msgs.length - 1]!.content = [{ type: "text", text: task }];
    }
    return null;
  }
}

export class CustomLoopController extends AgentMode {
  override readonly name = "custom-loop-control";
  private readonly activationStore: LoopModeActivationStore;

  constructor(activationStore: LoopModeActivationStore) {
    super();
    this.activationStore = activationStore;
  }

  override commands(): CommandSpec[] {
    return [
      {
        name: "mode",
        handler: (ctx, args) => this.modeHandler(ctx, args),
        category: "custom_loop",
        helpText: "Disable the active custom loop mode.",
      },
    ];
  }

  override async onConversationReset(ctx: HookContext): Promise<void> {
    this.activationStore.deactivate(ctx.session_id);
  }

  private async modeHandler(ctx: HookContext, args: string): Promise<Msg> {
    if (args.trim().toLowerCase() !== "off") {
      return textMsg("system", "Usage: /mode off");
    }
    const previous = this.activationStore.deactivate(ctx.session_id);
    if (previous === null) {
      return textMsg("system", "No custom loop mode is active.");
    }
    resetModeHandler(ctx, previous);
    return textMsg("system", "Custom loop mode disabled.");
  }
}
