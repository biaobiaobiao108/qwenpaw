import type { ModelInfo } from "@/api/types";

export const DEFAULT_MODEL_CONTEXT_WINDOW = 128 * 1024;

function positiveNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : null;
}

export function effectiveModelContextWindow(
  model?: ModelInfo | null,
  fallback = DEFAULT_MODEL_CONTEXT_WINDOW,
): number {
  if (!model) return fallback;
  const values = model as unknown as Record<string, unknown>;
  const configuredMax = positiveNumber(values.max_input_length);
  if (model.max_input_length_configured === true && configuredMax !== null) {
    return configuredMax;
  }
  return (
    positiveNumber(values.max_input_length_auto_detected) ??
    configuredMax ??
    positiveNumber(values.automatic_max_input_length) ??
    fallback
  );
}
