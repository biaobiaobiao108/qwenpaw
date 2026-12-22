import { existsSync } from "node:fs";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

// Port of the WORKING_DIR resolution and root config.json handling in
// src/qwenpaw/constant.py + config/utils.py. The on-disk format is
// unchanged: ~/.qwenpaw/config.json (or ~/.copaw legacy, or
// QWENPAW_WORKING_DIR). Unknown root fields are dropped on save except
// LEGACY_ROOT_KEYS_PRESERVED_FOR_PLUGIN_MIGRATION, matching Python.

export const LEGACY_ROOT_KEYS = ["powercontext_installation_id"];

export const KNOWN_ROOT_KEYS = [
  "channels",
  "channel_plugin_state",
  "channel_send_timeouts",
  "mcp",
  "tools",
  "last_api",
  "agents",
  "last_dispatch",
  "security",
  "acp",
  "browser",
  "theme",
  "show_tool_details",
  "user_timezone",
  "plugins",
  "local_model_plugin_migrated",
  "skill_paths",
  ...LEGACY_ROOT_KEYS,
];

export function resolveWorkingDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const explicit = env.QWENPAW_WORKING_DIR;
  if (explicit) return resolve(explicit.replace(/^~(?=$|\/)/, homedir()));
  const legacy = join(homedir(), ".copaw");
  if (existsSync(legacy)) return legacy;
  return join(homedir(), ".qwenpaw");
}

export function configPath(
  workingDir: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return join(workingDir, env.QWENPAW_CONFIG_FILE ?? "config.json");
}

export type JsonRecord = Record<string, unknown>;

export interface RootConfig {
  channels: JsonRecord;
  agents: {
    active_agent: string;
    agent_order: string[];
    profiles: Record<
      string,
      { id: string; workspace_dir: string; [k: string]: unknown }
    >;
    language: string;
    [k: string]: unknown;
  };
  show_tool_details: boolean;
  user_timezone: string;
  [k: string]: unknown;
}

export function defaultRootConfig(workingDir: string): RootConfig {
  return {
    channels: {},
    agents: {
      active_agent: "default",
      agent_order: ["default"],
      profiles: {
        default: {
          id: "default",
          workspace_dir: join(workingDir, "workspaces", "default"),
        },
      },
      language: "zh",
    },
    show_tool_details: true,
    user_timezone: Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC",
  };
}

export async function loadRootConfig(path: string): Promise<RootConfig> {
  // Hot path: resolveAgent/rootConfig run on nearly every API request
  // and each used to re-read and re-parse config.json. Cache by
  // (mtimeMs, size); writes go through saveRootConfig/mutateRootConfig
  // in-process (which invalidate), external edits change the key.
  // Callers get a clone. The key check is sync statSync: async stat
  // through the threadpool costs ~as much as the read it avoids.
  const cached = rootConfigCache.get(path);
  if (cached) {
    const key = rootConfigFileKey(path);
    if (key !== null && cached.key === key) {
      return structuredClone(cached.config);
    }
  }
  const workingDir = dirname(path);
  const file = Bun.file(path);
  if (!(await file.exists())) {
    rootConfigCache.delete(path);
    return defaultRootConfig(workingDir);
  }
  const raw = (await file.json()) as JsonRecord;
  const defaults = defaultRootConfig(workingDir);
  const merged: RootConfig = { ...defaults, ...raw };
  const agents = (raw.agents ?? {}) as JsonRecord;
  merged.agents = {
    ...defaults.agents,
    ...agents,
    profiles:
      (agents.profiles as RootConfig["agents"]["profiles"]) ??
      defaults.agents.profiles,
  };
  merged.channels = (raw.channels ?? {}) as JsonRecord;
  const key = rootConfigFileKey(path);
  if (key !== null) {
    rootConfigCache.set(path, { key, config: structuredClone(merged) });
  }
  return merged;
}

const rootConfigCache = new Map<string, { key: string; config: RootConfig }>();

function rootConfigFileKey(path: string): string | null {
  try {
    const st = statSync(path);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return null;
  }
}

export function invalidateRootConfigCache(path?: string): void {
  if (path === undefined) rootConfigCache.clear();
  else rootConfigCache.delete(path);
}

export function sanitizeForSave(config: RootConfig): JsonRecord {
  const out: JsonRecord = {};
  for (const key of KNOWN_ROOT_KEYS) {
    if (key in config && config[key] !== undefined) out[key] = config[key];
  }
  return out;
}

export async function saveRootConfig(
  path: string,
  config: RootConfig,
): Promise<void> {
  const dir = dirname(path);
  await Bun.$`mkdir -p ${dir}`.quiet();
  const tmp = `${path}.tmp-${process.pid}`;
  await Bun.write(tmp, JSON.stringify(sanitizeForSave(config), null, 2));
  const { rename } = await import("node:fs/promises");
  await rename(tmp, path);
  invalidateRootConfigCache(path);
}
