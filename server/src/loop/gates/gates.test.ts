import { describe, expect, test } from "bun:test";
import { textMsg } from "../../agentscope/message.ts";
import { currentSessionId } from "../../runtime/turn-context.ts";
import {
  CompletionRubricGate,
  ConfiguredGate,
  DoomLoopGate,
  IterationGate,
  StopAction,
  StopGate,
  StopHandler,
  TimeoutGate,
  TokenBudgetGate,
  ToolCallBudgetGate,
  type StopGateContext,
  type StopHandlerResult,
} from "./index.ts";
import { formatG } from "./limits.ts";
import { QualitativeRubricGate } from "./rubric.ts";

function inSession<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
  return currentSessionId.run(sessionId, fn);
}

class StubGate extends StopGate {
  results: Array<StopHandlerResult | null> = [];
  continuation = "";
  resetTurnCount = 0;
  readonly gateName: string;
  override readonly priority: number;
  constructor(gateName: string, priority: number) {
    super();
    this.gateName = gateName;
    this.priority = priority;
  }
  get name(): string {
    return this.gateName;
  }
  override async check(
    _ctx: StopGateContext,
  ): Promise<StopHandlerResult | null> {
    void _ctx;
    return this.results.shift() ?? null;
  }
  override buildContinuation(): string {
    return this.continuation;
  }
  override resetTurn(): void {
    this.resetTurnCount += 1;
  }
}

function stub(name: string, priority: number): StubGate {
  return new StubGate(name, priority);
}

describe("StopHandler", () => {
  test("no gates terminates", async () => {
    const handler = new StopHandler();
    const result = await handler.call({});
    expect(result.action).toBe(StopAction.Terminate);
  });

  test("first terminate wins over earlier continue", async () => {
    const handler = new StopHandler();
    const a = stub("a", 10);
    a.results = [{ action: StopAction.InterruptAndContinue }];
    const b = stub("b", 20);
    b.results = [{ action: StopAction.Terminate, reason: "stop-b" }];
    handler.register(a);
    handler.register(b);
    const result = await handler.call({});
    expect(result.action).toBe(StopAction.Terminate);
    expect(result.reason).toBe("stop-b");
  });

  test("continue selected uses buildContinuation and resets peers when asked", async () => {
    const handler = new StopHandler();
    const a = stub("a", 10);
    a.results = [
      {
        action: StopAction.InterruptAndContinue,
        resetPeers: true,
        reason: "r",
      },
    ];
    a.continuation = "keep going";
    const b = stub("b", 20);
    b.results = [{ action: StopAction.Bypass }];
    handler.register(a);
    handler.register(b);
    const result = await handler.call({});
    expect(result.action).toBe(StopAction.InterruptAndContinue);
    expect(result.continuationMessage).toBe("keep going");
    expect(result.reason).toBe("r");
    expect(b.resetTurnCount).toBe(1);
    expect(a.resetTurnCount).toBe(0);
  });

  test("prepareContinuation result wins over buildContinuation", async () => {
    const handler = new StopHandler();
    const a = stub("a", 10);
    a.results = [
      {
        action: StopAction.InterruptAndContinue,
        prepareContinuation: async () => "prepared",
      },
    ];
    a.continuation = "fallback";
    handler.register(a);
    const result = await handler.call({});
    expect(result.continuationMessage).toBe("prepared");
  });

  test("throwing gate is skipped", async () => {
    const handler = new StopHandler();
    const bad = stub("bad", 10);
    bad.results = [];
    bad.check = async () => {
      throw new Error("boom");
    };
    const good = stub("good", 20);
    good.results = [{ action: StopAction.Terminate, reason: "x" }];
    handler.register(bad);
    handler.register(good);
    const result = await handler.call({});
    expect(result.action).toBe(StopAction.Terminate);
    expect(result.reason).toBe("x");
  });
});

describe("ConfiguredGate", () => {
  test("delegates name/priority/check/continuation", async () => {
    const inner = stub("iteration", 10);
    inner.results = [{ action: StopAction.Bypass }];
    inner.continuation = "inner";
    const configured = new ConfiguredGate({
      instanceId: "my-iter",
      order: 30,
      gate: inner,
    });
    expect(configured.name).toBe("my-iter");
    expect(configured.priority).toBe(30);
    expect(configured.buildContinuation()).toBe("inner");
    const result = await configured.check({});
    expect(result?.action).toBe(StopAction.Bypass);
  });
});

describe("IterationGate", () => {
  test("inactive bypasses; at limit terminates and deactivates", async () => {
    await inSession("s1", async () => {
      const gate = new IterationGate(2);
      expect((await gate.check({})).action).toBe(StopAction.Bypass);
      gate.resetTurn();
      expect((await gate.check({})).action).toBe(StopAction.Bypass);
      const hit = await gate.check({});
      expect(hit.action).toBe(StopAction.Terminate);
      expect(hit.reason).toBe("Max iterations (2) reached");
      // Deactivated after firing.
      expect((await gate.check({})).action).toBe(StopAction.Bypass);
    });
  });

  test("sessions are isolated", async () => {
    const gate = new IterationGate(1);
    await inSession("s1", async () => {
      gate.resetTurn();
      expect((await gate.check({})).action).toBe(StopAction.Terminate);
    });
    await inSession("s2", async () => {
      expect((await gate.check({})).action).toBe(StopAction.Bypass);
    });
  });
});

describe("DoomLoopGate hashArgs", () => {
  test("matches Python hashlib.md5 values", () => {
    // Python: md5(json.dumps(v, sort_keys=True, default=str)[:2048])[:8]
    // (bd2ae43f for {"b":1,"a":[1,2]}), strings hashed raw.
    expect(DoomLoopGate.hashArgs({ b: 1, a: [1, 2] })).toBe("bd2ae43f");
    expect(DoomLoopGate.hashArgs("hello")).toBe("5d41402a");
    expect(DoomLoopGate.hashArgs(42)).toBe("a1d0c6e8");
    expect(DoomLoopGate.hashArgs({ x: "y" })).toBe("a44cdf23");
  });
});

describe("DoomLoopGate", () => {
  test("stages escalate modify_prompt then stop", async () => {
    await inSession("s1", async () => {
      const gate = new DoomLoopGate({
        windowSize: 3,
        similarityThreshold: 1.0,
        stages: [
          { after: 3, action: "modify_prompt", prompt: "warn" },
          { after: 4, action: "stop", prompt: "halt" },
        ],
      });
      const agent = {
        state: {
          context: [
            {
              content: [
                { type: "tool_use", id: "c1", name: "read", input: {} },
                { type: "tool_use", id: "c2", name: "read", input: {} },
                { type: "tool_use", id: "c3", name: "read", input: {} },
              ],
            },
          ],
        },
      };
      const first = await gate.check({ agent: agent as never });
      expect(first.action).toBe(StopAction.InterruptAndContinue);
      expect(first.injectOnToolCall).toBe(true);
      expect(gate.buildContinuation()).toBe("warn");
      agent.state.context[0]!.content.push({
        type: "tool_use",
        id: "c4",
        name: "read",
        input: {},
      } as never);
      const second = await gate.check({ agent: agent as never });
      expect(second.action).toBe(StopAction.Terminate);
      expect(second.reason).toBe("halt");
    });
  });

  test("distinct calls do not trigger", async () => {
    await inSession("s1", async () => {
      const gate = new DoomLoopGate({
        windowSize: 3,
        similarityThreshold: 1.0,
        stages: [{ after: 3, action: "stop", prompt: "halt" }],
      });
      gate.record("a", "h1");
      gate.record("b", "h2");
      gate.record("c", "h3");
      const result = await gate.check({ has_tool_calls: true });
      expect(result.action).toBe(StopAction.Bypass);
    });
  });
});

describe("TokenBudgetGate", () => {
  test("terminates at total limit and caches per iteration", async () => {
    await inSession("s1", async () => {
      const gate = new TokenBudgetGate({ maxTotalTokens: 100 });
      gate.resetTurn();
      const ok = await gate.check({
        iteration: 1,
        usage: { prompt_tokens: 60, completion_tokens: 30 },
      });
      expect(ok.action).toBe(StopAction.Bypass);
      const hit = await gate.check({
        iteration: 2,
        usage: { prompt_tokens: 80, completion_tokens: 30 },
      });
      expect(hit.action).toBe(StopAction.Terminate);
      expect(hit.reason).toBe("Token budget reached (110 tokens used)");
      // Same iteration re-check reuses cached usage, not new values.
      const cached = await gate.check({
        iteration: 2,
        usage: { prompt_tokens: 0, completion_tokens: 0 },
      });
      expect(cached.action).toBe(StopAction.Terminate);
    });
  });
});

describe("TimeoutGate", () => {
  test("formatG matches Python %g", () => {
    expect(formatG(1800)).toBe("1800");
    expect(formatG(86400)).toBe("86400");
    expect(formatG(1.5)).toBe("1.5");
  });

  test("bypass before deadline, terminate after", async () => {
    await inSession("s1", async () => {
      const gate = new TimeoutGate(0.05);
      gate.resetTurn();
      expect((await gate.check({})).action).toBe(StopAction.Bypass);
      await Bun.sleep(70);
      const hit = await gate.check({});
      expect(hit.action).toBe(StopAction.Terminate);
      expect(hit.reason).toBe("Loop time limit reached (0.05s)");
    });
  });
});

describe("ToolCallBudgetGate", () => {
  test("counts latest iteration calls once and enforces per-tool", async () => {
    await inSession("s1", async () => {
      const gate = new ToolCallBudgetGate({
        maxCalls: null,
        perTool: { read: 2 },
      });
      gate.resetTurn();
      const agent = {
        state: {
          context: [
            {
              content: [
                { type: "tool_use", name: "read" },
                { type: "tool_use", name: "read" },
              ],
            },
          ],
        },
      };
      const hit = await gate.check({ agent: agent as never, iteration: 1 });
      expect(hit.action).toBe(StopAction.Terminate);
      expect(hit.reason).toBe("Tool 'read' call budget reached (2)");
      // Same iteration does not double count but still terminates.
      const again = await gate.check({
        agent: agent as never,
        iteration: 1,
      });
      expect(again.action).toBe(StopAction.Terminate);
    });
  });
});

describe("CompletionRubricGate", () => {
  test("signal pass terminates with candidate; evaluates at most N times", async () => {
    await inSession("s1", async () => {
      const gate = new CompletionRubricGate({
        prompt: "Is it done?",
        completionSignal: "DONE",
        maxEvaluations: 1,
      });
      gate.resetTurn();
      const candidate = textMsg("assistant", "work in progress");
      const first = await gate.check({ final_msg: candidate });
      expect(first.action).toBe(StopAction.InterruptAndContinue);
      expect(first.continuationMetadata).toEqual({
        qwenpaw_tag: "rubric_evaluation",
      });
      expect(gate.buildContinuation()).toContain("Is it done?");
      expect(gate.buildContinuation()).toContain("output DONE only");
      const second = await gate.check({
        final_msg: textMsg("assistant", "done"),
      });
      expect(second.action).toBe(StopAction.Terminate);
      expect(second.reason).toBe("Completion rubric passed");
      expect(second.finalMessage).toBe(candidate);
    });
  });

  test("tool-call iterations bypass", async () => {
    await inSession("s1", async () => {
      const gate = new CompletionRubricGate({ prompt: "p" });
      const result = await gate.check({
        has_tool_calls: true,
        final_msg: null,
      });
      expect(result.action).toBe(StopAction.Bypass);
    });
  });
});

describe("QualitativeRubricGate", () => {
  test("intervenes up to max_evaluations then bypasses", async () => {
    await inSession("s1", async () => {
      const gate = new QualitativeRubricGate({
        rubric: "revise",
        maxEvaluations: 1,
      });
      gate.resetTurn();
      const first = await gate.check({});
      expect(first.action).toBe(StopAction.InterruptAndContinue);
      expect(gate.buildContinuation()).toBe("revise");
      const second = await gate.check({});
      expect(second.action).toBe(StopAction.Bypass);
      gate.resetTurn();
      const third = await gate.check({});
      expect(third.action).toBe(StopAction.InterruptAndContinue);
    });
  });

  test("decision evaluator hint appended to continuation", async () => {
    await inSession("s1", async () => {
      const gate = new QualitativeRubricGate({
        rubric: "self-check",
        maxEvaluations: 1,
        useDecisionModel: true,
        decisionEvaluator: async () => ({
          content: {
            continue: { probability: 0.9 },
            reason: { choice: "missing_answer", confidence: 0.8 },
          },
        }),
      });
      gate.resetTurn();
      const agent = { state: { context: [], summary: null } };
      const result = await gate.check({
        agent: agent as never,
        final_msg: textMsg("assistant", "partial"),
      });
      expect(result.action).toBe(StopAction.InterruptAndContinue);
      const prepared = await result.prepareContinuation!({
        agent: agent as never,
        final_msg: textMsg("assistant", "partial"),
      });
      expect(prepared).toContain("self-check");
      expect(prepared).toContain(
        "The reply omits part of the requested answer.",
      );
    });
  });
});
