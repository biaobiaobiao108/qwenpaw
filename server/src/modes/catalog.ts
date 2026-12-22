// Port of modes/catalog.py.
import type { ModeWorkspace, WorkspacePlugins } from "./workspace-plugins.ts";

export type LoopModeSource = "builtin" | "custom" | "plugin";

export interface LoopModeInfo {
  id: string;
  name: string;
  slash_command: string;
  description: string;
  source: LoopModeSource;
  name_i18n?: Record<string, string> | null;
  description_i18n?: Record<string, string> | null;
}

export function serializeLoopModeInfo(
  info: LoopModeInfo,
): Record<string, unknown> {
  return {
    id: info.id,
    name: info.name,
    slash_command: info.slash_command,
    description: info.description,
    source: info.source,
    ...(info.name_i18n != null ? { name_i18n: info.name_i18n } : {}),
    ...(info.description_i18n != null
      ? { description_i18n: info.description_i18n }
      : {}),
  };
}

export function asStrDict(value: unknown): Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }
  const result: Record<string, string> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (item === null || item === undefined) continue;
    const text = String(item).trim();
    if (text) result[key] = text;
  }
  return result;
}

// Collect selectable modes from registered workspace instances.
// Returns (catalog, runtimeModes name -> descriptor.id). Plugins are
// duck-typed through ModeWorkspace so modes stay decoupled.
export function buildLoopCatalog(
  workspace: ModeWorkspace,
): [LoopModeInfo[], Record<string, string>] {
  const result: LoopModeInfo[] = [];
  const runtimeModes: Record<string, string> = {};
  const seen = new Set<string>();
  const plugins: WorkspacePlugins = workspace.plugins;
  const registry = plugins.slashCommandRegistry;
  for (const mode of plugins.modes) {
    let descriptor: LoopModeInfo | null;
    try {
      descriptor = mode.describeLoop(workspace);
    } catch (err) {
      console.warn(`Failed to describe loop mode '${mode.name}'`, err);
      continue;
    }
    if (descriptor === null) continue;
    const command = descriptor.slash_command;
    if (command && registry.resolve(`/${command}`) === null) {
      continue;
    }
    const key = command || descriptor.id;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(descriptor);
    runtimeModes[mode.name] = descriptor.id;
  }
  return [result, runtimeModes];
}

export function resolveLoopMode(
  workspace: ModeWorkspace,
  modeId: string,
): LoopModeInfo {
  const [catalog] = buildLoopCatalog(workspace);
  const mode = catalog.find((item) => item.id === modeId);
  if (!mode) {
    const available = catalog.map((item) => item.id).join(", ");
    throw new Error(`Unknown loop mode '${modeId}'. Available: ${available}`);
  }
  return mode;
}
