import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyLogEntry, type LogEntry } from "../types.ts";
import {
  HistoryStore,
  backupHistoryDatabase,
  validateHistoryDatabase,
} from "./history.ts";

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-history-"));
  dbPath = join(dir, "history.db");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function entry(overrides: Partial<LogEntry> = {}): LogEntry {
  return emptyLogEntry({
    kind: "context_msg",
    role: "user",
    content: "hello world tanks",
    createdAt: "2026-01-01T00:00:00+00:00",
    ...overrides,
  });
}

describe("HistoryStore", () => {
  test("append assigns seq, dedup returns existing seq, FTS indexed", () => {
    const store = new HistoryStore(dbPath);
    const seq = store.append({
      sessionId: "s1",
      entry: entry(),
      dedupKey: "m1",
    });
    expect(seq).toBe(1);
    const again = store.append({
      sessionId: "s1",
      entry: entry({ content: "changed" }),
      dedupKey: "m1",
    });
    expect(again).toBe(seq);
    expect(store.count("s1")).toBe(1);
    // FTS porter stemming: "tanks" matches "tank"
    const db = new Database(dbPath, { readonly: true });
    const hits = db
      .query(
        "SELECT rowid FROM conversation_history_fts WHERE conversation_history_fts MATCH ?",
      )
      .all("tank") as Array<Record<string, unknown>>;
    expect(hits).toHaveLength(1);
    db.close();
    store.close();
  });

  test("append_many counts only new rows", () => {
    const store = new HistoryStore(dbPath);
    const inserted = store.appendMany({
      sessionId: "s1",
      entries: [
        [entry({ content: "one" }), "k1"],
        [entry({ content: "two" }), "k2"],
        [entry({ content: "dup" }), "k1"],
      ],
    });
    expect(inserted).toBe(2);
    expect(store.count("s1")).toBe(2);
    store.close();
  });

  test("recall tool rows are excluded from FTS", () => {
    const store = new HistoryStore(dbPath);
    store.append({
      sessionId: "s1",
      entry: entry({ name: "recall_history", content: "secretquery tanks" }),
      dedupKey: "r1",
    });
    store.append({
      sessionId: "s1",
      entry: entry({ name: "shell", content: "real tanks content" }),
      dedupKey: "r2",
    });
    const db = new Database(dbPath, { readonly: true });
    const hits = db
      .query(
        "SELECT rowid FROM conversation_history_fts WHERE conversation_history_fts MATCH ?",
      )
      .all("tanks") as Array<Record<string, unknown>>;
    expect(hits).toHaveLength(1);
    db.close();
    store.close();
  });

  test("update_entry refreshes content/headline and FTS", () => {
    const store = new HistoryStore(dbPath);
    const seq = store.append({
      sessionId: "s1",
      entry: entry(),
      dedupKey: "m1",
    });
    store.updateEntry(seq, {
      content: "updated zebra content",
      headline: "hl",
      blocks: [{ type: "text", text: "updated zebra content" }],
      toolCallId: null,
      name: "shell",
    });
    const contents = store.contentsBySeqs(new Set([seq, 999]));
    expect(contents.get(seq)).toBe("updated zebra content");
    expect(contents.has(999)).toBe(false);
    expect(store.existingSeqs(new Set([seq, 999]))).toEqual(new Set([seq]));
    store.checkIntegrity({ repair: true });
    store.close();
  });

  test("purge dry-run counts, real purge deletes and syncs FTS", () => {
    const store = new HistoryStore(dbPath);
    store.append({
      sessionId: "s1",
      entry: entry({ createdAt: "2020-01-01T00:00:00+00:00" }),
      dedupKey: "old",
    });
    store.append({
      sessionId: "s1",
      entry: entry({ createdAt: "2999-01-01T00:00:00+00:00" }),
      dedupKey: "new",
    });
    const estimate = store.estimatePurge({
      before: "2021-01-01T00:00:00+00:00",
    });
    expect(estimate.rows).toBe(1);
    expect(estimate.contentBytes).toBeGreaterThan(0);
    expect(
      store.purge({ before: "2021-01-01T00:00:00+00:00", dryRun: true }),
    ).toBe(1);
    expect(store.count("s1")).toBe(2);
    expect(store.purge({ before: "2021-01-01T00:00:00+00:00" })).toBe(1);
    expect(store.count("s1")).toBe(1);
    store.close();
  });

  test("claim_session stamps agent on unowned rows once", () => {
    const store = new HistoryStore(dbPath);
    store.append({ sessionId: "s1", entry: entry(), dedupKey: "m1" });
    expect(store.claimSession("s1", "agent-a")).toBe(1);
    expect(store.claimSession("s1", "agent-a")).toBe(0);
    expect(store.claimSession("", "agent-a")).toBe(0);
    store.close();
  });

  test("reconcile moves rows to canonical session and dedupes", () => {
    const store = new HistoryStore(dbPath);
    store.append({
      sessionId: "src",
      entry: entry({ content: "one" }),
      dedupKey: "k1",
    });
    store.append({
      sessionId: "src",
      entry: entry({ content: "two" }),
      dedupKey: "k2",
    });
    store.append({
      sessionId: "tgt",
      entry: entry({ content: "two" }),
      dedupKey: "k2",
    });
    const [moved, deduped] = store.reconcileSessionRows(
      new Set(["src"]),
      "tgt",
      new Set(["k1", "k2"]),
    );
    expect(moved).toBe(1);
    expect(deduped).toBe(1);
    expect(store.count("tgt")).toBe(2);
    expect(store.count("src")).toBe(0);
    store.close();
  });

  test("migration markers persist across reopen", () => {
    const store = new HistoryStore(dbPath);
    expect(store.migrationComplete("agent-a", "k")).toBe(false);
    store.completeMigration("agent-a", "k");
    expect(store.migrationComplete("agent-a", "k")).toBe(true);
    store.close();
    const reopened = new HistoryStore(dbPath);
    expect(reopened.migrationComplete("agent-a", "k")).toBe(true);
    reopened.close();
  });

  test("validate and backup", () => {
    const store = new HistoryStore(dbPath);
    store.append({ sessionId: "s1", entry: entry(), dedupKey: "m1" });
    store.close();
    expect(validateHistoryDatabase(dbPath)).toBe(1);
    const dest = join(dir, "backup.db");
    const out = backupHistoryDatabase(dbPath, dest);
    expect(out).toBe(dest);
    expect(validateHistoryDatabase(dest)).toBe(1);
    expect(() => backupHistoryDatabase(dbPath, dest)).toThrow("already exists");
    expect(() => validateHistoryDatabase(join(dir, "missing.db"))).toThrow();
  });

  test("borrowers defer close until release", () => {
    const store = new HistoryStore(dbPath);
    store.acquire();
    expect(store.close()).toBe(false);
    expect(store.closed).toBe(false);
    store.release();
    expect(store.closed).toBe(true);
    expect(() => store.acquire()).toThrow("shutting down");
  });

  test("import_legacy_database copies exact seqs and is idempotent by dedup", () => {
    const legacyPath = join(dir, "legacy.db");
    const legacy = new HistoryStore(legacyPath);
    legacy.append({
      sessionId: "s1",
      entry: entry({ content: "legacy one" }),
      dedupKey: "lk1",
    });
    legacy.append({
      sessionId: "s1",
      entry: entry({ content: "legacy two" }),
      dedupKey: "lk2",
    });
    legacy.append({
      sessionId: "other",
      entry: entry({ content: "nope" }),
      dedupKey: "lk3",
    });
    legacy.close();

    const store = new HistoryStore(dbPath);
    const inserted = store.importLegacyDatabase(legacyPath, {
      sessionId: "s1",
    });
    expect(inserted).toBe(2);
    expect(store.count("s1")).toBe(2);
    expect(store.contentsBySeqs(new Set([1])).get(1)).toBe("legacy one");
    store.close();
    expect(existsSync(dbPath)).toBe(true);
  });

  test("recall facts appended when event_log exists", () => {
    // Conversation DB shape: create event_log + content_objects first.
    const raw = new Database(dbPath);
    raw.exec(`
      CREATE TABLE IF NOT EXISTS content_objects (
        content_hash TEXT PRIMARY KEY, codec TEXT NOT NULL,
        payload BLOB, byte_length INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS event_log (
        event_seq INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT UNIQUE, event_type TEXT NOT NULL, payload_version INTEGER NOT NULL,
        turn_id TEXT, payload_json TEXT NOT NULL, payload_hash TEXT NOT NULL,
        idempotency_key TEXT UNIQUE, recorded_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS projection_watermarks (
        projector_name TEXT PRIMARY KEY, projector_version INTEGER,
        last_event_seq INTEGER, updated_at TEXT);
    `);
    raw.close();
    const store = new HistoryStore(dbPath);
    store.append({
      sessionId: "s1",
      entry: entry(),
      agentId: "a1",
      dedupKey: "m1",
    });
    store.close();
    const check = new Database(dbPath, { readonly: true });
    const events = check
      .query("SELECT event_type FROM event_log")
      .all() as Array<Record<string, unknown>>;
    expect(events.map((e) => e["event_type"])).toEqual([
      "recall.entry_committed",
    ]);
    const wm = check
      .query("SELECT last_event_seq FROM projection_watermarks")
      .get() as Record<string, unknown>;
    expect(Number(wm["last_event_seq"])).toBe(1);
    check.close();
  });
});
test("transcript timestamps survive context generations and repeated repair", () => {
  const store = new HistoryStore(dbPath);
  const db = new Database(dbPath);
  db.run(
    "CREATE TABLE transcript_messages(session_id TEXT,message_id TEXT,role TEXT,created_at TEXT)",
  );
  const sessionId = "s\u001fcontext:1";
  const time = "2026-01-01T08:00:00.001000+00:00";
  store.append({
    sessionId,
    entry: entry({ createdAt: "2026-01-02T09:00:00.002000+00:00" }),
    dedupKey: "old",
  });
  for (const id of ["old", "new"])
    db.query("INSERT INTO transcript_messages VALUES ('s',?,'user',?)").run(
      id,
      time,
    );
  store.append({
    sessionId,
    entry: entry({ createdAt: null }),
    dedupKey: "new",
  });
  expect(store.repairUserTimes()).toBe(1);
  expect(store.repairUserTimes()).toBe(0);
  expect(
    db.query("SELECT created_at FROM conversation_history").values(),
  ).toEqual([[time], [time]]);
  store.close();
  db.close();
});
