import {
  BUILTIN_PROVIDERS,
  type ProviderPreset,
  type ProviderProtocol,
} from "../providers/provider-catalog.ts";
import type { ModelSlot, StoredProvider } from "../providers/store.ts";
import type { Tool } from "../agentscope/toolkit.ts";
import type { ToolDescriptor } from "./tool-registry.ts";

const PORTABILITY_MAX_ITERS = 4000;

export type JsonRecord = Record<string, unknown>;

export function asRecord(value: unknown): JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : {};
}

export function asString(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

export function isCompleteSlot(
  slot: ModelSlot | null | undefined,
): slot is ModelSlot {
  return Boolean(slot?.provider_id && slot?.model);
}

export const MODE_PLUGINS_EXTRAS_KEY = "__mode_plugins__";

// Adapt a mode ToolDescriptor (plain function) to the toolkit Tool
// shape. Wire argument names and the JSON schema come from
// descriptor metadata (wireKeys / parameters) set by the mode.
export function modeToolToTool(desc: ToolDescriptor): Tool {
  const wireKeys = (desc.metadata["wireKeys"] as string[] | undefined) ?? [];
  const parameters = (desc.metadata["parameters"] as
    Record<string, unknown> | undefined) ?? { type: "object", properties: {} };
  const func = desc.func as (...args: unknown[]) => unknown;
  return {
    name: desc.name,
    description: desc.description,
    parameters,
    execute: async (input: Record<string, unknown>) => {
      const out = await func(...wireKeys.map((k) => input[k]));
      return out as string;
    },
  };
}

export function parseModelSlot(value: unknown): ModelSlot | null {
  if (typeof value === "string") {
    const idx = value.indexOf(":");
    if (idx > 0) {
      const providerId = value.slice(0, idx).trim();
      const model = value.slice(idx + 1).trim();
      if (providerId && model) return { provider_id: providerId, model };
    }
    if (value) {
      console.warn(
        `Ignoring invalid model_slot_override string: ${JSON.stringify(value)}`,
      );
    }
    return null;
  }
  const rec = asRecord(value);
  const providerId = asString(rec.provider_id);
  const model = asString(rec.model);
  if (providerId && model) return { provider_id: providerId, model };
  return null;
}

export function selectPrimaryModel(
  agentModel: unknown,
  opts: {
    defaultModel?: ModelSlot | null;
    requestModel?: ModelSlot | null;
  } = {},
): ModelSlot | null {
  if (isCompleteSlot(opts.requestModel)) return opts.requestModel;
  const parsed = parseModelSlot(agentModel);
  if (parsed) return parsed;
  // An incomplete saved slot stays selected in Python so callers can
  // report the invalid configuration instead of silently switching.
  const raw = asRecord(agentModel);
  if (raw.provider_id !== undefined || raw.model !== undefined) {
    return {
      provider_id: typeof raw.provider_id === "string" ? raw.provider_id : "",
      model: typeof raw.model === "string" ? raw.model : "",
    };
  }
  return opts.defaultModel ?? null;
}

export function requestModelOverrideRaw(request: unknown): unknown {
  const rec = asRecord(request);
  if (rec.model_slot_override !== undefined && rec.model_slot_override !== null)
    return rec.model_slot_override;
  const context =
    asRecord(rec.request_context).model_slot_override !== undefined
      ? rec.request_context
      : asRecord(rec.meta).request_context;
  return asRecord(context).model_slot_override;
}

export function resolveReactIterations(
  configured: number,
  requestContext: JsonRecord,
): number {
  const requested = requestContext.max_react_iterations;
  if (
    requestContext.source !== "portability_adaptation" ||
    typeof requested !== "number" ||
    !Number.isInteger(requested) ||
    requested < 1
  ) {
    return configured;
  }
  return Math.max(configured, Math.min(requested, PORTABILITY_MAX_ITERS));
}

export function resolveConfiguredIterations(profile: JsonRecord): number {
  const running = asRecord(profile.running);
  const loop = asRecord(running.loop);
  const iteration = asRecord(loop.iteration);
  if (
    typeof iteration.max_iterations === "number" &&
    Number.isInteger(iteration.max_iterations)
  ) {
    return iteration.max_iterations;
  }
  if (
    typeof running.max_iters === "number" &&
    Number.isInteger(running.max_iters)
  ) {
    return running.max_iters;
  }
  return 100;
}

export function protocolForChatModel(
  chatModel: string | null,
): ProviderProtocol {
  if (chatModel === "AnthropicChatModel") return "anthropic";
  if (chatModel === "OpenAIResponseModel") return "openai_responses";
  return "openai_chat";
}

export function effectivePreset(record: StoredProvider): ProviderPreset {
  const builtin = BUILTIN_PROVIDERS.find((p) => p.id === record.id);
  const chatModel =
    typeof record.chat_model === "string" ? record.chat_model : null;
  const protocol =
    builtin && chatModel === null
      ? builtin.protocol
      : protocolForChatModel(chatModel ?? builtin?.chatModel ?? null);
  const baseUrl =
    typeof record.base_url === "string" && record.base_url
      ? record.base_url
      : (builtin?.baseUrl ?? "");
  if (builtin) {
    return {
      ...builtin,
      baseUrl: builtin.freezeUrl ? builtin.baseUrl : baseUrl,
      protocol,
      ...(chatModel ? { chatModel } : {}),
    };
  }
  return {
    id: String(record.id),
    name:
      typeof record.name === "string" && record.name
        ? record.name
        : String(record.id),
    baseUrl,
    apiKeyPrefix:
      typeof record.api_key_prefix === "string" ? record.api_key_prefix : "",
    protocol,
    providerGroup:
      typeof record.provider_group === "string" ? record.provider_group : "",
    providerGroupName:
      typeof record.provider_group_name === "string"
        ? record.provider_group_name
        : "",
    providerVariant:
      typeof record.provider_variant === "string"
        ? record.provider_variant
        : "",
    supportModelDiscovery: false,
    freezeUrl: false,
    requireApiKey: record.require_api_key !== false,
    ...(chatModel ? { chatModel } : {}),
    models: [],
  };
}

// Python AgentBuilder._get_memory_manager: manager travels on the
