import { describe, expect, test } from "bun:test";
import { textMsg } from "../../agentscope/message.ts";
import {
  buildProactiveMemoryContext,
  createProactiveSession,
  disableProactiveSession,
  generateProactiveResponse,
  loadJsonSafely,
  shouldTriggerProactive,
  type ProactiveConfig,
  type ProactiveSessionDeps,
} from "./proactive.ts";

function cfg(partial: Partial<ProactiveConfig> = {}): ProactiveConfig {
  return {
    enabled: true,
    idleMinutes: 30,
    lastUserInteractionMs: 0,
    runningTaskId: null,
    modeEnabledTimeMs: 0,
    ...partial,
  };
}

describe("shouldTriggerProactive", () => {
  const now = 100 * 60000;
  test("idle below threshold does not trigger", () => {
    expect(shouldTriggerProactive(cfg(), now - 10 * 60000, now)).toBe(false);
  });
  test("idle at threshold triggers when mode age also passes", () => {
    expect(shouldTriggerProactive(cfg(), now - 30 * 60000, now)).toBe(true);
  });
  test("mode enabled recently blocks", () => {
    expect(
      shouldTriggerProactive(
        cfg({ modeEnabledTimeMs: now - 5 * 60000 }),
        now - 90 * 60000,
        now,
      ),
    ).toBe(false);
  });
  test("missing mode time triggers on idle alone", () => {
    expect(
      shouldTriggerProactive(
        cfg({ modeEnabledTimeMs: null }),
        now - 31 * 60000,
        now,
      ),
    ).toBe(true);
  });
});

describe("loadJsonSafely", () => {
  test("parses plain, fenced, and embedded objects", () => {
    expect(loadJsonSafely('{"a":1}')).toEqual({ a: 1 });
    expect(loadJsonSafely('```json\n{"a":2}\n```')).toEqual({ a: 2 });
    expect(loadJsonSafely('prefix {"a":3} suffix')).toEqual({ a: 3 });
    expect(loadJsonSafely("no json")).toBeNull();
    expect(loadJsonSafely(42)).toBeNull();
  });
});

function fakeDeps(
  overrides: Partial<ProactiveSessionDeps> = {},
): ProactiveSessionDeps {
  return {
    isBusy: async () => false,
    lastActivityMs: async () => 0,
    isLastMessageProactive: async () => false,
    buildMemoryContext: async () => "[SESSION CONTEXT]\n[user]: hi\n",
    runAgentTurn: async () => "",
    agentLanguage: "en",
    deliverViaHttp: async () => undefined,
    ...overrides,
  };
}

describe("generateProactiveResponse", () => {
  test("extracts tasks, stops at first success, delivers final message", async () => {
    const delivered: string[] = [];
    const prompts: string[] = [];
    let calls = 0;
    const deps = fakeDeps({
      deliverViaHttp: async (content) => {
        delivered.push(content);
      },
      runAgentTurn: async (prompt) => {
        prompts.push(prompt);
        calls += 1;
        if (calls === 1) {
          return JSON.stringify({
            tasks: [
              { task: "goal a", query: "query a", why: "because" },
              { task: "goal b", query: "query b", why: "also" },
            ],
          });
        }
        return "answer a [SUCCESS]";
      },
    });
    const result = await generateProactiveResponse(deps);
    expect(result).toBeNull();
    expect(calls).toBe(2);
    expect(prompts[0]).toContain("#Contexts:");
    expect(prompts[1]).toContain("query a");
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("answer a [SUCCESS]");
    expect(
      delivered[0]!.startsWith("Based on the following gathered information,"),
    ).toBe(true);
  });

  test("busy agent interrupts generation", async () => {
    const deps = fakeDeps({ isBusy: async () => true });
    expect(await generateProactiveResponse(deps)).toBeNull();
  });

  test("all queries failing still delivers last result data", async () => {
    const delivered: string[] = [];
    let calls = 0;
    const deps = fakeDeps({
      deliverViaHttp: async (content) => {
        delivered.push(content);
      },
      runAgentTurn: async () => {
        calls += 1;
        if (calls === 1) {
          return JSON.stringify({
            tasks: [{ task: "t", query: "q", why: "" }],
          });
        }
        return "nothing found [FAILURE]";
      },
    });
    await generateProactiveResponse(deps);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("nothing found [FAILURE]");
  });
});

describe("buildProactiveMemoryContext", () => {
  test("formats recent sessions newest-first and skips proactive requests", async () => {
    const now = Date.parse("2026-01-08T12:00:00Z");
    const context = await buildProactiveMemoryContext({
      nowMs: () => now,
      chats: [
        {
          session_id: "s1",
          user_id: "u1",
          channel: "console",
          updated_at: "2026-01-08T10:00:00Z",
        },
      ],
      readContext: () => [
        Object.assign(textMsg("user", "first question"), {
          timestamp: "2026-01-08T09:00:00.000000+00:00",
        }),
        Object.assign(textMsg("assistant", "second answer"), {
          timestamp: "2026-01-08T10:00:00.000000+00:00",
        }),
        textMsg("user", "[Agent proactive_helper requesting] ignore me"),
      ],
    });
    expect(context).toContain("[SESSION CONTEXT]");
    expect(context).not.toContain("ignore me");
    // Python prepends newest-first, so the block reads chronologically.
    const idxFirst = context.indexOf("first question");
    const idxSecond = context.indexOf("second answer");
    expect(idxFirst).toBeLessThan(idxSecond);
  });
});

describe("session lifecycle", () => {
  test("disable of unknown session is safe", async () => {
    expect(await disableProactiveSession("never-enabled")).toBe(
      "Proactive mode disabled.",
    );
  });

  test("enable starts loop; busy agent prevents delivery; disable stops it", async () => {
    let busy = true;
    let turnCalls = 0;
    const deps = fakeDeps({
      pollMs: 5,
      nowMs: () => Date.now(),
      isBusy: async () => busy,
      // last activity 2h ago so idle threshold (0 min via idleMinutes=0? use 1)
      lastActivityMs: async () => Date.now() - 2 * 60 * 60 * 1000,
      runAgentTurn: async () => {
        turnCalls += 1;
        return "";
      },
    });
    const message = createProactiveSession("test-session-1", 1, deps);
    expect(message).toBe(
      "Proactive mode enabled with 1 minute idle threshold.",
    );
    await Bun.sleep(30);
    expect(turnCalls).toBe(0);
    busy = false;
    // give loop a couple polls to run the (empty) responder
    await Bun.sleep(30);
    expect(await disableProactiveSession("test-session-1")).toBe(
      "Proactive mode disabled.",
    );
  });
});
