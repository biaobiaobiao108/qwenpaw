import { describe, expect, test } from "bun:test";
import type { StreamEvent } from "../../providers/client.ts";
import {
  chatEventHasMeaningfulContent,
  hasMeaningfulStreamContent,
  markRecoveryTerminal,
  streamWithOverflowRecovery,
} from "./overflow-recovery.ts";

async function collect<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const chunk of stream) out.push(chunk);
  return out;
}

async function* throwingStream(make: () => Error): AsyncGenerator<string> {
  const sink: string[] = [];
  if (sink.length > 0) yield sink[0] as string;
  throw make();
}

describe("hasMeaningfulStreamContent", () => {
  test("block rules mirror stream_progress.py", () => {
    expect(hasMeaningfulStreamContent([{ type: "text", text: "hi" }])).toBe(
      true,
    );
    expect(hasMeaningfulStreamContent([{ type: "text", text: "" }])).toBe(
      false,
    );
    expect(
      hasMeaningfulStreamContent([{ type: "thinking", thinking: "t" }]),
    ).toBe(true);
    expect(
      hasMeaningfulStreamContent([{ type: "tool_use", name: "", input: {} }]),
    ).toBe(false);
    expect(
      hasMeaningfulStreamContent([
        { type: "tool_use", name: "shell", input: {} },
      ]),
    ).toBe(true);
    expect(
      hasMeaningfulStreamContent([
        { type: "data", source: { type: "url", url: "https://x/y.png" } },
      ]),
    ).toBe(true);
    expect(hasMeaningfulStreamContent("")).toBe(false);
  });

  test("chat events: deltas with payload are meaningful", () => {
    const ev = (e: StreamEvent) => chatEventHasMeaningfulContent(e);
    expect(ev({ type: "text_delta", text: "a" })).toBe(true);
    expect(ev({ type: "text_delta", text: "" })).toBe(false);
    expect(ev({ type: "done" })).toBe(false);
    expect(
      ev({
        type: "tool_call_start",
        toolCallStart: { id: "1", name: "shell" },
      }),
    ).toBe(true);
    expect(
      ev({ type: "tool_call_start", toolCallStart: { id: "1", name: "" } }),
    ).toBe(false);
  });
});

describe("streamWithOverflowRecovery", () => {
  test("error before meaningful output recovers and restarts, discarding buffer", async () => {
    let attempt = 0;
    const factory = async function* (): AsyncGenerator<string> {
      attempt += 1;
      if (attempt === 1) {
        yield "buffered-junk";
        throw new Error("overflow");
      }
      yield "meaningful";
      yield "tail";
    };
    let recoveries = 0;
    const out = await collect(
      streamWithOverflowRecovery<string>(
        factory,
        async () => {
          recoveries += 1;
          return true;
        },
        { meaningful: (c) => c !== "buffered-junk" },
      ),
    );
    expect(out).toEqual(["meaningful", "tail"]);
    expect(recoveries).toBe(1);
    expect(attempt).toBe(2);
  });

  test("error after meaningful output propagates without recovery", async () => {
    const factory = async function* (): AsyncGenerator<string> {
      yield "real-output";
      throw new Error("mid-stream failure");
    };
    let recoveries = 0;
    await expect(
      collect(
        streamWithOverflowRecovery<string>(factory, async () => {
          recoveries += 1;
          return true;
        }),
      ),
    ).rejects.toThrow("mid-stream failure");
    expect(recoveries).toBe(0);
  });

  test("recover returning false propagates the original error", async () => {
    const factory = () => throwingStream(() => new Error("overflow"));
    await expect(
      collect(streamWithOverflowRecovery<string>(factory, async () => false)),
    ).rejects.toThrow("overflow");
  });

  test("shared budget: second refusal spends the last recovery", async () => {
    let attempts = 0;
    let recoveries = 0;
    const factory = () =>
      throwingStream(() => {
        attempts += 1;
        return new Error(`refusal-${attempts}`);
      });
    await expect(
      collect(
        streamWithOverflowRecovery<string>(
          factory,
          async () => {
            recoveries += 1;
            return true;
          },
          { maxRecoveries: 1 },
        ),
      ),
    ).rejects.toThrow("refusal-2");
    expect(recoveries).toBe(1);
    expect(attempts).toBe(2);
  });

  test("terminal-marked error skips recovery", async () => {
    const factory = () =>
      throwingStream(() => markRecoveryTerminal(new Error("give up")));
    let recoveries = 0;
    await expect(
      collect(
        streamWithOverflowRecovery<string>(factory, async () => {
          recoveries += 1;
          return true;
        }),
      ),
    ).rejects.toThrow("give up");
    expect(recoveries).toBe(0);
  });

  test("recover raising a fresh error consumes budget and retries recovery", async () => {
    let calls = 0;
    const flakyFactory = async function* (): AsyncGenerator<string> {
      calls += 1;
      if (calls === 1) throw new Error("first refusal");
      yield "ok";
    };
    let recoveries = 0;
    const out = await collect(
      streamWithOverflowRecovery<string>(flakyFactory, async (err) => {
        recoveries += 1;
        if (recoveries === 1) throw new Error("recovery itself refused");
        void err;
        return true;
      }),
    );
    expect(out).toEqual(["ok"]);
    expect(recoveries).toBe(2);
  });
});
