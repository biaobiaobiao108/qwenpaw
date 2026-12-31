import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  PROVIDER_SECRET_FIELDS,
  type SecretStore,
} from "../security/secret-store.ts";
import { BUILTIN_PROVIDERS, type ProviderPreset } from "./provider-catalog.ts";
import { allModelsForCatalogKey, catalogModelsFor } from "./catalog.ts";
import type { ModelInfo } from "./model-info.ts";
import { randomBytes } from "node:crypto";
// Per-provider JSON snapshots under SECRET_DIR/providers/
// {builtin,custom}/, Fernet-encrypted api_key, builtin restore
// merge, custom CRUD, active model
// files. Discovery, connection checks and per-model state restore
// (provider_model_state) are not ported yet.
export const PROVIDER_SNAPSHOT_SCHEMA_VERSION = 2;
export type StoredProvider = Record<string, unknown> & { id: string };
export type ModelSlot = { provider_id: string; model: string };
const CUSTOM_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const WINDOWS_RESERVED = new Set([
  "AUX",
  "CON",
  "NUL",
  "PRN",
  ...Array.from({ length: 9 }, (_, i) => "COM" + String(i + 1)),
  ...Array.from({ length: 9 }, (_, i) => "LPT" + String(i + 1)),
]);
export function providerIdentityKey(id: string): string {
  return id.toLowerCase();
}
export function normalizeProviderId(id: string): string {
  const key = providerIdentityKey(id);
  return key === "copaw-local" ? "qwenpaw-local" : key;
}
export function validateCustomProviderId(id: unknown): string {
  if (typeof id !== "string" || !id)
    throw new Error("Provider ID must be a non-empty string.");
  if (!CUSTOM_ID_RE.test(id))
    throw new Error(
      "Provider ID must start with an ASCII letter or digit and only contain ASCII letters, digits, dots, underscores, or hyphens.",
    );
  if (id === "." || id === ".." || id.endsWith(".") || id.endsWith(" "))
    throw new Error("Provider ID cannot end with a dot or space.");
  const device = id.split(".", 1)[0]!.toUpperCase();
  if (WINDOWS_RESERVED.has(device))
    throw new Error("Provider ID '" + id + "' is reserved on Windows.");
  return id;
}
export function maskedApiKey(rec: StoredProvider): string {
  const apiKey = typeof rec.api_key === "string" ? rec.api_key : "";
  if (!apiKey) return "";
  const prefixes = Array.isArray(rec.api_key_prefixes)
    ? (rec.api_key_prefixes as string[])
    : [];
  const prefix =
    prefixes.find((p) => apiKey.startsWith(p)) ??
    (typeof rec.api_key_prefix === "string" ? rec.api_key_prefix : "");
  return prefix + "*".repeat(6);
}
function strList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === "string")
    : [];
}
function modelList(value: unknown): ModelInfo[] {
  return Array.isArray(value)
    ? (value.filter((v) => typeof v === "object" && v !== null) as ModelInfo[])
    : [];
}

// Thinking merge (Provider.resolve_model_info):
// catalog declarations enrich a copy on read and never become
// persisted overrides. A stored declaration (or an explicit user
// override, recorded in config_overrides) always wins.
export function withCatalogThinkingControl(
  rec: StoredProvider,
  model: ModelInfo,
): ModelInfo {
  const overrides = Array.isArray(model.config_overrides)
    ? (model.config_overrides as unknown[]).filter(
        (x): x is string => typeof x === "string",
      )
    : [];
  if (overrides.includes("thinking_control")) return model;
  if (model.thinking_control != null) return model;
  const templateId =
    typeof model.template_id === "string" ? model.template_id : null;
  for (const match of catalogModelsFor(
    String(rec.id ?? ""),
    typeof rec.base_url === "string" ? rec.base_url : "",
    model.id,
    templateId,
  )) {
    if (match.thinking_control != null) {
      return {
        ...structuredClone(model),
        thinking_control: structuredClone(match.thinking_control),
      };
    }
  }
  return model;
}

const DEFAULT_CONTEXT_WINDOW = 1000000;
function validateThinkingControl(raw: unknown): void {
  if (raw === null || raw === undefined) return;
  const control = raw as Record<string, unknown>;
  if (typeof control !== "object" || control === null || Array.isArray(control))
    throw new Error("thinking_control must be an object");
  const kind = typeof control.kind === "string" ? control.kind : "unknown";
  if (kind === "effort") {
    const efforts = control.efforts;
    if (!Array.isArray(efforts) || efforts.length === 0)
      throw new Error("Effort control requires supported efforts");
  }
  if (kind === "budget") {
    const min = control.budget_min;
    const max = control.budget_max;
    if (
      typeof min !== "number" ||
      typeof max !== "number" ||
      !(min <= max && max > min)
    ) {
      throw new Error("Budget control requires an ordered range");
    }
    const def = control.budget_default;
    if (def !== null && def !== undefined) {
      if (typeof def !== "number" || def < min || def > max)
        throw new Error("Default budget is outside the model range");
    }
  }
}
function applyModelConfig(m: ModelInfo, config: Record<string, unknown>): void {
  const rec = m as unknown as Record<string, unknown>;
  const changed: string[] = [];
  if ("model_type" in config) {
    const value = config.model_type;
    if (value !== "chat" && value !== "decision")
      throw new Error("model_type must be chat or decision");
    m.model_type = value;
    changed.push("model_type");
  }
  for (const field of [
    "supports_image",
    "supports_video",
    "supports_audio",
    "supports_tool_calling",
  ] as const) {
    if (!(field in config)) continue;
    const value = config[field];
    if (value !== null && value !== undefined && typeof value !== "boolean")
      throw new Error(field + " must be boolean or null");
    rec[field] = value ?? null;
    if (value === null || value === undefined) {
      const overrides = Array.isArray(m.config_overrides)
        ? (m.config_overrides as string[]).filter((k) => k !== field)
        : [];
      m.config_overrides = overrides;
    } else {
      changed.push(field);
    }
  }
  if ("thinking_control" in config) {
    const raw = config.thinking_control;
    validateThinkingControl(raw);
    m.thinking_control = raw === undefined ? null : raw;
    if (raw === null || raw === undefined) {
      const overrides = Array.isArray(m.config_overrides)
        ? (m.config_overrides as string[]).filter(
            (k) => k !== "thinking_control",
          )
        : [];
      m.config_overrides = overrides;
    } else {
      changed.push("thinking_control");
    }
  }
  if ("template_id" in config) {
    m.template_id =
      typeof config.template_id === "string" ? config.template_id : null;
    changed.push("template_id");
  }
  if (config.confirm_paid) {
    m.requires_paid_confirmation = false;
    m.auto_enabled = false;
    changed.push("requires_paid_confirmation", "auto_enabled");
  }
  if (
    "generate_kwargs" in config &&
    config.generate_kwargs !== null &&
    typeof config.generate_kwargs === "object" &&
    !Array.isArray(config.generate_kwargs)
  ) {
    const next = structuredClone(config.generate_kwargs) as Record<
      string,
      unknown
    >;
    if (JSON.stringify(m.generate_kwargs ?? {}) !== JSON.stringify(next)) {
      m.generate_kwargs = next;
      changed.push("generate_kwargs");
    }
  }
  if ("max_input_length" in config && config.max_input_length === null) {
    m.max_input_length = DEFAULT_CONTEXT_WINDOW;
    m.max_input_length_configured = false;
    const overrides = Array.isArray(m.config_overrides)
      ? (m.config_overrides as string[]).filter(
          (k) =>
            k !== "max_input_length" && k !== "max_input_length_configured",
        )
      : [];
    m.config_overrides = overrides;
  }
  if (
    "max_input_length" in config &&
    config.max_input_length !== null &&
    config.max_input_length !== undefined
  ) {
    const value = Number(config.max_input_length);
    if (!Number.isFinite(value) || value < 1000)
      throw new Error("max_input_length must be at least 1000");
    if (
      m.max_input_length !== value ||
      m.max_input_length_configured !== true
    ) {
      m.max_input_length = value;
      m.max_input_length_configured = true;
      changed.push("max_input_length", "max_input_length_configured");
    }
  }
  if (
    "relay_reasoning" in config &&
    config.relay_reasoning !== null &&
    config.relay_reasoning !== undefined
  ) {
    const value = Boolean(config.relay_reasoning);
    if (m.relay_reasoning !== value) {
      m.relay_reasoning = value;
      changed.push("relay_reasoning");
    }
  }
  if ("thinking_enabled" in config) {
    const value =
      config.thinking_enabled === null || config.thinking_enabled === undefined
        ? null
        : Boolean(config.thinking_enabled);
    if (m.thinking_enabled !== value) {
      m.thinking_enabled = value;
      changed.push("thinking_enabled");
    }
  }
  if ("thinking_budget" in config) {
    const value =
      config.thinking_budget === null || config.thinking_budget === undefined
        ? null
        : Number(config.thinking_budget);
    if (value !== null && (!Number.isFinite(value) || value < 1))
      throw new Error("thinking_budget must be at least 1");
    if (m.thinking_budget !== value) {
      m.thinking_budget = value;
      changed.push("thinking_budget");
    }
  }
  if ("reasoning_effort" in config) {
    const value =
      config.reasoning_effort === null || config.reasoning_effort === undefined
        ? null
        : String(config.reasoning_effort);
    if (m.reasoning_effort !== value) {
      m.reasoning_effort = value;
      changed.push("reasoning_effort");
    }
  }
  const existing = Array.isArray(m.config_overrides)
    ? (m.config_overrides as string[])
    : [];
  m.config_overrides = [...new Set([...existing, ...changed])];
}
const DISCOVERY_CLEARABLE = new Set(["max_input_length_auto_detected"]);
const DISCOVERY_MODEL_FIELDS = [
  "model_type",
  "thinking_control",
  "released_at",
  "max_input_length_auto_detected",
  "max_output_length",
  "max_output_length_source",
  "max_output_length_updated_at",
  "supports_multimodal",
  "supports_image",
  "supports_video",
  "probe_source",
  "is_free",
  "pricing",
  "billing",
  "billing_source",
  "billing_checked_at",
  "supports_audio",
  "supports_tool_calling",
  "input_token_limit",
  "input_token_limit_source",
  "auto_enabled",
  "requires_paid_confirmation",
  "remote_missing",
];
function remoteFieldSet(remote: ModelInfo): Set<string> {
  const explicit = new Set<string>();
  if (remote.released_at !== undefined && remote.released_at !== null)
    explicit.add("released_at");
  if (
    remote.max_input_length_auto_detected !== undefined &&
    remote.max_input_length_auto_detected !== null
  )
    explicit.add("max_input_length_auto_detected");
  if (
    remote.max_output_length !== undefined &&
    remote.max_output_length !== null
  )
    explicit.add("max_output_length");
  if (
    remote.max_output_length_source !== undefined &&
    remote.max_output_length_source !== null
  )
    explicit.add("max_output_length_source");
  if (remote.pricing !== undefined) explicit.add("pricing");
  if (remote.billing !== undefined && remote.billing !== null)
    explicit.add("billing");
  if (remote.thinking_control !== undefined && remote.thinking_control !== null)
    explicit.add("thinking_control");
  if (remote.is_free !== undefined) explicit.add("is_free");
  if (remote.billing_source !== undefined && remote.billing_source !== null)
    explicit.add("billing_source");
  for (const field of [
    "supports_image",
    "supports_video",
    "supports_audio",
    "supports_multimodal",
    "supports_tool_calling",
  ] as const) {
    if (remote[field] !== undefined && remote[field] !== null)
      explicit.add(field);
  }
  return explicit;
}
function mergeDiscoveredModel(
  provider: StoredProvider,
  remote: ModelInfo,
  discoveredAt: string,
): ModelInfo {
  const base =
    modelList(provider.discovered_models).find((m) => m.id === remote.id) ??
    modelList(provider.models).find((m) => m.id === remote.id) ??
    null;
  const payload: Record<string, unknown> = base ? structuredClone(base) : {};
  const overrides = new Set(
    Array.isArray(base?.config_overrides)
      ? (base!.config_overrides as unknown[]).filter(
          (v): v is string => typeof v === "string",
        )
      : [],
  );
  const userOutput =
    base !== null &&
    (base as Record<string, unknown>).max_output_length_source === "user";
  const fields = remoteFieldSet(remote);
  for (const field of fields) {
    const value = (remote as Record<string, unknown>)[field];
    if (value === null || value === undefined) {
      if (DISCOVERY_CLEARABLE.has(field) && base && !overrides.has(field))
        payload[field] = null;
      continue;
    }
    if (base) {
      if (overrides.has(field)) continue;
      if (field.startsWith("max_output_length") && userOutput) continue;
      if (
        base.max_input_length_configured === true &&
        (field === "max_input_length" ||
          field === "max_input_length_configured")
      ) {
        continue;
      }
    }
    payload[field] = structuredClone(value);
  }
  payload.id = remote.id;
  payload.name = remote.name || remote.id;
  payload.source = "discovered";
  payload.discovered_at = discoveredAt;
  payload.billing_source = remote.billing_source ?? null;
  payload.billing_checked_at =
    remote.billing_source === "api"
      ? discoveredAt
      : (remote.billing_checked_at ?? null);
  if (
    remote.max_output_length !== undefined &&
    remote.max_output_length !== null &&
    !userOutput
  ) {
    payload.max_output_length_source = "api";
    payload.max_output_length_updated_at = discoveredAt;
  }
  return payload as ModelInfo;
}
function applyDiscoveryFields(
  configured: ModelInfo,
  remote: ModelInfo,
  discoveredAt: string,
): void {
  const overrides = new Set(
    Array.isArray(configured.config_overrides)
      ? (configured.config_overrides as unknown[]).filter(
          (v): v is string => typeof v === "string",
        )
      : [],
  );
  const userOutput =
    (configured as Record<string, unknown>).max_output_length_source === "user";
  const fields = remoteFieldSet(remote);
  for (const field of DISCOVERY_MODEL_FIELDS) {
    if (!fields.has(field)) continue;
    if (overrides.has(field)) continue;
    if (field.startsWith("max_output_length") && userOutput) continue;
    const value = (remote as Record<string, unknown>)[field];
    if (value === null || value === undefined) {
      if (DISCOVERY_CLEARABLE.has(field))
        (configured as Record<string, unknown>)[field] = null;
      continue;
    }
    (configured as Record<string, unknown>)[field] = structuredClone(value);
  }
  if (
    remote.max_output_length !== undefined &&
    remote.max_output_length !== null &&
    !overrides.has("max_output_length") &&
    !userOutput
  ) {
    configured.max_output_length_source = "api";
    configured.max_output_length_updated_at = discoveredAt;
  }
}
export class ProviderStore {
  readonly rootPath: string;
  readonly builtinPath: string;
  readonly customPath: string;
  private secrets: SecretStore;
  private presets: ProviderPreset[];
  constructor(
    secretDir: string,
    secrets: SecretStore,
    presets: ProviderPreset[] = BUILTIN_PROVIDERS,
  ) {
    this.rootPath = join(secretDir, "providers");
    this.builtinPath = join(this.rootPath, "builtin");
    this.customPath = join(this.rootPath, "custom");
    this.secrets = secrets;
    this.presets = presets;
  }
  private ensureDirs(): void {
    for (const dir of [this.rootPath, this.builtinPath, this.customPath]) {
      mkdirSync(dir, { recursive: true });
      try {
        chmodSync(dir, 0o700);
      } catch {
        void 0;
      }
    }
  }
  private readSnapshot(path: string): StoredProvider | null {
    if (!existsSync(path)) return null;
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as Record<
        string,
        unknown
      >;
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed)
      )
        return null;
      let needsRewrite = false;
      const apiKey = parsed.api_key;
      if (
        typeof apiKey === "string" &&
        apiKey &&
        !this.secrets.isEncrypted(apiKey)
      )
        needsRewrite = true;
      const data = this.secrets.decryptDictFields(
        parsed,
        PROVIDER_SECRET_FIELDS,
      ) as StoredProvider;
      if (!path.includes("builtin") && !data.is_custom) {
        data.is_custom = true;
        needsRewrite = true;
      }
      if (needsRewrite) this.writeSnapshot(data, path);
      data.models_syncing = false;
      return data;
    } catch (exc) {
      console.warn(
        "Failed to load provider snapshot " + path + ": " + String(exc),
      );
      return null;
    }
  }
  private writeSnapshot(rec: StoredProvider, path: string): void {
    this.ensureDirs();
    const data: Record<string, unknown> = { ...rec };
    delete data.models_syncing;
    data.snapshot_schema_version = PROVIDER_SNAPSHOT_SCHEMA_VERSION;
    const encrypted = this.secrets.encryptDictFields(
      data,
      PROVIDER_SECRET_FIELDS,
    );
    const tmp = join(
      join(path, ".."),
      "." + rec.id + "." + randomBytes(4).toString("hex") + ".tmp",
    );
    writeFileSync(tmp, JSON.stringify(encrypted, null, 2), "utf8");
    renameSync(tmp, path);
    try {
      chmodSync(path, 0o600);
    } catch {
      void 0;
    }
  }
  saveSnapshot(rec: StoredProvider, kind: "builtin" | "custom"): void {
    const dir = kind === "builtin" ? this.builtinPath : this.customPath;
    this.writeSnapshot(rec, join(dir, rec.id + ".json"));
  }
  private presetRecord(preset: ProviderPreset): StoredProvider {
    return {
      id: preset.id,
      name: preset.name,
      base_url: preset.baseUrl,
      api_key: "",
      chat_model:
        preset.chatModel ??
        (preset.protocol === "openai_responses"
          ? "OpenAIResponseModel"
          : "OpenAIChatModel"),
      models: preset.models,
      extra_models: [],
      discovered_models: [],
      seen_model_ids: preset.models.map((m) => m.id),
      models_last_synced_at: null,
      models_last_sync_error: null,
      models_syncing: false,
      hidden_model_ids: [],
      removed_model_ids: [],
      discovery_strategy: preset.supportModelDiscovery
        ? "openai_models"
        : "unsupported",
      discovery_support_reason: "",
      discovery_requires_auth: true,
      model_sync_mode: "manual",
      api_key_prefix: preset.apiKeyPrefix,
      api_key_prefixes: preset.apiKeyPrefixes ?? [],
      is_local: false,
      freeze_url: preset.freezeUrl,
      require_api_key: preset.requireApiKey ?? true,
      is_custom: false,
      support_model_discovery: preset.supportModelDiscovery,
      merge_with_catalog: preset.mergeWithCatalog ?? false,
      support_connection_check: preset.supportConnectionCheck ?? true,
      generate_kwargs: {},
      custom_headers: {},
      auth_mode: "api_key",
      supports_oauth: false,
      oauth_connected: false,
      is_free_tier: false,
      provider_group: preset.providerGroup,
      provider_group_name: preset.providerGroupName,
      provider_variant: preset.providerVariant,
      enabled: true,
    };
  }
  private mergeBuiltin(
    preset: ProviderPreset,
    stored: StoredProvider,
  ): StoredProvider {
    const rec = this.presetRecord(preset);
    if (!preset.freezeUrl && typeof stored.base_url === "string")
      rec.base_url = stored.base_url;
    if (typeof stored.enabled === "boolean") rec.enabled = stored.enabled;
    if (typeof stored.api_key === "string") rec.api_key = stored.api_key;
    if (typeof stored.auth_mode === "string" && stored.auth_mode !== "api_key")
      rec.auth_mode = stored.auth_mode;
    if (
      typeof stored.custom_headers === "object" &&
      stored.custom_headers !== null
    )
      rec.custom_headers = stored.custom_headers;
    const declaredIds = new Set(preset.models.map((m) => m.id));
    const storedById = new Map<string, ModelInfo>();
    for (const m of modelList(stored.models)) {
      if (declaredIds.has(m.id)) storedById.set(m.id, m);
    }
    rec.models = (rec.models as ModelInfo[]).map((m) =>
      storedById.has(m.id) ? { ...m, ...storedById.get(m.id) } : m,
    );
    rec.extra_models = [
      ...modelList(stored.extra_models),
      ...modelList(stored.models).filter((m) => m.source === "user"),
    ].filter((m) => !declaredIds.has(m.id));
    rec.discovered_models = modelList(stored.discovered_models);
    rec.models_last_synced_at =
      typeof stored.models_last_synced_at === "string"
        ? stored.models_last_synced_at
        : null;
    rec.models_last_sync_error =
      typeof stored.models_last_sync_error === "string"
        ? stored.models_last_sync_error
        : null;
    rec.models_syncing = false;
    rec.seen_model_ids = strList(stored.seen_model_ids);
    rec.hidden_model_ids = strList(stored.hidden_model_ids);
    rec.removed_model_ids = strList(stored.removed_model_ids);
    const gk =
      typeof stored.generate_kwargs === "object" &&
      stored.generate_kwargs !== null
        ? (stored.generate_kwargs as Record<string, unknown>)
        : {};
    rec.generate_kwargs = {
      ...(rec.generate_kwargs as Record<string, unknown>),
      ...gk,
    };
    return rec;
  }
  loadAll(): StoredProvider[] {
    const out: StoredProvider[] = [];
    for (const preset of this.presets) {
      const stored = this.readSnapshot(
        join(this.builtinPath, preset.id + ".json"),
      );
      out.push(
        stored ? this.mergeBuiltin(preset, stored) : this.presetRecord(preset),
      );
    }
    if (existsSync(this.customPath)) {
      const files = readdirSync(this.customPath)
        .filter((f) => f.endsWith(".json"))
        .sort((a, b) => {
          const ka = normalizeProviderId(a.slice(0, -5));
          const kb = normalizeProviderId(b.slice(0, -5));
          return ka < kb ? -1 : ka > kb ? 1 : a < b ? -1 : 1;
        });
      const seen = new Set(out.map((r) => normalizeProviderId(r.id)));
      for (const file of files) {
        const rec = this.readSnapshot(join(this.customPath, file));
        if (!rec) continue;
        const key = normalizeProviderId(rec.id);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(rec);
      }
    }
    return out;
  }
  getById(id: string): StoredProvider | null {
    const key = normalizeProviderId(id);
    return (
      this.loadAll().find((r) => normalizeProviderId(r.id) === key) ?? null
    );
  }
  isBuiltinId(id: string): boolean {
    const key = normalizeProviderId(id);
    return this.presets.some((p) => normalizeProviderId(p.id) === key);
  }
  updateConfig(
    id: string,
    config: Record<string, unknown>,
  ): StoredProvider | null {
    const key = normalizeProviderId(id);
    const current = this.loadAll().find(
      (r) => normalizeProviderId(r.id) === key,
    );
    if (!current) return null;
    const rec: StoredProvider = { ...current };
    if (config.enabled !== null && config.enabled !== undefined)
      rec.enabled = Boolean(config.enabled);
    if (
      typeof config.name === "string" &&
      config.name.trim() &&
      rec.is_custom === true
    )
      rec.name = config.name.trim();
    if (!rec.freeze_url && typeof config.base_url === "string")
      rec.base_url = config.base_url.trim();
    if (typeof config.api_key === "string") rec.api_key = config.api_key.trim();
    if (rec.is_custom === true && typeof config.chat_model === "string")
      rec.chat_model = config.chat_model;
    if (
      typeof config.generate_kwargs === "object" &&
      config.generate_kwargs !== null &&
      !Array.isArray(config.generate_kwargs)
    )
      rec.generate_kwargs = config.generate_kwargs;
    if (
      typeof config.custom_headers === "object" &&
      config.custom_headers !== null &&
      !Array.isArray(config.custom_headers)
    ) {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(
        config.custom_headers as Record<string, unknown>,
      ))
        headers[String(k)] = String(v);
      rec.custom_headers = headers;
    }
    if (config.auth_mode === "api_key" || config.auth_mode === "auth_token")
      rec.auth_mode = config.auth_mode;
    const kind = this.isBuiltinId(rec.id) ? "builtin" : "custom";
    this.saveSnapshot(rec, kind);
    return rec;
  }
  private resolveCustomId(
    requested: string,
    existing: StoredProvider[],
  ): string {
    let base = requested;
    const norm = (v: string) => normalizeProviderId(v);
    if (this.presets.some((p) => norm(p.id) === norm(base)))
      base = base + "-custom";
    let resolved = base;
    const taken = new Set(existing.map((r) => norm(r.id)));
    while (taken.has(norm(resolved))) resolved = resolved + "-new";
    return resolved;
  }
  addCustom(input: {
    id: string;
    name: string;
    base_url?: string;
    api_key?: string;
    api_key_prefix?: string;
    chat_model?: string;
    models?: ModelInfo[];
  }): StoredProvider {
    const requested = validateCustomProviderId(input.id);
    const existing = this.loadAll();
    const resolvedId = this.resolveCustomId(requested, existing);
    const rec: StoredProvider = {
      ...this.presetRecord(this.presets[0]!),
      id: resolvedId,
      name: input.name,
      base_url: input.base_url ?? "",
      api_key: input.api_key ?? "",
      api_key_prefix: input.api_key_prefix ?? "",
      api_key_prefixes: [],
      chat_model: input.chat_model ?? "OpenAIChatModel",
      models: [],
      extra_models: input.models ?? [],
      seen_model_ids: [],
      supports_oauth: false,
      oauth_connected: false,
      is_free_tier: false,
      freeze_url: false,
      is_custom: true,
      support_model_discovery: true,
      discovery_strategy: "openai_models",
      support_connection_check: false,
      provider_group: "",
      provider_group_name: "",
      provider_variant: "",
      enabled: true,
    };
    this.saveSnapshot(rec, "custom");
    return rec;
  }
  removeCustom(id: string): boolean {
    const key = normalizeProviderId(id);
    const current = this.loadAll().find(
      (r) => normalizeProviderId(r.id) === key,
    );
    if (!current || current.is_custom !== true) return false;
    const path = join(this.customPath, current.id + ".json");
    if (existsSync(path)) unlinkSync(path);
    return true;
  }
  private activeModelPath(modelType: string): string {
    return join(
      this.rootPath,
      modelType === "chat"
        ? "active_model.json"
        : "default_" + modelType + "_model.json",
    );
  }
  loadActiveModel(modelType = "chat"): ModelSlot | null {
    const path = this.activeModelPath(modelType);
    if (!existsSync(path)) return null;
    try {
      const data = JSON.parse(readFileSync(path, "utf8")) as Record<
        string,
        unknown
      >;
      if (
        typeof data.provider_id === "string" &&
        typeof data.model === "string"
      )
        return { provider_id: data.provider_id, model: data.model };
      return null;
    } catch {
      return null;
    }
  }
  saveActiveModel(slot: ModelSlot, modelType = "chat"): void {
    this.ensureDirs();
    const path = this.activeModelPath(modelType);
    const tmp = path + ".tmp-" + process.pid;
    writeFileSync(
      tmp,
      JSON.stringify(
        { provider_id: slot.provider_id, model: slot.model },
        null,
        2,
      ),
      "utf8",
    );
    renameSync(tmp, path);
    try {
      chmodSync(path, 0o600);
    } catch {
      void 0;
    }
  }
  clearActiveModel(modelType = "chat"): boolean {
    const path = this.activeModelPath(modelType);
    if (!existsSync(path)) return false;
    unlinkSync(path);
    return true;
  }
  private saveRecord(rec: StoredProvider): void {
    const kind = this.isBuiltinId(rec.id) ? "builtin" : "custom";
    this.saveSnapshot(rec, kind);
  }
  private mutate(
    id: string,
    fn: (rec: StoredProvider) => void,
  ): StoredProvider | null {
    const current = this.getById(id);
    if (!current) return null;
    const rec: StoredProvider = structuredClone(current);
    fn(rec);
    this.saveRecord(rec);
    return rec;
  }
  private static presetModelsFor(rec: StoredProvider): ModelInfo[] {
    return allModelsForCatalogKey(rec.id).map((m) => structuredClone(m));
  }
  discoveryCandidates(rec: StoredProvider): ModelInfo[] {
    const removed = new Set(strList(rec.removed_model_ids));
    const byId = new Map<string, ModelInfo>();
    const ordered: string[] = [];
    const add = (m: ModelInfo) => {
      if (removed.has(m.id)) return;
      if (!byId.has(m.id)) ordered.push(m.id);
      byId.set(m.id, m);
    };
    if (rec.is_local !== true) {
      for (const m of ProviderStore.presetModelsFor(rec)) add(m);
    }
    for (const m of modelList(rec.models)) add(structuredClone(m));
    for (const m of modelList(rec.discovered_models)) add(structuredClone(m));
    const out = ordered.map((id) => byId.get(id)!);
    for (const m of out) {
      const configuredOverrides = [
        ...modelList(rec.models),
        ...modelList(rec.extra_models),
      ].find((c) => c.id === m.id);
      const overrides = Array.isArray(configuredOverrides?.config_overrides)
        ? (configuredOverrides!.config_overrides as unknown[]).filter(
            (v): v is string => typeof v === "string",
          )
        : [];
      if (overrides.length > 0 && configuredOverrides) {
        const merged: ModelInfo = { ...structuredClone(m) };
        for (const field of overrides) {
          if (field in configuredOverrides)
            merged[field] = structuredClone(
              (configuredOverrides as Record<string, unknown>)[field],
            );
        }
        merged.config_overrides = [...overrides];
        const idx = out.indexOf(m);
        out[idx] = merged;
      }
    }
    return out;
  }
  configuredModels(rec: StoredProvider): ModelInfo[] {
    const removed = new Set(strList(rec.removed_model_ids));
    const byId = new Map<string, ModelInfo>();
    const ordered: string[] = [];
    const listed = (m: ModelInfo) =>
      rec.is_local === true || rec.is_custom === true || m.source === "user";
    for (const m of modelList(rec.models)) {
      if (!listed(m)) continue;
      if (!byId.has(m.id)) ordered.push(m.id);
      byId.set(m.id, m);
    }
    for (const m of modelList(rec.extra_models)) {
      if (!byId.has(m.id)) ordered.push(m.id);
      byId.set(m.id, m);
    }
    return ordered.map((id) => byId.get(id)!).filter((m) => !removed.has(m.id));
  }
  configuredIds(rec: StoredProvider): Set<string> {
    return new Set(this.configuredModels(rec).map((m) => m.id));
  }
  getModelInfo(rec: StoredProvider, modelId: string): ModelInfo | null {
    if (strList(rec.removed_model_ids).includes(modelId)) return null;
    for (const m of [
      ...modelList(rec.extra_models),
      ...modelList(rec.models),
    ]) {
      if (m.id === modelId) return withCatalogThinkingControl(rec, m);
    }
    return null;
  }
  getDiscoveredModelInfo(
    rec: StoredProvider,
    modelId: string,
  ): ModelInfo | null {
    if (strList(rec.removed_model_ids).includes(modelId)) return null;
    const found =
      modelList(rec.discovered_models).find((m) => m.id === modelId) ?? null;
    return found ? withCatalogThinkingControl(rec, found) : null;
  }
  addModelChecked(
    providerId: string,
    modelIn: ModelInfo,
  ): { rec: StoredProvider | null; error: string | null } {
    const current = this.getById(providerId);
    if (!current) return { rec: null, error: "not_found" };
    const model: ModelInfo = structuredClone(modelIn);
    model.id = model.id.trim();
    const wasRemoved = strList(current.removed_model_ids).includes(model.id);
    const listed = (m: ModelInfo) =>
      current.is_local === true ||
      current.is_custom === true ||
      m.source === "user";
    let conflict: string | null = null;
    const rec = this.mutate(providerId, (r) => {
      r.removed_model_ids = strList(r.removed_model_ids).filter(
        (x) => x !== model.id,
      );
      const ms = modelList(r.models);
      const ex = modelList(r.extra_models);
      const ex0 = ms.find((m) => m.id === model.id);
      if (ex0 && !listed(ex0)) {
        for (const [k, v] of Object.entries(model)) {
          if (v !== undefined) (ex0 as Record<string, unknown>)[k] = v;
        }
        ex0.source = "user";
        ex0.auto_enabled = false;
        ex0.requires_paid_confirmation = false;
        r.models = ms;
        return;
      }
      if ([...ms, ...ex].some((m) => m.id.trim() === model.id)) {
        if (!wasRemoved) conflict = `Model '${model.id}' already exists`;
        return;
      }
      model.source = "user";
      model.auto_enabled = false;
      model.requires_paid_confirmation = false;
      ex.push(model);
      r.extra_models = ex;
    });
    return { rec, error: conflict };
  }
  deleteModel(providerId: string, modelIdIn: string): string | null {
    const modelId = modelIdIn.trim();
    if (!modelId) return "Model ID cannot be empty";
    const rec = this.mutate(providerId, (r) => {
      const removed = new Set(strList(r.removed_model_ids));
      removed.add(modelId);
      r.removed_model_ids = [...removed].sort();
      r.extra_models = modelList(r.extra_models).filter(
        (m) => m.id.trim() !== modelId,
      );
      r.discovered_models = modelList(r.discovered_models).filter(
        (m) => m.id.trim() !== modelId,
      );
      const models = modelList(r.models);
      const idx = models.findIndex((m) => m.id === modelId);
      if (idx >= 0 && models[idx]!.source === "user") {
        const preset = ProviderStore.presetModelsFor(r).find(
          (m) => m.id === modelId,
        );
        if (preset) models[idx] = preset;
        else models.splice(idx, 1);
        r.models = models;
      }
    });
    return rec ? null : "not_found";
  }
  updateModelConfig(
    providerId: string,
    modelId: string,
    config: Record<string, unknown>,
  ): { rec: StoredProvider | null; error: string | null } {
    const current = this.getById(providerId);
    if (!current) return { rec: null, error: "not_found" };
    let target: ModelInfo | null =
      this.getModelInfo(current, modelId) ??
      this.getDiscoveredModelInfo(current, modelId);
    if (!target) {
      const card = this.discoveryCandidates(current).find(
        (m) => m.id === modelId,
      );
      if (card) {
        const rec = this.mutate(providerId, (r) => {
          const disc = modelList(r.discovered_models);
          if (!disc.some((m) => m.id === card.id))
            disc.push(structuredClone(card));
          r.discovered_models = disc;
        });
        if (rec) target = this.getDiscoveredModelInfo(rec, modelId);
      }
    }
    if (!target) return { rec: null, error: "model_not_found" };
    const rec = this.mutate(providerId, (r) => {
      const collections = [
        modelList(r.models),
        modelList(r.extra_models),
        modelList(r.discovered_models),
      ];
      for (const collection of collections) {
        const m = collection.find((x) => x.id === modelId);
        if (m) applyModelConfig(m, config);
      }
      r.models = collections[0]!;
      r.extra_models = collections[1]!;
      r.discovered_models = collections[2]!;
    });
    return { rec, error: null };
  }
  setModelHidden(
    providerId: string,
    modelIdIn: string,
    hidden: boolean,
  ): { rec: StoredProvider | null; error: string | null } {
    const modelId = modelIdIn.trim();
    if (!modelId) return { rec: null, error: "Model ID cannot be empty." };
    const rec = this.mutate(providerId, (r) => {
      const ids = new Set(strList(r.hidden_model_ids));
      if (hidden) ids.add(modelId);
      else ids.delete(modelId);
      r.hidden_model_ids = [...ids].sort();
    });
    return { rec, error: rec ? null : "not_found" };
  }
  updateModelPool(
    providerId: string,
    modelId: string,
    opts: { selected?: boolean | null; seen?: boolean },
  ): { rec: StoredProvider | null; error: string | null } {
    const current = this.getById(providerId);
    if (!current) return { rec: null, error: "not_found" };
    const selected = opts.selected ?? null;
    const active = this.loadActiveModel("chat");
    if (
      selected === false &&
      active &&
      normalizeProviderId(active.provider_id) ===
        normalizeProviderId(providerId) &&
      active.model === modelId
    ) {
      return {
        rec: null,
        error: "Choose another default model first",
      };
    }
    let model: ModelInfo | null =
      this.discoveryCandidates(current).find((m) => m.id === modelId) ?? null;
    if (!model) {
      model =
        this.getModelInfo(current, modelId) ??
        this.getDiscoveredModelInfo(current, modelId);
    }
    if (!model) return { rec: null, error: `Model '${modelId}' not found` };
    const rec = this.mutate(providerId, (r) => {
      const models = modelList(r.models);
      const extra = modelList(r.extra_models);
      if (selected === true) {
        const existing = models.find((m) => m.id === modelId);
        const listed = (m: ModelInfo) =>
          r.is_local === true || r.is_custom === true || m.source === "user";
        if (existing && !listed(existing)) {
          existing.source = "user";
          existing.auto_enabled = false;
          existing.requires_paid_confirmation = false;
          r.models = models;
        } else if (
          !extra.some((m) => m.id === modelId) &&
          !(existing && listed(existing))
        ) {
          const copy = structuredClone(model!);
          copy.source = "user";
          copy.auto_enabled = false;
          copy.requires_paid_confirmation = false;
          extra.push(copy);
          r.extra_models = extra;
        }
      } else if (selected === false) {
        for (const m of models) if (m.id === modelId) m.source = "builtin";
        r.models = models;
        const disc = modelList(r.discovered_models);
        if (!disc.some((m) => m.id === modelId)) {
          const copy = structuredClone(model!);
          copy.source = "discovered";
          disc.push(copy);
          r.discovered_models = disc;
        }
        r.extra_models = modelList(r.extra_models).filter(
          (m) => m.id !== modelId,
        );
        if (r.is_custom === true) {
          r.models = modelList(r.models).filter((m) => m.id !== modelId);
        }
      }
      if (opts.seen) {
        const seenIds = strList(r.seen_model_ids);
        if (!seenIds.includes(modelId)) {
          seenIds.push(modelId);
          r.seen_model_ids = seenIds;
        }
      }
    });
    if (rec && selected === false) {
      this.clearActiveIfMatches(providerId, modelId);
    }
    return { rec, error: null };
  }
  private clearActiveIfMatches(providerId: string, modelId: string): void {
    for (const modelType of ["chat", "decision"]) {
      const slot = this.loadActiveModel(modelType);
      if (
        slot &&
        normalizeProviderId(slot.provider_id) ===
          normalizeProviderId(providerId) &&
        slot.model === modelId
      ) {
        this.clearActiveModel(modelType);
      }
    }
  }
  poolSelection(
    providerId: string,
    selected: boolean,
  ): { rec: StoredProvider | null; error: string | null } {
    const current = this.getById(providerId);
    if (!current) return { rec: null, error: "not_found" };
    const configured = this.configuredModels(current);
    const selectedIds = new Set(configured.map((m) => m.id));
    const pool = this.discoveryCandidates(current);
    const error: string | null = null;
    const rec = this.mutate(providerId, (r) => {
      const models = modelList(r.models);
      const extra = modelList(r.extra_models);
      const listed = (m: ModelInfo) =>
        r.is_local === true || r.is_custom === true || m.source === "user";
      if (selected) {
        for (const model of pool) {
          if (selectedIds.has(model.id)) continue;
          const existing = models.find((m) => m.id === model.id);
          if (existing && !listed(existing)) {
            existing.source = "user";
            existing.auto_enabled = false;
            existing.requires_paid_confirmation = false;
          } else if (!extra.some((m) => m.id === model.id)) {
            const copy = structuredClone(model);
            copy.source = "user";
            copy.auto_enabled = false;
            copy.requires_paid_confirmation = false;
            extra.push(copy);
          }
        }
        r.models = models;
        r.extra_models = extra;
      } else {
        const retained = new Map<string, ModelInfo>();
        for (const m of modelList(r.discovered_models))
          retained.set(m.id, structuredClone(m));
        for (const m of configured) {
          const copy = structuredClone(m);
          copy.source = "discovered";
          retained.set(m.id, copy);
        }
        r.discovered_models = [...retained.values()];
        r.extra_models = [];
        if (r.is_custom === true) {
          r.models = [];
        } else {
          r.models = modelList(r.models).map((m) => ({
            ...m,
            source: "builtin" as const,
          }));
        }
      }
    });
    if (rec && !selected) {
      for (const modelType of ["chat", "decision"]) {
        const slot = this.loadActiveModel(modelType);
        if (
          slot &&
          normalizeProviderId(slot.provider_id) ===
            normalizeProviderId(providerId)
        ) {
          this.clearActiveModel(modelType);
        }
      }
      void error;
    }
    return { rec, error };
  }
  applyAvailability(
    providerId: string,
    modelId: string,
    result: {
      status: string;
      message: string;
      http_status: number | null;
      retryable: boolean;
      checked_at: string;
      verification: string;
    },
  ): void {
    const current = this.getById(providerId);
    if (!current) return;
    let target: ModelInfo | null =
      this.getModelInfo(current, modelId) ??
      this.getDiscoveredModelInfo(current, modelId);
    if (!target) {
      const card = this.discoveryCandidates(current).find(
        (m) => m.id === modelId,
      );
      if (card) {
        this.mutate(providerId, (r) => {
          const disc = modelList(r.discovered_models);
          if (!disc.some((m) => m.id === card.id))
            disc.push(structuredClone(card));
          r.discovered_models = disc;
        });
        target = this.getDiscoveredModelInfo(
          this.getById(providerId) ?? current,
          modelId,
        );
      }
    }
    if (!target) return;
    this.mutate(providerId, (r) => {
      for (const collection of [
        modelList(r.models),
        modelList(r.extra_models),
        modelList(r.discovered_models),
      ]) {
        for (const m of collection) {
          if (m.id.trim() !== modelId.trim()) continue;
          m.availability_status = result.status as NonNullable<
            ModelInfo["availability_status"]
          >;
          m.availability_message = result.message || null;
          m.availability_http_status = result.http_status;
          m.availability_retryable = result.retryable;
          m.availability_checked_at = result.checked_at;
          m.availability_verification = result.verification;
        }
      }
    });
  }
  applyProbeResult(
    providerId: string,
    modelId: string,
    result: {
      supports_image: boolean | null;
      supports_video: boolean | null;
      probe_source?: string;
    },
    imageOnly = false,
  ): void {
    const applyOne = (m: ModelInfo) => {
      const overrides = Array.isArray(m.config_overrides)
        ? (m.config_overrides as unknown[]).filter(
            (v): v is string => typeof v === "string",
          )
        : [];
      if (
        result.supports_image !== null &&
        !overrides.includes("supports_image")
      )
        m.supports_image = result.supports_image;
      if (
        !imageOnly &&
        result.supports_video !== null &&
        !overrides.includes("supports_video")
      ) {
        m.supports_video = result.supports_video;
      }
      const values = [m.supports_image ?? null, m.supports_video ?? null];
      m.supports_multimodal = values.includes(true)
        ? true
        : values.every((v) => v === false)
          ? false
          : null;
      m.probe_source = result.probe_source ?? "probed";
    };
    this.mutate(providerId, (r) => {
      for (const collection of [
        modelList(r.models),
        modelList(r.extra_models),
        modelList(r.discovered_models),
      ]) {
        for (const m of collection) if (m.id === modelId) applyOne(m);
      }
    });
  }
  applyCapabilityResult(
    providerId: string,
    modelId: string,
    result: {
      supports_tool_calling: boolean | null;
      supports_native_search: boolean | null;
      native_search_adapter: string | null;
      tool_message: string;
      search_message: string;
      checked_at: string;
    },
  ): void {
    const applyOne = (m: ModelInfo) => {
      const overrides = Array.isArray(m.config_overrides)
        ? (m.config_overrides as unknown[]).filter(
            (v): v is string => typeof v === "string",
          )
        : [];
      const provenance: Record<string, unknown> = {
        ...((m.capability_provenance as Record<string, unknown>) ?? {}),
      };
      if (
        result.supports_tool_calling !== null &&
        !overrides.includes("supports_tool_calling")
      ) {
        m.supports_tool_calling = result.supports_tool_calling;
        provenance.tool_calling = {
          source: "manual_probe",
          status: result.supports_tool_calling ? "supported" : "unsupported",
          checked_at: result.checked_at,
          message: result.tool_message,
        };
      }
      if (result.native_search_adapter) {
        m.native_search_adapter = result.native_search_adapter;
        if (result.supports_native_search !== null) {
          m.supports_native_search = result.supports_native_search;
          provenance.native_search = {
            source: "manual_probe",
            status: result.supports_native_search ? "supported" : "unsupported",
            checked_at: result.checked_at,
            message: result.search_message,
          };
        } else {
          provenance.native_search = {
            source: "manual_probe",
            status: "unverified",
            checked_at: result.checked_at,
            message: result.search_message,
          };
        }
      }
      m.capability_checked_at = result.checked_at;
      m.capability_provenance = provenance as NonNullable<
        ModelInfo["capability_provenance"]
      >;
    };
    this.mutate(providerId, (r) => {
      for (const collection of [
        modelList(r.models),
        modelList(r.extra_models),
        modelList(r.discovered_models),
      ]) {
        for (const m of collection) if (m.id === modelId) applyOne(m);
      }
    });
  }
  applyDiscovery(
    providerId: string,
    fetched: ModelInfo[],
    syncedAt: string,
  ): ModelInfo[] {
    const current = this.getById(providerId);
    if (!current) return [];
    const removed = new Set(strList(current.removed_model_ids));
    const previous = new Map<string, ModelInfo>();
    for (const m of [
      ...modelList(current.models),
      ...modelList(current.discovered_models),
      ...modelList(current.extra_models),
    ]) {
      previous.set(m.id, m);
    }
    const byId = new Map<string, ModelInfo>();
    const apiIds = new Set<string>();
    for (const remote of fetched) {
      if (removed.has(remote.id)) continue;
      const card = mergeDiscoveredModel(current, remote, syncedAt);
      card.discovery_origin = "api";
      if (!byId.has(card.id)) byId.set(card.id, card);
      apiIds.add(card.id);
    }
    if (current.merge_with_catalog === true) {
      for (const m of [
        ...ProviderStore.presetModelsFor(current),
        ...modelList(current.models),
      ]) {
        if (removed.has(m.id)) continue;
        const existing = byId.get(m.id);
        if (existing) existing.discovery_origin = "both";
        else {
          const card = structuredClone(m);
          card.discovery_origin = "catalog";
          card.source = "discovered";
          byId.set(m.id, card);
        }
      }
    }
    for (const [id, old] of previous) {
      if (removed.has(id)) continue;
      if (
        !byId.has(id) &&
        (old.discovery_origin === "api" || old.discovery_origin === "both")
      ) {
        byId.set(id, structuredClone(old));
      }
      const cur = byId.get(id);
      if (!cur) continue;
      cur.remote_missing =
        !apiIds.has(id) &&
        (old.discovery_origin === "api" ||
          old.discovery_origin === "both" ||
          old.auto_enabled === true ||
          old.is_free === true);
      const oldOverrides = Array.isArray(old.config_overrides)
        ? (old.config_overrides as unknown[]).filter(
            (v): v is string => typeof v === "string",
          )
        : [];
      for (const field of oldOverrides) {
        if (field in old)
          (cur as Record<string, unknown>)[field] = structuredClone(
            (old as Record<string, unknown>)[field],
          );
      }
      cur.config_overrides = [...oldOverrides];
      cur.auto_enabled = old.auto_enabled ?? false;
      if (old.billing === "free" || old.requires_paid_confirmation === true) {
        cur.requires_paid_confirmation =
          cur.billing !== "free" || cur.remote_missing === true;
      }
    }
    const normalized = [...byId.values()];
    this.mutate(providerId, (r) => {
      r.discovered_models = structuredClone(normalized);
      r.models_last_synced_at = syncedAt;
      r.models_last_sync_error = null;
      const fetchedById = new Map(fetched.map((m) => [m.id, m]));
      for (const collection of [
        modelList(r.models),
        modelList(r.extra_models),
      ]) {
        for (const m of collection) {
          const remote = fetchedById.get(m.id);
          if (!remote) continue;
          applyDiscoveryFields(m, remote, syncedAt);
        }
      }
      r.models = modelList(r.models);
      r.extra_models = modelList(r.extra_models);
    });
    return normalized;
  }
  recordDiscoveryError(providerId: string, error: string): void {
    this.mutate(providerId, (r) => {
      r.models_last_sync_error = error;
    });
  }
  toProviderInfo(rec: StoredProvider): Record<string, unknown> {
    const models = modelList(rec.models).map((m) =>
      withCatalogThinkingControl(rec, m),
    );
    const extra = modelList(rec.extra_models).map((m) =>
      withCatalogThinkingControl(rec, m),
    );
    return {
      model_count: models.length + extra.length,
      enabled: rec.enabled !== false,
      id: rec.id,
      name: rec.name ?? rec.id,
      base_url: rec.base_url ?? "",
      api_key: maskedApiKey(rec),
      chat_model: rec.chat_model ?? "OpenAIChatModel",
      models,
      extra_models: extra,
      discovered_models: modelList(rec.discovered_models).map((m) =>
        withCatalogThinkingControl(rec, m),
      ),
      seen_model_ids: strList(rec.seen_model_ids),
      models_last_synced_at: rec.models_last_synced_at ?? null,
      models_last_sync_error: rec.models_last_sync_error ?? null,
      models_syncing: false,
      hidden_model_ids: strList(rec.hidden_model_ids),
      removed_model_ids: strList(rec.removed_model_ids),
      discovery_strategy: rec.discovery_strategy ?? "unsupported",
      discovery_support_reason: rec.discovery_support_reason ?? "",
      discovery_requires_auth: rec.discovery_requires_auth !== false,
      model_sync_mode: rec.model_sync_mode ?? "manual",
      api_key_prefix: rec.api_key_prefix ?? "",
      api_key_prefixes: strList(rec.api_key_prefixes),
      is_local: rec.is_local === true,
      freeze_url: rec.freeze_url === true,
      require_api_key: rec.require_api_key !== false,
      is_custom: rec.is_custom === true,
      support_model_discovery: rec.support_model_discovery === true,
      support_connection_check: rec.support_connection_check !== false,
      generate_kwargs:
        typeof rec.generate_kwargs === "object" && rec.generate_kwargs !== null
          ? rec.generate_kwargs
          : {},
      custom_headers:
        typeof rec.custom_headers === "object" && rec.custom_headers !== null
          ? rec.custom_headers
          : {},
      auth_mode: rec.auth_mode ?? "api_key",
      supports_oauth: rec.supports_oauth === true,
      oauth_connected: rec.oauth_connected === true,
      is_free_tier: rec.is_free_tier === true,
      provider_group: rec.provider_group ?? "",
      provider_group_name: rec.provider_group_name ?? "",
      provider_variant: rec.provider_variant ?? "",
      merge_with_catalog: rec.merge_with_catalog === true,
    };
  }
}
