import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TranscriptStore } from "./transcript-store.ts";
import {
  TRANSCRIPT_RECORDING_READY_KEY,
  TRANSCRIPT_TURN_ID_CONTEXT_KEY,
  TranscriptRecorder,
  type RecorderMessage,
  type RecorderRequest,
} from "./transcript-recorder.ts";
import { getReplayReceipt } from "./replay-persistence.ts";

const dirs: string[] = [];
const stores: TranscriptStore[] = [];
function tmpStore(): TranscriptStore {
  const dir = mkdtempSync(join(tmpdir(), "qp-recorder-"));
  dirs.push(dir);
  const store = new TranscriptStore(join(dir, "session.db"));
  stores.push(store);
  return store;
}
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function request(): RecorderRequest {
  return {
    session_id: "session-1",
    user_id: "user-1",
    channel: "console",
    input: [
      {
        id: "user-message",
        role: "user",
        content: [{ type: "text", text: "hello" }],
        metadata: { qwenpaw_client_message_id: "client-1" },
      } as RecorderMessage,
    ],
  };
}

describe("TranscriptRecorder", () => {
  test("records id-less console user input under a generated id", async () => {
    // The console SDK sends user input without an id; its identity is
    // metadata.qwenpaw_client_message_id. Such input must still be
    // persisted or the user turn disappears from history on reload.
    const store = tmpStore();
    const req: RecorderRequest = {
      session_id: "session-1",
      user_id: "user-1",
      channel: "console",
      input: [
        {
          role: "user",
          content: [{ type: "text", text: "hello again" }],
          metadata: { qwenpaw_client_message_id: "client-9" },
        } as unknown as RecorderMessage,
      ],
    };
    const recorder = new TranscriptRecorder({ store, request: req });
    await recorder.start();
    const assignedId = (req.input[0] as RecorderMessage).id;
    expect(req.input[0]?.timestamp).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(assignedId).toMatch(/^msg_[0-9a-f]{32}$/);
    expect(
      store.findTurnForMessage({
        session_id: "session-1",
        message_id: assignedId,
      }),
    ).toBe("client:client-9");
    expect(
      store.findTurnForMessage({
        session_id: "session-1",
        client_message_id: "client-9",
      }),
    ).toBe("client:client-9");
  });

  test("records request and terminal response", async () => {
    const store = tmpStore();
    const req = request();
    const recorder = new TranscriptRecorder({ store, request: req });
    expect(recorder.turnId).toBe("client:client-1");
    expect(req.request_context?.[TRANSCRIPT_TURN_ID_CONTEXT_KEY]).toBe(
      "client:client-1",
    );
    await recorder.start();
    expect(req.request_context?.[TRANSCRIPT_RECORDING_READY_KEY]).toBe(true);
    expect(
      store.findTurnForMessage({
        session_id: "session-1",
        message_id: "user-message",
      }),
    ).toBe("client:client-1");

    const assistant: RecorderMessage = {
      id: "assistant-message",
      role: "assistant",
      content: [{ type: "text", text: "hi" }],
      status: "completed",
      sequence_number: 7,
      metadata: {},
    } as RecorderMessage;
    await recorder.observe(assistant);
    expect(getReplayReceipt()?.message_id).toBe("assistant-message");
    expect(getReplayReceipt()?.committed).toBe(true);

    await recorder.observe({
      output: [assistant],
      status: "completed",
      completed_at: "2026-01-01T00:00:00+00:00",
    });
    expect(recorder.finished).toBe(true);
    expect(assistant.metadata?.["qwenpaw_transcript_position"]).toMatchObject({
      turn_id: "client:client-1",
    });
  });

  test("turn id resolution priorities", () => {
    const store = tmpStore();
    const withDelivery: RecorderRequest = {
      ...request(),
      request_context: { delivery_id: "d9" },
    };
    expect(
      new TranscriptRecorder({ store, request: withDelivery }).turnId,
    ).toBe("delivery_id:d9");

    const regenerate: RecorderRequest = {
      session_id: "s",
      user_id: "u",
      channel: "console",
      input: [],
      request_context: { qwenpaw_regenerate_from: { message_id: "m-old" } },
    };
    expect(
      new TranscriptRecorder({ store, request: regenerate }).turnId,
    ).toMatch(/^regenerate:m-old:[0-9a-f]{32}$/);

    const plain: RecorderRequest = {
      session_id: "s",
      user_id: "u",
      channel: "console",
      input: [],
    };
    expect(new TranscriptRecorder({ store, request: plain }).turnId).toMatch(
      /^turn:[0-9a-f]{32}$/,
    );
  });

  test("in-progress observations are not recorded as final", async () => {
    const store = tmpStore();
    const req = request();
    const recorder = new TranscriptRecorder({ store, request: req });
    await recorder.start();
    const streaming: RecorderMessage = {
      id: "m-stream",
      role: "assistant",
      content: [{ type: "text", text: "partial" }],
      status: "in_progress",
      metadata: {},
    } as RecorderMessage;
    await recorder.observe(streaming);
    expect(
      store.findTurnForMessage({
        session_id: "session-1",
        message_id: "m-stream",
      }),
    ).toBeNull();
  });

  test("finishFailed settles a running turn", async () => {
    const store = tmpStore();
    const recorder = new TranscriptRecorder({ store, request: request() });
    await recorder.start();
    await recorder.finishFailed({ code: "boom", message: "" });
    expect(recorder.finished).toBe(true);
    expect(
      store.failTurn({
        session_id: "session-1",
        turn_id: recorder.turnId,
        error: { code: "boom", message: "" },
      }),
    ).toBe(false);
  });
});
