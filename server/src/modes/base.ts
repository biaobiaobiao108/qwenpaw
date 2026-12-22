// Port of modes/base.py: AgentMode bundle and ModeGatedHook.
import {
  HookBase,
  HookResult,
  continueResult,
  type HookContext,
} from "../runtime/hooks.ts";
import type { PromptContributor } from "../runtime/prompt-manager.ts";
import type { CommandSpec } from "../runtime/slash-command-registry.ts";
import type { ToolDescriptor } from "../runtime/tool-registry.ts";
import { asStrDict, type LoopModeInfo } from "./catalog.ts";
import type { ModeWorkspace } from "./workspace-plugins.ts";

type Registered =
  | { kind: "command"; obj: CommandSpec }
  | { kind: "tool"; obj: ToolDescriptor }
  | { kind: "hook"; obj: HookBase }
  | { kind: "prompt"; obj: PromptContributor };

export abstract class AgentMode {
  abstract readonly name: string;
  ownerPluginId = "";
  loopEntry: string | null = null;
  private registered: Registered[] = [];

  describeLoop(workspace: ModeWorkspace): LoopModeInfo | null {
    if (this.loopEntry === null) return null;
    const resolved = workspace.plugins.slashCommandRegistry.resolve(
      `/${this.loopEntry}`,
    );
    if (resolved === null) return null;
    const [command] = resolved;
    const metadata = command.metadata ?? {};
    const nameI18n = asStrDict(metadata["name_i18n"]);
    const descI18n = asStrDict(metadata["description_i18n"]);
    return {
      id: `plugin:${this.name}`,
      name: String(metadata["loop_name"] ?? "") || this.name,
      slash_command: command.name,
      description: command.helpText ?? "",
      source: "plugin",
      ...(Object.keys(nameI18n).length > 0 ? { name_i18n: nameI18n } : {}),
      ...(Object.keys(descI18n).length > 0
        ? { description_i18n: descI18n }
        : {}),
    };
  }

  setup(workspace: ModeWorkspace): void {
    this.registered = [];
    for (let spec of this.commands()) {
      if (this.ownerPluginId) {
        spec = { ...spec, ownerPluginId: this.ownerPluginId };
      }
      workspace.plugins.slashCommandRegistry.register(spec);
      this.registered.push({ kind: "command", obj: spec });
    }
    for (const desc of this.tools()) {
      workspace.plugins.toolRegistry.register(desc);
      this.registered.push({ kind: "tool", obj: desc });
    }
    for (const hook of this.hooks()) {
      workspace.plugins.hookRegistry.register(hook);
      this.registered.push({ kind: "hook", obj: hook });
    }
    for (const contributor of this.promptContributors()) {
      workspace.plugins.promptManager.register(contributor);
      this.registered.push({ kind: "prompt", obj: contributor });
    }
  }

  teardown(workspace: ModeWorkspace): void {
    const plugins = workspace.plugins;
    if (!plugins) return;
    for (let i = this.registered.length - 1; i >= 0; i--) {
      const entry = this.registered[i]!;
      if (entry.kind === "command") {
        plugins.slashCommandRegistry.unregister(entry.obj.name, entry.obj);
      } else if (entry.kind === "tool") {
        plugins.toolRegistry.unregister(entry.obj.name, entry.obj);
      } else if (entry.kind === "hook") {
        plugins.hookRegistry.unregister(entry.obj.name, entry.obj);
      } else {
        plugins.promptManager.unregister(entry.obj.name, entry.obj);
      }
    }
    this.registered = [];
  }

  commands(): CommandSpec[] {
    return [];
  }

  tools(): ToolDescriptor[] {
    return [];
  }

  hooks(): HookBase[] {
    return [];
  }

  promptContributors(): PromptContributor[] {
    return [];
  }

  middlewares(_ctx: HookContext, _agentConfig: unknown): unknown[] {
    void _ctx;
    void _agentConfig;
    return [];
  }

  async onTurnStart(_ctx: HookContext): Promise<void> {
    void _ctx;
  }

  async onConversationReset(_ctx: HookContext): Promise<void> {
    void _ctx;
  }

  isActive(_ctx: HookContext): boolean {
    void _ctx;
    return false;
  }
}

export function findActiveExplicitMode(ctx: HookContext): string | null {
  const workspace = ctx.workspace as ModeWorkspace | null;
  const plugins = workspace?.plugins;
  if (!plugins) return null;
  for (const mode of plugins.modes) {
    const name = mode.name;
    if (
      !name ||
      name === "default" ||
      name === "custom-loop-control" ||
      name === "coding"
    ) {
      continue;
    }
    try {
      if (mode.isActive(ctx)) return String(name);
    } catch {
      continue;
    }
  }
  return null;
}

export abstract class ModeGatedHook extends HookBase {
  readonly ownerMode: AgentMode;

  constructor(
    ownerMode: AgentMode,
    args: ConstructorParameters<typeof HookBase>[0],
  ) {
    super(args);
    this.ownerMode = ownerMode;
  }

  override async run(ctx: HookContext): Promise<HookResult> {
    if (!this.ownerMode.isActive(ctx)) return continueResult();
    return this.runGated(ctx);
  }

  protected abstract runGated(ctx: HookContext): Promise<HookResult>;
}
