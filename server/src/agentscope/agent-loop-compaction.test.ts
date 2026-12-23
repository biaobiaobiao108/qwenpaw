import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILTIN_PROVIDERS } from "../providers/provider-catalog.ts";
import { ToolResultPruner } from "../agents/context/tool-result-pruner.ts";
import type { Msg } from "./message.ts";
import { textMsg } from "./message.ts";
import { Toolkit } from "./toolkit.ts";
import { AgentLoop } from "./agent-loop.ts";

const openai = BUILTIN_PROVIDERS.find((p) => p.id === "openai")!;

const textSse = [
  'data: {"choices":[{"delta":{"content":"done"}}]}',
  "data: [DONE]",
  "",
].join("\n\n");
const toolCallSse = [
  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"shell","arguments":"{\\"cmd\\":\\"ls\\"}"}}]}}]}',
  "data: [DONE]",
  "",
].join("\n\n");

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-compact-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function capturingFetch(
  responses: string[],
  captured: Array<Record<string, unknown>>,
): typeof fetch {
  let call = 0;
  return (async (_url: unknown, init?: { body?: string }) => {
    captured.push(JSON.parse(init?.body ?? "{}") as Record<string, unknown>);
    const body = responses[Math.min(call, responses.length - 1)];
    call += 1;
    return new Response(body, {
      headers: { "content-type": "text/event-stream" },
    });
  }) as unknown as typeof fetch;
}

async function collect(loop: AgentLoop, inputs: Msg[]): Promise<unknown[]> {
  const events: unknown[] = [];
  for await (const ev of loop.replyStream(inputs)) events.push(ev);
  return events;
}

function preload(loop: AgentLoop): void {
  loop.state.context.push(
    textMsg("user", "u".repeat(600)),
    textMsg("assistant", "a".repeat(600)),
    textMsg("user", "v".repeat(600)),
  );
}

describe("AgentLoop native compaction", () => {
  test("over threshold: summarizeFn gets system+history+instruction, summary prepended to next request", async () => {
    const seen: Msg[][] = [];
    const captured: Array<Record<string, unknown>> = [];
    const loop = new AgentLoop({
      preset: openai,
      apiKey: "sk",
      model: "gpt-5",
      toolkit: new Toolkit(),
      fetchFn: capturingFetch([textSse], captured),
      contextSize: 200,
      triggerRatio: 0.8,
      reserveRatio: 0.1,
      summarizeFn: async (messages) => {
        seen.push(messages);
        return "SUMMARY-TEXT";
      },
    });
    preload(loop);
    await collect(loop, [textMsg("user", "continue")]);
    expect(loop.state.summary).toBe("SUMMARY-TEXT");
    expect(seen).toHaveLength(1);
    const msgs = seen[0]!;
    expect(msgs[0]?.role).toBe("system");
    const lastText = (msgs.at(-1)?.content[0] as { text?: string })?.text ?? "";
    expect(lastText).toContain("continuation summary");
    // Compressed history replaced: reserved tail + final reply only.
    expect(JSON.stringify(loop.state.context)).not.toContain("u".repeat(600));
    // Model request starts with the summary as a user message.
    const reqMessages = captured[0]?.["messages"] as Array<
      Record<string, unknown>
    >;
    expect(reqMessages[0]?.["role"]).toBe("user");
    expect(JSON.stringify(reqMessages[0])).toContain("SUMMARY-TEXT");
  });

  test("summarizeFn failure falls back to bounded excerpts", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const loop = new AgentLoop({
      preset: openai,
      apiKey: "sk",
      model: "gpt-5",
      toolkit: new Toolkit(),
      fetchFn: capturingFetch([textSse], captured),
      contextSize: 200,
      summarizeFn: async () => {
        throw new Error("provider down");
      },
    });
    preload(loop);
    await collect(loop, [textMsg("user", "continue")]);
    expect(loop.state.summary).toContain("Truncated history");
    expect(loop.state.summary!.length).toBeLessThanOrEqual(128);
    const reqMessages = captured[0]?.["messages"] as Array<
      Record<string, unknown>
    >;
    expect(JSON.stringify(reqMessages[0])).toContain("Truncated history");
  });

  test("under threshold: no summarization", async () => {
    let calls = 0;
    const captured: Array<Record<string, unknown>> = [];
    const loop = new AgentLoop({
      preset: openai,
      apiKey: "sk",
      model: "gpt-5",
      toolkit: new Toolkit(),
      fetchFn: capturingFetch([textSse], captured),
      contextSize: 100000,
      summarizeFn: async () => {
        calls += 1;
        return "should-not-happen";
      },
    });
    preload(loop);
    await collect(loop, [textMsg("user", "continue")]);
    expect(calls).toBe(0);
    expect(loop.state.summary).toBeNull();
  });
});

describe("AgentLoop tool-result pruning integration", () => {
  test("oversized fresh output is truncated, artifact saved, delta carries pruned text", async () => {
    const big = Array.from(
      { length: 2000 },
      (_, i) => `line ${i} ${"x".repeat(20)}`,
    ).join("\n");
    const toolkit = new Toolkit().register({
      name: "shell",
      description: "run",
      parameters: {},
      execute: () => big,
    });
    const captured: Array<Record<string, unknown>> = [];
    const loop = new AgentLoop({
      preset: openai,
      apiKey: "sk",
      model: "gpt-5",
      toolkit,
      fetchFn: capturingFetch([toolCallSse, textSse], captured),
      pruning: {
        enabled: true,
        recentN: 2,
        oldMaxBytes: 100,
        recentMaxBytes: 1000,
        exemptExtensions: new Set([".md"]),
        exemptTools: new Set(),
        pruner: new ToolResultPruner(dir),
      },
    });
    const events = (await collect(loop, [textMsg("user", "hi")])) as Array<
      Record<string, unknown>
    >;
    const deltaText = events
      .filter((e) => e["type"] === "TOOL_RESULT_TEXT_DELTA")
      .map((e) => String(e["delta"] ?? ""))
      .join("");
    expect(deltaText).toContain("<<<TRUNCATED>>>");
    expect(deltaText.length).toBeLessThan(big.length / 4);
    const files = readdirSync(dir);
    expect(files).toHaveLength(1);
    expect(readFileSync(join(dir, files[0] as string), "utf8")).toBe(big);
    expect(existsSync(join(dir, files[0] as string))).toBe(true);
    // Stored context result is the pruned text, not the full output.
    const stored = JSON.stringify(loop.state.context);
    expect(stored).toContain("<<<TRUNCATED>>>");
    expect(stored).not.toContain("line 1999");
  });
});

import { readFileSync as readSync } from "node:fs";
import { QwenPawOffloader } from "../agents/offloader.ts";

const BIG_RESULT = Array.from(
  { length: 100 },
  (_, i) => `line ${i} ${"x".repeat(15)}`,
).join("\n");

function pairPreload(loop: AgentLoop): void {
  const assistant = textMsg("assistant", "");
  assistant.content = [
    {
      type: "tool_use",
      id: "c1",
      name: "shell",
      input: { cmd: "ls" },
      state: "finished",
    },
  ];
  const result = textMsg("user", "");
  result.content = [
    {
      type: "tool_result",
      id: "c1",
      name: "shell",
      output: BIG_RESULT,
      state: "success",
    },
  ];
  loop.state.context.push(
    textMsg("user", "please list files"),
    assistant,
    result,
  );
}

describe("AgentLoop overflow recovery", () => {
  test("400 context-length refusal before output compresses and retries once", async () => {
    let calls = 0;
    const captured: Array<Record<string, unknown>> = [];
    const fetchFn = (async (_url: unknown, init?: { body?: string }) => {
      calls += 1;
      captured.push(JSON.parse(init?.body ?? "{}") as Record<string, unknown>);
      if (calls === 1) {
        return new Response(
          JSON.stringify({
            error: { message: "maximum context length exceeded" },
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(textSse, {
        headers: { "content-type": "text/event-stream" },
      });
    }) as unknown as typeof fetch;
    let summarized = 0;
    const loop = new AgentLoop({
      preset: openai,
      apiKey: "sk",
      model: "gpt-5",
      toolkit: new Toolkit(),
      fetchFn,
      summarizeFn: async () => {
        summarized += 1;
        return "RECOVERED-SUMMARY";
      },
    });
    preload(loop);
    const events = (await collect(loop, [
      textMsg("user", "continue"),
    ])) as Array<Record<string, unknown>>;
    expect(calls).toBe(2);
    expect(summarized).toBe(1);
    expect(loop.state.summary).toBe("RECOVERED-SUMMARY");
    expect(events.at(-1)?.["type"]).toBe("REPLY_END");
    const secondMessages = captured[1]?.["messages"] as Array<
      Record<string, unknown>
    >;
    expect(JSON.stringify(secondMessages[0])).toContain("RECOVERED-SUMMARY");
  });

  test("non-overflow provider error propagates without recovery", async () => {
    const fetchFn = (async () => {
      return new Response("server exploded", { status: 500 });
    }) as unknown as typeof fetch;
    let summarized = 0;
    const loop = new AgentLoop({
      preset: openai,
      apiKey: "sk",
      model: "gpt-5",
      toolkit: new Toolkit(),
      fetchFn,
      summarizeFn: async () => {
        summarized += 1;
        return "x";
      },
    });
    preload(loop);
    await expect(collect(loop, [textMsg("user", "continue")])).rejects.toThrow(
      "500",
    );
    expect(summarized).toBe(0);
  });
});

describe("AgentLoop decision compaction + offloader", () => {
  test("decision previews commit under threshold without native summarization", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const offloader = new QwenPawOffloader(
      join(dir, "dialog"),
      join(dir, "tools"),
    );
    let nativeSummaries = 0;
    const loop = new AgentLoop({
      preset: openai,
      apiKey: "sk",
      model: "gpt-5",
      toolkit: new Toolkit(),
      fetchFn: capturingFetch([textSse], captured),
      contextSize: 700,
      offloader,
      summarizeFn: async () => {
        nativeSummaries += 1;
        return "NATIVE-SUMMARY";
      },
      decisionCompaction: {
        config: {
          dropThreshold: 0.1,
          preserveRecentMessages: 1,
          previewChars: 300,
          totalTimeoutSeconds: 5,
          maxStateTokens: 25000,
          maxRequestTokens: 30000,
          evidenceChars: 2000,
          maxConcurrency: 4,
        },
        decisionFn: async () => ({
          t1: { type: "binary_answer", probability: 0.0 },
        }),
      },
    });
    pairPreload(loop);
    await collect(loop, [textMsg("user", "continue")]);
    expect(nativeSummaries).toBe(0);
    expect(loop.state.summary).toBeNull();
    const stored = JSON.stringify(loop.state.context);
    expect(stored).toContain(
      "[Compacted output. Recover from: read_file(file_path=",
    );
    expect(stored).not.toContain("line 50 xxxxxxxxxxxxxxx");
    // Archived full result exists under the tools dir.
    const { readdirSync: reread } = await import("node:fs");
    const files = reread(join(dir, "tools"));
    expect(files).toHaveLength(1);
    expect(readSync(join(dir, "tools", files[0] as string), "utf8")).toBe(
      BIG_RESULT,
    );
  });

  test("native eviction offloads compressed messages to dialog jsonl", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const offloader = new QwenPawOffloader(
      join(dir, "dialog"),
      join(dir, "tools"),
    );
    const loop = new AgentLoop({
      preset: openai,
      apiKey: "sk",
      model: "gpt-5",
      toolkit: new Toolkit(),
      fetchFn: capturingFetch([textSse], captured),
      contextSize: 200,
      offloader,
      summarizeFn: async () => "SUMMARY-TEXT",
    });
    preload(loop);
    await collect(loop, [textMsg("user", "continue")]);
    const files = readdirSync(join(dir, "dialog"));
    expect(files.length).toBeGreaterThan(0);
    const content = readSync(join(dir, "dialog", files[0] as string), "utf8");
    expect(content).toContain("u".repeat(100));
  });
});

test.each(["   ", "x".repeat(33000)])(
  "invalid native summary keeps a bounded request excerpt",
  async (candidate) => {
    const loop = new AgentLoop({
      preset: openai,
      apiKey: "sk",
      model: "test",
      toolkit: new Toolkit(),
      summarizeFn: async () => candidate,
    });
    loop.state.summary = "Earlier goal";
    loop.state.context.push(
      textMsg("user", "verify build"),
      textMsg("assistant", "private reasoning"),
    );
    await loop.compressContext({});
    expect(loop.state.summary).toContain("Earlier goal");
    expect(loop.state.summary).toContain("verify build");
    expect(loop.state.summary).not.toContain("private reasoning");
  },
);
