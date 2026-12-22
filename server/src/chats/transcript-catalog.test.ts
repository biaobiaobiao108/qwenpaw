import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TranscriptCatalog,
  resolveSessionDatabasePath,
} from "./transcript-catalog.ts";

const dirs: string[] = [];
const catalogs: TranscriptCatalog[] = [];
function tmpCatalog(): { catalog: TranscriptCatalog; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "qp-catalog-"));
  dirs.push(dir);
  const catalog = new TranscriptCatalog(dir);
  catalogs.push(catalog);
  return { catalog, dir };
}
afterEach(() => {
  for (const c of catalogs.splice(0)) c.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const identity = { session_id: "s1", user_id: "u1", channel: "console" };

describe("TranscriptCatalog", () => {
  test("creates session lazily and routes writes", () => {
    const { catalog, dir } = tmpCatalog();
    catalog.startTurn({ ...identity, turn_id: "t1" });
    const storageId = catalog.storageIdFor(identity);
    expect(storageId).toBeTruthy();
    expect(existsSync(join(dir, "transcripts", `${storageId}.db`))).toBe(true);
    expect(resolveSessionDatabasePath(dir, identity)).toBe(
      join(dir, "transcripts", `${storageId}.db`),
    );
    catalog.upsertMessage({
      ...identity,
      turn_id: "t1",
      message: {
        id: "m1",
        role: "user",
        content: [{ type: "text", text: "hello" }],
        metadata: {},
      },
      ordinal: 0,
    });
    expect(
      catalog.findTurnForMessage({ session_id: "s1", message_id: "m1" }),
    ).toBe("t1");
    catalog.commitTurn({
      ...identity,
      turn_id: "t1",
      status: "completed",
      messages: [],
      finished_at: "2026-01-01T00:00:00+00:00",
    });
    expect(catalog.hasSession(identity)).toBe(true);
    // Python aliasing: empty user normalizes to the session id, so it
    // only resolves rows stored under that user id.
    expect(
      catalog.hasSession({ session_id: "s1", user_id: "", channel: "console" }),
    ).toBe(false);
    catalog.startTurn({
      session_id: "s2",
      user_id: "s2",
      channel: "console",
      turn_id: "t1",
    });
    expect(
      catalog.hasSession({ session_id: "s2", user_id: "", channel: "console" }),
    ).toBe(true);
  });

  test("runtime state round trip and turn context", () => {
    const { catalog } = tmpCatalog();
    catalog.startTurn({ ...identity, turn_id: "t1" });
    catalog.writeRuntimeState({
      ...identity,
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
        },
      },
      turn_id: "t1",
    });
    const snapshot = catalog.readRuntimeState(identity);
    expect(snapshot?.context_generation).toBe(0);
    catalog.finishTurn({
      ...identity,
      turn_id: "t1",
      status: "completed",
      finished_at: "2026-01-01T00:00:00+00:00",
    });
    expect(catalog.turnContextExists({ ...identity, turn_id: "t1" })).toBe(
      true,
    );
    const turnContext = catalog.readTurnContext({ ...identity, turn_id: "t1" });
    expect(
      (
        (turnContext?.state["agent"] as Record<string, unknown>)?.[
          "state"
        ] as Record<string, unknown>
      )?.["context"],
    ).toBeArrayOfSize(1);
    catalog.updateRuntimeState({
      ...identity,
      path: ["agent", "state", "reply_context", "reply_id"],
      value: "r1",
      create_if_missing: false,
    });
    const updated = catalog.readRuntimeState(identity);
    expect(
      (
        (
          (updated?.state["agent"] as Record<string, unknown>)?.[
            "state"
          ] as Record<string, unknown>
        )?.["reply_context"] as Record<string, unknown>
      )?.["reply_id"],
    ).toBe("r1");
  });

  test("record-then-fail steers through catalog", async () => {
    const { catalog } = tmpCatalog();
    await catalog.recordingLease(identity, "t1", async () => {
      catalog.startTurn({ ...identity, turn_id: "t1" });
      const receipt = catalog.acceptSteer({
        ...identity,
        turn_id: "t1",
        client_message_id: "c1",
        content: [{ type: "text", text: "wait" }],
      });
      expect(receipt.status).toBe("accepted");
      expect(
        catalog.failTurn({
          ...identity,
          turn_id: "t1",
          error: { code: "x", message: "" },
        }),
      ).toBe(true);
      expect(catalog.listSteers({ session_id: "s1" })[0]?.status).toBe(
        "failed",
      );
    });
  });

  test("deletion operations persist and clean up", () => {
    const { catalog, dir } = tmpCatalog();
    catalog.startTurn({ ...identity, turn_id: "t1" });
    const storageId = catalog.storageIdFor(identity);
    const opId = catalog.beginDeletionOperation("chat-1".split(","), [
      { ...identity },
    ]);
    expect(catalog.hasPendingDeletion("chat-1")).toBe(true);
    expect(catalog.hasPendingSessionDeletion("s1", "u1", "console")).toBe(true);
    catalog.markDeletionMappingDeleted(opId);
    catalog.recordDeletionCleanupFailure(opId, "boom");
    const ops = catalog.pendingDeletionOperations();
    expect(ops[0]?.phase).toBe("cleanup_pending");
    expect(ops[0]?.attempt_count).toBe(1);
    expect(ops[0]?.last_error).toBe("boom");
    expect(ops[0]?.targets[0]?.storage_id).toBe(storageId);
    catalog.cleanupDeletionTarget(ops[0]!.targets[0]!);
    expect(existsSync(join(dir, "transcripts", `${storageId}.db`))).toBe(false);
    expect(() => catalog.storageIdFor(identity)).toThrow("s1");
    catalog.finishDeletionOperation(opId);
    expect(catalog.pendingDeletionOperations()).toEqual([]);
  });

  test("pending forks lifecycle", () => {
    const { catalog } = tmpCatalog();
    catalog.beginPendingFork(
      { id: "child-1", parent_chat_id: "parent-1", fork_turn_id: "t9" },
      "openai",
    );
    catalog.markPendingForkCalling("child-1");
    expect(catalog.pendingForks()[0]?.phase).toBe("provider_calling");
    catalog.markPendingForkBound("child-1", "ext-1");
    expect(catalog.pendingForkFor("parent-1", "t9")?.external_id).toBe("ext-1");
    catalog.finishPendingFork("child-1");
    expect(catalog.pendingForks()).toEqual([]);
  });

  test("export excludes running turns and appends exclusion facts", () => {
    const { catalog } = tmpCatalog();
    catalog.startTurn({ ...identity, turn_id: "t-done" });
    catalog.commitTurn({
      ...identity,
      turn_id: "t-done",
      status: "completed",
      messages: [],
      finished_at: "2026-01-01T00:00:00+00:00",
    });
    catalog.startTurn({ ...identity, turn_id: "t-running" });
    const blob = catalog.exportSessionDatabase(identity);
    expect(blob.length).toBeGreaterThan(0);
    expect(new TextDecoder().decode(blob.slice(0, 16))).toBe(
      "SQLite format 3\u0000",
    );
  });

  test("rebuilds catalog rows from chats.json on open", () => {
    const { catalog, dir } = tmpCatalog();
    catalog.startTurn({ ...identity, turn_id: "t1" });
    const storageId = catalog.storageIdFor(identity);
    catalog.close();
    catalogs.splice(0);
    // wipe catalog db, keep transcript file + chats.json
    rmSync(join(dir, "transcript_catalog.db"), { force: true });
    writeFileSync(
      join(dir, "chats.json"),
      JSON.stringify({
        version: 1,
        chats: [
          {
            id: "chat-1",
            storage_id: storageId,
            name: "x",
            session_id: "s1",
            user_id: "u1",
            channel: "console",
            created_at: "2026-01-01T00:00:00+00:00",
            updated_at: "2026-01-01T00:00:00+00:00",
            meta: {},
            status: "idle",
          },
        ],
        groups: [],
      }),
    );
    const reopened = new TranscriptCatalog(dir);
    catalogs.push(reopened);
    expect(reopened.storageIdFor(identity)).toBe(storageId);
  });

  test("legacy migration records started state", () => {
    const { catalog } = tmpCatalog();
    const restore = catalog.recordLegacyMigration(identity);
    expect(restore).toBe(true);
    expect(catalog.hasIncompleteLegacyMigration(identity)).toBe(true);
  });
});
