import { expect, test } from "bun:test";
import { AgentLoop } from "./agent-loop.ts";
import { textMsg } from "./message.ts";
import { Toolkit } from "./toolkit.ts";
import { planTool, TurnControl, type TurnBudget } from "./turn-control.ts";
import { BUILTIN_PROVIDERS } from "../providers/provider-catalog.ts";
import { Envelope, type AgentScopeEvent } from "../runtime/envelope.ts";
import { runToolBatchToolDef } from "../agents/tools/run-tool-batch.ts";
import { ToolCoordinator } from "../tool-calls/coordinator.ts";

function sse(delta: unknown) {
  return new Response(
    "data: " +
      JSON.stringify({ choices: [{ delta }] }) +
      "\n\ndata: [DONE]\n\n",
  );
}
function call(name: string, args: unknown = {}) {
  return sse({
    tool_calls: [
      {
        index: 0,
        id: crypto.randomUUID(),
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  });
}
const answer = () => sse({ content: "done" });
function scenario(
  responses: (() => Response)[],
  turnBudget: TurnBudget = {},
  execute: () => string = () => "ok",
) {
  const requests: Record<string, unknown>[] = [];
  const toolkit = new Toolkit()
    .register(planTool)
    .register(runToolBatchToolDef)
    .register({ name: "work", parameters: {}, description: "work", execute });
  const loop = new AgentLoop({
    apiKey: "fake",
    model: "test",
    preset: BUILTIN_PROVIDERS.find((p) => p.id === "openai")!,
    toolkit,
    turnBudget,
    toolCoordinator: new ToolCoordinator(),
    fetchFn: (async (_: unknown, init: RequestInit) => {
      const response = responses[requests.length];
      requests.push(JSON.parse(String(init.body)));
      if (!response) throw new Error("Unexpected request");
      return response();
    }) as typeof fetch,
  });
  return {
    requests,
    loop,
    run: async () => {
      const env = new Envelope("s");
      for await (const event of loop.replyStream([textMsg("user", "do it")])) {
        for await (const item of env.translateEvent(event as AgentScopeEvent))
          void item;
      }
      for await (const item of env.finalize()) void item;
      return env.response;
    },
  };
}
test("updates a plan across steps and starts the next turn clean", async () => {
  const first = [
    { title: "inspect", status: "in_progress" },
    { title: "verify", status: "pending" },
  ];
  const final = first.map((s) => ({ ...s, status: "completed" }));
  const { run, requests } = scenario([
    () => call("update_plan", { steps: first }),
    () => call("work"),
    () => call("update_plan", { steps: final }),
    answer,
    answer,
  ]);
  expect((await run()).metadata).toMatchObject({
    turn_progress: { plan: final, tool_calls: 3 },
  });
  expect(JSON.stringify(requests[1])).toContain("0/2");
  expect((await run()).metadata).toMatchObject({
    turn_progress: { plan: [], tool_calls: 0 },
  });
});
test("invalid plan changes are atomic", () => {
  const turn = new TurnControl();
  const active = { title: "inspect", status: "in_progress" };
  turn.updatePlan([active]);
  expect(() => turn.updatePlan([active, active])).toThrow();
  expect(turn.snapshot().plan).toEqual([active]);
});
test("unchanged rounds warn then block a fourth identical action", async () => {
  let actions = 0;
  const { requests, run } = scenario(
    Array.from({ length: 4 }, () => () => call("work")),
    {},
    () => {
      actions++;
      return "same";
    },
  );
  expect((await run()).metadata?.stop_reason).toBe("no_progress");
  expect(actions).toBe(3);
  expect(JSON.stringify(requests[2])).toContain("Identical tool results");
});
test("new evidence permits continued polling", async () => {
  let actions = 0;
  const { run } = scenario(
    [...Array.from({ length: 5 }, () => () => call("work")), answer],
    {},
    () => String(++actions),
  );
  expect((await run()).metadata?.stop_reason).toBeUndefined();
  expect(actions).toBe(5);
});
test("failed tools guide recovery without implicit re-execution", async () => {
  let attempts = 0;
  const { requests, run } = scenario(
    [() => call("work"), answer, answer, answer],
    {},
    () => {
      attempts++;
      throw Error("blocked");
    },
  );
  const { metadata } = await run();
  expect(JSON.stringify(requests[1])).toContain("verify possible side effects");
  expect(JSON.stringify(requests[2])).toContain("Completion is not verified");
  expect(attempts).toBe(1);
  expect(metadata?.stop_reason).toBe("verification_failed");
});
test("a failed shell exit code cannot satisfy verification", async () => {
  let attempts = 0;
  const { run } = scenario(
    [() => call("work"), answer, answer, answer],
    {},
    () => {
      attempts++;
      return "Command failed with exit code 1.\n[stderr]\nboom";
    },
  );
  const { metadata } = await run();
  expect(attempts).toBe(1);
  expect(metadata?.stop_reason).toBe("verification_failed");
  expect(
    (metadata?.turn_progress as { completion_blocker?: string })
      .completion_blocker,
  ).toContain("work");
});
test("verification step needs successful tool evidence before completion", async () => {
  const unverified = scenario([
    () =>
      call("update_plan", {
        steps: [{ title: "verify tests", status: "completed" }],
      }),
    answer,
    answer,
    answer,
  ]);
  expect((await unverified.run()).metadata?.stop_reason).toBe(
    "verification_failed",
  );
  const verified = scenario([
    () =>
      call("update_plan", {
        steps: [
          { title: "inspect", status: "in_progress" },
          { title: "verify tests", status: "pending" },
        ],
      }),
    () => call("work"),
    () =>
      call("update_plan", {
        steps: [
          { title: "inspect", status: "completed" },
          { title: "verify tests", status: "completed" },
        ],
      }),
    answer,
  ]);
  expect((await verified.run()).metadata?.stop_reason).toBeUndefined();
});
test("batch steps share the tool budget", async () => {
  let actions = 0;
  const { run } = scenario(
    [
      () =>
        call("run_tool_batch", {
          actions: [{ tool_name: "work" }, { tool_name: "work" }],
        }),
      () => call("work"),
    ],
    { max_tool_calls: 2 },
    () => String(++actions),
  );
  expect((await run()).metadata).toMatchObject({
    stop_reason: "tool_budget",
    turn_progress: { tool_calls: 2 },
  });
  expect(actions).toBe(1);
});
test("insufficient prompt budget prevents dispatch", async () => {
  const { run, requests } = scenario([], { max_tokens: 1 });
  expect((await run()).metadata?.stop_reason).toBe("token_budget");
  expect(requests).toHaveLength(0);
});
test("retryable provider error recovers before any output", async () => {
  const { requests, run } = scenario([
    () => new Response("", { status: 503 }),
    answer,
  ]);
  expect((await run()).metadata).toMatchObject({
    turn_progress: { retries: 1 },
  });
  expect(requests).toHaveLength(2);
});
test("long Retry-After and authentication errors never immediately replay", async () => {
  for (const status of [429, 401]) {
    const { requests, run } = scenario([
      () => new Response("", { status, headers: { "retry-after": "120" } }),
    ]);
    await expect(run()).rejects.toMatchObject({ status_code: status });
    expect(requests).toHaveLength(1);
  }
});
test("wall time abort reaches the model and yields a time limit", async () => {
  const loop = new AgentLoop({
    apiKey: "fake",
    model: "test",
    toolkit: new Toolkit(),
    preset: BUILTIN_PROVIDERS.find((p) => p.id === "openai")!,
    turnBudget: { max_seconds: 1 },
    fetchFn: (async (_: unknown, init: RequestInit) =>
      new Promise((_, reject) =>
        init.signal!.addEventListener("abort", () =>
          reject(init.signal!.reason),
        ),
      )) as typeof fetch,
  });
  const events = [];
  for await (const item of loop.replyStream([textMsg("user", "wait")]))
    events.push(item);
  expect(events.at(-1)).toMatchObject({
    type: "REPLY_END",
    finished_reason: "time_budget",
  });
});

test("retry budget applies across model steps and never replays tools", async () => {
  const busy = () => new Response("", { status: 502 });
  let executed = 0;
  const { run, requests } = scenario(
    [busy, () => call("work"), busy, answer],
    { max_retries: 1 },
    () => String(++executed),
  );
  await expect(run()).rejects.toMatchObject({ status_code: 502 });
  expect(executed).toBe(1);
  expect(requests).toHaveLength(3);
});

test("a transport failure after a visible delta does not restart the stream", async () => {
  let emitted = false;
  const partial = () =>
    new Response(
      new ReadableStream({
        pull(controller) {
          if (emitted) {
            controller.error(
              Object.assign(new Error("broken"), { status_code: 503 }),
            );
            return;
          }
          emitted = true;
          controller.enqueue(
            new TextEncoder().encode(
              'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n',
            ),
          );
        },
      }),
    );
  const { run, requests } = scenario([partial, answer]);
  await expect(run()).rejects.toThrow("broken");
  expect(requests).toHaveLength(1);
});

test("a changed strategy is allowed after three identical rounds", async () => {
  let executed = 0;
  const { run } = scenario(
    [
      ...Array.from({ length: 3 }, () => () => call("work")),
      () => call("work", { strategy: "alternate" }),
      answer,
    ],
    {},
    () => {
      executed++;
      return "same";
    },
  );
  expect((await run()).metadata?.stop_reason).toBeUndefined();
  expect(executed).toBe(4);
});

test("the model cannot start a group that would exceed the remaining call budget", async () => {
  let executed = 0;
  const { run, loop } = scenario(
    [
      () =>
        sse({
          tool_calls: [0, 1].map((index) => ({
            index,
            id: "t" + index,
            function: { name: "work", arguments: "{}" },
          })),
        }),
    ],
    { max_tool_calls: 1 },
    () => String(++executed),
  );
  expect((await run()).metadata?.stop_reason).toBe("tool_budget");
  expect(executed).toBe(0);
  expect(
    loop.state.context
      .flatMap((m) => m.content)
      .some((b) => b.type === "tool_use"),
  ).toBe(false);
});

test("unfinished plan survives a serialized session without carrying the budget", async () => {
  const steps = [{ title: "ship", status: "blocked" }];
  const first = scenario([() => call("update_plan", { steps }), answer]);
  await first.run();
  const snapshot = JSON.parse(JSON.stringify(first.loop.stateDict()));
  const next = scenario([
    () => call("update_plan", {}),
    () =>
      call("update_plan", {
        steps: [{ title: "ship", status: "completed" }],
      }),
    answer,
  ]);
  next.loop.state.middle_context = snapshot.state.middle_context;
  expect((await next.run()).metadata).toMatchObject({
    turn_progress: { tool_calls: 2 },
  });
  expect(JSON.stringify(next.requests[1])).toContain("blocked");
  expect(next.loop.state.middle_context).not.toHaveProperty(
    "qwenpaw_pending_plan",
  );
});

test("per-tool metrics count success and estimate text without recording outputs", async () => {
  const { run } = scenario([() => call("work"), answer], {}, () => "12345678");
  const { metadata } = await run();
  expect(metadata).toMatchObject({
    turn_progress: {
      tool_stats: {
        work: { calls: 1, successes: 1, estimated_result_tokens: 2 },
      },
    },
  });
  expect(JSON.stringify(metadata)).not.toContain("12345678");
});

test("model guidance counts local executions without exposing tool arguments or outputs", () => {
  const turn = new TurnControl();
  turn.recordTool("recall_history", "success", 5, 20);
  turn.recordTool("recall_history", "error", 1, 1);
  turn.recordTool("tool_search", "success", 1, 5);
  expect(turn.guidance(3)).toContain(
    '[["recall_history",1,2],["tool_search",1,1]]',
  );
  expect(new TurnControl().guidance(3)).not.toContain("Local tool executions");
});
