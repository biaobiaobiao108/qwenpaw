// Port of modes/custom_loop/loader.py.
import type { CustomLoopModeConfig } from "../loop-config.ts";
import type { ModeWorkspace } from "../workspace-plugins.ts";
import {
  CustomLoopController,
  DeclarativeLoopMode,
  LoopModeActivationStore,
} from "./mode.ts";

export function loadCustomLoopModes(
  workspace: ModeWorkspace,
  customModes: CustomLoopModeConfig[],
): void {
  const enabled = customModes.filter((c) => c.enabled);
  if (enabled.length === 0) return;
  const registry = workspace.plugins.slashCommandRegistry;
  const reserved = new Set(registry.names());
  const store = new LoopModeActivationStore();
  let loaded = 0;
  for (const config of enabled) {
    if (reserved.has(config.slash_command)) {
      console.warn(
        `Custom loop mode '${config.id}' skipped: /${config.slash_command} already exists`,
      );
      continue;
    }
    try {
      const mode = new DeclarativeLoopMode(config, store);
      workspace.plugins.registerMode(mode, workspace);
    } catch (err) {
      console.warn(`Custom loop mode '${config.id}' could not be loaded`, err);
      continue;
    }
    reserved.add(config.slash_command);
    loaded += 1;
  }
  if (loaded > 0 && !reserved.has("mode")) {
    workspace.plugins.registerMode(new CustomLoopController(store), workspace);
  }
}
