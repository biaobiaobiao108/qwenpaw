import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TranscriptCatalog } from "./transcript-catalog.ts";

const dirs: string[] = [];
const catalogs: TranscriptCatalog[] = [];
function tmpCatalog(): TranscriptCatalog {
  const dir = mkdtempSync(join(tmpdir(), "qp-fork-"));
  dirs.push(dir);
  const catalog = new TranscriptCatalog(dir);
  catalogs.push(catalog);
  return catalog;
}
afterEach(() => {
  for (const c of catalogs.splice(0)) c.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const src = { session_id: "s1", user_id: "u1", channel: "console" };
const dst = { session_id: "s2", user_id: "u1", channel: "console" };

function seedCompletedTurn(catalog: TranscriptCatalog): void {
  catalog.startTurn({ ...src, turn_id: "t1" });
  catalog.upsertMessage({
    ...src,
    turn_id: "t1",
    message: {
      id: "m1",
      role: "user",
      content: [{ type: "text", text: "hello" }],
      metadata: {},
    },
    ordinal: 0,
  });
  catalog.writeRuntimeState({
    ...src,
    state: {
      agent: {
        state: {
          context: [
            {
              id: "m1",
              role: "user",
              content: [{ type: "text", text: "hello" }],
            },
          ],
          reply_context: {},
          middle_context: {},
        },
      },
    },
    turn_id: "t1",
  });
  catalog.commitTurn({
    ...src,
    turn_id: "t1",
    status: "completed",
    messages: [
      [
        {
          id: "m2",
          role: "assistant",
          content: [{ type: "text", text: "hi" }],
          metadata: {},
        },
        1,
      ],
    ],
    finished_at: "2026-01-01T00:00:00+00:00",
  });
}

describe("TranscriptCatalog fork/clone/restore", () => {
  test("fork at settled turn copies messages and runtime", () => {
    const catalog = tmpCatalog();
    seedCompletedTurn(catalog);
    expect(catalog.canForkTurn({ ...src, turn_id: "t1" })).toBe(true);
    const seq = catalog.forkAtTurn({
      source_session_id: "s1",
      source_user_id: "u1",
      source_channel: "console",
      source_chat_id: "chat-1",
      turn_id: "t1",
      target_session_id: "s2",
      target_user_id: "u1",
      target_channel: "console",
      target_storage_id: "fork-storage-1",
    });
    expect(seq).toBe(1);
    expect(catalog.storageIdFor(dst)).toBe("fork-storage-1");
    expect(
      catalog.findTurnForMessage({ session_id: "s2", message_id: "m1" }),
    ).toBe("t1");
    expect(
      catalog.findTurnForMessage({ session_id: "s2", message_id: "m2" }),
    ).toBe("t1");
    const snapshot = catalog.readRuntimeState(dst);
    expect(snapshot).not.toBeNull();
    const context = (
      (snapshot?.state["agent"] as Record<string, unknown>)?.[
        "state"
      ] as Record<string, unknown>
    )?.["context"] as unknown[];
    expect(context).toHaveLength(1);
  });

  test("fork at running turn fails and cleans target", () => {
    const catalog = tmpCatalog();
    seedCompletedTurn(catalog);
    catalog.startTurn({ ...src, turn_id: "t2" });
    expect(() =>
      catalog.forkAtTurn({
        source_session_id: "s1",
        source_user_id: "u1",
        source_channel: "console",
        source_chat_id: "chat-1",
        turn_id: "t2",
        target_session_id: "s2",
        target_user_id: "u1",
        target_channel: "console",
        target_storage_id: "fork-storage-2",
      }),
    ).toThrow("fork turn must be settled");
    expect(() => catalog.storageIdFor(dst)).toThrow("s2");
  });

  test("clone copies completed history", () => {
    const catalog = tmpCatalog();
    seedCompletedTurn(catalog);
    const ok = catalog.cloneSession({
      source_session_id: "s1",
      source_user_id: "u1",
      source_channel: "console",
      target_session_id: "s3",
      target_user_id: "u1",
      target_channel: "console",
      target_storage_id: "clone-storage-1",
    });
    expect(ok).toBe(true);
    expect(
      catalog.findTurnForMessage({ session_id: "s3", message_id: "m2" }),
    ).toBe("t1");
    // second clone into same target is rejected and target survives
    expect(() =>
      catalog.cloneSession({
        source_session_id: "s1",
        source_user_id: "u1",
        source_channel: "console",
        target_session_id: "s3",
        target_user_id: "u1",
        target_channel: "console",
        target_storage_id: "clone-storage-1",
      }),
    ).toThrow("target transcript session already exists");
    expect(catalog.hasSession({ ...dst, session_id: "s3" })).toBe(true);
  });

  test("restore rolls back to exported snapshot and keeps running turns", () => {
    const catalog = tmpCatalog();
    seedCompletedTurn(catalog);
    const blob = catalog.exportSessionDatabase(src);
    catalog.startTurn({ ...src, turn_id: "t2" });
    catalog.upsertMessage({
      ...src,
      turn_id: "t2",
      message: {
        id: "m3",
        role: "user",
        content: [{ type: "text", text: "later" }],
        metadata: {},
      },
      ordinal: 0,
    });
    catalog.restoreSessionDatabase(blob, src);
    // t2 was running at restore time: retained as restored active turn
    expect(
      catalog.findTurnForMessage({ session_id: "s1", message_id: "m3" }),
    ).toBe("t2");
    expect(
      catalog.findTurnForMessage({ session_id: "s1", message_id: "m1" }),
    ).toBe("t1");
  });

  test("rebuildProjections recreates heads from facts", () => {
    const catalog = tmpCatalog();
    seedCompletedTurn(catalog);
    const blob = catalog.exportSessionDatabase(src);
    catalog.restoreSessionDatabase(blob, src);
    expect(
      catalog.findTurnForMessage({ session_id: "s1", message_id: "m2" }),
    ).toBe("t1");
    expect(catalog.readRuntimeState(src)).not.toBeNull();
  });
});
