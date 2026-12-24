import { patchJson } from "./json-file.ts";
import { join } from "node:path";
import { expandHome, loadAgentProfile } from "../config/agent-config.ts";
import {
  jsonResponse as json,
  profilesOf,
  readJsonBody,
  resolveAgent,
  rootConfig,
} from "./feature-routes.ts";
import { listModelTemplates } from "../providers/catalog.ts";
import { allModelsForCatalogKey } from "../providers/catalog.ts";
import {
  effectiveModelContextWindow,
  resolveRecordModelInfo,
  type ModelInfo,
} from "../providers/model-info.ts";
import {
  checkConnection,
  checkModelConnection,
  classifyModelCheck,
  fetchRemoteModels,
  probeMultimodal,
  probeCapabilities,
  sanitizeConnectionMessage,
  settingsFromRecord,
  type ConnectionSettings,
  type FetchFn,
} from "../providers/probe.ts";
import { nativeSearch } from "../providers/native-search.ts";
import { effectivePreset } from "../runtime/builder.ts";
import {
  normalizeProviderId,
  validateCustomProviderId,
  withCatalogThinkingControl,
  type ModelSlot,
  type ProviderStore,
  type StoredProvider,
} from "../providers/store.ts";
export interface ProvidersRouteDeps {
  workingDir?: string;
  providerStore?: ProviderStore;
  onAgentReload?: (agentId: string) => void;
  fetchFn?: FetchFn;
}
function detail(message: string, status: number): Response {
  return json({ detail: message }, status);
}
function stripNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripNulls);
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === null || v === undefined) continue;
      out[k] = stripNulls(v);
    }
    return out;
  }
  return value;
}
function classifyDiscoveryError(
  message: string,
  status: number | null,
): string {
  const normalized = message.toLowerCase();
  if (normalized.includes("timeout")) return "timeout";
  const kinds: Record<number, string> = {
    401: "authentication",
    403: "authorization",
    404: "unsupported",
    405: "unsupported",
  };
  if (status !== null && kinds[status]) return kinds[status]!;
  if (normalized.includes("unsupported endpoint")) return "unsupported";
  if (status !== null && status >= 500 && status < 600)
    return "provider_unavailable";
  if (/status[=:]\s*\d{3}/.test(normalized)) return "provider_unavailable";
  return "provider_unavailable";
}
function extractStatus(message: string): number | null {
  const match = /status\s*[=:]\s*(\d{3})\b/i.exec(message);
  return match ? Number(match[1]) : null;
}
const CUSTOM_CHAT_MODELS = new Set([
  "OpenAIChatModel",
  "OpenAIResponseModel",
  "AnthropicChatModel",
]);
function modelsOf(rec: StoredProvider): Array<Record<string, unknown>> {
  const all = [
    ...(Array.isArray(rec.extra_models)
      ? (rec.extra_models as Array<Record<string, unknown>>)
      : []),
    ...(Array.isArray(rec.models)
      ? (rec.models as Array<Record<string, unknown>>)
      : []),
    ...(Array.isArray(rec.discovered_models)
      ? (rec.discovered_models as Array<Record<string, unknown>>)
      : []),
  ];
  return all;
}
export function findModel(
  rec: StoredProvider,
  modelId: string,
): Record<string, unknown> | null {
  const found = modelsOf(rec).find((m) => m.id === modelId) ?? null;
  if (!found) return null;
  return withCatalogThinkingControl(
    rec,
    found as Parameters<typeof withCatalogThinkingControl>[1],
  ) as Record<string, unknown>;
}
function activeModelsInfo(store: ProviderStore, slot: ModelSlot | null) {
  let effective: number | null = null;
  if (slot && slot.provider_id && slot.model) {
    const rec = store.getById(slot.provider_id);
    if (rec) {
      const model = resolveRecordModelInfo(
        rec,
        slot.model,
        allModelsForCatalogKey(rec.id),
      );
      effective = model ? effectiveModelContextWindow(model) : null;
    }
  }
  return {
    active_llm: slot,
    default_models: {
      chat: store.loadActiveModel("chat"),
      decision: store.loadActiveModel("decision"),
    },
    effective_max_input_length: effective,
  };
}
function validateSlot(
  store: ProviderStore,
  slot: ModelSlot,
  modelType: string,
): Response | null {
  const rec = store.getById(slot.provider_id);
  if (!rec)
    return detail("Provider '" + slot.provider_id + "' not found.", 404);
  const model = findModel(rec, slot.model);
  if (!model)
    return detail(
      "Model '" +
        slot.model +
        "' not found for provider '" +
        slot.provider_id +
        "'",
      400,
    );
  const mt = typeof model.model_type === "string" ? model.model_type : "chat";
  if (mt !== modelType)
    return detail(
      "Model '" + slot.model + "' is not a " + modelType + " model",
      400,
    );
  return null;
}
async function loadAgentSlot(
  workingDir: string,
  agentId: string,
): Promise<ModelSlot | null> {
  const loaded = await loadAgentProfile(workingDir, agentId);
  if (!loaded) return null;
  const slot = loaded.profile.active_model;
  if (typeof slot === "object" && slot !== null && !Array.isArray(slot)) {
    const rec = slot as Record<string, unknown>;
    if (typeof rec.provider_id === "string" && typeof rec.model === "string")
      return { provider_id: rec.provider_id, model: rec.model };
  }
  return null;
}
async function saveAgentSlot(
  workingDir: string,
  agentId: string,
  slot: ModelSlot | null,
): Promise<boolean> {
  const root = await rootConfig(workingDir);
  const ref = profilesOf(root)[agentId];
  if (!ref || typeof ref.workspace_dir !== "string") return false;
  const path = join(expandHome(ref.workspace_dir), "agent.json");
  await patchJson(path, {}, (doc) => ({ ...doc, active_model: slot }));
  return true;
}
export async function handleProvidersRoute(
  req: Request,
  deps: ProvidersRouteDeps,
  pathname: string,
): Promise<Response | null> {
  const store = deps.providerStore;
  const workingDir = deps.workingDir;
  if (!store || !workingDir) return null;
  const method = req.method;
  const url = new URL(req.url);
  if (pathname === "/api/models/model-templates" && method === "GET") {
    return json(listModelTemplates());
  }
  if (pathname === "/api/models/active" && method === "GET") {
    const scope = url.searchParams.get("scope") ?? "effective";
    const agentIdParam = url.searchParams.get("agent_id");
    if (scope === "global") {
      return json(activeModelsInfo(store, store.loadActiveModel("chat")));
    }
    if (scope === "agent") {
      if (!agentIdParam)
        return detail("agent_id is required when scope is 'agent'", 400);
      const slot = await loadAgentSlot(workingDir, agentIdParam);
      return json(activeModelsInfo(store, slot));
    }
    let targetAgentId: string | null = agentIdParam;
    if (!targetAgentId) {
      const resolved = await resolveAgent(req, workingDir);
      if (resolved instanceof Response) return resolved;
      targetAgentId = resolved.agentId;
    }
    const agentSlot = await loadAgentSlot(workingDir, targetAgentId);
    if (agentSlot) {
      const rec = store.getById(agentSlot.provider_id);
      if (rec && rec.enabled === false) {
        const fallback = store.loadActiveModel("chat");
        if (fallback && fallback.provider_id && fallback.model) {
          const fb = store.getById(fallback.provider_id);
          if (fb && fb.enabled !== false)
            return json(activeModelsInfo(store, fallback));
        }
        return json(activeModelsInfo(store, null));
      }
      return json(activeModelsInfo(store, agentSlot));
    }
    return json(activeModelsInfo(store, store.loadActiveModel("chat")));
  }
  if (pathname === "/api/models/active" && method === "PUT") {
    const body = await readJsonBody(req);
    const providerId =
      typeof body.provider_id === "string" ? body.provider_id : null;
    const model = typeof body.model === "string" ? body.model : null;
    if ((providerId === null) !== (model === null)) {
      return detail(
        "provider_id and model must be set or cleared together",
        400,
      );
    }
    const scope = typeof body.scope === "string" ? body.scope : "";
    const modelType =
      typeof body.model_type === "string" ? body.model_type : "chat";
    if (modelType !== "chat" && modelType !== "decision")
      return detail("Invalid model_type", 422);
    const slot: ModelSlot | null =
      providerId !== null && model !== null
        ? { provider_id: providerId, model }
        : null;
    if (scope === "global") {
      if (slot === null) {
        store.clearActiveModel(modelType);
        return json(activeModelsInfo(store, store.loadActiveModel("chat")));
      }
      const invalid = validateSlot(store, slot, modelType);
      if (invalid) return invalid;
      store.saveActiveModel(slot, modelType);
      return json(activeModelsInfo(store, store.loadActiveModel("chat")));
    }
    const agentId = typeof body.agent_id === "string" ? body.agent_id : "";
    if (!agentId)
      return detail("agent_id is required when scope is 'agent'", 400);
    if (modelType !== "chat" || slot === null) {
      return detail(
        "Use agent model settings to clear or select decision models",
        400,
      );
    }
    const invalid = validateSlot(store, slot, "chat");
    if (invalid) return invalid;
    const resolved = await resolveAgent(req, workingDir, agentId);
    if (resolved instanceof Response) return resolved;
    const saved = await saveAgentSlot(workingDir, resolved.agentId, slot);
    if (!saved)
      return detail("Failed to save active model to agent config", 500);
    deps.onAgentReload?.(resolved.agentId);
    return json(activeModelsInfo(store, slot));
  }
  if (pathname === "/api/models/custom-providers" && method === "POST") {
    const body = await readJsonBody(req);
    let validatedId: string;
    try {
      validatedId = validateCustomProviderId(body.id);
    } catch (exc) {
      return detail(exc instanceof Error ? exc.message : String(exc), 400);
    }
    const chatModel =
      typeof body.chat_model === "string" ? body.chat_model : "OpenAIChatModel";
    if (!CUSTOM_CHAT_MODELS.has(chatModel))
      return detail("Unsupported custom protocol: " + chatModel, 400);
    try {
      const rec = store.addCustom({
        id: validatedId,
        name: typeof body.name === "string" ? body.name : validatedId,
        base_url:
          typeof body.default_base_url === "string"
            ? body.default_base_url
            : "",
        api_key: typeof body.api_key === "string" ? body.api_key : "",
        api_key_prefix:
          typeof body.api_key_prefix === "string" ? body.api_key_prefix : "",
        chat_model: chatModel,
        models: Array.isArray(body.models)
          ? (body.models as Array<Record<string, unknown>> & never[])
          : [],
      });
      return json(store.toProviderInfo(rec), 201);
    } catch (exc) {
      return detail(exc instanceof Error ? exc.message : String(exc), 400);
    }
  }
  const deleteCustom = pathname.match(
    /^\/api\/models\/custom-providers\/([^/]+)$/,
  );
  if (deleteCustom && method === "DELETE") {
    const providerId = decodeURIComponent(deleteCustom[1]!);
    if (!store.removeCustom(providerId)) {
      return detail("Custom Provider '" + providerId + "' not found", 400);
    }
    return json(store.loadAll().map((r) => store.toProviderInfo(r)));
  }
  const configMatch = pathname.match(/^\/api\/models\/([^/]+)\/config$/);
  const poolMatch = pathname.match(/^\/api\/models\/([^/]+)\/pool$/);
  if (poolMatch && method === "GET") {
    const providerId = decodeURIComponent(poolMatch[1]!);
    const rec = store.getById(providerId);
    if (!rec) return detail("Provider not found", 404);
    const tab = url.searchParams.get("tab") ?? "all";
    const search = (url.searchParams.get("search") ?? "").trim().toLowerCase();
    const modelType = url.searchParams.get("model_type");
    const billing = url.searchParams.get("billing") ?? "all";
    const capability = url.searchParams.get("capability") ?? "all";
    const multimodal = url.searchParams.get("multimodal") === "true";
    const tools = url.searchParams.get("tools") === "true";
    const availability = url.searchParams.get("availability") ?? "all";
    const family = url.searchParams.get("family") ?? "all";
    const offsetRaw = Number(url.searchParams.get("offset") ?? "0");
    const limitRaw = Number(url.searchParams.get("limit") ?? "30");
    const offset =
      Number.isInteger(offsetRaw) && offsetRaw >= 0 ? offsetRaw : 0;
    const limit =
      Number.isInteger(limitRaw) && limitRaw >= 1 && limitRaw <= 100
        ? limitRaw
        : 30;
    const byId = new Map<string, ModelInfo>();
    for (const card of [
      ...store.discoveryCandidates(rec),
      ...store.configuredModels(rec),
    ]) {
      byId.set(card.id, card);
    }
    const cards = [...byId.values()].sort((a, b) => {
      const da = typeof a.released_at === "string" ? a.released_at : "";
      const db = typeof b.released_at === "string" ? b.released_at : "";
      return db < da ? -1 : db > da ? 1 : 0;
    });
    const selectedIds = store.configuredIds(rec);
    const selectedCount = cards.filter((c) => selectedIds.has(c.id)).length;
    const matches = (card: ModelInfo): boolean => {
      const mt = typeof card.model_type === "string" ? card.model_type : "chat";
      if (modelType && mt !== modelType) return false;
      if (tab !== "all" && selectedIds.has(card.id) !== (tab === "selected"))
        return false;
      if (search && !`${card.name} ${card.id}`.toLowerCase().includes(search))
        return false;
      const bill = typeof card.billing === "string" ? card.billing : "unknown";
      if (billing === "pro") {
        if (bill === "free") return false;
      } else if (billing !== "all" && bill !== billing) return false;
      if (
        multimodal &&
        ![
          card.supports_image,
          card.supports_audio,
          card.supports_video,
          card.supports_multimodal,
        ].some((v) => v === true)
      ) {
        return false;
      }
      if (tools && card.supports_tool_calling !== true) return false;
      if (capability === "unknown") {
        if (
          card.supports_image !== null &&
          card.supports_image !== undefined &&
          card.supports_audio !== null &&
          card.supports_audio !== undefined &&
          card.supports_video !== null &&
          card.supports_video !== undefined &&
          card.supports_tool_calling !== null &&
          card.supports_tool_calling !== undefined
        ) {
          return false;
        }
      } else if (capability !== "all") {
        const field =
          capability === "image"
            ? "supports_image"
            : capability === "audio"
              ? "supports_audio"
              : capability === "video"
                ? "supports_video"
                : "supports_tool_calling";
        if (card[field] !== true) return false;
      }
      const avail =
        typeof card.availability_status === "string"
          ? card.availability_status
          : "all";
      if (availability !== "all" && avail !== availability) return false;
      return family === "all" || card.id.split("/", 1)[0] === family;
    };
    const filtered = cards.filter(matches);
    const clampedOffset =
      filtered.length === 0
        ? 0
        : Math.min(offset, Math.floor((filtered.length - 1) / limit) * limit);
    const page = filtered.slice(clampedOffset, clampedOffset + limit);
    return json({
      models: page.map((m) => stripNulls(m)),
      total: filtered.length,
      selected_count: selectedCount,
      candidate_count: cards.length - selectedCount,
      families: [
        ...new Set(
          cards
            .filter((c) => c.id.includes("/"))
            .map((c) => c.id.split("/", 1)[0]!),
        ),
      ].sort(),
      offset: clampedOffset,
      limit,
    });
  }
  if (configMatch && method === "GET") {
    const providerId = decodeURIComponent(configMatch[1]!);
    const rec = store.getById(providerId);
    if (!rec) return detail(`Provider '${providerId}' not found`, 404);
    const info = store.toProviderInfo(rec);
    const prefixes = Array.isArray(info.api_key_prefixes)
      ? (info.api_key_prefixes as string[])
      : [];
    const apiKey = typeof rec.api_key === "string" ? rec.api_key : "";
    const prefix = apiKey
      ? (prefixes.find((p) => apiKey.startsWith(p)) ??
        (typeof info.api_key_prefix === "string"
          ? (info.api_key_prefix as string)
          : ""))
      : typeof info.api_key_prefix === "string"
        ? (info.api_key_prefix as string)
        : "";
    return json({
      id: info.id,
      name: info.name,
      base_url: info.base_url,
      api_key: apiKey ? prefix + "******" : "",
      api_key_prefix: prefix,
      api_key_prefixes: prefixes,
      freeze_url: info.freeze_url,
      require_api_key: info.require_api_key,
      is_custom: info.is_custom,
    });
  }
  const modelInfoMatch = pathname.match(/^\/api\/models\/([^/]+)\/model-info$/);
  if (modelInfoMatch && method === "GET") {
    const providerId = decodeURIComponent(modelInfoMatch[1]!);
    const rec = store.getById(providerId);
    if (!rec) return detail("Provider not found", 404);
    const modelId = url.searchParams.get("model_id") ?? "";
    const templateId = url.searchParams.get("template_id");
    if (!modelId) return detail("model_id is required", 422);
    let model: ModelInfo =
      store.getModelInfo(rec, modelId) ??
      store.getDiscoveredModelInfo(rec, modelId) ??
      store.discoveryCandidates(rec).find((m) => m.id === modelId) ??
      ({ id: modelId, name: modelId } as ModelInfo);
    model = structuredClone(model);
    if (templateId !== null) model.template_id = templateId;
    let catalogMatch: ModelInfo | undefined;
    if (templateId) {
      const [ownerRaw, ...rest] = templateId.split("/");
      const owner = ownerRaw ?? "";
      const tplModelId = rest.join("/");
      catalogMatch = allModelsForCatalogKey(owner).find(
        (m) => m.id === tplModelId,
      );
    }
    if (!catalogMatch) {
      catalogMatch = allModelsForCatalogKey(rec.id).find(
        (m) => m.id === modelId,
      );
    }
    const result: ModelInfo = { ...model };
    if (catalogMatch && rec.is_local !== true) {
      for (const field of [
        "max_input_length",
        "input_token_limit",
        "max_output_length",
        "supports_image",
        "supports_video",
        "supports_audio",
        "supports_tool_calling",
        "ranking_id",
        "released_at",
        "thinking_control",
      ]) {
        const value = (catalogMatch as Record<string, unknown>)[field];
        const configured =
          typeof model.max_input_length_configured === "boolean" &&
          field === "max_input_length"
            ? model.max_input_length_configured
            : false;
        if (configured) continue;
        if (value !== null && value !== undefined) {
          (result as Record<string, unknown>)[field] = structuredClone(value);
        }
      }
    }
    if (templateId !== null) result.template_id = templateId;
    return json(stripNulls(result));
  }
  if (configMatch && method === "PUT") {
    const providerId = decodeURIComponent(configMatch[1]!);
    const body = await readJsonBody(req);
    const existing = store.getById(providerId);
    if (
      existing &&
      existing.is_custom === true &&
      typeof body.chat_model === "string" &&
      body.chat_model &&
      !CUSTOM_CHAT_MODELS.has(body.chat_model)
    ) {
      return detail("Unsupported custom protocol: " + body.chat_model, 400);
    }
    const updated = store.updateConfig(providerId, body);
    if (!updated) return detail("Provider '" + providerId + "' not found", 404);
    return json(store.toProviderInfo(updated));
  }
  const fetchFn: FetchFn = deps.fetchFn ?? fetch;
  const testMatch = pathname.match(/^\/api\/models\/([^/]+)\/test$/);
  if (testMatch && method === "POST") {
    const providerId = decodeURIComponent(testMatch[1]!);
    const rec = store.getById(providerId);
    if (!rec) return detail(`Provider '${providerId}' not found`, 404);
    const body = await readJsonBody(req);
    const overrides: Partial<ConnectionSettings> = {};
    if (typeof body.api_key === "string" && body.api_key)
      overrides.apiKey = body.api_key;
    if (typeof body.base_url === "string" && body.base_url)
      overrides.baseUrl = body.base_url;
    if (typeof body.chat_model === "string" && body.chat_model)
      overrides.chatModel = body.chat_model;
    if (
      typeof body.custom_headers === "object" &&
      body.custom_headers !== null &&
      !Array.isArray(body.custom_headers)
    ) {
      overrides.customHeaders = body.custom_headers as Record<string, string>;
    }
    if (body.auth_mode === "api_key" || body.auth_mode === "auth_token")
      overrides.authMode = body.auth_mode;
    const settings = settingsFromRecord(rec, overrides);
    const [ok, msg] = await checkConnection(settings, fetchFn);
    return json({
      success: ok,
      message: ok ? "Connection successful" : `Connection failed: ${msg}`,
    });
  }
  const discoverMatch = pathname.match(/^\/api\/models\/([^/]+)\/discover$/);
  if (discoverMatch && method === "POST") {
    const providerId = decodeURIComponent(discoverMatch[1]!);
    let rec = store.getById(providerId);
    if (!rec) return detail(`Provider '${providerId}' not found`, 404);
    const body = await readJsonBody(req);
    const saveParam = url.searchParams.get("save");
    const save = saveParam === null ? true : saveParam !== "false";
    const overrides: Record<string, unknown> = {};
    if (typeof body.api_key === "string" && body.api_key)
      overrides.api_key = body.api_key;
    if (typeof body.base_url === "string" && body.base_url)
      overrides.base_url = body.base_url;
    if (
      typeof body.chat_model === "string" &&
      body.chat_model &&
      rec.is_custom === true
    ) {
      overrides.chat_model = body.chat_model;
    }
    if (save && Object.keys(overrides).length > 0) {
      const updated = store.updateConfig(providerId, overrides);
      if (!updated) return detail(`Provider '${providerId}' not found`, 404);
      rec = updated;
    }
    const settings = settingsFromRecord(rec, {
      ...(typeof overrides.api_key === "string"
        ? { apiKey: overrides.api_key as string }
        : {}),
      ...(typeof overrides.base_url === "string"
        ? { baseUrl: overrides.base_url as string }
        : {}),
      ...(typeof overrides.chat_model === "string"
        ? { chatModel: overrides.chat_model as string }
        : {}),
    });
    const strategy =
      typeof rec.discovery_strategy === "string"
        ? rec.discovery_strategy
        : "unsupported";
    if (
      rec.is_custom !== true &&
      rec.support_model_discovery !== true &&
      (strategy === "catalog_only" || strategy === "unsupported")
    ) {
      return json({
        success: false,
        models: store.discoveryCandidates(rec).map((m) => stripNulls(m)),
        message:
          typeof rec.discovery_support_reason === "string"
            ? rec.discovery_support_reason
            : "",
        discovered_count: 0,
        last_synced_at: rec.models_last_synced_at ?? null,
        used_static_fallback: true,
        error_kind: "unsupported",
      });
    }
    const previousApiIds = new Set(
      (Array.isArray(rec.discovered_models)
        ? (rec.discovered_models as ModelInfo[])
        : []
      )
        .filter(
          (m) =>
            m.discovery_origin === null ||
            m.discovery_origin === undefined ||
            m.discovery_origin === "api" ||
            m.discovery_origin === "both",
        )
        .map((m) => m.id),
    );
    try {
      const fetchedAll = await fetchRemoteModels(settings, fetchFn, 10000);
      const removedIds = new Set(
        Array.isArray(rec.removed_model_ids)
          ? (rec.removed_model_ids as string[])
          : [],
      );
      const fetched = fetchedAll.filter(
        (m) => m.id.trim() && !removedIds.has(m.id),
      );
      if (fetched.length === 0) throw new Error("Provider returned no models");
      const syncedAt = new Date().toISOString().replace(/Z$/, "+00:00");
      let models: ModelInfo[];
      if (save) {
        models = store.applyDiscovery(providerId, fetched, syncedAt);
        if (store.configuredIds(rec).size === 0) {
          store.poolSelection(providerId, true);
          models = store.discoveryCandidates(store.getById(providerId) ?? rec);
        }
      } else {
        const current = store.getById(providerId) ?? rec;
        models = applyDiscoveryDryRun(current, fetched, syncedAt, store);
      }
      const removedNow = new Set(
        Array.isArray((store.getById(providerId) ?? rec).removed_model_ids)
          ? ((store.getById(providerId) ?? rec).removed_model_ids as string[])
          : [],
      );
      models = models.filter((m) => !removedNow.has(m.id));
      const apiIds = new Set(fetched.map((m) => m.id));
      return json({
        success: true,
        models: models.map((m) => stripNulls(m)),
        message: "",
        discovered_count: [...apiIds].filter((id) => !previousApiIds.has(id))
          .length,
        last_synced_at: syncedAt,
        used_static_fallback: false,
        error_kind: null,
      });
    } catch (exc) {
      const rawMessage =
        exc instanceof Error ? exc.message || exc.name : String(exc);
      const error = sanitizeConnectionMessage(rawMessage);
      if (save) store.recordDiscoveryError(providerId, error);
      return json({
        success: false,
        models: store
          .discoveryCandidates(store.getById(providerId) ?? rec)
          .map((m) => stripNulls(m)),
        message: error,
        discovered_count: 0,
        last_synced_at: rec.models_last_synced_at ?? null,
        used_static_fallback: true,
        error_kind: classifyDiscoveryError(error, extractStatus(error)),
      });
    }
  }
  const modelTestMatch = pathname.match(
    /^\/api\/models\/([^/]+)\/models\/test$/,
  );
  if (modelTestMatch && method === "POST") {
    const providerId = decodeURIComponent(modelTestMatch[1]!);
    const rec = store.getById(providerId);
    if (!rec) return detail(`Provider '${providerId}' not found.`, 404);
    const body = await readJsonBody(req);
    const modelId = typeof body.model_id === "string" ? body.model_id : "";
    const settings = settingsFromRecord(rec);
    let raw;
    try {
      raw = await checkModelConnection(settings, rec, modelId, fetchFn);
    } catch (exc) {
      return detail(exc instanceof Error ? exc.message : String(exc), 404);
    }
    const result = classifyModelCheck(
      raw.success,
      raw.message,
      raw.httpStatus ?? null,
      raw.errorKind ?? null,
      raw.verification ?? "unverified",
    );
    store.applyAvailability(providerId, modelId.trim(), result);
    return json({
      success: result.success,
      message: result.success
        ? "Model connection successful"
        : `Model connection failed: ${result.message}`,
      status: result.status,
      http_status: result.http_status,
      retryable: result.retryable,
      checked_at: result.checked_at,
      verification: result.verification,
    });
  }
  const modelPath = (name: string) =>
    new RegExp("^/api/models/([^/]+)/models/(.+)/" + name + "$");
  const probeMatch = pathname.match(modelPath("probe-multimodal"));
  if (probeMatch && method === "POST") {
    const providerId = decodeURIComponent(probeMatch[1]!);
    const modelId = decodeURIComponent(probeMatch[2]!);
    const rec = store.getById(providerId);
    if (!rec) return detail(`Provider '${providerId}' not found`, 404);
    const model =
      store.getModelInfo(rec, modelId) ??
      store.getDiscoveredModelInfo(rec, modelId) ??
      store.discoveryCandidates(rec).find((m) => m.id === modelId);
    if (model && model.model_type !== undefined && model.model_type !== "chat")
      return detail(`Model '${modelId}' is not a chat model`, 400);
    const settings = settingsFromRecord(rec);
    const result = await probeMultimodal(settings, modelId, fetchFn);
    store.applyProbeResult(providerId, modelId, result);
    return json(result);
  }
  const capabilityProbeMatch = pathname.match(modelPath("probe-capabilities"));
  if (capabilityProbeMatch && method === "POST") {
    const providerId = decodeURIComponent(capabilityProbeMatch[1]!);
    const modelId = decodeURIComponent(capabilityProbeMatch[2]!);
    const rec = store.getById(providerId);
    if (!rec) return detail(`Provider '${providerId}' not found`, 404);
    const model =
      store.getModelInfo(rec, modelId) ??
      store.getDiscoveredModelInfo(rec, modelId) ??
      store.discoveryCandidates(rec).find((m) => m.id === modelId);
    if (model && model.model_type !== undefined && model.model_type !== "chat")
      return detail(`Model '${modelId}' is not a chat model`, 400);
    const settings = settingsFromRecord(rec);
    let preset: ReturnType<typeof effectivePreset> | undefined;
    try {
      preset = effectivePreset(rec);
    } catch {
      preset = undefined;
    }
    const adapter = preset ? nativeSearch(preset, modelId, "native") : null;
    const result = await probeCapabilities(settings, modelId, fetchFn, adapter);
    store.applyCapabilityResult(providerId, modelId, result);
    return json(result);
  }
  const modelConfigMatch = pathname.match(modelPath("config"));
  if (modelConfigMatch && method === "PUT") {
    const providerId = decodeURIComponent(modelConfigMatch[1]!);
    const modelId = decodeURIComponent(modelConfigMatch[2]!);
    const body = await readJsonBody(req);
    try {
      const { rec, error } = store.updateModelConfig(providerId, modelId, body);
      if (!rec)
        return detail(
          error === "model_not_found"
            ? `Model '${providerId}/${modelId}' not found`
            : `Provider '${providerId}' not found.`,
          404,
        );
      return json(store.toProviderInfo(rec));
    } catch (exc) {
      return detail(exc instanceof Error ? exc.message : String(exc), 404);
    }
  }
  const poolItemMatch = pathname.match(modelPath("pool"));
  if (poolItemMatch && method === "PUT") {
    const providerId = decodeURIComponent(poolItemMatch[1]!);
    const modelId = decodeURIComponent(poolItemMatch[2]!);
    const body = await readJsonBody(req);
    const selected =
      body.selected === null || body.selected === undefined
        ? null
        : body.selected === true;
    const { rec, error } = store.updateModelPool(providerId, modelId, {
      selected,
      seen: body.seen === true,
    });
    if (!rec) return detail(error ?? "Provider not found", 400);
    return json(store.toProviderInfo(rec));
  }
  const visibilityMatch = pathname.match(modelPath("visibility"));
  if (visibilityMatch && method === "PUT") {
    const providerId = decodeURIComponent(visibilityMatch[1]!);
    const modelId = decodeURIComponent(visibilityMatch[2]!);
    const body = await readJsonBody(req);
    const { rec, error } = store.setModelHidden(
      providerId,
      modelId,
      body.hidden === true,
    );
    if (!rec)
      return detail(
        error === "not_found"
          ? `Provider '${providerId}' not found.`
          : (error ?? "Provider not found"),
        404,
      );
    return json(store.toProviderInfo(rec));
  }
  const poolSelectionMatch = pathname.match(
    /^\/api\/models\/([^/]+)\/pool\/selection$/,
  );
  if (poolSelectionMatch && method === "PUT") {
    const providerId = decodeURIComponent(poolSelectionMatch[1]!);
    const body = await readJsonBody(req);
    if (typeof body.selected !== "boolean")
      return detail("selected must be a boolean", 422);
    const { rec, error } = store.poolSelection(providerId, body.selected);
    if (!rec) return detail(error ?? "Provider not found", 400);
    return json(store.toProviderInfo(rec));
  }
  const addModelMatch = pathname.match(/^\/api\/models\/([^/]+)\/models$/);
  if (addModelMatch && method === "POST") {
    const providerId = decodeURIComponent(addModelMatch[1]!);
    const body = await readJsonBody(req);
    const rec0 = store.getById(providerId);
    if (!rec0) return detail(`Provider '${providerId}' not found.`, 404);
    const modelId = typeof body.id === "string" ? body.id.trim() : "";
    if (!modelId) return detail("Model ID cannot be empty", 422);
    const discovered = store
      .discoveryCandidates(rec0)
      .find((m) => m.id.trim() === modelId);
    if (
      discovered &&
      (discovered.availability_status === "permission_denied" ||
        discovered.availability_status === "model_not_found" ||
        discovered.availability_status === "incompatible_api")
    ) {
      const reason =
        discovered.availability_message ?? discovered.availability_status;
      return detail(`Model '${modelId}' cannot be added: ${reason}`, 409);
    }
    let model: ModelInfo;
    if (discovered) {
      model = { ...structuredClone(discovered) };
      model.id = modelId;
      model.name =
        typeof body.name === "string" && body.name
          ? body.name
          : discovered.name;
      model.source = "user";
      for (const [k, v] of Object.entries(body)) {
        if (k === "id" || k === "name") continue;
        (model as Record<string, unknown>)[k] = v;
      }
      if (body.model_type !== undefined)
        model.model_type = String(body.model_type);
    } else {
      model = body as ModelInfo;
    }
    if (body.model_type !== undefined) {
      const overrides = Array.isArray(model.config_overrides)
        ? (model.config_overrides as string[])
        : [];
      model.config_overrides = [...overrides, "model_type"];
    }
    const { rec, error } = store.addModelChecked(providerId, model);
    if (!rec) return detail(`Provider '${providerId}' not found.`, 404);
    if (error) return detail(error, 409);
    return json(store.toProviderInfo(rec), 201);
  }
  const deleteModelMatch = pathname.match(
    /^\/api\/models\/([^/]+)\/models\/(.+)$/,
  );
  if (deleteModelMatch && method === "DELETE") {
    const providerId = decodeURIComponent(deleteModelMatch[1]!);
    const modelId = decodeURIComponent(deleteModelMatch[2]!);
    const rec0 = store.getById(providerId);
    if (!rec0) return detail(`Provider '${providerId}' not found.`, 400);
    const error = store.deleteModel(providerId, modelId);
    if (error) return detail(error, 400);
    const rec = store.getById(providerId);
    if (!rec) return detail(`Provider '${providerId}' not found.`, 400);
    return json(store.toProviderInfo(rec));
  }
  void normalizeProviderId;
  return null;
}
function applyDiscoveryDryRun(
  rec: StoredProvider,
  fetched: ModelInfo[],
  syncedAt: string,
  store: ProviderStore,
): ModelInfo[] {
  const removed = new Set(
    Array.isArray(rec.removed_model_ids)
      ? (rec.removed_model_ids as string[])
      : [],
  );
  const byId = new Map<string, ModelInfo>();
  for (const remote of fetched) {
    if (removed.has(remote.id)) continue;
    const card: ModelInfo = {
      ...structuredClone(remote),
      name: remote.name || remote.id,
      source: "discovered",
      discovered_at: syncedAt,
      discovery_origin: "api",
    };
    if (!byId.has(card.id)) byId.set(card.id, card);
  }
  if (rec.merge_with_catalog === true) {
    for (const m of store.discoveryCandidates(rec)) {
      if (removed.has(m.id)) continue;
      const existing = byId.get(m.id);
      if (existing) existing.discovery_origin = "both";
      else if (!byId.has(m.id)) {
        const card = structuredClone(m);
        card.discovery_origin = "catalog";
        card.source = "discovered";
        byId.set(m.id, card);
      }
    }
  }
  return [...byId.values()];
}

void sanitizeConnectionMessage;
