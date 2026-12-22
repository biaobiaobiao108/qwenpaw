// Port of app/routers/tools.py (mounted at /api/tools and agent-scoped
// /api/agents/{agentId}/tools). Python's load_agent_config merges
// saved builtin_tools entries with descriptor defaults
// (config/config.py _merge_default_tools); that merge is ported here
// over the raw agent.json document, which the TS config layer keeps
// opaque. Plugin owners do not exist in the TS registry yet, so
// source_plugin_id is always null for builtins. The browser tool is
// not ported yet; its config branch still applies when a saved
// browser entry exists. Credential persistence for web_search follows
// Python's deferred-mutation + rollback ordering.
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
import { CredentialStore } from "../mcp/stores.ts";
import { resolveSecretDir } from "../envs/store.ts";
import type { SecretStore } from "../security/secret-store.ts";
import { SecretStore as SecretStoreImpl } from "../security/secret-store.ts";
import {
  maskSecretValue,
  restoreMaskedSecretValue,
} from "../security/secret-store.ts";
import {
  jsonResponse as json,
  readJsonBody,
  resolveAgent,
  writeJsonAtomic,
} from "./feature-routes.ts";
import type { ServerDeps } from "./server.ts";

export interface ToolsRouteDeps {
  registry?: ToolRegistry;
  credentialStoreFor?: (
    agentId: string,
    workspaceDir: string,
  ) => CredentialStore | null;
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
  config: Record<string, unknown>;
}

interface ToolConfigFieldDef {
  name: string;
  label: string;
  type: string;
  required?: boolean;
  placeholder?: string;
  help?: string;
  options?: string[];
  default?: unknown;
  min?: number;
  max?: number;
}

const BUILTIN_TOOL_CONFIG_FIELDS: Record<string, ToolConfigFieldDef[]> = {
  web_search: [
    {
      name: "provider",
      label: "Provider",
      type: "select",
      options: ["tavily", "anysearch", "firecrawl"],
      default: "anysearch",
    },
    {
      name: "api_key",
      label: "API Key (optional)",
      type: "password",
    },
  ],
};

export function builtinCredentialRef(
  toolName: string,
  config: Record<string, unknown>,
): string {
  const provider = String(config.provider ?? "").trim();
  if (!provider) return "";
  return `tool/${toolName}/${provider}`;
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

// Port of ToolsConfig._merge_default_tools.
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

function serializeField(field: ToolConfigFieldDef): Record<string, unknown> {
  return {
    name: field.name,
    label: field.label,
    type: field.type,
    required: field.required ?? false,
    placeholder: field.placeholder ?? null,
    help: field.help ?? null,
    options: field.options ?? null,
    default: field.default ?? null,
    min: field.min ?? null,
    max: field.max ?? null,
  };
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
  const fields = BUILTIN_TOOL_CONFIG_FIELDS[entry.name];
  if (fields) {
    info.requires_config = true;
    info.config_fields = fields.map(serializeField);
    if (Object.keys(entry.config).length > 0) {
      const masked: Record<string, unknown> = { ...entry.config };
      for (const field of fields) {
        if (field.type === "password" && masked[field.name]) {
          masked[field.name] = "***";
        }
      }
      info.config_values = masked;
    }
  }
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
  } else if (fields) {
    info.config_fields = fields.map(serializeField);
    if (Object.keys(entry.config).length > 0) {
      info.config_values = { ...entry.config };
    }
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

async function saveToolsState(state: ToolsState): Promise<void> {
  const existingTools =
    typeof state.rawDoc.tools === "object" &&
    state.rawDoc.tools !== null &&
    !Array.isArray(state.rawDoc.tools)
      ? (state.rawDoc.tools as Record<string, unknown>)
      : {};
  state.rawDoc.tools = {
    ...existingTools,
    builtin_tools: serializeEntries(state.entries),
  };
  await writeJsonAtomic(state.agentJsonPath, state.rawDoc);
}

function credentialStoreFor(
  deps: ToolsDeps,
  agentId: string,
  workspaceDir: string,
): CredentialStore | null {
  if (deps.tools?.credentialStoreFor) {
    return deps.tools.credentialStoreFor(agentId, workspaceDir);
  }
  if (!deps.workingDir) return null;
  const secretStore =
    deps.secretStore ?? new SecretStoreImpl(resolveSecretDir(deps.workingDir));
  return new CredentialStore(
    join(workspaceDir, "credentials.yaml"),
    secretStore,
  );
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
  const state = await loadToolsState(
    toolsDeps,
    resolved.agentId,
    resolved.profile,
  );

  if (action === "list") {
    const out: ToolInfoOut[] = [];
    for (const entry of state.entries.values()) {
      out.push(await infoFor(toolsDeps, entry));
    }
    return json(out);
  }

  const toolName = match.toolName as string;

  if (action === "toggle" || action === "async-execution") {
    const entry = state.entries.get(toolName);
    if (!entry) return detail(`Tool '${toolName}' not found`, 404);
    if (action === "toggle") {
      entry.enabled = !entry.enabled;
    } else {
      const body = await readJsonBody(req);
      if (typeof body.async_execution !== "boolean") {
        return json({ detail: "async_execution must be a boolean" }, 422);
      }
      entry.async_execution = body.async_execution;
    }
    await saveToolsState(state);
    await toolsDeps.onAgentReload?.(resolved.agentId);
    return json(await infoFor(toolsDeps, entry));
  }

  if (action === "get-config") {
    const entry = state.entries.get(toolName);
    const result: Record<string, unknown> = entry ? { ...entry.config } : {};
    const fields = BUILTIN_TOOL_CONFIG_FIELDS[toolName];
    if (fields) {
      const pwField = fields.find((f) => f.type === "password");
      if (pwField) {
        const url = new URL(req.url);
        const refProvider =
          (url.searchParams.get("provider") ?? "").trim() ||
          String(result.provider ?? "").trim() ||
          (toolName === "web_search" ? "anysearch" : "");
        if (refProvider) {
          result.provider = refProvider;
          const ref = builtinCredentialRef(toolName, {
            provider: refProvider,
          });
          if (ref) {
            const store = credentialStoreFor(
              toolsDeps,
              resolved.agentId,
              state.workspaceDir,
            );
            const record = store?.getOptional(ref);
            const key = record?.secrets.api_key ?? "";
            if (key) result[pwField.name] = maskSecretValue(key);
          }
        }
      }
    }
    return json(result);
  }

  // post-config
  const body = await readJsonBody(req);
  const requestedConfig: Record<string, unknown> = {
    ...((body.config as Record<string, unknown>) ?? {}),
  };
  let credentialAction: {
    kind: "put" | "delete";
    ref: string;
    key?: string;
  } | null = null;
  const fields = BUILTIN_TOOL_CONFIG_FIELDS[toolName];
  const pwField = fields?.find((f) => f.type === "password");
  if (pwField && pwField.name in requestedConfig) {
    const incoming = requestedConfig[pwField.name];
    delete requestedConfig[pwField.name];
    const ref = builtinCredentialRef(toolName, requestedConfig);
    if (ref) {
      const store = credentialStoreFor(
        toolsDeps,
        resolved.agentId,
        state.workspaceDir,
      );
      const oldRecord = store?.getOptional(ref) ?? null;
      const oldKey = oldRecord?.secrets.api_key ?? "";
      const newKey = restoreMaskedSecretValue(
        typeof incoming === "string" ? incoming : String(incoming ?? ""),
        oldKey,
      );
      if (newKey) {
        credentialAction = { kind: "put", ref, key: newKey };
      } else if (oldRecord) {
        credentialAction = { kind: "delete", ref };
      }
    }
  }

  const entry = state.entries.get(toolName);
  if (!entry) return detail(`Tool '${toolName}' not found`, 404);
  const oldConfig: Record<string, unknown> = { ...entry.config };
  entry.config = { ...requestedConfig };
  try {
    await saveToolsState(state);
  } catch (err) {
    return detail(
      `Failed to update config: ${err instanceof Error ? err.message : String(err)}`,
      500,
    );
  }
  const persistedConfig = { ...entry.config };

  if (credentialAction) {
    try {
      const store = credentialStoreFor(
        toolsDeps,
        resolved.agentId,
        state.workspaceDir,
      );
      if (!store) throw new Error("credential store unavailable");
      if (credentialAction.kind === "put") {
        store.put({
          ref: credentialAction.ref,
          kind: "static",
          public: {},
          secrets: { api_key: credentialAction.key as string },
          meta: {},
        });
      } else {
        store.delete(credentialAction.ref);
      }
    } catch (err) {
      entry.config = { ...oldConfig };
      try {
        await saveToolsState(state);
      } catch {
        // Best-effort rollback; the config write already failed.
      }
      return detail(
        `Failed to save credential: ${err instanceof Error ? err.message : String(err)}`,
        500,
      );
    }
  }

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
}
