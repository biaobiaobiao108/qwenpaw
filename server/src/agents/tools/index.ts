// Builtin tool catalog and toolkit assembly: port of the list_tools /
// build_toolkit filtering in app/workspace/local_workspace.py and
// runtime/builder.py, minus the governor wrapping (PolicyGuardedTool),
// memory tools and skills loading, which land
// with the builder slice. wrapTool is the injection seam for the
// governor wrap; extras and memory tools are appended unwrapped here.
import type { Tool } from "../../agentscope/toolkit.ts";
import { Toolkit } from "../../agentscope/toolkit.ts";
import {
  getBuiltinToolDescriptors,
  ToolRegistry,
  type ToolDescriptor,
} from "../../runtime/tool-registry.ts";
import {
  appendFileToolDef,
  editFileToolDef,
  fileIoTools,
  readFileToolDef,
  writeFileToolDef,
} from "./file-io.ts";
import {
  fileSearchTools,
  globSearchToolDef,
  grepSearchToolDef,
} from "./file-search.ts";
import {
  currentTimeTools,
  getCurrentTimeToolDef,
  setUserTimezoneToolDef,
} from "./get-current-time.ts";
import { getTokenUsageToolDef } from "./get-token-usage.ts";
import { runToolBatchToolDef } from "./run-tool-batch.ts";
import { executeShellCommandToolDef } from "./shell.ts";
import { migrationCompatTools } from "./migration-compatibility.ts";
import { activateF1ExplorationToolDef } from "./mail-f1.ts";
import { sendFileToUserToolDef } from "./send-file.ts";
import { agentManagementTools } from "./agent-management.ts";
import { viewMediaTools } from "./view-media.ts";
import { browserToolDef } from "../../browser/tool.ts";
import {
  webCrawlToolDef,
  webFetchToolDef,
  webMapToolDef,
} from "./web-fetch.ts";

// Side-effect imports above register descriptors via
// defineToolDescriptor (module tag "server/src/agents/tools/...").
export {
  appendFileToolDef,
  editFileToolDef,
  readFileToolDef,
  writeFileToolDef,
};
export { globSearchToolDef, grepSearchToolDef };
export { getCurrentTimeToolDef, setUserTimezoneToolDef };
export { getTokenUsageToolDef };
export { runToolBatchToolDef };
export { executeShellCommandToolDef };

export const BUILTIN_TOOL_DEFS: Tool[] = [
  ...fileIoTools,
  ...fileSearchTools,
  ...currentTimeTools,
  getTokenUsageToolDef,
  runToolBatchToolDef,
  executeShellCommandToolDef,
  ...migrationCompatTools,
  activateF1ExplorationToolDef,
  sendFileToUserToolDef,
  ...agentManagementTools,
  ...viewMediaTools,
  browserToolDef,
  webFetchToolDef,
  webMapToolDef,
  webCrawlToolDef,
];

export const BUILTIN_TOOL_DEF_MAP: Map<string, Tool> = new Map(
  BUILTIN_TOOL_DEFS.map((t) => [t.name, t]),
);

if (BUILTIN_TOOL_DEF_MAP.size !== BUILTIN_TOOL_DEFS.length)
  throw new Error("Duplicate built-in tool name");

export function buildBuiltinToolRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.registerMany(getBuiltinToolDescriptors());
  return registry;
}

export interface BuiltinToolConfigEntry {
  enabled?: boolean;
  [k: string]: unknown;
}

export interface ConfigGates {
  allowed: Set<string> | null;
  denied: Set<string>;
}

export function resolveConfigGates(
  registry: ToolRegistry,
  cfg:
    | Record<string, BuiltinToolConfigEntry | null | undefined>
    | null
    | undefined,
): ConfigGates {
  const denied = new Set<string>();
  const explicitEnabled = new Set<string>();
  for (const [name, entry] of Object.entries(cfg ?? {})) {
    const enabled = entry?.enabled ?? true;
    if (enabled === false) denied.add(name);
    else explicitEnabled.add(name);
  }
  const defaults = registry.defaultEnabledNames();
  const pluginOptIns = [...explicitEnabled].filter((n) => !defaults.has(n));
  if (pluginOptIns.length > 0) {
    return {
      allowed: new Set([...defaults, ...explicitEnabled]),
      denied,
    };
  }
  return { allowed: null, denied };
}

function isSelfAuthorizing(
  registry: ToolRegistry,
  defsByName: Map<string, Tool>,
  name: string,
): boolean {
  const desc = registry.get(name);
  if (!desc) return false;
  const def = defsByName.get(name);
  if (!def || desc.func !== def.execute) return false;
  return desc.metadata.self_authorizing_request_opt_in === true;
}

export interface ListWorkspaceToolsOptions {
  registry: ToolRegistry;
  defsByName?: Map<string, Tool>;
  // Present (even empty) when an agent config was supplied.
  builtinToolsConfig?: Record<
    string,
    BuiltinToolConfigEntry | null | undefined
  > | null;
  hasAgentConfig?: boolean;
  activeModes?: Iterable<string>;
  activeSkills?: Iterable<string>;
  enabledFeatures?: Iterable<string>;
  subagentAllowedTools?: unknown;
  wrapTool?: (tool: Tool) => Tool;
}

export function listWorkspaceTools(opts: ListWorkspaceToolsOptions): Tool[] {
  const defsByName = opts.defsByName ?? BUILTIN_TOOL_DEF_MAP;
  let allowed: Set<string> | null;
  let denied: Set<string>;
  if (opts.hasAgentConfig) {
    ({ allowed, denied } = resolveConfigGates(
      opts.registry,
      opts.builtinToolsConfig,
    ));
  } else {
    allowed = null;
    denied = new Set();
  }

  if (Array.isArray(opts.subagentAllowedTools)) {
    const whitelist = opts.subagentAllowedTools;
    if (whitelist.length === 0) return [];
    const saSet = new Set(whitelist.map(String));
    allowed = allowed
      ? new Set([...allowed].filter((n) => saSet.has(n)))
      : saSet;
    for (const name of saSet) {
      if (isSelfAuthorizing(opts.registry, defsByName, name)) {
        denied.delete(name);
      }
    }
  }

  const descs: ToolDescriptor[] = opts.registry.filter({
    active_modes: opts.activeModes ?? null,
    active_skills: opts.activeSkills ?? null,
    enabled_features: opts.enabledFeatures ?? null,
    allowed: allowed ?? null,
    denied,
  });

  const tools: Tool[] = [];
  for (const desc of descs) {
    const def = defsByName.get(desc.name);
    if (!def) continue;
    const withContract: Tool = { ...def, execution: desc.execution };
    tools.push(opts.wrapTool ? opts.wrapTool(withContract) : withContract);
  }
  return tools;
}

export function applySubagentToolWhitelist<T extends { name: string }>(
  tools: T[],
  whitelist: unknown,
): T[] {
  if (!Array.isArray(whitelist)) return [...tools];
  if (whitelist.length === 0) return [];
  const allow = new Set(whitelist.map(String));
  return tools.filter((t) => allow.has(t.name));
}

export interface BuildToolkitOptions extends ListWorkspaceToolsOptions {
  extraTools?: Tool[];
  memoryTools?: Tool[];
}

export function buildToolkit(opts: BuildToolkitOptions): Toolkit {
  let tools = listWorkspaceTools(opts);
  if (opts.extraTools?.length) {
    tools = [
      ...tools,
      ...applySubagentToolWhitelist(opts.extraTools, opts.subagentAllowedTools),
    ];
  }
  if (opts.memoryTools?.length) {
    tools = [...tools, ...opts.memoryTools];
  }
  tools = applySubagentToolWhitelist(tools, opts.subagentAllowedTools);
  tools.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const toolkit = new Toolkit();
  for (const tool of tools) {
    if (toolkit.get(tool.name)) throw new Error("Duplicate tool: " + tool.name);
    toolkit.register(tool);
  }
  return toolkit;
}
