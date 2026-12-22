// Port of app/workspace/workspace_plugins.py: per-workspace
// registries (slash commands, hooks, tools, prompt contributors),
// mode table with setup/teardown rollback, stop handler table.
import type { StopHandlerRegistration } from "../loop/gates/index.ts";
import { HookRegistry, type HookContext } from "../runtime/hooks.ts";
import { PromptManager } from "../runtime/prompt-manager.ts";
import { SlashCommandRegistry } from "../runtime/slash-command-registry.ts";
import { ToolRegistry } from "../runtime/tool-registry.ts";
import { occupancyConflict } from "../runtime/occupancy.ts";
import type { AgentMode } from "./base.ts";

export interface ModeWorkspace {
  plugins: WorkspacePlugins;
  config?: unknown;
  agent_id?: string;
  agentId?: string;
  workspace_dir?: string;
  workspaceDir?: string;
}

export class WorkspacePlugins {
  readonly slashCommandRegistry = new SlashCommandRegistry();
  readonly hookRegistry = new HookRegistry();
  readonly toolRegistry = new ToolRegistry();
  readonly promptManager = new PromptManager();
  readonly modes: AgentMode[] = [];
  private pendingModes: AgentMode[] = [];
  readonly stopHandlers: StopHandlerRegistration[] = [];

  registerMode(mode: AgentMode, workspace: ModeWorkspace): void {
    const occupant = [...this.modes, ...this.pendingModes].find(
      (m) => m.name === mode.name,
    );
    if (occupant) {
      throw new Error(
        occupancyConflict("AgentMode", mode.name, occupant.ownerPluginId || ""),
      );
    }
    try {
      mode.setup(workspace);
    } catch (err) {
      try {
        mode.teardown(workspace);
      } catch (cleanupErr) {
        // Setup may already have opened a resource. Retain the mode
        // for rollback instead of claiming the failed setup is clean.
        this.pendingModes.push(mode);
        throw cleanupErr;
      }
      throw err;
    }
    this.modes.push(mode);
  }

  unregisterMode(
    name: string,
    workspace: ModeWorkspace,
    expected?: AgentMode | null,
  ): boolean {
    for (const table of [this.modes, this.pendingModes]) {
      const index = table.findIndex((m) => m.name === name);
      if (index === -1) continue;
      const mode = table[index]!;
      if (expected !== undefined && expected !== null && mode !== expected) {
        continue;
      }
      mode.teardown(workspace);
      table.splice(index, 1);
      return true;
    }
    return false;
  }

  registerStopHandler(reg: StopHandlerRegistration): void {
    const occupant = this.stopHandlers.find((r) => r.name === reg.name);
    if (occupant) {
      throw new Error(
        occupancyConflict(
          "stop handler",
          reg.name,
          occupant.ownerPluginId ?? occupant.pluginId ?? "",
        ),
      );
    }
    this.stopHandlers.push(reg);
  }

  unregisterStopHandler(
    name: string,
    expected?: StopHandlerRegistration | null,
  ): boolean {
    const before = this.stopHandlers.length;
    for (let i = this.stopHandlers.length - 1; i >= 0; i--) {
      const reg = this.stopHandlers[i]!;
      if (reg.name !== name) continue;
      if (expected !== undefined && expected !== null && reg !== expected) {
        continue;
      }
      this.stopHandlers.splice(i, 1);
    }
    return this.stopHandlers.length < before;
  }

  activeModeNames(ctx: HookContext): Set<string> {
    const out = new Set<string>();
    for (const mode of this.modes) {
      if (mode.isActive(ctx)) out.add(mode.name);
    }
    return out;
  }
}
