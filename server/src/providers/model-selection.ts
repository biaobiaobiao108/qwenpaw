// Port of providers/model_selection.py. ContextVar becomes
// AsyncLocalStorage; ModelSlotConfig becomes the plain ModelSlot.
import { AsyncLocalStorage } from "node:async_hooks";
import type { ModelSlot } from "./store.ts";

const runtimeModel = new AsyncLocalStorage<unknown>();

export function runWithRuntimeModel<T>(model: unknown, fn: () => T): T {
  return runtimeModel.run(model, fn);
}

export function currentRuntimeModel(): unknown {
  return runtimeModel.getStore() ?? null;
}

export function resolveModelSlotOverride(override: unknown): ModelSlot | null {
  if (override === null || override === undefined) return null;
  if (typeof override === "string") {
    const idx = override.indexOf(":");
    if (idx !== -1) {
      const providerId = override.slice(0, idx).trim();
      const modelName = override.slice(idx + 1).trim();
      if (providerId && modelName)
        return { provider_id: providerId, model: modelName };
    }
    console.warn(`Ignoring invalid model_slot_override string: ${override}`);
    return null;
  }
  if (typeof override === "object") {
    const rec = override as Record<string, unknown>;
    const providerId = rec["provider_id"];
    const model = rec["model"];
    // ModelSlotConfig.model_validate requires string fields if present;
    // missing fields default to "" in Python.
    if (
      (providerId === undefined || typeof providerId === "string") &&
      (model === undefined || typeof model === "string")
    ) {
      return {
        provider_id: typeof providerId === "string" ? providerId : "",
        model: typeof model === "string" ? model : "",
      };
    }
    console.warn(
      `Ignoring invalid model_slot_override dict: ${JSON.stringify(override)}`,
    );
    return null;
  }
  console.warn(`Unsupported model_slot_override type: ${typeof override}`);
  return null;
}

export function currentModelSlot(): ModelSlot | null {
  const model = runtimeModel.getStore() as { model_key?: unknown } | undefined;
  const key = model?.model_key;
  if (typeof key === "string" && key.includes(":")) {
    return resolveModelSlotOverride(key);
  }
  return null;
}

export function isCompleteModelSlot(
  slot: ModelSlot | null | undefined,
): boolean {
  return Boolean(slot && slot.provider_id && slot.model);
}

export interface ProviderManagerSlotLike {
  getActiveModel(): ModelSlot | null;
  getProvider(providerId: string): { enabled: boolean } | null;
}

export function globalDefaultModelSlot(
  manager: ProviderManagerSlotLike,
): ModelSlot | null {
  return manager.getActiveModel();
}

export function resolveDisabledProviderFallback(
  manager: ProviderManagerSlotLike,
): [ModelSlot, { enabled: boolean }] | [null, null] {
  const fallbackSlot = globalDefaultModelSlot(manager);
  if (!isCompleteModelSlot(fallbackSlot)) return [null, null];
  const provider = manager.getProvider((fallbackSlot as ModelSlot).provider_id);
  if (!provider || !provider.enabled) return [null, null];
  return [fallbackSlot as ModelSlot, provider];
}

export function selectPrimaryModel(
  agentModel: ModelSlot | null | undefined,
  defaultModel?: ModelSlot | null,
  requestModel?: ModelSlot | null,
): ModelSlot | null | undefined {
  if (
    requestModel !== null &&
    requestModel !== undefined &&
    requestModel.provider_id &&
    requestModel.model
  )
    return requestModel;
  return agentModel ?? defaultModel;
}

export function requestModelOverride(request: unknown): unknown {
  if (request === null || request === undefined) return undefined;
  let override: unknown;
  let context: Record<string, unknown>;
  if (typeof request === "object" && !Array.isArray(request)) {
    const rec = request as Record<string, unknown>;
    override = rec["model_slot_override"];
    const meta = rec["meta"] as Record<string, unknown> | undefined;
    context =
      (rec["request_context"] as Record<string, unknown> | undefined) ??
      (meta?.["request_context"] as Record<string, unknown> | undefined) ??
      {};
  } else {
    const rec = request as Record<string, unknown>;
    override = rec["model_slot_override"];
    context = (rec["request_context"] as Record<string, unknown>) ?? {};
  }
  if (override === null || override === undefined) {
    override = context["model_slot_override"];
  }
  return override;
}
