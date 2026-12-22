import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyLogEntry, type LogEntry } from "../types.ts";
import { HistoryStore } from "./history.ts";
import {
  MemorySpace,
  ftsMatchQuery,
  likePattern,
  parseDate,
} from "./memoryspace.ts";

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-memspace-"));
  dbPath = join(dir, "history.db");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function entry(overrides: Partial<LogEntry> = {}): LogEntry {
  return emptyLogEntry({
    kind: "context_msg",
    role: "user",
    content: "hello",
    createdAt: "2026-01-01T00:00:00+00:00",
    ...overrides,
  });
}

function seed(store: HistoryStore): void {
  store.append({
    sessionId: "s1",
    agentId: "agent-a",
    entry: entry({ content: "the tank discussion about aquariums" }),
    dedupKey: "m1",
  });
  store.append({
    sessionId: "s1",
    agentId: "agent-a",
    entry: entry({
      kind: "tool_result",
      role: "tool",
      name: "shell",
      content: "tank pressure nominal",
      toolCallId: "call-1",
    }),
    dedupKey: "m2",
  });
  store.append({
    sessionId: "s2",
    agentId: "agent-b",
    entry: entry({ content: "other agent tanks talk" }),
    dedupKey: "m3",
  });
  store.append({
    sessionId: "s1",
    agentId: "agent-a",
    entry: entry({
      content: "\u9879\u76ee\u7684\u622a\u6b62\u65e5\u671f\u662f\u5468\u4e8c",
      createdAt: "2026-01-02T00:00:00+00:00",
    }),
    dedupKey: "m4",
  });
}

describe("pure helpers", () => {
  test("ftsMatchQuery quotes tokens and passes uppercase operators", () => {
    expect(ftsMatchQuery("tank OR aquarium")).toBe('"tank" OR "aquarium"');
    expect(ftsMatchQuery("C++")).toBe('"C"');
    expect(ftsMatchQuery("foo-bar baz")).toBe('"foo" "bar" "baz"');
    expect(ftsMatchQuery("tank or aquarium")).toBe('"tank" "or" "aquarium"');
    expect(ftsMatchQuery("OR tank")).toBe('OR "tank"');
    expect(ftsMatchQuery("!!!")).toBe("");
  });

  test("likePattern escapes wildcards", () => {
    expect(likePattern("a%b_c\\d")).toBe("%a\\%b\\_c\\\\d%");
  });

  test("parseDate strict forms and daysBetween", () => {
    expect(parseDate("2026-01-02")).toBe("2026-01-02");
    expect(parseDate("2026-01-02T15:04:05Z")).toBe("2026-01-02");
    expect(parseDate("2026-01-02T15:04+08:00")).toBe("2026-01-02");
    expect(() => parseDate("2026-02-30")).toThrow();
    expect(() => parseDate("2026/01/02")).toThrow();
    expect(() => parseDate(42)).toThrow(TypeError);
    const ms = new MemorySpace();
    expect(ms.daysBetween("2026-01-01", "2026-01-03")).toBe(2);
    expect(
      ms.daysBetween("2026-01-03", "2026-01-01", { inclusive: true }),
    ).toBe(-3);
    expect(
      ms.daysBetween("2026-01-01", "2026-01-01", { inclusive: true }),
    ).toBe(1);
    ms.close();
  });
});

describe("MemorySpace", () => {
  test("expand/session/agents scoping", () => {
    const store = new HistoryStore(dbPath);
    seed(store);
    store.close();
    const ms = new MemorySpace({
      historyDbPath: dbPath,
      sessionId: "s1",
      agentId: "agent-a",
    });
    const expanded = ms.expand(1, 10);
    expect(expanded.length).toBe(3);
    expect(ms.sessions()).toHaveLength(1);
    expect(ms.sessions()[0]?.["session_id"]).toBe("s1");
    expect(ms.session("s1")).toHaveLength(3);
    expect(ms.session("s2")).toHaveLength(0);
    expect(ms.session("s2", { allAgents: true })).toHaveLength(1);
    expect(ms.agents()).toHaveLength(2);
    ms.close();
  });

  test("search FTS with turn attach dedupes same-turn hits", () => {
    const store = new HistoryStore(dbPath);
    seed(store);
    store.close();
    const ms = new MemorySpace({
      historyDbPath: dbPath,
      sessionId: "s1",
      agentId: "agent-a",
    });
    const hits = ms.search("tank", { k: 5 });
    expect(hits.length).toBeGreaterThan(0);
    const first = hits[0] as Record<string, unknown>;
    expect(Array.isArray(first["turn"])).toBe(true);
    expect(typeof first["turn_start_seq"]).toBe("number");
    // rows-only shape has no turn
    const rowsOnly = ms.search("tank", { k: 5, includeTurn: false });
    expect(rowsOnly[0]?.["turn"]).toBeUndefined();
    ms.close();
  });

  test("search agent scoping excludes other agent by default", () => {
    const store = new HistoryStore(dbPath);
    seed(store);
    store.close();
    const ms = new MemorySpace({
      historyDbPath: dbPath,
      sessionId: "s1",
      agentId: "agent-a",
    });
    const hits = ms.search("tanks", { k: 10, includeTurn: false });
    for (const h of hits) {
      if (h["kind"] === "_notice") continue;
      expect(h["agent_id"]).toBe("agent-a");
    }
    const all = ms.search("tanks", {
      k: 10,
      includeTurn: false,
      allAgents: true,
    });
    expect(all.some((h) => h["agent_id"] === "agent-b")).toBe(true);
    ms.close();
  });

  test("CJK query routes to LIKE and finds substring", () => {
    const store = new HistoryStore(dbPath);
    seed(store);
    store.append({
      sessionId: "s1",
      agentId: "agent-a",
      entry: entry({
        content: "later request",
        createdAt: "2026-01-03T00:00:00+00:00",
      }),
      dedupKey: "m6",
    });
    store.close();
    const ms = new MemorySpace({
      historyDbPath: dbPath,
      sessionId: "s1",
      agentId: "agent-a",
    });
    const hits = ms.search("\u622a\u6b62\u65e5\u671f", {
      k: 5,
      includeTurn: false,
    });
    expect(hits.length).toBeGreaterThan(0);
    expect(String(hits[0]?.["content"])).toContain("\u622a\u6b62\u65e5\u671f");
    ms.close();
  });

  test("created date bounds and empty query date recall", () => {
    const store = new HistoryStore(dbPath);
    seed(store);
    store.append({
      sessionId: "s1",
      agentId: "agent-a",
      entry: entry({
        content: "later request",
        createdAt: "2026-01-03T00:00:00+00:00",
      }),
      dedupKey: "m6",
    });
    store.close();
    const ms = new MemorySpace({
      historyDbPath: dbPath,
      sessionId: "s1",
      agentId: "agent-a",
    });
    const day2 = ms.search("", {
      k: 10,
      includeTurn: false,
      createdOn: "2026-01-02",
    });
    expect(day2.length).toBe(1);
    expect(() =>
      ms.search("tank", { createdOn: "2026-01-01", createdFrom: "2026-01-01" }),
    ).toThrow();
    expect(() =>
      ms.search("tank", { createdFrom: "2026-01-03", createdTo: "2026-01-01" }),
    ).toThrow();
    ms.close();
  });

  test("sqlExec guard rejects hist writes and ATTACH, allows scratch", () => {
    const store = new HistoryStore(dbPath);
    seed(store);
    store.close();
    const ms = new MemorySpace({ historyDbPath: dbPath });
    ms.sqlExec("CREATE TABLE t1 (id INTEGER PRIMARY KEY, v TEXT)");
    ms.sqlExec("INSERT INTO t1 (v) VALUES (?)", ["hello"]);
    expect(ms.sqlQuery("SELECT v FROM t1")).toEqual([{ v: "hello" }]);
    expect(() =>
      ms.sqlExec("INSERT INTO hist.conversation_history (seq) VALUES (99)"),
    ).toThrow();
    expect(() => ms.sqlExec("ATTACH DATABASE 'x.db' AS other")).toThrow();
    expect(() => ms.sqlQuery("SELECT * FROM hist.event_log")).toThrow();
    expect(ms.tables()).toContain("t1");
    expect(ms.schema("t1").map((c) => c.name)).toEqual(["id", "v"]);
    expect(ms.digest()).toContain("t1(id, v) [1 rows]");
    ms.close();
  });

  test("row cap adds truncated marker", () => {
    const store = new HistoryStore(dbPath);
    seed(store);
    store.close();
    const ms = new MemorySpace({ historyDbPath: dbPath, rowCap: 2 });
    const rows = ms.sqlQuery(
      "SELECT seq FROM hist.conversation_history ORDER BY seq",
    );
    expect(rows).toHaveLength(3);
    expect(rows[2]?.["_truncated"]).toBe(true);
    expect(rows[2]?.["_row_cap"]).toBe(2);
    ms.close();
  });

  test("recallTool attaches saved file pointer and unavailable notice", () => {
    const store = new HistoryStore(dbPath);
    const artifactDir = join(dir, "tool-results-cache");
    mkdirSync(artifactDir, { recursive: true });
    const artifact = join(artifactDir, "r1.txt");
    writeFileSync(artifact, "alpha line\nbeta needle here\ngamma line\n");
    store.append({
      sessionId: "s1",
      agentId: "agent-a",
      entry: entry({
        kind: "tool_result",
        role: "tool",
        name: "shell",
        content: "preview",
        toolCallId: "call-9",
        metadata: {
          qwenpaw_truncation: {
            b0: { file_path: artifact, start_line: 1 },
          },
        },
      }),
      dedupKey: "t9",
    });
    store.append({
      sessionId: "s1",
      agentId: "agent-a",
      entry: entry({
        kind: "tool_result",
        role: "tool",
        name: "shell",
        content: "preview2",
        toolCallId: "call-10",
        metadata: {
          qwenpaw_truncation: {
            b0: { file_path: join(dir, "gone.txt") },
          },
        },
      }),
      dedupKey: "t10",
    });
    store.close();
    const ms = new MemorySpace({
      historyDbPath: dbPath,
      sessionId: "s1",
      agentId: "agent-a",
    });
    const rows = ms.recallTool("call-9");
    expect(rows.some((r) => r["kind"] === "_saved_tool_output")).toBe(true);
    const pointer = rows.find((r) => r["kind"] === "_saved_tool_output");
    expect(String(pointer?.["content"])).toContain("file_path=");
    expect(rows.some((r) => r["content"] === "preview")).toBe(true);
    const rows2 = ms.recallTool("call-10");
    expect(
      rows2.some((r) => r["kind"] === "_saved_tool_output_unavailable"),
    ).toBe(true);
    ms.close();
  });

  test("saved tool file search synthesizes hit row", () => {
    const store = new HistoryStore(dbPath);
    const artifactDir = join(dir, "tool-results-cache");
    mkdirSync(artifactDir, { recursive: true });
    const artifact = join(artifactDir, "r2.txt");
    writeFileSync(artifact, "zzz one\nneedle zebra two\nzzz three\n");
    store.append({
      sessionId: "s1",
      agentId: "agent-a",
      entry: entry({
        kind: "tool_result",
        role: "tool",
        name: "shell",
        content: "preview only",
        toolCallId: "call-11",
        metadata: {
          qwenpaw_truncation: { b0: { file_path: artifact } },
        },
      }),
      dedupKey: "t11",
    });
    store.close();
    const ms = new MemorySpace({
      historyDbPath: dbPath,
      sessionId: "s1",
      agentId: "agent-a",
    });
    const hits = ms.search("zebra", { k: 5, includeTurn: false });
    expect(
      hits.some((h) =>
        String(h["headline"] ?? "").includes("saved tool output match"),
      ),
    ).toBe(true);
    ms.close();
  });

  test("active turn exclusion hides latest user turn hits", () => {
    const store = new HistoryStore(dbPath);
    seed(store);
    // latest real user row in s1/agent-a is seq for m4 (CJK). Add a user row
    // after it carrying the searched term; it must be excluded.
    store.append({
      sessionId: "s1",
      agentId: "agent-a",
      entry: entry({ content: "fresh_echoterm request" }),
      dedupKey: "m5",
    });
    store.close();
    const ms = new MemorySpace({
      historyDbPath: dbPath,
      sessionId: "s1",
      agentId: "agent-a",
    });
    const hits = ms.search("fresh_echoterm", { k: 5, includeTurn: false });
    expect(hits.filter((h) => h["kind"] !== "_notice")).toHaveLength(0);
    ms.close();
  });

  test("tiny turn budget yields partial notice", () => {
    const store = new HistoryStore(dbPath);
    seed(store);
    store.close();
    const ms = new MemorySpace({
      historyDbPath: dbPath,
      sessionId: "s1",
      agentId: "agent-a",
      searchTurnMaxRows: 1,
      searchTurnMaxBytes: 10,
    });
    const hits = ms.search("tank", { k: 5 });
    expect(
      hits.some(
        (h) =>
          h["kind"] === "_notice" &&
          String(h["headline"]).includes("turn expansion was partial"),
      ),
    ).toBe(true);
    ms.close();
  });
});
