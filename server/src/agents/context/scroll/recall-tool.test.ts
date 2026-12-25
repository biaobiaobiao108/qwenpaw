import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyLogEntry, type LogEntry } from "../types.ts";
import { HistoryStore } from "./history.ts";
import {
  RecallLoopGuard,
  makeRecallHistory,
  normalizeExpandArgs,
  normalizeSeqArg,
} from "./recall-tool.ts";
import { ToolResultError } from "../../../agentscope/toolkit.ts";
import type { ContentBlock } from "../../../agentscope/message.ts";

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-recall-"));
  dbPath = join(dir, "history.db");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function entry(overrides: Partial<LogEntry> = {}): LogEntry {
  return emptyLogEntry({
    kind: "context_msg",
    role: "user",
    content: "hello tank world",
    createdAt: "2026-01-01T00:00:00+00:00",
    ...overrides,
  });
}

function seed(): void {
  const store = new HistoryStore(dbPath);
  store.append({
    sessionId: "s1",
    agentId: "agent-a",
    entry: entry(),
    dedupKey: "m1",
  });
  store.append({
    sessionId: "s1",
    agentId: "agent-a",
    entry: entry({
      kind: "tool_result",
      role: "tool",
      name: "shell",
      content: "tank pressure nominal at seal-42",
      toolCallId: "call-1",
      blocks: [
        {
          type: "tool_result",
          id: "call-1",
          name: "shell",
          output: [
            { type: "text", text: "tank pressure nominal at seal-42" },
            {
              type: "data",
              source: {
                type: "base64",
                data: "aGVsbG8=",
                media_type: "image/png",
              },
            },
          ],
          state: "success",
        },
      ],
    }),
    dedupKey: "call-1",
  });
  store.append({
    sessionId: "s1",
    agentId: "agent-a",
    entry: entry({
      content: "later user request here",
      createdAt: "2026-01-02T00:00:00+00:00",
    }),
    dedupKey: "m3",
  });
  store.close();
}

async function run(
  tool: ReturnType<typeof makeRecallHistory>,
  input: Record<string, unknown>,
): Promise<string> {
  const out = await tool.execute(input, {});
  if (typeof out === "string") return out;
  return out
    .map((b) => (b.type === "text" ? b.text : `[${b.type}]`))
    .join("\n");
}

describe("arg normalization", () => {
  test("seq accepts positive int and decimal string, rejects the rest", () => {
    expect(normalizeSeqArg(5, "lo")).toBe(5);
    expect(normalizeSeqArg("42", "lo")).toBe(42);
    expect(() => normalizeSeqArg(0, "lo")).toThrow("greater than zero");
    expect(() => normalizeSeqArg(1.5, "lo")).toThrow();
    expect(() => normalizeSeqArg(true, "lo")).toThrow();
    expect(() => normalizeSeqArg(" 3", "lo")).toThrow();
    expect(() => normalizeSeqArg("-2", "lo")).toThrow();
  });

  test("expand lo>hi yields error result text", () => {
    const bad = normalizeExpandArgs("expand", 9, 3);
    expect(bad).toBeInstanceOf(ToolResultError);
    expect((bad as Error).message).toContain("swap lo and hi");
    expect(normalizeExpandArgs("search", 9, 3)).toEqual({ lo: null, hi: null });
  });
});

describe("RecallLoopGuard", () => {
  test("claim/finish blocks duplicates within turn, resets on new turn", () => {
    const guard = new RecallLoopGuard();
    guard.beginTurn("t1");
    const [gen, notice] = guard.claim("expand", { lo: 1, hi: 2, cursor: null });
    expect(notice).toBeNull();
    const [gen2, notice2] = guard.claim("expand", {
      lo: 1,
      hi: 2,
      cursor: null,
    });
    expect(gen2).toBeNull();
    expect(notice2).toContain("already running");
    guard.finish("expand", { lo: 1, hi: 2, cursor: null }, gen as number, {
      block: true,
    });
    const [gen3, notice3] = guard.claim("expand", {
      lo: 1,
      hi: 2,
      cursor: null,
    });
    expect(gen3).toBeNull();
    expect(notice3).toContain("already completed");
    guard.beginTurn("t2");
    const [, notice4] = guard.claim("expand", { lo: 1, hi: 2, cursor: null });
    expect(notice4).toBeNull();
  });
});

describe("makeRecallHistory", () => {
  test("expand returns rows page complete", async () => {
    seed();
    const tool = makeRecallHistory({
      historyDbPath: dbPath,
      sessionId: "s1",
      agentId: "agent-a",
    });
    const text = await run(tool, { op: "expand", lo: 1, hi: 2 });
    expect(text).toContain("2 row(s) for expand [1, 2]");
    expect(text).toContain("hello tank world");
    expect(text).toContain("[recall page complete]");
  });

  test("search finds turn with matched seqs", async () => {
    seed();
    const tool = makeRecallHistory({
      historyDbPath: dbPath,
      sessionId: "s1",
      agentId: "agent-a",
    });
    const text = await run(tool, {
      op: "search",
      query: "tank",
      k: 5,
      detail: "full",
    });
    expect(text).toContain("matched_seq=");
    expect(text).toContain("tank pressure nominal");
  });

  test("empty expand states genuine absence", async () => {
    seed();
    const tool = makeRecallHistory({
      historyDbPath: dbPath,
      sessionId: "s1",
      agentId: "agent-a",
    });
    const text = await run(tool, { op: "expand", lo: 90, hi: 99 });
    expect(text).toContain("0 rows for expand [90, 99]");
    expect(text).toContain("genuinely holds nothing");
  });

  test("cursor pagination continues and sticks to snapshot", async () => {
    seed();
    const store = new HistoryStore(dbPath);
    for (let i = 0; i < 3; i += 1) {
      store.append({
        sessionId: "s1",
        agentId: "agent-a",
        entry: entry({ content: "longrow".repeat(120) }),
        dedupKey: `long${i}`,
      });
    }
    store.close();
    const tool = makeRecallHistory({
      historyDbPath: dbPath,
      sessionId: "s1",
      agentId: "agent-a",
      pageMaxBytes: 1000,
    });
    const first = await tool.execute({ op: "expand", lo: 1, hi: 6 }, {});
    const firstText = Array.isArray(first)
      ? (first[0] as ContentBlock).type === "text"
        ? (first[0] as unknown as { text: string }).text
        : ""
      : first;
    expect(firstText).toContain("[recall page incomplete]");
    const meta = (
      first as Array<{
        metadata?: Record<string, { next_cursor: string | null }>;
      }>
    )[0]?.metadata?.["qwenpaw_recall_page"];
    expect(meta?.next_cursor).toBeTruthy();
    let cursor = meta?.next_cursor as string;
    let completed = false;
    for (let page = 0; page < 6 && !completed; page += 1) {
      const next = await tool.execute(
        { op: "expand", lo: 1, hi: 6, cursor },
        {},
      );
      const blocks = next as Array<{
        type: string;
        text?: string;
        metadata?: Record<string, { next_cursor: string | null }>;
      }>;
      const pageMeta = blocks[0]?.metadata?.["qwenpaw_recall_page"];
      const text = blocks[0]?.text ?? "";
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(1000);
      completed = text.includes("[recall page complete]");
      cursor = pageMeta?.next_cursor as string;
    }
    expect(completed).toBe(true);
    // Repeating the same cursor request is allowed by the tool itself but a
    // different query with the old cursor must fail as snapshot/request drift.
    await expect(
      tool.execute(
        { op: "expand", lo: 2, hi: 3, cursor: meta?.next_cursor },
        {},
      ),
    ).rejects.toThrow(ToolResultError);
  });

  test("invalid cursor rejected", async () => {
    seed();
    const tool = makeRecallHistory({
      historyDbPath: dbPath,
      sessionId: "s1",
      agentId: "agent-a",
    });
    await expect(
      tool.execute({ op: "expand", lo: 1, hi: 2, cursor: "v1.garbage!!" }, {}),
    ).rejects.toThrow("cursor must be the exact value");
  });

  test("recall_tool restores inline media once", async () => {
    seed();
    const tool = makeRecallHistory({
      historyDbPath: dbPath,
      sessionId: "s1",
      agentId: "agent-a",
    });
    const out = await tool.execute(
      { op: "recall_tool", tool_call_id: "call-1" },
      {},
    );
    expect(Array.isArray(out)).toBe(true);
    const blocks = out as ContentBlock[];
    expect(blocks.some((b) => b.type === "image")).toBe(true);
    const text = blocks
      .map((b) => (b.type === "text" ? b.text : ""))
      .join("\n");
    expect(text).toContain("tank pressure nominal");
  });

  test("days_between computes and rejects cursor", async () => {
    seed();
    const tool = makeRecallHistory({
      historyDbPath: dbPath,
      sessionId: "s1",
      agentId: "agent-a",
    });
    const text = await run(tool, {
      op: "days_between",
      start: "2026-01-01",
      end: "2026-01-11",
      inclusive: true,
    });
    expect(text).toContain("= 11");
    await expect(
      tool.execute(
        {
          op: "days_between",
          start: "2026-01-01",
          end: "2026-01-11",
          cursor: "v1.x",
        },
        {},
      ),
    ).rejects.toThrow("does not paginate");
  });

  test("unknown op and missing args are errors, loop guard blocks repeat", async () => {
    seed();
    const guard = new RecallLoopGuard();
    guard.beginTurn("turn-1");
    const tool = makeRecallHistory({
      historyDbPath: dbPath,
      sessionId: "s1",
      agentId: "agent-a",
      loopGuard: guard,
    });
    await expect(tool.execute({ op: "bogus" }, {})).rejects.toThrow(
      "unknown op",
    );
    await expect(tool.execute({ op: "search" }, {})).rejects.toThrow(
      "needs a query",
    );
    await run(tool, { op: "expand", lo: 1, hi: 1 });
    await expect(
      tool.execute({ op: "expand", lo: 1, hi: 1 }, {}),
    ).rejects.toThrow("RECALL LOOP BLOCKED");
  });

  test("snapshot drift surfaces as ValueError text", async () => {
    seed();
    const store0 = new HistoryStore(dbPath);
    for (let i = 0; i < 3; i += 1) {
      store0.append({
        sessionId: "s1",
        agentId: "agent-a",
        entry: entry({ content: "longrow".repeat(120) }),
        dedupKey: `long${i}`,
      });
    }
    store0.close();
    const tool = makeRecallHistory({
      historyDbPath: dbPath,
      sessionId: "s1",
      agentId: "agent-a",
      pageMaxBytes: 1000,
    });
    const first = await tool.execute({ op: "expand", lo: 1, hi: 6 }, {});
    const meta = (
      first as Array<{
        metadata?: Record<string, { next_cursor: string | null }>;
      }>
    )[0]?.metadata?.["qwenpaw_recall_page"];
    // Mutate a row inside the span so the snapshot fingerprint changes.
    const store = new HistoryStore(dbPath);
    store.updateEntry(1, {
      content: "changed content",
      headline: null,
      blocks: null,
    });
    store.close();
    await expect(
      tool.execute(
        { op: "expand", lo: 1, hi: 6, cursor: meta?.next_cursor },
        {},
      ),
    ).rejects.toThrow("recall results changed since the previous page");
  });
});

test("recall isolates agents, context generations and reused call IDs", async () => {
  seed();
  const store = new HistoryStore(dbPath);
  for (const [sessionId, agentId] of [
    ["s1\u001fcontext:1", "agent-a"],
    ["s1", "agent-b"],
    ["other", "agent-a"],
  ] as const) {
    store.append({
      sessionId,
      agentId,
      entry: entry({
        kind: "tool_result",
        role: "tool",
        toolCallId: "call-1",
        content: "tank forbidden",
      }),
      dedupKey: sessionId + agentId,
    });
  }
  store.close();
  const tool = makeRecallHistory({
    historyDbPath: dbPath,
    sessionId: "s1",
    agentId: "agent-a",
  });
  for (const args of [
    { op: "search", query: "tank" },
    { op: "expand", lo: 1, hi: 100 },
    { op: "recall_tool", tool_call_id: "call-1" },
  ]) {
    const result = await run(tool, args);
    expect(result).toContain("tank");
    expect(result).not.toContain("forbidden");
  }
  for (const key of ["agent_id", "session_id", "all_agents"])
    await expect(
      run(tool, { op: "search", query: "tank", [key]: true }),
    ).rejects.toThrow("scope");
});
test("summary search keeps match context and omits long bodies", async () => {
  const h = new HistoryStore(dbPath);
  for (const [i, content] of [
    "hiddenPrefix" +
      "x".repeat(800) +
      " lighthouse " +
      "y".repeat(500) +
      "hiddenSuffix",
    "next",
  ].entries())
    h.append({
      sessionId: "s",
      agentId: "a",
      entry: entry({ content }),
      dedupKey: String(i),
    });
  h.close();
  const tool = makeRecallHistory({
    historyDbPath: dbPath,
    sessionId: "s",
    agentId: "a",
    loopGuard: new RecallLoopGuard(),
  });
  const args = { op: "search", query: "lighthouse" };
  const summary = await run(tool, args);
  expect(summary).toContain("lighthouse");
  expect(summary).toContain("turn_seq=");
  expect(summary).not.toContain("hiddenPrefix");
  expect(summary).not.toContain("hiddenSuffix");
  expect(await run(tool, { ...args, detail: "full" })).toContain(
    "hiddenSuffix",
  );
  await expect(run(tool, { ...args, detail: "bad" })).rejects.toThrow("detail");
});

test("archived tool snapshots keep quoted times separate from source rows", async () => {
  const h = new HistoryStore(dbPath);
  const scope = { sessionId: "s1", agentId: "agent-a" };
  h.append({
    ...scope,
    entry: entry({ content: "original", createdAt: "2026-12-25T08:50:33Z" }),
    dedupKey: "user",
  });
  h.append({
    ...scope,
    entry: entry({
      role: "assistant",
      kind: "model_turn",
      content: "old interpretation",
    }),
    dedupKey: "reply",
  });
  h.append({
    ...scope,
    entry: entry({
      role: "user",
      kind: "tool_result",
      name: "recall_history",
      content: "old snapshot\n— seq=1 created_at=2026-12-25T09:28:32Z",
    }),
    dedupKey: "result",
  });
  h.close();
  const tool = makeRecallHistory({ ...scope, historyDbPath: dbPath });
  const text = await run(tool, { op: "expand", lo: 1, hi: 3 });
  expect(text).toContain("seq=1 [past user message]");
  expect(text).toContain("seq=2 [past assistant response]");
  expect(text).toContain("seq=3 [archived tool output]");
  expect(text).toContain("\n> — seq=1 created_at=2026-12-25T09:28:32Z");
  expect(text.match(/^— seq=1 /gm)).toHaveLength(1);
  expect(text).toContain("08:50:33Z");
});

test("irrelevant fields are rejected before the loop guard records a page", async () => {
  seed();
  const tool = makeRecallHistory({
    historyDbPath: dbPath,
    sessionId: "s1",
    agentId: "agent-a",
    loopGuard: new RecallLoopGuard(),
  });
  const args = { op: "expand", lo: 1, hi: 1 };
  await expect(run(tool, { ...args, detail: "summary" })).rejects.toThrow(
    "detail applies only to search",
  );
  await expect(
    run(tool, { op: "search", query: "tank", lo: 1 }),
  ).rejects.toThrow("does not accept lo");
  await expect(
    run(tool, { op: "recall_tool", tool_call_id: "call-1", k: 3 }),
  ).rejects.toThrow("does not accept k");
  await expect(
    run(tool, { op: "days_between", inclusive: "false" }),
  ).rejects.toThrow("invalid type");
  expect(await run(tool, args)).toContain("hello tank");
});

test("changed limits and overlapping ranges do not replay identical evidence", async () => {
  seed();
  const guard = new RecallLoopGuard();
  guard.beginTurn("a");
  const tool = makeRecallHistory({
    historyDbPath: dbPath,
    sessionId: "s1",
    agentId: "agent-a",
    loopGuard: guard,
  });
  const search = { op: "search", query: "tank" };
  expect(await run(tool, { ...search, k: 5 })).toContain("matched_seq=");
  expect(await run(tool, { ...search, k: 3 })).toContain("Already retrieved");
  expect(await run(tool, { ...search, detail: "full" })).toContain(
    "pressure nominal",
  );
  expect(await run(tool, { op: "expand", lo: 1, hi: 2 })).toContain(
    "hello tank",
  );
  expect(await run(tool, { op: "expand", lo: 1, hi: 1 })).toContain(
    "Already retrieved",
  );
  expect(await run(tool, { op: "expand", lo: 2, hi: 3 })).toContain(
    "later user",
  );
  guard.beginTurn("b");
  expect(await run(tool, { ...search, k: 3 })).toContain("matched_seq=");
});
