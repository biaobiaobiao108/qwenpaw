// Port of the model-selection half of services/session_thinking.py
// (thinking-preference application lands with the builder slice).
import {
  resolveModelSlotOverride,
  type ProviderManagerSlotLike,
} from "../providers/model-selection.ts";
import type { ModelSlot, StoredProvider } from "../providers/store.ts";
import type { ProviderStore } from "../providers/store.ts";
import { withCatalogThinkingControl } from "../providers/store.ts";
import {
  controlFromModel,
  defaultPreference,
  defaultThinkingControl,
  modelDefaultThinking,
  parseThinkingPreference,
  preferenceToWire,
  resolveThinking,
  type ThinkingControl,
  type ThinkingPreference,
} from "../providers/thinking.ts";

export interface ChatLike {
  meta?: Record<string, unknown> | null;
  session_id?: string;
  channel?: string;
  user_id?: string | null;
  [key: string]: unknown;
}

export interface ChatManagerLike {
  getChatIdBySession(
    sessionId: string,
    channel: string,
    userId?: string | null,
  ): Promise<string | null>;
  getChat(chatId: string): Promise<ChatLike | null>;
}

export function sessionModel(
  meta: Record<string, unknown> | null | undefined,
): ModelSlot | null {
  const runtimeContext = meta?.["runtime_context"] as
    Record<string, unknown> | undefined;
  const raw = runtimeContext?.["model"];
  if (raw === null || raw === undefined) return null;
  return resolveModelSlotOverride(raw);
}

export function selectChatModel(
  meta?: Record<string, unknown> | null,
  opts: { modelOverride?: unknown } = {},
): [ModelSlot | null, string | null] {
  const selected = resolveModelSlotOverride(opts.modelOverride);
  if (selected && selected.provider_id && selected.model) {
    return [selected, "request"];
  }
  const fromSession = sessionModel(meta ?? null);
  return [fromSession, fromSession ? "session" : null];
}

function requestValues(source: unknown): Record<string, unknown> {
  if (source !== null && typeof source === "object" && !Array.isArray(source)) {
    if (
      "request_context" in source ||
      "channel" in source ||
      "meta" in source
    ) {
      return source as Record<string, unknown>;
    }
    return {
      request_context: (source as Record<string, unknown>)["request_context"],
      channel: (source as Record<string, unknown>)["channel"],
      user_id: (source as Record<string, unknown>)["user_id"],
    };
  }
  return {};
}

export async function getSessionChat(
  ctx: {
    workspace?: { chatManager?: ChatManagerLike | null } | null;
    request?: unknown;
    payload?: unknown;
    sessionId?: string;
    session_id?: string;
    userId?: string | null;
    user_id?: string | null;
  },
  chat?: ChatLike | null,
): Promise<ChatLike | null> {
  const manager = ctx.workspace?.chatManager ?? null;
  const request = ctx.request ?? ctx.payload;
  const values = requestValues(request);
  const meta = values["meta"] as Record<string, unknown> | undefined;
  const requestContext =
    (values["request_context"] as Record<string, unknown> | undefined) ??
    (meta?.["request_context"] as Record<string, unknown> | undefined) ??
    {};
  const spawned = requestContext["_spawn_subagent"];
  if (chat && !spawned) return chat;
  let sessionId =
    ctx.sessionId ?? ctx.session_id ?? chat?.session_id ?? undefined;
  if (!manager || !sessionId) return null;
  let channel =
    (values["channel"] as string | undefined) ??
    (values["channel_id"] as string | undefined) ??
    chat?.channel ??
    "console";
  let userId =
    (values["user_id"] as string | undefined) ??
    (values["sender_id"] as string | undefined) ??
    ctx.userId ??
    ctx.user_id ??
    chat?.user_id ??
    null;
  if (spawned) {
    sessionId =
      (requestContext["parent_session_id"] as string | undefined) ?? sessionId;
    channel = (requestContext["channel"] as string | undefined) ?? channel;
    userId = (requestContext["user_id"] as string | undefined) ?? userId;
  }
  const chatId = await manager.getChatIdBySession(
    String(sessionId),
    String(channel),
    userId ?? undefined,
  );
  if (!chatId) return null;
  return manager.getChat(chatId);
}

export type { ProviderManagerSlotLike };

export function sessionPreference(
  meta: Record<string, unknown> | null | undefined,
  modelKey = "",
): ThinkingPreference | null {
  const runtimeContext = meta?.["runtime_context"] as
    Record<string, unknown> | undefined;
  const settings = runtimeContext?.["thinking"] as
    Record<string, unknown> | undefined;
  const raw = settings?.[modelKey];
  if (raw === null || raw === undefined) return null;
  return parseThinkingPreference(raw);
}

// Catalog-enriched model lookup for records loaded outside the
// provider routes (builder). Stored declarations win; catalog
// declarations fill gaps for discovered/preset models.
export function findModelWithCatalog(
  rec: StoredProvider,
  modelId: string,
): Record<string, unknown> | null {
  const lists = [rec.models, rec.extra_models, rec.discovered_models];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    const found = list.find(
      (m) => m && typeof m === "object" && String(m.id ?? "") === modelId,
    );
    if (found) {
      return withCatalogThinkingControl(
        rec,
        found as Parameters<typeof withCatalogThinkingControl>[1],
      ) as Record<string, unknown>;
    }
  }
  return null;
}

// Effective thinking for an actual request. Mirrors thinkingView's
// tail (session override, then agent profile, then model default)
// against the record the builder already loaded, so the wire value
// matches what the settings endpoints display.
export function effectiveThinkingForSlot(args: {
  profile: Record<string, unknown>;
  slot: ModelSlot;
  record: StoredProvider;
  meta?: Record<string, unknown> | null;
  pendingThinking?: ThinkingPreference | null;
  findModel?: (
    rec: StoredProvider,
    modelId: string,
  ) => Record<string, unknown> | null;
}): { preference: ThinkingPreference; control: ThinkingControl } {
  const { profile, slot, record } = args;
  const find = args.findModel ?? findModelWithCatalog;
  const model = find(record, slot.model);
  const control = controlFromModel(model);
  const modelKey = `${slot.provider_id}:${slot.model}`;
  const pending = args.pendingThinking ?? null;
  const fromMeta = sessionPreference(args.meta ?? null, modelKey);
  const override = pending && pending.level !== "inherit" ? pending : fromMeta;
  const inherited: ThinkingPreference = {
    level:
      typeof profile["thinking_level"] === "string"
        ? (profile["thinking_level"] as ThinkingPreference["level"])
        : "inherit",
    budget_tokens:
      typeof profile["thinking_budget"] === "number"
        ? profile["thinking_budget"]
        : null,
  };
  const requested =
    override && override.level !== "inherit" ? override : inherited;
  const [resolved] = resolveThinking(requested, control);
  let effective = resolved;
  if (effective.level === "inherit" && model) {
    const modelDefault = modelDefaultFor(
      record as unknown as Record<string, unknown>,
      model,
      control,
    );
    if (modelDefault.level !== "inherit") effective = modelDefault;
  }
  return { preference: effective, control };
}

export interface ThinkingViewDeps {
  providerStore?: ProviderStore;
  findModel?: (
    rec: StoredProvider,
    modelId: string,
  ) => Record<string, unknown> | null;
}

export interface ThinkingViewArgs {
  profile: Record<string, unknown>;
  override?: ThinkingPreference | null;
  modelOverride?: ModelSlot | null;
  meta?: Record<string, unknown> | null;
  deps: ThinkingViewDeps;
}

function deepMergeParams(
  base: Record<string, unknown>,
  extra: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(extra)) {
    const current = out[key];
    if (
      typeof value === "object" &&
      value !== null &&
      !Array.isArray(value) &&
      typeof current === "object" &&
      current !== null &&
      !Array.isArray(current)
    ) {
      out[key] = deepMergeParams(
        current as Record<string, unknown>,
        value as Record<string, unknown>,
      );
    } else {
      out[key] = value;
    }
  }
  return out;
}

function modelDefaultFor(
  rec: Record<string, unknown>,
  model: Record<string, unknown>,
  control: ThinkingControl,
): ThinkingPreference {
  try {
    const providerParams =
      typeof rec["generate_kwargs"] === "object" &&
      rec["generate_kwargs"] !== null &&
      !Array.isArray(rec["generate_kwargs"])
        ? (rec["generate_kwargs"] as Record<string, unknown>)
        : {};
    const modelParams =
      typeof model["generate_kwargs"] === "object" &&
      model["generate_kwargs"] !== null &&
      !Array.isArray(model["generate_kwargs"])
        ? (model["generate_kwargs"] as Record<string, unknown>)
        : {};
    const params = deepMergeParams(providerParams, modelParams);
    const nativeAnthropic = rec["chat_model"] === "AnthropicChatModel";
    return modelDefaultThinking(params, control, {
      defaultEnabled:
        typeof model["thinking_enabled"] === "boolean"
          ? model["thinking_enabled"]
          : null,
      defaultEffort:
        typeof model["reasoning_effort"] === "string"
          ? model["reasoning_effort"]
          : null,
      defaultBudget:
        typeof model["thinking_budget"] === "number"
          ? model["thinking_budget"]
          : null,
      nativeAnthropic,
    });
  } catch {
    return defaultPreference();
  }
}

function decisionModelConfigured(
  profile: Record<string, unknown>,
  deps: ThinkingViewDeps,
): boolean {
  if ((profile["backend"] ?? "qwenpaw") !== "qwenpaw") return false;
  const store = deps.providerStore;
  const raw = profile["decision_model"];
  const slot = resolveModelSlotOverride(raw);
  const effective = slot ?? store?.loadActiveModel("decision") ?? null;
  if (!store || !effective) return false;
  const rec = store.getById(effective.provider_id);
  if (!rec) return false;
  const model = deps.findModel?.(rec, effective.model) ?? null;
  if (!model) return false;
  const mt =
    typeof model["model_type"] === "string" ? model["model_type"] : "chat";
  return mt === "decision";
}

// thinking_view port. Python resolves the slot through the live
// ProviderManager; TS reads the same state through ProviderStore
// (per-agent active_model, then the global chat default, with the
// disabled-provider fallback only for agent-owned slots).
export function thinkingView(args: ThinkingViewArgs): Record<string, unknown> {
  const { profile, deps } = args;
  const store = deps.providerStore;
  let modelSource: string = args.modelOverride
    ? "session"
    : profile["active_model"]
      ? "agent"
      : "global";
  const agentSlot = resolveModelSlotOverride(profile["active_model"]);
  const slot =
    args.modelOverride ?? agentSlot ?? store?.loadActiveModel("chat") ?? null;
  const inherited: ThinkingPreference = {
    level:
      typeof profile["thinking_level"] === "string"
        ? (profile["thinking_level"] as ThinkingPreference["level"])
        : "inherit",
    budget_tokens:
      typeof profile["thinking_budget"] === "number"
        ? profile["thinking_budget"]
        : null,
  };
  if (args.modelOverride && inherited.level !== "inherit") {
    const agentDefaultSlot =
      agentSlot ?? store?.loadActiveModel("chat") ?? null;
    const same =
      agentDefaultSlot !== null &&
      agentDefaultSlot.provider_id === args.modelOverride.provider_id &&
      agentDefaultSlot.model === args.modelOverride.model;
    if (!same) {
      inherited.level = "inherit";
      inherited.budget_tokens = null;
    }
  }
  let providerId: string | null = null;
  let modelName: string | null = null;
  let contextSize: number | null = null;
  let control: ThinkingControl = defaultThinkingControl();
  if ((profile["backend"] ?? "qwenpaw") === "qwenpaw" && slot && store) {
    let rec = store.getById(slot.provider_id);
    let resolvedSlot = slot;
    const fromAgent = !args.modelOverride && agentSlot !== null;
    if (rec && rec["enabled"] === false && fromAgent) {
      const fallback = store.loadActiveModel("chat");
      const fallbackRec = fallback ? store.getById(fallback.provider_id) : null;
      if (fallback && fallbackRec && fallbackRec["enabled"] !== false) {
        rec = fallbackRec;
        resolvedSlot = fallback;
        modelSource = "global";
      } else {
        rec = null;
      }
    }
    if (rec && rec["enabled"] !== false) {
      const model = deps.findModel?.(rec, resolvedSlot.model) ?? null;
      const mt =
        model && typeof model["model_type"] === "string"
          ? model["model_type"]
          : "chat";
      if (model && mt !== "decision") {
        providerId = resolvedSlot.provider_id;
        modelName = resolvedSlot.model;
        control = controlFromModel(model);
        contextSize =
          typeof model["max_input_length"] === "number"
            ? model["max_input_length"]
            : null;
      }
    }
  }
  const modelKey = providerId && modelName ? `${providerId}:${modelName}` : "";
  let override = args.override ?? null;
  if (override === null && args.meta) {
    override = sessionPreference(args.meta, modelKey);
  }
  const requested =
    override && override.level !== "inherit" ? override : inherited;
  const [resolved, reason] = resolveThinking(requested, control);
  let effective = resolved;
  if (effective.level === "inherit" && providerId && store) {
    const rec = store.getById(providerId);
    const model = rec ? (deps.findModel?.(rec, modelName!) ?? null) : null;
    if (rec && model) {
      const modelDefault = modelDefaultFor(rec, model, control);
      if (modelDefault.level !== "inherit") effective = modelDefault;
    }
  }
  return {
    decision_model_configured: decisionModelConfigured(profile, deps),
    model_source: modelSource,
    model: modelName,
    model_name:
      providerId && store
        ? (() => {
            const rec = store.getById(providerId);
            const model = rec
              ? (deps.findModel?.(rec, modelName!) ?? null)
              : null;
            return model && typeof model["name"] === "string"
              ? model["name"]
              : modelName;
          })()
        : null,
    provider_id: providerId,
    model_key: modelKey,
    effective_max_input_length: contextSize,
    control,
    value: preferenceToWire(override ?? defaultPreference()),
    effective: preferenceToWire(effective),
    source:
      override && override.level !== "inherit"
        ? "session"
        : inherited.level !== "inherit"
          ? "agent"
          : "model",
    reason,
  };
}
