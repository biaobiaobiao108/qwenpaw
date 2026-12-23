import { describe, expect, it } from "vitest";
import type { ModelInfo } from "@/api/types";
import { effectiveModelContextWindow } from "./modelContext";

function model(overrides: Partial<ModelInfo>): ModelInfo {
  return {
    id: "model",
    name: "Model",
    max_input_length: 0,
    supports_multimodal: null,
    supports_image: null,
    supports_video: null,
    generate_kwargs: {},
    relay_reasoning: false,
    thinking_enabled: null,
    thinking_budget: null,
    reasoning_effort: null,
    ...overrides,
  };
}

describe("effectiveModelContextWindow", () => {
  it("prefers explicit configuration over detected limits", () => {
    expect(
      effectiveModelContextWindow(
        model({
          max_input_length: 300_000,
          max_input_length_configured: true,
          max_input_length_auto_detected: 400_000,
        }),
      ),
    ).toBe(300_000);
  });

  it("uses the provider-discovered context window when unconfigured", () => {
    expect(
      effectiveModelContextWindow(
        model({ max_input_length_auto_detected: 400_000 }),
      ),
    ).toBe(400_000);
  });
});
