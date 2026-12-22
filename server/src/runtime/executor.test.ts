import { describe, expect, test } from "bun:test";
import { AgentExecutor } from "./executor.ts";
import { Envelope } from "./envelope.ts";
import { HEARTBEAT_TICK, iterWithHeartbeat } from "./heartbeat.ts";
import { SteerOutput } from "./steer.ts";
import { AgentLoop } from "../agentscope/agent-loop.ts";
import { Toolkit } from "../agentscope/toolkit.ts";
import { textMsg } from "../agentscope/message.ts";
import { BUILTIN_PROVIDERS } from "../providers/provider-catalog.ts";

async function collect(gen: AsyncGenerator<unknown>): Promise<unknown[]> {
  const out: unknown[] = [];
  for await (const item of gen) out.push(item);
  return out;
}

describe("iterWithHeartbeat", () => {
  test("passes values through and ticks while idle", async () => {
    async function* source(): AsyncGenerator<string> {
      yield "a";
      await Bun.sleep(60);
      yield "b";
    }
    const out: Array<string | symbol> = [];
    for await (const item of iterWithHeartbeat(source(), 0.02)) {
      out.push(item as string | symbol);
    }
    expect(out[0]).toBe("a");
    expect(out[out.length - 1]).toBe("b");
    expect(
      out.filter((i) => i === HEARTBEAT_TICK).length,
    ).toBeGreaterThanOrEqual(1);
  });

  test("source errors propagate unchanged", async () => {
    async function* source(): AsyncGenerator<string> {
      yield "a";
      throw new Error("source boom");
    }
    await expect(async () => {
      for await (const _item of iterWithHeartbeat(source(), 0.05)) {
        void _item;
      }
    }).toThrow("source boom");
  });

  test("early break closes the source iterator", async () => {
    let closed = false;
    async function* source(): AsyncGenerator<string> {
      try {
        yield "a";
        await Bun.sleep(200);
        yield "b";
      } finally {
        closed = true;
      }
    }
    for await (const item of iterWithHeartbeat(source(), 0.02)) {
      void item;
      break;
    }
    expect(closed).toBe(true);
  });
});

describe("AgentExecutor", () => {
  test("translates agent events through the envelope and stamps finished_at", async () => {
    const context: Array<Record<string, unknown>> = [
      { id: "reply-1", role: "assistant", finished_at: undefined },
    ];
    const agent = {
      state: { context },
      replyStream: async function* () {
        yield { type: "REPLY_START", reply_id: "reply-1" };
        yield { type: "TEXT_BLOCK_START", block_id: "b1" };
        yield { type: "TEXT_BLOCK_DELTA", block_id: "b1", delta: "hi" };
        yield { type: "TEXT_BLOCK_END", block_id: "b1" };
        yield {
          type: "REPLY_END",
          reply_id: "reply-1",
          finished_reason: "completed",
        };
      },
    };
    const envelope = new Envelope("s1");
    const executor = new AgentExecutor(agent, envelope);
    const out = await collect(executor.run([]));
    expect(out.length).toBeGreaterThanOrEqual(3);
    expect(typeof context[0]?.["finished_at"]).toBe("string");
  });

  test("steer outputs pass through untranslated", async () => {
    const marker = { type: "text", text: "steered" };
    const agent = {
      replyStream: async function* () {
        yield new SteerOutput(marker);
        yield { type: "TEXT_BLOCK_START", block_id: "b1" };
        yield { type: "TEXT_BLOCK_DELTA", block_id: "b1", delta: "x" };
        yield { type: "TEXT_BLOCK_END", block_id: "b1" };
      },
    };
    const envelope = new Envelope("s1");
    const executor = new AgentExecutor(agent, envelope);
    const out = await collect(executor.run([]));
    expect(out[0]).toBe(marker);
  });

  test("agent errors propagate", async () => {
    const agent = {
      // eslint-disable-next-line require-yield -- intentionally throws before any yield
      replyStream: async function* () {
        throw new Error("agent boom");
      },
    };
    const envelope = new Envelope("s1");
    const executor = new AgentExecutor(agent, envelope);
    await expect(async () => {
      await collect(executor.run([]));
    }).toThrow("agent boom");
  });

  test("end-to-end: AgentLoop through executor and envelope", async () => {
    const openai = BUILTIN_PROVIDERS.find((p) => p.id === "openai")!;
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
    let call = 0;
    const fetchFn = (async () => {
      const body = call++ === 0 ? toolCallSse : textSse;
      return new Response(body, {
        headers: { "content-type": "text/event-stream" },
      });
    }) as unknown as typeof fetch;
    const toolkit = new Toolkit().register({
      name: "shell",
      description: "x",
      parameters: { type: "object", properties: { cmd: { type: "string" } } },
      execute: () => "files",
    });
    const loop = new AgentLoop({
      preset: openai,
      apiKey: "sk",
      model: "gpt-5",
      toolkit,
      fetchFn,
    });
    const envelope = new Envelope("s1");
    const executor = new AgentExecutor(
      {
        replyStream: (msgs: unknown[]) => loop.replyStream(msgs as never),
        state: loop.state,
      },
      envelope,
    );
    await collect(executor.run([textMsg("user", "list")]));
    await collect(envelope.finalize());
    expect(envelope.response.status).toBe("completed");
    expect(envelope.response.output.map((m) => m.type)).toEqual([
      "plugin_call",
      "plugin_call_output",
      "message",
    ]);
    const lastContent = envelope.response.output[2]?.content[0] as Record<
      string,
      unknown
    >;
    expect(lastContent?.["text"]).toBe("done");
  });
});
