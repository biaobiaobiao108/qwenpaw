import { describe, expect, test } from "bun:test";

import { BUILTIN_PROVIDERS } from "../providers/provider-catalog.ts";
import { textMsg } from "./message.ts";
import { Toolkit } from "./toolkit.ts";
import { AgentLoop } from "./agent-loop.ts";
import type { AgentScopeEvent } from "../runtime/envelope.ts";

const openai = BUILTIN_PROVIDERS.find((p) => p.id === "openai")!;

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
    expect(delta?.["delta"]).toBe("unknown tool: shell");
    expect(events[events.length - 1]?.type).toBe("REPLY_END");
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
});
