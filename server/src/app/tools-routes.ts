import { withJsonFile, type JsonWriter } from "./json-file.ts";
// Mounted at /api/tools and /api/agents/{agentId}/tools. Saved
// builtin_tools entries merge with descriptor defaults over the
// raw agent.json document, which the config layer keeps opaque.
// source_plugin_id is always null for builtins. The browser tool
// config branch still applies when a saved
// browser entry exists.
import { nativeSearch, searchMode } from "../providers/native-search.ts";
import { effectivePreset, selectPrimaryModel } from "../runtime/builder.ts";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  BUILTIN_TOOL_DEF_MAP,
  buildBuiltinToolRegistry,
} from "../agents/tools/index.ts";
import {
  configPath,
  loadRootConfig,
  saveRootConfig,
} from "../config/root-config.ts";
import { ToolRegistry } from "../runtime/tool-registry.ts";
import type { SecretStore } from "../security/secret-store.ts";
import {
  jsonResponse as json,
  readJsonBody,
  resolveAgent,
} from "./feature-routes.ts";
import type { ServerDeps } from "./server.ts";

export interface ToolsRouteDeps {
  registry?: ToolRegistry;
  onBrowserExperimental?: () => void | Promise<void>;
  browserTrackEffective?: () => string;
}

interface ToolsDeps {
  workingDir?: string;
  secretStore?: SecretStore;
  onAgentReload?: (agentId: string) => void;
  tools?: ToolsRouteDeps | null;
}

function detail(message: string, status: number): Response {
  return json({ detail: message }, status);
}

export interface BuiltinToolEntry {
  name: string;
  enabled: boolean;
  description: string;
  display_to_user: boolean;
  async_execution: boolean;
  icon: string | null;
  side_effect?: string;
  concurrency_safe?: boolean;
  safe_retry?: boolean;
  config: Record<string, unknown>;
}

function registryOf(deps: ToolsDeps): ToolRegistry {
  return deps.tools?.registry ?? buildBuiltinToolRegistry();
}

export function defaultBuiltinTools(
  registry: ToolRegistry,
): Map<string, BuiltinToolEntry> {
  const out = new Map<string, BuiltinToolEntry>();
  for (const desc of registry.names().map((n) => registry.get(n)!)) {
    const def = BUILTIN_TOOL_DEF_MAP.get(desc.name);
    out.set(desc.name, {
      name: desc.name,
      enabled: desc.enabled_by_default,
      description: desc.ui.description || desc.description || "",
      display_to_user: desc.ui.display_to_user,
      async_execution: desc.async_execution,
      icon: desc.ui.icon ? desc.ui.icon : null,
      side_effect: desc.execution.sideEffect,
      concurrency_safe: desc.execution.concurrencySafe,
      safe_retry: desc.execution.safeRetry,
      config: {},
    });
    void def;
  }
  return out;
}

function normalizeEntry(
  name: string,
  raw: Record<string, unknown>,
): BuiltinToolEntry {
  return {
    name: typeof raw.name === "string" && raw.name ? raw.name : name,
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : true,
    description: typeof raw.description === "string" ? raw.description : "",
    display_to_user:
      typeof raw.display_to_user === "boolean" ? raw.display_to_user : true,
    async_execution:
      typeof raw.async_execution === "boolean" ? raw.async_execution : false,
    icon: typeof raw.icon === "string" ? raw.icon : null,
    config:
      typeof raw.config === "object" &&
      raw.config !== null &&
      !Array.isArray(raw.config)
        ? { ...(raw.config as Record<string, unknown>) }
        : {},
  };
}

export function mergeBuiltinTools(
  saved: Record<string, unknown> | null | undefined,
  defaults: Map<string, BuiltinToolEntry>,
): Map<string, BuiltinToolEntry> {
  const entries = new Map<string, BuiltinToolEntry>();
  for (const [name, raw] of Object.entries(saved ?? {})) {
    if (name === "lsp" || name === "ast_search") continue;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      continue;
    }
    entries.set(name, normalizeEntry(name, raw as Record<string, unknown>));
  }
  const legacy = entries.get("browser_use");
  if (legacy) {
    entries.delete("browser_use");
    const unified = entries.get("browser");
    if (unified) {
      unified.enabled = legacy.enabled;
    } else if (defaults.has("browser")) {
      const copy = { ...(defaults.get("browser") as BuiltinToolEntry) };
      copy.enabled = legacy.enabled;
      entries.set("browser", copy);
    } else {
      entries.set("browser", { ...legacy, name: "browser" });
    }
  }
  for (const [name, def] of defaults) {
    const existing = entries.get(name);
    if (!existing) {
      entries.set(name, { ...def, config: { ...def.config } });
    } else if (existing.icon === null) {
      existing.icon = def.icon;
    }
  }
  for (const entry of entries.values()) {
    if (!defaults.has(entry.name) && entry.icon === null) entry.icon = "";
  }
  return entries;
}

function serializeEntries(
  entries: Map<string, BuiltinToolEntry>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, e] of entries) {
    out[name] = {
      name: e.name,
      enabled: e.enabled,
      description: e.description,
      display_to_user: e.display_to_user,
      async_execution: e.async_execution,
      icon: e.icon,
      config: e.config,
    };
  }
  return out;
}

interface ToolInfoOut {
  [k: string]: unknown;
}

function buildToolInfo(
  entry: BuiltinToolEntry,
  opts: {
    ownerPluginId?: string;
    browserExperimental?: boolean;
    browserTrackEffective?: (() => string) | undefined;
  } = {},
): ToolInfoOut {
  const pluginId =
    opts.ownerPluginId && opts.ownerPluginId !== "builtin"
      ? opts.ownerPluginId
      : null;
  const info: ToolInfoOut = {
    name: entry.name,
    enabled: entry.enabled,
    source_plugin_id: pluginId,
    source_plugin_name: pluginId,
    category: null,
    description: entry.description,
    async_execution: entry.async_execution,
    icon: entry.icon || "",
    requires_config: false,
    config_fields: null,
    config_values: null,
  };
  if (entry.name === "browser") {
    const values: Record<string, unknown> = {
      experimental: opts.browserExperimental ?? false,
    };
    try {
      const effective = opts.browserTrackEffective?.();
      if (effective !== undefined) values.experimental_effective = effective;
    } catch {
      // Python swallows track-resolution failures here.
    }
    info.config_values = values;
  }
  return info;
}

interface ToolsState {
  agentId: string;
  workspaceDir: string;
  rawDoc: Record<string, unknown>;
  agentJsonPath: string;
  entries: Map<string, BuiltinToolEntry>;
}

async function loadToolsState(
  deps: ToolsDeps,
  agentId: string,
  profile: { workspace_dir: string; [k: string]: unknown },
): Promise<ToolsState> {
  const workspaceDir = resolve(profile.workspace_dir);
  const agentJsonPath = join(workspaceDir, "agent.json");
  let rawDoc: Record<string, unknown>;
  if (existsSync(agentJsonPath)) {
    rawDoc = JSON.parse(readFileSync(agentJsonPath, "utf8")) as Record<
      string,
      unknown
    >;
  } else {
    rawDoc = { ...profile };
  }
  const registry = registryOf(deps);
  const defaults = defaultBuiltinTools(registry);
  const toolsRaw = rawDoc.tools as Record<string, unknown> | undefined;
  let saved = toolsRaw?.builtin_tools as Record<string, unknown> | undefined;
  if (!saved || Object.keys(saved).length === 0) {
    if (deps.workingDir) {
      const root = await loadRootConfig(configPath(deps.workingDir));
      const rootTools = root.tools as Record<string, unknown> | undefined;
      saved = rootTools?.builtin_tools as Record<string, unknown> | undefined;
    }
  }
  const entries = mergeBuiltinTools(saved ?? {}, defaults);
  return { agentId, workspaceDir, rawDoc, agentJsonPath, entries };
}

async function saveToolsState(
  state: ToolsState,
  write: JsonWriter,
): Promise<void> {
  const existingTools =
    typeof state.rawDoc.tools === "object" &&
    state.rawDoc.tools !== null &&
    !Array.isArray(state.rawDoc.tools)
      ? (state.rawDoc.tools as Record<string, unknown>)
      : {};
  const entries = serializeEntries(state.entries);
  const saved = existingTools.builtin_tools as
    Record<string, object> | undefined;
  for (const name of Object.keys(entries))
    entries[name] = { ...saved?.[name], ...(entries[name] as object) };
  state.rawDoc.tools = {
    ...existingTools,
    builtin_tools: entries,
  };
  await write(state.rawDoc);
}

async function browserExperimentalOf(deps: ToolsDeps): Promise<boolean> {
  if (!deps.workingDir) return false;
  const root = await loadRootConfig(configPath(deps.workingDir));
  const browser = root.browser as Record<string, unknown> | undefined;
  return browser?.experimental === true;
}

async function infoFor(
  deps: ToolsDeps,
  entry: BuiltinToolEntry,
): Promise<ToolInfoOut> {
  const registry = registryOf(deps);
  const owner = registry.get(entry.name)?.owner_plugin_id ?? "";
  return buildToolInfo(entry, {
    ownerPluginId: owner,
    browserExperimental:
      entry.name === "browser" ? await browserExperimentalOf(deps) : false,
    browserTrackEffective: deps.tools?.browserTrackEffective,
  });
}

interface ToolsMatch {
  agentIdFromPath?: string | undefined;
  toolName?: string;
  action: "list" | "toggle" | "async-execution" | "get-config" | "post-config";
}

function matchToolsPath(pathname: string): ToolsMatch | null {
  const segments = pathname.split("/").filter((s) => s.length > 0);
  let rest: string[] | null = null;
  let agentIdFromPath: string | undefined;
  if (segments[0] === "api" && segments[1] === "tools") {
    rest = segments.slice(2);
  } else if (
    segments[0] === "api" &&
    segments[1] === "agents" &&
    segments[2] &&
    segments[3] === "tools"
  ) {
    try {
      agentIdFromPath = decodeURIComponent(segments[2]);
    } catch {
      agentIdFromPath = segments[2];
    }
    rest = segments.slice(4);
  }
  if (rest === null) return null;
  const decode = (s: string): string => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  if (rest.length === 0) return { action: "list", agentIdFromPath };
  if (rest.length === 2) {
    const toolName = decode(rest[0] as string);
    const tail = rest[1];
    if (tail === "toggle")
      return { action: "toggle", toolName, agentIdFromPath };
    if (tail === "async-execution") {
      return { action: "async-execution", toolName, agentIdFromPath };
    }
    if (tail === "config")
      return { action: "get-config", toolName, agentIdFromPath };
  }
  return null;
}

export async function handleToolsRoute(
  req: Request,
  deps: ServerDeps,
  pathname: string,
): Promise<Response | null> {
  const match = matchToolsPath(pathname);
  if (!match) return null;
  const method = req.method;
  const validMethod =
    (match.action === "list" && method === "GET") ||
    (match.action === "toggle" && method === "PATCH") ||
    (match.action === "async-execution" && method === "PATCH") ||
    (match.action === "get-config" && method === "GET") ||
    (match.action === "post-config" && method === "POST");
  if (!validMethod && match.action !== "post-config") {
    // POST config shares the "config" path with GET; dispatch below.
    if (!(match.action === "get-config" && method === "POST")) return null;
  }
  const action =
    match.action === "get-config" && method === "POST"
      ? "post-config"
      : match.action;
  if (action === "post-config" && method !== "POST") return null;
  if (!deps.workingDir) return null;
  const workingDir = deps.workingDir;

  const resolved = await resolveAgent(req, workingDir, match.agentIdFromPath);
  if (resolved instanceof Response) return resolved;
  const toolsDeps: ToolsDeps = {
    workingDir,
    ...(deps.secretStore ? { secretStore: deps.secretStore } : {}),
    ...(deps.onAgentReload ? { onAgentReload: deps.onAgentReload } : {}),
    ...(deps.tools ? { tools: deps.tools } : {}),
  };
  const file = join(resolved.profile.workspace_dir, "agent.json");
  // Read the body before taking the file lock.
  const payload =
    method === "POST" || action === "async-execution"
      ? await readJsonBody(req)
      : {};
  return withJsonFile(file, async (write) => {
    const state = await loadToolsState(
      toolsDeps,
      resolved.agentId,
      resolved.profile,
    );

    const version = () =>
      '"' + Bun.hash(JSON.stringify(state.rawDoc)).toString(16) + '"';
    const expected = req.headers.get("if-match");
    if (
      method !== "GET" &&
      expected &&
      expected !== "*" &&
      expected !== version()
    )
      return detail("Configuration changed. Reload before saving.", 412);
    if (action === "list") {
      const out: ToolInfoOut[] = [];
      for (const entry of state.entries.values()) {
        if (entry.name === "web_search") continue;
        out.push(await infoFor(toolsDeps, entry));
      }
      const response = json(out);
      response.headers.set("ETag", version());
      return response;
    }

    const toolName = match.toolName as string;
    if (
      toolName === "capabilities" &&
      (action === "get-config" || action === "post-config")
    ) {
      const raw = state.rawDoc.tools;
      const settings =
        raw && typeof raw === "object" && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : {};
      if (action === "post-config") {
        const { config } = payload;
        if (!config || typeof config !== "object" || Array.isArray(config))
          return detail("Invalid settings", 422);
        const changes = config as Record<string, unknown>;
        if (
          !Object.keys(changes).length ||
          Object.keys(changes).some(
            (k) =>
              !["native_search", "dynamic_loading", "enabled_tools"].includes(
                k,
              ),
          )
        )
          return detail("Unknown capability", 422);
        if ("native_search" in changes) {
          if (searchMode(changes.native_search) !== changes.native_search)
            return detail("Invalid search mode", 422);
          settings.native_search = changes.native_search;
        }
        if ("dynamic_loading" in changes) {
          if (
            changes.dynamic_loading !== null &&
            typeof changes.dynamic_loading !== "boolean"
          )
            return detail("Invalid loading setting", 422);
          if (changes.dynamic_loading === null) {
            delete settings.dynamic_loading;
          } else {
            settings.dynamic_loading = changes.dynamic_loading;
          }
        }
        if ("enabled_tools" in changes) {
          const flags = changes.enabled_tools;
          if (!flags || typeof flags !== "object" || Array.isArray(flags))
            return detail("Invalid tools", 422);
          const saved = {
            ...((settings.builtin_tools as Record<string, unknown>) ?? {}),
          };
          if (!Object.keys(saved).length)
            Object.assign(saved, serializeEntries(state.entries));
          const registry = registryOf(toolsDeps);
          for (const [name, enabled] of Object.entries(flags)) {
            if (
              !state.entries.has(name) ||
              !registry.get(name) ||
              typeof enabled !== "boolean"
            )
              return detail("Unknown tool or invalid state", 422);
            saved[name] = {
              ...((saved[name] as object) ?? state.entries.get(name)),
              enabled,
            };
          }
          settings.builtin_tools = saved;
        }
        state.rawDoc.tools = settings;
        await write(state.rawDoc);
        await toolsDeps.onAgentReload?.(resolved.agentId);
        return json({ status: "ok", message: "Saved" });
      }
      const slot = selectPrimaryModel(state.rawDoc.active_model, {
        defaultModel: deps.providerStore?.loadActiveModel() ?? null,
      });
      const provider = slot?.provider_id
        ? deps.providerStore?.getById(slot.provider_id)
        : null;
      const preset = provider ? effectivePreset(provider) : null;
      return json({
        native_search: searchMode(settings.native_search),
        dynamic_loading:
          settings.dynamic_loading === undefined
            ? null
            : settings.dynamic_loading === true,
        model: slot?.model ?? "",
        auto: preset && slot ? nativeSearch(preset, slot.model, "auto") : null,
        native:
          preset && slot ? nativeSearch(preset, slot.model, "native") : null,
      });
    }

    if (action === "toggle" || action === "async-execution") {
      const entry = state.entries.get(toolName);
      if (!entry) return detail(`Tool '${toolName}' not found`, 404);
      if (action === "toggle") {
        entry.enabled = !entry.enabled;
      } else {
        const body = payload;
        if (typeof body.async_execution !== "boolean") {
          return json({ detail: "async_execution must be a boolean" }, 422);
        }
        entry.async_execution = body.async_execution;
      }
      await saveToolsState(state, write);
      await toolsDeps.onAgentReload?.(resolved.agentId);
      return json(await infoFor(toolsDeps, entry));
    }

    if (action === "get-config") {
      const entry = state.entries.get(toolName);
      return json(entry ? { ...entry.config } : {});
    }

    // post-config
    const body = payload;
    const requestedConfig: Record<string, unknown> = {
      ...((body.config as Record<string, unknown>) ?? {}),
    };
    const entry = state.entries.get(toolName);
    if (!entry) return detail(`Tool '${toolName}' not found`, 404);
    entry.config = { ...requestedConfig };
    try {
      await saveToolsState(state, write);
    } catch (err) {
      return detail(
        `Failed to update config: ${err instanceof Error ? err.message : String(err)}`,
        500,
      );
    }
    const persistedConfig = { ...entry.config };

    if (toolName === "browser") {
      const experimental = persistedConfig.experimental;
      if (typeof experimental === "boolean") {
        const root = await loadRootConfig(configPath(workingDir));
        const existing = (root.browser as Record<string, unknown>) ?? {};
        root.browser = { ...existing, experimental };
        await saveRootConfig(configPath(workingDir), root);
        if (experimental === true) {
          await toolsDeps.tools?.onBrowserExperimental?.();
        }
      }
    }

    await toolsDeps.onAgentReload?.(resolved.agentId);
    return json({ status: "success", message: "Configuration updated" });
  });
}
