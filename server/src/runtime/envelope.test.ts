import { describe, expect, test } from "bun:test";
import { Envelope } from "./envelope.ts";

async function collect(gen: AsyncGenerator<unknown>): Promise<unknown[]> {
  const out: unknown[] = [];
  for await (const item of gen) {
    // Snapshot at yield time: the envelope mutates and re-yields the
    // same response object (created -> in_progress), as in Python.
    out.push(JSON.parse(JSON.stringify(item)) as unknown);
  }
  return out;
}

type AnyObj = Record<string, unknown>;

describe("Envelope", () => {
  test("response creation emits created then in_progress with seq", async () => {
    const env = new Envelope("sess-1");
    const created = (await collect(env.emitResponseCreated())) as AnyObj[];
    expect(created).toHaveLength(2);
    expect(created[0]?.["status"]).toBe("created");
    expect(created[1]?.["status"]).toBe("in_progress");
    expect(created[0]?.["sequence_number"]).toBe(1);
    expect(created[1]?.["sequence_number"]).toBe(2);
    expect(env.response.session_id).toBe("sess-1");
    expect(env.response.object).toBe("response");
  });

  test("text block streaming accumulates into completed message", async () => {
    const env = new Envelope("s1");
    await collect(env.emitResponseCreated());
    await collect(
      env.translateEvent({ type: "TEXT_BLOCK_START", block_id: "b1" }),
    );
    const deltas = (await collect(
      env.translateEvent({
        type: "TEXT_BLOCK_DELTA",
        block_id: "b1",
        delta: "Hel",
      }),
    )) as AnyObj[];
    expect(deltas[0]?.["text"]).toBe("Hel");
    expect(deltas[0]?.["delta"]).toBe(true);
    await collect(
      env.translateEvent({
        type: "TEXT_BLOCK_DELTA",
        block_id: "b1",
        delta: "lo",
      }),
    );
    await collect(
      env.translateEvent({ type: "TEXT_BLOCK_END", block_id: "b1" }),
    );
    const fin = (await collect(env.finalize())) as AnyObj[];
    const completed = fin.find((o) => o["type"] === "message") as AnyObj;
    expect(completed?.["status"]).toBe("completed");
    const content = completed?.["content"] as AnyObj[];
    expect(content[0]?.["text"]).toBe("Hello");
    expect(env.response.status).toBe("completed");
    expect(env.response.output).toHaveLength(1);
  });

  test("thinking and tool call finalize ordering", async () => {
    const env = new Envelope("s1");
    await collect(
      env.translateEvent({ type: "TEXT_BLOCK_START", block_id: "t1" }),
    );
    await collect(
      env.translateEvent({
        type: "TEXT_BLOCK_DELTA",
        block_id: "t1",
        delta: "answer",
      }),
    );
    await collect(
      env.translateEvent({ type: "TEXT_BLOCK_END", block_id: "t1" }),
    );
    // reasoning start finalizes the text message first
    const reasoningStart = await collect(
      env.translateEvent({ type: "THINKING_BLOCK_START", block_id: "r1" }),
    );
    expect(reasoningStart.length).toBeGreaterThanOrEqual(2);
    expect((reasoningStart[1] as AnyObj)["type"]).toBe("reasoning");
    await collect(
      env.translateEvent({
        type: "THINKING_BLOCK_DELTA",
        block_id: "r1",
        delta: "why",
      }),
    );
    await collect(
      env.translateEvent({ type: "THINKING_BLOCK_END", block_id: "r1" }),
    );
    expect(env.response.output.map((m) => m.type)).toEqual([
      "message",
      "reasoning",
    ]);

    await collect(
      env.translateEvent({
        type: "TOOL_CALL_START",
        tool_call_id: "c1",
        tool_call_name: "read",
      }),
    );
    await collect(
      env.translateEvent({
        type: "TOOL_CALL_DELTA",
        tool_call_id: "c1",
        delta: '{"path":',
      }),
    );
    await collect(
      env.translateEvent({
        type: "TOOL_CALL_DELTA",
        tool_call_id: "c1",
        delta: '"x"}',
      }),
    );
    await collect(
      env.translateEvent({ type: "TOOL_CALL_END", tool_call_id: "c1" }),
    );
    await collect(
      env.translateEvent({ type: "TOOL_RESULT_START", tool_call_id: "c1" }),
    );
    await collect(
      env.translateEvent({
        type: "TOOL_RESULT_TEXT_DELTA",
        tool_call_id: "c1",
        delta: "file contents",
      }),
    );
    await collect(
      env.translateEvent({
        type: "TOOL_RESULT_END",
        tool_call_id: "c1",
        state: "success",
      }),
    );
    await collect(env.finalize());
    expect(env.response.output.map((m) => m.type)).toEqual([
      "message",
      "reasoning",
      "plugin_call",
      "plugin_call_output",
    ]);
    const callContent = env.response.output[2]?.content[0] as AnyObj;
    expect((callContent?.["data"] as AnyObj)?.["arguments"]).toBe(
      '{"path":"x"}',
    );
    const outContent = env.response.output[3]?.content[0] as AnyObj;
    expect((outContent?.["data"] as AnyObj)?.["output"]).toBe("file contents");
    expect((outContent?.["data"] as AnyObj)?.["state"]).toBe("success");
  });

  test("tool result snapshot gate suppresses small deltas after first", async () => {
    const env = new Envelope("s1");
    await collect(
      env.translateEvent({
        type: "TOOL_RESULT_START",
        tool_call_id: "c9",
        tool_call_name: "ls",
      }),
    );
    const first = await collect(
      env.translateEvent({
        type: "TOOL_RESULT_TEXT_DELTA",
        tool_call_id: "c9",
        delta: "a",
      }),
    );
    expect(first.length).toBe(1);
    const second = await collect(
      env.translateEvent({
        type: "TOOL_RESULT_TEXT_DELTA",
        tool_call_id: "c9",
        delta: "b",
      }),
    );
    expect(second.length).toBe(0);
    expect(env.collectToolOutput()).toEqual({ c9: "ab" });
    const flushed = await collect(env.flushToolSnapshots());
    // within 1s of last emit the flush is also gated
    expect(flushed.length).toBe(0);
  });

  test("every emitted content carries the msg_id of an emitted message", async () => {
    const env = new Envelope("s1");
    const events: unknown[] = [
      {
        type: "TOOL_CALL_START",
        tool_call_id: "c1",
        tool_call_name: "read",
      },
      { type: "TOOL_CALL_DELTA", tool_call_id: "c1", delta: "{}" },
      { type: "TOOL_CALL_END", tool_call_id: "c1" },
      // Result deltas without a preceding TOOL_RESULT_START must still
      // reference a message the client has already received.
      {
        type: "TOOL_RESULT_TEXT_DELTA",
        tool_call_id: "c1",
        delta: "contents",
      },
      { type: "TOOL_RESULT_END", tool_call_id: "c1", state: "success" },
      {
        type: "TOOL_RESULT_DATA_DELTA",
        tool_call_id: "c2",
        block_id: "d1",
        media_type: "image/png",
        data: "abc",
      },
      { type: "TOOL_RESULT_END", tool_call_id: "c2", state: "success" },
    ];
    const emitted: AnyObj[] = [];
    for (const event of events) {
      emitted.push(
        ...((await collect(
          env.translateEvent(event as Record<string, unknown>),
        )) as AnyObj[]),
      );
    }
    emitted.push(...((await collect(env.finalize())) as AnyObj[]));
    const messageIds = new Set(
      emitted
        .filter((o) => o["object"] === "message")
        .map((o) => o["id"] as string),
    );
    const contents = emitted.filter((o) => o["object"] === "content");
    expect(contents.length).toBeGreaterThan(0);
    for (const content of contents) {
      expect(messageIds.has(content["msg_id"] as string)).toBe(true);
    }
  });

  test("event metadata propagates to shallow copies, host wins", async () => {
    const env = new Envelope("s1");
    const out = (await collect(
      env.translateEvent({
        type: "TEXT_BLOCK_START",
        block_id: "b1",
        metadata: { qwenpaw_media_omitted: { count: 2 } },
      }),
    )) as AnyObj[];
    expect((out[0]?.["metadata"] as AnyObj)?.["qwenpaw_media_omitted"]).toEqual(
      {
        count: 2,
      },
    );
    await collect(
      env.translateEvent({ type: "TEXT_BLOCK_END", block_id: "b1" }),
    );
    await collect(env.finalize());
    // media-omitted notice absorbed onto the completed message
    const msg = env.response.output[0];
    expect(msg?.metadata?.["qwenpaw_media_omitted"]).toEqual({ count: 2 });
  });

  test("data block end emits image/audio/video content", async () => {
    const env = new Envelope("s1");
    await collect(
      env.translateEvent({
        type: "DATA_BLOCK_START",
        block_id: "d1",
        media_type: "image/png",
      }),
    );
    await collect(
      env.translateEvent({
        type: "DATA_BLOCK_DELTA",
        block_id: "d1",
        data: "QUJD",
      }),
    );
    const out = (await collect(
      env.translateEvent({ type: "DATA_BLOCK_END", block_id: "d1" }),
    )) as AnyObj[];
    expect(out[0]?.["type"]).toBe("image");
    expect(out[0]?.["image_url"]).toBe("data:image/png;base64,QUJD");
  });

  test("error envelope finalizes open work as failed", async () => {
    const env = new Envelope("s1");
    await collect(
      env.translateEvent({ type: "TEXT_BLOCK_START", block_id: "b1" }),
    );
    await collect(
      env.translateEvent({
        type: "TEXT_BLOCK_DELTA",
        block_id: "b1",
        delta: "partial",
      }),
    );
    await collect(env.errorEnvelope("boom", "E_X"));
    expect(env.response.status).toBe("failed");
    expect(env.response.error).toEqual({ code: "E_X", message: "boom" });
    expect(env.response.output[0]?.status).toBe("failed");
    expect(env.collectPartialBlocks()).toEqual([]);
  });

  test("cancel envelope marks cancelled", async () => {
    const env = new Envelope("s1");
    await collect(env.cancelEnvelope());
    expect(env.response.status).toBe("cancelled");
  });

  test("model call end stores usage and completion metadata", async () => {
    const env = new Envelope("s1");
    await collect(
      env.translateEvent({ type: "TEXT_BLOCK_START", block_id: "b1" }),
    );
    await collect(
      env.translateEvent({
        type: "MODEL_CALL_END",
        input_tokens: 10,
        output_tokens: 5,
        metadata: { qwenpaw_model_completion: { reason: "stop" } },
      }),
    );
    expect(env.response.usage).toEqual({ input_tokens: 10, output_tokens: 5 });
    expect(env.response.metadata?.["qwenpaw_model_completion"]).toEqual({
      reason: "stop",
    });
  });

  test("prepareSteer, bindTurn and appendSteer maintain anchor", async () => {
    const env = new Envelope("s1");
    env.bindTurn("turn-1", "m-user", "scope-1");
    const steer = env.prepareSteer({
      user_message_id: "m-steer",
      client_message_id: "c1",
      append_seq: 1,
      content: [{ type: "text", text: "wait" }],
    });
    expect(steer.metadata?.["input_kind"]).toBe("steer");
    expect(steer.metadata?.["steer_scope"]).toBe("scope-1");
    env.appendSteer(steer);
    expect(env.inputAnchor).toBe("m-steer");
    expect(env.response.output).toHaveLength(1);
    expect(env.response.metadata?.["turn_id"]).toBe("turn-1");
  });

  test("exceed max iters emits warning message", async () => {
    const env = new Envelope("s1");
    await collect(
      env.translateEvent({ type: "EXCEED_MAX_ITERS", name: "main" }),
    );
    const msg = env.response.output[0];
    expect(env.response.metadata?.stop_reason).toBe("max_iterations");
    expect(msg?.content[0]?.["text"]).toContain("maximum number of iterations");
    expect(msg?.status).toBe("completed");
  });
});
