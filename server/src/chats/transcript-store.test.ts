import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TranscriptStore } from "./transcript-store.ts";
import type { MessageDump } from "./transcript-blocks.ts";

const dirs: string[] = [];
const stores: TranscriptStore[] = [];
function tmpStore(): TranscriptStore {
  const dir = mkdtempSync(join(tmpdir(), "qp-transcript-"));
  dirs.push(dir);
  const store = new TranscriptStore(join(dir, "session.db"));
  stores.push(store);
  return store;
}
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function msg(
  id: string,
  role: string,
  text: string,
  extra: Record<string, unknown> = {},
): MessageDump {
  return {
    id,
    role,
    content: [{ type: "text", text }],
    metadata: {},
    ...extra,
  } as MessageDump;
}

describe("TranscriptStore write side", () => {
  test("start, upsert, commit and readback through events", () => {
    const store = tmpStore();
    store.startTurn({
      session_id: "s1",
      user_id: "u1",
      channel: "console",
      turn_id: "t1",
    });
    store.startTurn({
      session_id: "s1",
      user_id: "u1",
      channel: "console",
      turn_id: "t1",
    });
    store.upsertMessage({
      session_id: "s1",
      turn_id: "t1",
      message: msg("m1", "user", "hello"),
      ordinal: 0,
    });
    // identical snapshot does not append a second message.committed
    store.upsertMessage({
      session_id: "s1",
      turn_id: "t1",
      message: msg("m1", "user", "hello"),
      ordinal: 0,
    });
    store.commitTurn({
      session_id: "s1",
      turn_id: "t1",
      status: "completed",
      messages: [[msg("m2", "assistant", "hi"), 1]],
      finished_at: "2026-01-01T00:00:00+00:00",
    });
    expect(
      store.findTurnForMessage({ session_id: "s1", message_id: "m2" }),
    ).toBe("t1");
    expect(
      store.hasSession({ session_id: "s1", user_id: "u1", channel: "console" }),
    ).toBe(true);
    expect(() =>
      store.hasSession({
        session_id: "s1",
        user_id: "other",
        channel: "console",
      }),
    ).toThrow("transcript session identity mismatch");
  });

  test("identity mismatch and missing turn are rejected", () => {
    const store = tmpStore();
    store.startTurn({
      session_id: "s1",
      user_id: "u1",
      channel: "console",
      turn_id: "t1",
    });
    expect(() =>
      store.startTurn({
        session_id: "s1",
        user_id: "u2",
        channel: "console",
        turn_id: "t2",
      }),
    ).toThrow("transcript session identity mismatch");
    expect(() =>
      store.upsertMessage({
        session_id: "s1",
        turn_id: "nope",
        message: msg("m1", "user", "x"),
        ordinal: 0,
      }),
    ).toThrow("transcript turn does not exist");
  });

  test("legacy import seeds turns once", () => {
    const store = tmpStore();
    const legacy = [
      msg("m1", "user", "q", {
        metadata: { timestamp: "2026-01-01T00:00:00+00:00" },
      }),
      msg("m2", "assistant", "a"),
      msg("m3", "user", "q2"),
    ];
    expect(
      store.importLegacyMessages({
        session_id: "s1",
        user_id: "u1",
        channel: "console",
        messages: legacy,
      }),
    ).toBe(true);
    expect(
      store.importLegacyMessages({
        session_id: "s1",
        user_id: "u1",
        channel: "console",
        messages: legacy,
      }),
    ).toBe(false);
    expect(
      store.findTurnForMessage({ session_id: "s1", message_id: "m3" }),
    ).toBe("legacy:2");
  });

  test("steer receipts accept, apply and fail", () => {
    const store = tmpStore();
    store.startTurn({
      session_id: "s1",
      user_id: "u1",
      channel: "console",
      turn_id: "t1",
    });
    const receipt = store.acceptSteer({
      session_id: "s1",
      turn_id: "t1",
      client_message_id: "c1",
      content: [{ type: "text", text: "wait" }],
    });
    expect(receipt.status).toBe("accepted");
    const again = store.acceptSteer({
      session_id: "s1",
      turn_id: "t1",
      client_message_id: "c1",
      content: [{ type: "text", text: "wait" }],
    });
    expect(again.user_message_id).toBe(receipt.user_message_id);
    store.applySteers({
      session_id: "s1",
      turn_id: "t1",
      messages: [
        [
          {
            id: receipt.user_message_id,
            role: "user",
            content: [{ type: "text", text: "wait" }],
            metadata: { input_kind: "steer" },
          } as MessageDump,
          1,
        ],
      ],
      step_index: 2,
    });
    const steers = store.listSteers({ session_id: "s1" });
    expect(steers).toHaveLength(1);
    expect(steers[0]?.status).toBe("applied");
    expect(steers[0]?.applied_step_index).toBe(2);
  });

  test("failTurn fails pending steers", () => {
    const store = tmpStore();
    store.startTurn({
      session_id: "s1",
      user_id: "u1",
      channel: "console",
      turn_id: "t1",
    });
    store.acceptSteer({
      session_id: "s1",
      turn_id: "t1",
      client_message_id: "c1",
      content: [{ type: "text", text: "x" }],
    });
    expect(
      store.failTurn({
        session_id: "s1",
        turn_id: "t1",
        error: { code: "boom", message: "" },
      }),
    ).toBe(true);
    expect(store.listSteers({ session_id: "s1" })[0]?.status).toBe("failed");
    expect(
      store.failTurn({
        session_id: "s1",
        turn_id: "t1",
        error: { code: "boom", message: "" },
      }),
    ).toBe(false);
  });

  test("runtime state writes a revision and usage attaches", () => {
    const store = tmpStore();
    store.startTurn({
      session_id: "s1",
      user_id: "u1",
      channel: "console",
      turn_id: "t1",
    });
    const [generation, wrote] = store.writeRuntimeState({
      session_id: "s1",
      user_id: "u1",
      channel: "console",
      state: {
        agent: {
          state: {
            context: [
              {
                id: "m1",
                role: "user",
                content: [{ type: "text", text: "hi" }],
              },
            ],
            reply_context: {},
            middle_context: {},
          },
          scroll: {},
        },
      },
      turn_id: "t1",
    });
    expect(wrote).toBe(true);
    expect(generation).toBe(0);
    store.upsertMessage({
      session_id: "s1",
      turn_id: "t1",
      message: msg("m2", "assistant", "answer"),
      ordinal: 1,
    });
    expect(
      store.attachTurnUsage({
        session_id: "s1",
        turn_id: "t1",
        usage: { input_tokens: 3 },
        context_usage: { estimated_tokens: 3 },
      }),
    ).toBe(true);
    expect(store.hasTurnRevision({ session_id: "s1", turn_id: "t1" })).toBe(
      false,
    );
    store.finishTurn({
      session_id: "s1",
      turn_id: "t1",
      status: "completed",
      finished_at: "2026-01-01T00:00:00+00:00",
    });
    expect(store.hasTurnRevision({ session_id: "s1", turn_id: "t1" })).toBe(
      true,
    );
  });
});
