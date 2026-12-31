import { describe, expect, test } from "bun:test";

import { BUILTIN_PROVIDERS } from "../providers/provider-catalog.ts";
import { TokenUsageStore } from "../token-usage/store.ts";
import { textMsg } from "./message.ts";
import { Toolkit } from "./toolkit.ts";
import { AgentLoop } from "./agent-loop.ts";
import { configureToolDiscovery } from "./tool-search.ts";
import type { AgentScopeEvent } from "../runtime/envelope.ts";

const openai = BUILTIN_PROVIDERS.find((p) => p.id === "openai")!;
const openaiResponse = BUILTIN_PROVIDERS.find(
  (p) => p.id === "openai-response",
)!;

function scriptedFetch(responses: string[]): typeof fetch {
  let call = 0;
  return (async () => {
    const body = responses[Math.min(call, responses.length - 1)];
    call += 1;
    return new Response(body, {
      headers: { "content-type": "text/event-stream" },
    });
  }) as unknown as typeof fetch;
}

const toolCallSse = [
  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"shell","arguments":"{\\"cmd\\":\\"ls\\"}"}}]}}]}',
  "data: [DONE]",
  "",
].join("\n\n");
const textSse = [
  'data: {"choices":[{"delta":{"content":"done"}}]}',
  "data: [DONE]",
  "",
].join("\n\n");

function multiToolCallSse(
  calls: Array<{ id: string; name: string; args: Record<string, unknown> }>,
): string {
  const lines = calls.map((call, index) =>
    JSON.stringify({
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index,
                id: call.id,
                function: {
                  name: call.name,
                  arguments: JSON.stringify(call.args),
                },
              },
            ],
          },
        },
      ],
    }),
  );
  return [...lines.map((line) => `data: ${line}`), "data: [DONE]", ""].join(
    "\n\n",
  );
}

async function collectEvents(
  loop: AgentLoop,
  history: ReturnType<typeof textMsg>[],
): Promise<AgentScopeEvent[]> {
  const events: AgentScopeEvent[] = [];
  for await (const ev of loop.replyStream(history)) {
    events.push(ev as AgentScopeEvent);
  }
  return events;
}

describe("AgentLoop", () => {
  test("responses function call executes once with joined id and arguments", async () => {
    // Responses shape: output_item.added carries call_id + name,
    // argument deltas carry only the fc_ item id. Splitting those
    // ids executed the tool twice per step: once with {} arguments
    // and once as "unknown tool: ".
    const executed: Array<Record<string, unknown>> = [];
    const toolkit = new Toolkit().register({
      name: "execute_shell_command",
      description: "run a shell command",
      parameters: {
        type: "object",
        properties: { command: { type: "string" } },
      },
      execute: (input) => {
        executed.push(input);
        return "ok-out";
      },
    });
    const callSse = [
      'data: {"type":"response.output_item.added","item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"execute_shell_command","arguments":""}}',
      'data: {"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"{\\"command\\":\\"ls -la\\"}"}',
      'data: {"type":"response.function_call_arguments.done","item_id":"fc_1","arguments":"{\\"command\\": \\"ls -la\\"}"}',
      "data: [DONE]",
      "",
    ].join("\n\n");
    const doneSse = [
      'data: {"type":"response.output_text.delta","delta":"done"}',
      "data: [DONE]",
      "",
    ].join("\n\n");
    const loop = new AgentLoop({
      preset: openaiResponse,
      apiKey: "sk-test",
      model: "gpt-5",
      toolkit,
      fetchFn: scriptedFetch([callSse, doneSse]),
    });
    const events = await collectEvents(loop, [textMsg("user", "list files")]);
    expect(executed).toEqual([{ command: "ls -la" }]);
    const starts = events.filter((e) => e.type === "TOOL_CALL_START");
    expect(starts).toHaveLength(1);
    expect(starts[0]?.["tool_call_id"]).toBe("call_1");
    expect(starts[0]?.["tool_call_name"]).toBe("execute_shell_command");
    expect(events.filter((e) => e.type === "TOOL_RESULT_START")).toHaveLength(
      1,
    );
  });

  test("emits AgentScope events, executes tools, feeds results back", async () => {
    const seen: string[] = [];
    const toolkit = new Toolkit().register({
      name: "shell",
      description: "run a shell command",
      parameters: { type: "object", properties: { cmd: { type: "string" } } },
      execute: (input) => {
        seen.push(String(input.cmd));
        return "file-a\nfile-b";
      },
    });
    const loop = new AgentLoop({
      preset: openai,
      apiKey: "sk-test",
      model: "gpt-5",
      toolkit,
      fetchFn: scriptedFetch([toolCallSse, textSse]),
    });
    const events = await collectEvents(loop, [textMsg("user", "list files")]);
    const types = events.map((e) => e.type);
    expect(seen).toEqual(["ls"]);
    expect(types).toContain("REPLY_START");
    expect(types).toContain("TOOL_CALL_START");
    expect(types).toContain("TOOL_CALL_DELTA");
    expect(types).toContain("TOOL_CALL_END");
    expect(types).toContain("TOOL_RESULT_START");
    expect(types).toContain("TOOL_RESULT_TEXT_DELTA");
    expect(types).toContain("TOOL_RESULT_END");
    expect(types).toContain("MODEL_CALL_END");
    expect(types[types.length - 1]).toBe("REPLY_END");
    const delta = events.find((e) => e.type === "TOOL_CALL_DELTA");
    expect(delta?.["delta"]).toBe('{"cmd":"ls"}');
    const done = events[events.length - 1];
    expect(done?.["finished_reason"]).toBe("completed");
    expect(loop.state.context.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    const finalText = loop.state.context
      .at(-1)
      ?.content.map((b) => (b.type === "text" ? b.text : ""))
      .join("");
    expect(finalText).toBe("done");
  });

  test("unknown tool yields error tool result and loop continues", async () => {
    const loop = new AgentLoop({
      preset: openai,
      apiKey: "sk",
      model: "gpt-5",
      toolkit: new Toolkit(),
      fetchFn: scriptedFetch([toolCallSse, textSse]),
    });
    const events = await collectEvents(loop, [textMsg("user", "hi")]);
    const end = events.find((e) => e.type === "TOOL_RESULT_END");
    expect(end?.["state"]).toBe("error");
    const delta = events.find((e) => e.type === "TOOL_RESULT_TEXT_DELTA");
    expect(String(delta?.["delta"])).toContain("unknown tool: shell");
    expect(String(delta?.["delta"])).toContain("No registered tool");
    expect(events[events.length - 1]?.type).toBe("REPLY_END");
  });

  test("registered but unloaded tool is blocked with load guidance", async () => {
    const executed: string[] = [];
    const toolkit = new Toolkit().register({
      name: "shell",
      description: "run a shell command",
      parameters: { type: "object", properties: { cmd: { type: "string" } } },
      execute: () => {
        executed.push("shell");
        return "should not run";
      },
    });
    expect(configureToolDiscovery(toolkit, { mode: "on" })).toBe(true);
    const loop = new AgentLoop({
      preset: openai,
      apiKey: "sk",
      model: "gpt-5",
      toolkit,
      fetchFn: scriptedFetch([toolCallSse, textSse]),
    });
    const events = await collectEvents(loop, [textMsg("user", "hi")]);
    expect(executed).toEqual([]);
    const delta = events.find((e) => e.type === "TOOL_RESULT_TEXT_DELTA");
    expect(String(delta?.["delta"])).toContain("tool not loaded: shell");
    expect(String(delta?.["delta"])).toContain('query="shell"');
    expect(events.find((e) => e.type === "TOOL_RESULT_END")?.["state"]).toBe(
      "error",
    );
    expect(events[events.length - 1]?.type).toBe("REPLY_END");
  });

  test("concurrency-safe calls in one block run in parallel, results keep call order", async () => {
    const intervals = new Map<string, { start: number; end: number }>();
    const makeSlow = (name: string) => ({
      name,
      description: `slow ${name}`,
      parameters: { type: "object", properties: {} },
      execution: {
        sideEffect: "read" as const,
        concurrencySafe: true,
        safeRetry: true,
      },
      execute: async () => {
        const start = performance.now();
        await new Promise((resolve) => setTimeout(resolve, 150));
        intervals.set(name, { start, end: performance.now() });
        return name;
      },
    });
    const toolkit = new Toolkit()
      .register(makeSlow("slow_a"))
      .register(makeSlow("slow_b"));
    const loop = new AgentLoop({
      preset: openai,
      apiKey: "sk",
      model: "gpt-5",
      toolkit,
      fetchFn: scriptedFetch([
        multiToolCallSse([
          { id: "call_a", name: "slow_a", args: {} },
          { id: "call_b", name: "slow_b", args: {} },
        ]),
        textSse,
      ]),
    });
    const started = performance.now();
    await collectEvents(loop, [textMsg("user", "hi")]);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(270);
    const a = intervals.get("slow_a")!;
    const b = intervals.get("slow_b")!;
    expect(a.start).toBeLessThan(b.end);
    expect(b.start).toBeLessThan(a.end);
    const resultMsg = loop.state.context.at(-2)!;
    const outputs = resultMsg.content.map((block) =>
      block.type === "tool_result" ? String(block.output) : "",
    );
    expect(outputs).toEqual(["slow_a", "slow_b"]);
  });

  test("a failing parallel-safe call does not block its sibling", async () => {
    const toolkit = new Toolkit()
      .register({
        name: "boom_tool",
        description: "fails",
        parameters: { type: "object", properties: {} },
        execution: {
          sideEffect: "read" as const,
          concurrencySafe: true,
          safeRetry: true,
        },
        execute: async () => {
          await new Promise((resolve) => setTimeout(resolve, 30));
          throw new Error("boom");
        },
      })
      .register({
        name: "ok_tool",
        description: "succeeds",
        parameters: { type: "object", properties: {} },
        execution: {
          sideEffect: "read" as const,
          concurrencySafe: true,
          safeRetry: true,
        },
        execute: async () => {
          await new Promise((resolve) => setTimeout(resolve, 30));
          return "fine";
        },
      });
    const loop = new AgentLoop({
      preset: openai,
      apiKey: "sk",
      model: "gpt-5",
      toolkit,
      fetchFn: scriptedFetch([
        multiToolCallSse([
          { id: "call_1", name: "boom_tool", args: {} },
          { id: "call_2", name: "ok_tool", args: {} },
        ]),
        textSse,
      ]),
    });
    const events = await collectEvents(loop, [textMsg("user", "hi")]);
    const results = loop.state.context
      .flatMap((m) => m.content)
      .filter((block) => block.type === "tool_result");
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({ output: "boom", state: "error" });
    expect(results[1]).toMatchObject({ output: "fine", state: "success" });
    expect(events[events.length - 1]?.type).toBe("REPLY_END");
  });

  test("unsafe calls break parallel groups and stay sequential", async () => {
    const order: string[] = [];
    const makeTool = (name: string, safe: boolean) => ({
      name,
      description: name,
      parameters: { type: "object", properties: {} },
      ...(safe
        ? {
            execution: {
              sideEffect: "read" as const,
              concurrencySafe: true,
              safeRetry: true,
            },
          }
        : {}),
      execute: async () => {
        order.push(`start:${name}`);
        await new Promise((resolve) => setTimeout(resolve, 60));
        order.push(`end:${name}`);
        return name;
      },
    });
    const toolkit = new Toolkit()
      .register(makeTool("safe_a", true))
      .register(makeTool("unsafe_b", false))
      .register(makeTool("safe_c", true));
    const loop = new AgentLoop({
      preset: openai,
      apiKey: "sk",
      model: "gpt-5",
      toolkit,
      fetchFn: scriptedFetch([
        multiToolCallSse([
          { id: "call_1", name: "safe_a", args: {} },
          { id: "call_2", name: "unsafe_b", args: {} },
          { id: "call_3", name: "safe_c", args: {} },
        ]),
        textSse,
      ]),
    });
    await collectEvents(loop, [textMsg("user", "hi")]);
    expect(order).toEqual([
      "start:safe_a",
      "end:safe_a",
      "start:unsafe_b",
      "end:unsafe_b",
      "start:safe_c",
      "end:safe_c",
    ]);
  });

  test("tool execution errors become error tool results", async () => {
    const toolkit = new Toolkit().register({
      name: "shell",
      description: "x",
      parameters: {},
      execute: () => {
        throw new Error("boom");
      },
    });
    const loop = new AgentLoop({
      preset: openai,
      apiKey: "sk",
      model: "gpt-5",
      toolkit,
      fetchFn: scriptedFetch([toolCallSse, textSse]),
    });
    const events = await collectEvents(loop, [textMsg("user", "hi")]);
    const delta = events.find((e) => e.type === "TOOL_RESULT_TEXT_DELTA");
    expect(delta?.["delta"]).toBe("boom");
    expect(events.find((e) => e.type === "TOOL_RESULT_END")?.["state"]).toBe(
      "error",
    );
  });

  test("exceeds max steps emits EXCEED_MAX_ITERS", async () => {
    const toolkit = new Toolkit().register({
      name: "shell",
      description: "x",
      parameters: {},
      execute: () => "ok",
    });
    const loop = new AgentLoop({
      preset: openai,
      apiKey: "sk",
      model: "gpt-5",
      toolkit,
      maxSteps: 1,
      fetchFn: scriptedFetch([toolCallSse]),
    });
    const events = await collectEvents(loop, [textMsg("user", "hi")]);
    const types = events.map((e) => e.type);
    expect(types).toContain("EXCEED_MAX_ITERS");
    expect(
      loop.state.context
        .flatMap((m) => m.content)
        .some((b) => b.type === "tool_use"),
    ).toBe(false);
    expect(types[types.length - 1]).toBe("REPLY_END");
  });
});

describe("AgentLoop scroll delegation", () => {
  test("write-through persists turns to history during reply", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { HistoryStore } =
      await import("../agents/context/scroll/history.ts");
    const { ScrollContextManager } =
      await import("../agents/context/scroll/manager.ts");
    const dir = mkdtempSync(join(tmpdir(), "qp-loopscroll-"));
    try {
      const history = new HistoryStore(join(dir, "history.db"));
      const mgr = new ScrollContextManager({
        history,
        sessionId: "s1",
        agentId: "agent-a",
        ownsHistory: false,
      });
      const toolkit = new Toolkit().register({
        name: "shell",
        description: "run",
        parameters: { type: "object", properties: { cmd: { type: "string" } } },
        execute: () => "output",
      });
      const loop = new AgentLoop({
        preset: openai,
        apiKey: "sk-test",
        model: "gpt-5",
        toolkit,
        fetchFn: scriptedFetch([toolCallSse, textSse]),
        scrollManager: mgr,
      });
      await collectEvents(loop, [textMsg("user", "list files")]);
      expect(history.count("s1")).toBe(4);
      mgr.close();
      history.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("over-trigger reply evicts middle into scroll index", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { HistoryStore } =
      await import("../agents/context/scroll/history.ts");
    const { ScrollContextManager } =
      await import("../agents/context/scroll/manager.ts");
    const dir = mkdtempSync(join(tmpdir(), "qp-loopscroll2-"));
    try {
      const history = new HistoryStore(join(dir, "history.db"));
      const mgr = new ScrollContextManager({
        history,
        sessionId: "s1",
        agentId: "agent-a",
        ownsHistory: false,
      });
      const goodSummary = [
        "## Active Task",
        "test task",
        "Status: in_progress",
        "",
        "## Current State",
        "- fact one",
        "",
        "## Constraints",
        "- (none)",
        "",
        "## Decisions",
        "- (none)",
        "",
        "## Open Work",
        "- (none)",
        "",
      ].join("\n");
      const loop = new AgentLoop({
        preset: openai,
        apiKey: "sk-test",
        model: "gpt-5",
        toolkit: new Toolkit(),
        fetchFn: scriptedFetch([textSse]),
        contextSize: 20000,
        triggerRatio: 0.05,
        reserveRatio: 0.05,
        summarizeFn: async () => goodSummary,
        scrollManager: mgr,
      });
      for (let i = 0; i < 3; i += 1) {
        const u = textMsg("user", "x".repeat(3000));
        u.id = `seed-u${i}`;
        const a = textMsg(
          "assistant",
          "\u27e6Seed milestone\u27e7\n" + "y".repeat(3000),
        );
        a.id = `seed-a${i}`;
        loop.state.context.push(u, a);
      }
      await collectEvents(loop, [textMsg("user", "current question")]);
      expect(loop.state.context[0]?.metadata?.["qwenpaw_tag"]).toBe(
        "scroll_memory",
      );
      expect(mgr.describeIndex()).toContain("Seed milestone");
      expect(mgr.describeSummary()).toContain("fact one");
      mgr.close();
      history.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("records real model usage into the token usage store", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "qp-loopusage-"));
    try {
      const store = new TokenUsageStore(join(dir, "token_usage.json"));
      const usageSse = [
        'data: {"choices":[{"delta":{"content":"done"}}]}',
        'data: {"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":7,"prompt_tokens_details":{"cached_tokens":4}}}',
        "data: [DONE]",
        "",
      ].join("\n\n");
      const loop = new AgentLoop({
        preset: openai,
        apiKey: "sk-test",
        model: "gpt-5",
        toolkit: new Toolkit(),
        fetchFn: scriptedFetch([usageSse]),
        context: { tokenUsageStore: store, agentId: "default" },
      });
      await collectEvents(loop, [textMsg("user", "hi")]);
      const summary = store.getSummary({});
      expect(summary.total_calls).toBe(1);
      expect(summary).toMatchObject({
        total_cache_read_tokens: 4,
        total_cache_eligible_input_tokens: 11,
        cache_observed_calls: 1,
      });
      expect(summary.total_prompt_tokens).toBe(11);
      expect(summary.total_completion_tokens).toBe(7);
      expect(Object.keys(summary.by_model)).toEqual(["openai:gpt-5"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
