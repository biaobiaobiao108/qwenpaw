import { describe, expect, test } from "bun:test";
import { Envelope } from "./envelope.ts";
import {
  SteerControl,
  SteerMiddleware,
  type SteerAgentLike,
  type SteerRecorderLike,
} from "./steer.ts";
import type { SteerReceipt } from "../chats/transcript-store.ts";

function fakeRecorder(): SteerRecorderLike & {
  state: {
    receipts: SteerReceipt[];
    applied: unknown[];
    failedReason: string | null;
  };
} {
  let counter = 0;
  const state = {
    receipts: [] as SteerReceipt[],
    applied: [] as unknown[],
    failedReason: null as string | null,
  };
  const recorder = {
    turnId: "client:c1",
    ready: true,
    async steerIo(
      method: "acceptSteer" | "failSteers",
      args:
        { client_message_id: string; content: unknown } | { reason: string },
    ) {
      if (method === "acceptSteer") {
        const a = args as { client_message_id: string; content: unknown };
        const existing = state.receipts.find(
          (r) => r.client_message_id === a.client_message_id,
        );
        if (existing) return existing;
        counter += 1;
        const receipt: SteerReceipt = {
          session_id: "s1",
          turn_id: "client:c1",
          client_message_id: a.client_message_id,
          user_message_id: `msg-steer-${counter}`,
          content: a.content,
          append_seq: counter,
          revision: 1,
          status: "accepted",
        };
        state.receipts.push(receipt);
        return receipt;
      }
      state.failedReason = (args as { reason: string }).reason;
      return undefined as never;
    },
    async applySteers(messages: unknown[]) {
      state.applied.push(...messages);
    },
  } as unknown as SteerRecorderLike;
  return Object.assign(recorder, { state });
}

function fakeAgent(): SteerAgentLike {
  return {
    name: "main",
    reactConfig: { max_iters: 10 },
    state: {
      context: [],
      middle_context: {},
      cur_iter: 1,
      reply_context: { structured_schema: null },
      hasAwaitingToolCalls: () => false,
    },
  };
}

function wired(recorder: SteerRecorderLike) {
  const control = new SteerControl(recorder);
  const envelope = new Envelope("s1");
  control.envelope = envelope;
  envelope.bindTurn("client:c1", "m-user", "scope");
  return { control, envelope };
}

describe("SteerControl", () => {
  test("accept validates content and dedupes pending", async () => {
    const recorder = fakeRecorder();
    const { control } = wired(recorder);
    control.agent = fakeAgent();
    await expect(
      control.accept("c1", [] as Array<Record<string, unknown>>),
    ).rejects.toThrow("unsupported_content");
    await expect(
      control.accept("c1", [{ type: "text", text: "  " }]),
    ).rejects.toThrow("unsupported_content");
    await expect(
      control.accept("c1", [{ type: "bogus", text: "x" }]),
    ).rejects.toThrow("unsupported_content");
    const first = await control.accept("c1", [{ type: "text", text: "wait" }]);
    const second = await control.accept("c1", [{ type: "text", text: "wait" }]);
    expect(first.user_message_id).toBe(second.user_message_id);
    expect(control.pending).toHaveLength(1);
  });

  test("accept without agent reports no_active_turn", async () => {
    const recorder = fakeRecorder();
    const { control } = wired(recorder);
    await expect(
      control.accept("c1", [{ type: "text", text: "wait" }]),
    ).rejects.toThrow("no_active_turn");
  });

  test("apply commits messages, boundary marker and envelope output", async () => {
    const recorder = fakeRecorder();
    const { control, envelope } = wired(recorder);
    const agent = fakeAgent();
    control.agent = agent;
    await control.accept("c1", [{ type: "text", text: "wait" }]);
    const outputs: unknown[] = [];
    for await (const out of control.apply(agent)) outputs.push(out);
    expect(outputs.length).toBeGreaterThanOrEqual(1);
    expect(agent.state.context).toHaveLength(1);
    expect(agent.state.context[0]?.id).toBe("msg-steer-1");
    expect(control.pending).toHaveLength(0);
    const marker = agent.state.middle_context[
      "qwenpaw_steer_boundary"
    ] as Record<string, unknown>;
    expect(marker["message_ids"]).toEqual(["msg-steer-1"]);
    expect(envelope.response.output.map((m) => m.id)).toEqual(["msg-steer-1"]);
    expect(recorder.state.applied).toHaveLength(1);
  });

  test("close fails pending steers with reason", async () => {
    const recorder = fakeRecorder();
    const { control } = wired(recorder);
    control.agent = fakeAgent();
    await control.accept("c1", [{ type: "text", text: "wait" }]);
    await control.close("turn_finished");
    expect(recorder.state.failedReason).toBe("turn_finished");
    expect(control.pending).toHaveLength(0);
    expect(control.unavailable).toBe("no_active_turn");
  });

  test("ownsRequest matches transcript turn context key", () => {
    const recorder = fakeRecorder();
    const { control } = wired(recorder);
    expect(
      control.ownsRequest({
        request_context: { _qwenpaw_transcript_turn_id: "client:c1" },
      }),
    ).toBe(true);
    expect(control.ownsRequest({ request_context: {} })).toBe(false);
  });

  test("middleware continues reply when steers pending", async () => {
    const recorder = fakeRecorder();
    const { control } = wired(recorder);
    const agent = fakeAgent();
    control.agent = agent;
    await control.accept("c1", [{ type: "text", text: "wait" }]);
    const middleware = new SteerMiddleware(control);
    const seen: string[] = [];
    async function* handler() {
      yield { type: "REPLY_END", finished_reason: "completed" };
      yield { type: "TEXT_BLOCK_DELTA" };
    }
    for await (const event of middleware.onReply(agent, handler)) {
      seen.push(String((event as { type: string }).type));
    }
    // continue_reply returned true, so REPLY_END is swallowed and the
    // stream continues with the next event.
    expect(seen).toEqual(["TEXT_BLOCK_DELTA"]);
  });
});
