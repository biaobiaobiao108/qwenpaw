import { describe, expect, test } from "bun:test";
import {
  controlFromModel,
  modelDefaultThinking,
  parseThinkingControl,
  parseThinkingPreference,
  resolveThinking,
} from "./thinking.ts";

describe("thinking preferences", () => {
  test("budget mode requires budget_tokens exclusively", () => {
    expect(parseThinkingPreference({ level: "budget" })).toBeNull();
    expect(
      parseThinkingPreference({ level: "high", budget_tokens: 10 }),
    ).toBeNull();
    expect(
      parseThinkingPreference({ level: "budget", budget_tokens: 512 }),
    ).toEqual({ level: "budget", budget_tokens: 512 });
    expect(parseThinkingPreference({})).toEqual({
      level: "inherit",
      budget_tokens: null,
    });
    expect(parseThinkingPreference({ level: "nope" })).toBeNull();
  });

  test("invalid control cards fall back to unknown", () => {
    expect(parseThinkingControl({ kind: "effort", efforts: [] }).kind).toBe(
      "unknown",
    );
    expect(
      parseThinkingControl({ kind: "budget", budget_min: 10, budget_max: 5 })
        .kind,
    ).toBe("unknown");
    expect(
      parseThinkingControl({
        kind: "effort",
        efforts: ["high"],
        budget_default: 5,
      }).kind,
    ).toBe("unknown");
    expect(controlFromModel(null).kind).toBe("unknown");
  });

  test("resolve adapts efforts and budgets with reasons", () => {
    const effort = parseThinkingControl({
      kind: "effort",
      efforts: ["low", "high"],
    });
    const [adapted, reason] = resolveThinking(
      { level: "medium", budget_tokens: null },
      effort,
    );
    expect(adapted.level).toBe("low");
    expect(reason).toBe("adapted");
    const [budgeted] = resolveThinking(
      { level: "budget", budget_tokens: 99999 },
      parseThinkingControl({
        kind: "budget",
        budget_min: 1024,
        budget_max: 8192,
      }),
    );
    expect(budgeted).toEqual({ level: "budget", budget_tokens: 8192 });
    const [unknown, unknownReason] = resolveThinking(
      { level: "high", budget_tokens: null },
      parseThinkingControl({ kind: "unknown" }),
    );
    expect(unknown.level).toBe("inherit");
    expect(unknownReason).toBe("unknown");
  });

  test("model defaults read params before metadata", () => {
    const control = parseThinkingControl({
      kind: "effort",
      efforts: ["low", "high"],
    });
    expect(modelDefaultThinking({ reasoning_effort: "high" }, control)).toEqual(
      { level: "high", budget_tokens: null },
    );
    expect(
      modelDefaultThinking({}, control, { defaultEnabled: false }),
    ).toEqual({ level: "off", budget_tokens: null });
    expect(modelDefaultThinking({ disable_thinking: true }, control)).toEqual({
      level: "off",
      budget_tokens: null,
    });
  });
});
