// Only fields present in the packaged catalog JSON are typed
// strictly; the rest pass through as catalog data.

export type ModelType = "chat" | "embedding" | "rerank" | string;
export type ModelSource = "builtin" | "discovered" | "user";
export type AvailabilityStatus =
  | "available"
  | "permission_denied"
  | "model_not_found"
  | "incompatible_api"
  | "rate_limited"
  | "transient_error"
  | "unverified";

export interface ModelInfo {
  id: string;
  name: string;
  model_type?: ModelType;
  released_at?: string | null;
  supports_multimodal?: boolean | null;
  supports_image?: boolean | null;
  supports_video?: boolean | null;
  supports_audio?: boolean | null;
  supports_tool_calling?: boolean | null;
  probe_source?: string | null;
  supports_native_search?: boolean | null;
  native_search_adapter?: string | null;
  capability_checked_at?: string | null;
  is_free?: boolean;
  is_recommended?: boolean;
  source?: ModelSource;
  discovered_at?: string | null;
  discovery_origin?: "api" | "catalog" | "both" | null;
  availability_status?: AvailabilityStatus;
  availability_message?: string | null;
  availability_http_status?: number | null;
  availability_retryable?: boolean | null;
  availability_checked_at?: string | null;
  availability_verification?: string | null;
  remote_missing?: boolean;
  requires_paid_confirmation?: boolean;
  auto_enabled?: boolean;
  billing_source?: string | null;
  billing_checked_at?: string | null;
  pricing?: unknown;
  max_input_length_auto_detected?: number | null;
  max_input_length_configured?: boolean;
  max_output_length_source?: string | null;
  max_output_length_updated_at?: string | null;
  thinking_control?: unknown;
  template_id?: string | null;
  max_input_length?: number | null;
  max_output_length?: number | null;
  input_token_limit?: number | null;
  billing?: string | null;
  config_overrides?: unknown[];
  generate_kwargs?: Record<string, unknown>;
  relay_reasoning?: boolean;
  capability_provenance?: Record<string, unknown> | null;
  [extra: string]: unknown;
}

export interface CatalogProviderFile {
  api_urls?: string[];
  remote_id?: string;
  protocols?: Record<string, string>;
  template_owner?: boolean;
  template_model_ids?: string[] | null;
  template_families?: string[];
  default_model_ids?: string[] | null;
  models?: ModelInfo[];
}

export const DEFAULT_MODEL_CONTEXT_WINDOW = 128 * 1024;

function positiveNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : null;
}

export function resolveRecordModelInfo(
  record: Readonly<Record<string, unknown>>,
  modelId: string,
  presetModels: readonly ModelInfo[] = [],
): ModelInfo | null {
  const removed = new Set(
    Array.isArray(record["removed_model_ids"])
      ? record["removed_model_ids"].filter(
          (value): value is string => typeof value === "string",
        )
      : [],
  );
  if (removed.has(modelId)) return null;
  const lists = [
    record["extra_models"],
    record["models"],
    record["discovered_models"],
    presetModels,
  ];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (
        typeof item === "object" &&
        item !== null &&
        String((item as ModelInfo).id ?? "") === modelId
      ) {
        return item as ModelInfo;
      }
    }
  }
  return null;
}

export function effectiveModelContextWindow(
  model: ModelInfo | Readonly<Record<string, unknown>> | null | undefined,
  fallback = DEFAULT_MODEL_CONTEXT_WINDOW,
): number {
  if (!model) return fallback;
  const values = model as Readonly<Record<string, unknown>>;
  const configuredMax = positiveNumber(values["max_input_length"]);
  if (
    values["max_input_length_configured"] === true &&
    configuredMax !== null
  ) {
    return configuredMax;
  }
  return (
    positiveNumber(values["max_input_length_auto_detected"]) ??
    configuredMax ??
    positiveNumber(values["automatic_max_input_length"]) ??
    fallback
  );
}
