import { describe, expect, test } from "bun:test";

import type { StoredProvider } from "../providers/store.ts";
import { effectiveThinkingForSlot } from "./session-thinking.ts";

function record(modelOverrides: Record<string, unknown>): StoredProvider {
  return {
    id: "custom",
    name: "Custom",
    base_url: "http://example.invalid/v1",
    api_key: "test",
    chat_model: "OpenAIChatModel",
    generate_kwargs: {},
    models: [
      {
        id: "group/test",
        name: "Group Test",
        thinking_control: {
          kind: "effort",
          efforts: ["low", "medium", "high"],
          supports_off: true,
          wire: "compat_effort",
        },
        ...modelOverrides,
      },
    ],
  } as unknown as StoredProvider;
}

const slot = { provider_id: "custom", model: "group/test" };

describe("effectiveThinkingForSlot", () => {
  test("model reasoning_effort becomes the default preference", () => {
    const result = effectiveThinkingForSlot({
      profile: {},
      slot,
      record: record({ reasoning_effort: "high" }),
    });
    expect(result.preference).toEqual({ level: "high", budget_tokens: null });
  });

  test("pending session thinking wins over model default", () => {
    const result = effectiveThinkingForSlot({
      profile: { thinking_level: "low" },
      slot,
      record: record({ reasoning_effort: "high" }),
      pendingThinking: { level: "low", budget_tokens: null },
    });
    expect(result.preference.level).toBe("low");
  });

  test("agent profile thinking_level applies when no session override", () => {
    const result = effectiveThinkingForSlot({
      profile: { thinking_level: "low" },
      slot,
      record: record({}),
    });
    expect(result.preference.level).toBe("low");
  });

  test("meta session thinking applies with model key", () => {
    const result = effectiveThinkingForSlot({
      profile: {},
      slot,
      record: record({}),
      meta: {
        runtime_context: {
          thinking: { "custom:group/test": { level: "high" } },
        },
      },
    });
    expect(result.preference.level).toBe("high");
  });

  test("unknown control keeps inherit so no wire param is sent", () => {
    const rec = record({});
    (rec.models as Record<string, unknown>[])[0]!.thinking_control = null;
    const result = effectiveThinkingForSlot({
      profile: { thinking_level: "high" },
      slot,
      record: rec,
    });
    expect(result.preference.level).toBe("inherit");
    expect(result.control.kind).toBe("unknown");
  });
});
