import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import {
  advanceProjectionWatermark,
  ContentDraft,
  ConversationEventStore,
  EventConflictError,
  initializeEventDatabase,
} from "./event-store.ts";

const dirs: string[] = [];
function tmpDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "qp-events-"));
  dirs.push(dir);
  return join(dir, "session.db");
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("ConversationEventStore", () => {
  test("replay is idempotent and conflicts are rejected", () => {
    const store = new ConversationEventStore(tmpDb());
    try {
      const first = store.append({
        event_type: "turn.started",
        payload: { source: "console" },
        idempotency_key: "turn:t1:started",
        turn_id: "t1",
      });
      const replayed = store.append({
        event_type: "turn.started",
        payload: { source: "console" },
        idempotency_key: "turn:t1:started",
        turn_id: "t1",
      });
      expect(replayed.seq).toBe(first.seq);
      expect(store.iterEvents()).toHaveLength(1);
      expect(() =>
        store.append({
          event_type: "turn.started",
          payload: { source: "feishu" },
          idempotency_key: "turn:t1:started",
          turn_id: "t1",
        }),
      ).toThrow(EventConflictError);
      expect(store.iterEvents()).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  test("batch and content objects commit atomically", () => {
    const store = new ConversationEventStore(tmpDb());
    try {
      const content = ContentDraft.fromText("text-v1", "hello");
      const records = store.appendBatch(
        [
          {
            event_type: "message.appended",
            payload: { content_hash: content.contentHash },
            idempotency_key: "message:m1",
            turn_id: "t1",
            message_id: "m1",
          },
          {
            event_type: "turn.completed",
            payload: { status: "completed" },
            idempotency_key: "turn:t1:completed",
            turn_id: "t1",
          },
        ],
        [content],
      );
      expect(records.map((r) => r.seq)).toEqual([1, 2]);
      const read = store.readObject(content.contentHash);
      expect(read?.[0]).toBe("text-v1");
      expect(new TextDecoder().decode(read?.[1])).toBe("hello");
    } finally {
      store.close();
    }
  });

  test("failed batch rolls back new objects and events", () => {
    const store = new ConversationEventStore(tmpDb());
    try {
      const content = ContentDraft.fromText("text-v1", "rollback");
      expect(() =>
        store.appendBatch(
          [{ event_type: "", payload: {}, idempotency_key: "invalid" }],
          [content],
        ),
      ).toThrow("event type and idempotency key are required");
      expect(store.iterEvents()).toEqual([]);
      expect(store.readObject(content.contentHash)).toBeNull();
    } finally {
      store.close();
    }
  });

  test("projection watermark only advances", () => {
    const path = tmpDb();
    const db = new Database(path);
    initializeEventDatabase(db);
    advanceProjectionWatermark(db, 5, "2026-01-01T00:00:00+00:00");
    advanceProjectionWatermark(db, 3, "2026-01-02T00:00:00+00:00");
    const row = db
      .query(
        "SELECT last_event_seq AS seq, updated_at AS ts FROM projection_watermarks",
      )
      .get() as { seq: number; ts: string };
    expect(row.seq).toBe(5);
    expect(row.ts).toBe("2026-01-01T00:00:00+00:00");
    db.close();
  });

  test("invalid draft fields are rejected", () => {
    const store = new ConversationEventStore(tmpDb());
    try {
      expect(() =>
        store.append({
          event_type: "x",
          payload: {},
          idempotency_key: "k",
          payload_version: 0,
        }),
      ).toThrow("payload version must be positive");
      expect(() => store.iterEvents(-1)).toThrow(
        "after_seq must not be negative",
      );
    } finally {
      store.close();
    }
  });
});
