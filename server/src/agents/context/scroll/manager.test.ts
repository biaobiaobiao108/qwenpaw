import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { textMsg, type Msg } from "../../../agentscope/message.ts";
import { HistoryStore } from "./history.ts";
import {
  ScrollContextManager,
  removeUnpairedToolMessages,
  type ScrollAgentLike,
} from "./manager.ts";

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-scrollmgr-"));
  dbPath = join(dir, "history.db");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function bigText(n: number, ch = "x"): string {
  return ch.repeat(n);
}

interface FakeOpts {
  contextSize?: number;
  triggerRatio?: number;
  reserveRatio?: number;
  split?: (reserve: number, tools: unknown[]) => [Msg[], Msg[]];
  chatText?: string;
  omittedThinking?: Set<string>;
}

function fakeAgent(msgs: Msg[], opts: FakeOpts = {}): ScrollAgentLike {
  const agent: ScrollAgentLike = {
    state: { context: msgs },
    model: {
      contextSize: opts.contextSize ?? 100000,
      modelKey: "fake:model",
      countTokens: async (messages: Msg[]) => {
        const scrubbed = messages.map((m) => ({
          ...m,
          content: m.content.map((b) => {
            if (
              b.type === "thinking" &&
              opts.omittedThinking?.has((b as { id?: string }).id ?? "")
            ) {
              return { ...b, thinking: "" };
            }
            return b;
          }),
        }));
        return Math.ceil(
          Buffer.byteLength(JSON.stringify(scrubbed), "utf8") / 4,
        );
      },
      chat: async ({ messages }) => {
        if (opts.chatText !== undefined) return opts.chatText;
        const prompt = messages
          .map((m) =>
            m.content.map((b) => (b.type === "text" ? b.text : "")).join(""),
          )
          .join("\n");
        const m =
          /Covered durable sequence range after this update:\n(\d+)/.exec(
            prompt,
          );
        void m;
        return [
          "## Active Task",
          "test task",
          "Status: in_progress",
          "",
          "## Current State",
          "- fact one",
          "",
          "## Constraints",
          "- (none)",
          "",
          "## Decisions",
          "- (none)",
          "",
          "## Open Work",
          "- (none)",
          "",
        ].join("\n");
      },
    },
    contextConfig: {
      triggerRatio: opts.triggerRatio ?? 0.8,
      reserveRatio: opts.reserveRatio ?? 0.1,
    },
    ...(opts.split
      ? {
          splitForCompression: async (reserve: number, tools: unknown[]) =>
            (opts.split as NonNullable<FakeOpts["split"]>)(reserve, tools),
        }
      : {}),
    ...(opts.omittedThinking
      ? {
          setFormatterThinkingOmitIds: (ids: Set<string>) => {
            opts.omittedThinking?.clear();
            for (const id of ids) opts.omittedThinking?.add(id);
            return true;
          },
        }
      : {}),
  };
  return agent;
}

function userTurn(id: string, text: string): Msg {
  const m = textMsg("user", text);
  m.id = id;
  m.timestamp = "2026-01-01T00:00:00+00:00";
  return m;
}

function assistantTurn(id: string, text: string): Msg {
  const m = textMsg("assistant", text);
  m.id = id;
  m.timestamp = "2026-01-01T00:01:00+00:00";
  return m;
}

describe("write-through", () => {
  test("onSave persists msgs, tool results once, updates in place", () => {
    const history = new HistoryStore(dbPath);
    const mgr = new ScrollContextManager({
      history,
      sessionId: "s1",
      agentId: "agent-a",
      ownsHistory: false,
    });
    const u1 = userTurn("u1", "hello there");
    const a1 = assistantTurn("a1", "\u27e6Milestone one\u27e7\nworking");
    a1.content.push({
      type: "tool_use",
      id: "c1",
      name: "shell",
      input: { command: "ls" },
    });
    a1.content.push({
      type: "tool_result",
      id: "c1",
      name: "shell",
      output: "file.txt",
      state: "success",
    });
    const agent = fakeAgent([u1, a1]);
    mgr.onSave(agent);
    expect(history.count("s1")).toBe(3);
    // second save: no duplicates
    mgr.onSave(agent);
    expect(history.count("s1")).toBe(3);
    // extend a1 in place with another tool call: row refreshes, no new row for a1
    a1.content.push({
      type: "tool_use",
      id: "c2",
      name: "shell",
      input: { command: "pwd" },
    });
    mgr.onSave(agent);
    expect(history.count("s1")).toBe(3);
    const dict = mgr.toDict();
    expect(dict["persisted_ids"]).toEqual(["a1", "u1"]);
    mgr.close();
    history.close();
  });

  test("checkpoint roundtrip avoids re-append", () => {
    const history = new HistoryStore(dbPath);
    const mgr = new ScrollContextManager({
      history,
      sessionId: "s1",
      agentId: "agent-a",
      ownsHistory: false,
    });
    const agent = fakeAgent([
      userTurn("u1", "hi"),
      assistantTurn("a1", "answer"),
    ]);
    mgr.onSave(agent);
    const snap = mgr.toDict();
    const mgr2 = new ScrollContextManager({
      history,
      sessionId: "s1",
      agentId: "agent-a",
      ownsHistory: false,
    });
    mgr2.loadState(snap);
    mgr2.onSave(agent);
    expect(history.count("s1")).toBe(2);
    mgr.close();
    mgr2.close();
    history.close();
  });
});

describe("compress", () => {
  test("below trigger: persists only, no eviction", async () => {
    const history = new HistoryStore(dbPath);
    const mgr = new ScrollContextManager({
      history,
      sessionId: "s1",
      agentId: "agent-a",
      ownsHistory: false,
    });
    const agent = fakeAgent(
      [userTurn("u1", "small"), assistantTurn("a1", "tiny")],
      {
        contextSize: 100000,
      },
    );
    await mgr.compress(agent);
    expect(mgr.lastCompress["evicted"]).toBe(0);
    expect(history.count("s1")).toBe(2);
    expect(agent.state.context).toHaveLength(2);
    mgr.close();
    history.close();
  });

  test("evicts middle into index and generates summary", async () => {
    const history = new HistoryStore(dbPath);
    const mgr = new ScrollContextManager({
      history,
      sessionId: "s1",
      agentId: "agent-a",
      ownsHistory: false,
    });
    const msgs: Msg[] = [
      userTurn("u1", bigText(3000, "a")),
      assistantTurn("a1", "\u27e6First milestone\u27e7\n" + bigText(3000, "b")),
      userTurn("u2", bigText(3000, "c")),
      assistantTurn("a2", bigText(3000, "d")),
      userTurn("u3", "active question"),
      assistantTurn("a3", "working"),
    ];
    const agent = fakeAgent(msgs, {
      contextSize: 20000,
      triggerRatio: 0.1,
      reserveRatio: 0.1,
      split: (_reserve, _tools) => [msgs.slice(0, 4), msgs.slice(4)],
    });
    await mgr.compress(agent);
    expect(mgr.lastCompress["evicted"]).toBe(4);
    expect(agent.state.context[0]?.metadata?.["qwenpaw_tag"]).toBe(
      "scroll_memory",
    );
    expect(agent.state.context.some((m) => m.id === "u3")).toBe(true);
    expect(agent.state.context.some((m) => m.id === "u1")).toBe(false);
    expect(mgr.describeIndex()).toContain("First milestone");
    expect(mgr.describeSummary()).toContain("fact one");
    expect(history.count("s1")).toBeGreaterThanOrEqual(6);
    mgr.close();
    history.close();
  });

  test("pre-folds completed tool results under pressure", async () => {
    const history = new HistoryStore(dbPath);
    const mgr = new ScrollContextManager({
      history,
      sessionId: "s1",
      agentId: "agent-a",
      ownsHistory: false,
    });
    const results: Msg[] = [];
    for (let i = 0; i < 8; i += 1) {
      const a = assistantTurn(`a${i}`, `turn ${i}`);
      a.content.push({
        type: "tool_use",
        id: `c${i}`,
        name: "shell",
        input: {},
      });
      a.content.push({
        type: "tool_result",
        id: `c${i}`,
        name: "shell",
        output: bigText(i < 3 ? 20000 : 300, "y"),
        state: "success",
      });
      results.push(userTurn(`u${i}`, `q${i}`), a);
    }
    const active = userTurn("u-active", "current");
    const agent = fakeAgent([...results, active], {
      contextSize: 4000,
      triggerRatio: 0.5,
    });
    await mgr.compress(agent);
    expect(mgr.lastCompress["pre_folded"] ?? 0).toBeGreaterThan(0);
    const folded = agent.state.context.some((m) =>
      m.content.some((b) => {
        if (b.type !== "tool_result" || !Array.isArray(b.output)) return false;
        const first = b.output[0];
        return (
          first?.type === "text" && first.text.startsWith("[scroll folded]")
        );
      }),
    );
    expect(folded).toBe(true);
    mgr.close();
    history.close();
  });
});

describe("thinking fold", () => {
  test("omits seen active thinking under pressure via formatter seam", async () => {
    const history = new HistoryStore(dbPath);
    const mgr = new ScrollContextManager({
      history,
      sessionId: "s1",
      agentId: "agent-a",
      ownsHistory: false,
    });
    const omitted = new Set<string>();
    const u = userTurn("u1", "question");
    const a = assistantTurn("a1", bigText(3000, "t"));
    (a.content[0] as unknown as Record<string, unknown>)["type"] = "thinking";
    (a.content[0] as unknown as Record<string, unknown>)["thinking"] = bigText(
      3000,
      "t",
    );
    (a.content[0] as unknown as Record<string, unknown>)["id"] = "th1";
    delete (a.content[0] as unknown as Record<string, unknown>)["text"];
    const agent = fakeAgent([u, a], {
      contextSize: 1000,
      triggerRatio: 0.8,
      omittedThinking: omitted,
      split: (_r, _t) => [[], [u, a]],
    });
    const seen = mgr.modelInputThinkingBlockIds(agent);
    expect(seen.has("th1")).toBe(true);
    mgr.acknowledgeModelInputThinkingBlocks(seen);
    await mgr.compress(agent);
    expect(mgr.lastCompress["active_thinking_folded"]).toBe(1);
    expect(omitted.has("th1")).toBe(true);
    mgr.close();
    history.close();
  });
});

describe("helpers", () => {
  test("removeUnpairedToolMessages drops orphans", () => {
    const orphan = userTurn("u1", "x");
    orphan.content.push({
      type: "tool_result",
      id: "nope",
      name: "shell",
      output: "x",
    });
    const unpaired = assistantTurn("a1", "y");
    unpaired.content.push({
      type: "tool_use",
      id: "c9",
      name: "shell",
      input: {},
    });
    const paired = assistantTurn("a2", "z");
    paired.content.push({
      type: "tool_use",
      id: "c1",
      name: "shell",
      input: {},
    });
    paired.content.push({
      type: "tool_result",
      id: "c1",
      name: "shell",
      output: "ok",
    });
    const out = removeUnpairedToolMessages([orphan, unpaired, paired]);
    expect(out.map((m) => m.id)).toEqual(["a2"]);
  });

  test("overflow recovery returns false when nothing evictable", async () => {
    const history = new HistoryStore(dbPath);
    const mgr = new ScrollContextManager({
      history,
      sessionId: "s1",
      agentId: "agent-a",
      ownsHistory: false,
    });
    const agent = fakeAgent(
      [userTurn("u1", bigText(2000)), assistantTurn("a1", "x")],
      {
        contextSize: 1000,
      },
    );
    const ok = await mgr.recoverFromContextOverflow(agent);
    expect(ok).toBe(false);
    mgr.close();
    history.close();
  });

  test("purgeOld delegates with cutoff", () => {
    const history = new HistoryStore(dbPath);
    const mgr = new ScrollContextManager({
      history,
      sessionId: "s1",
      ownsHistory: false,
    });
    expect(mgr.purgeOld(0)).toBe(0);
    mgr.close();
    history.close();
  });
});

test("failed summaries keep bounded recall ranges across restart", async () => {
  const history = new HistoryStore(dbPath);
  const opts = { history, sessionId: "s1", agentId: "a", ownsHistory: false };
  const mgr = new ScrollContextManager(opts);
  const msgs = [
    userTurn("u1", bigText(6000)),
    assistantTurn("a1", bigText(6000)),
    userTurn("u2", "active"),
  ];
  const agent = fakeAgent(msgs, {
    chatText: "malformed",
    contextSize: 20000,
    triggerRatio: 0.1,
    reserveRatio: 0.1,
    split: () => [msgs.slice(0, 2), msgs.slice(2)],
  });
  await mgr.compress(agent);
  expect(JSON.stringify(agent.state.context[0])).toContain("recall_history");
  const state = mgr.toDict();
  expect(state.summary_gaps).toHaveLength(1);
  mgr.close();
  const next = new ScrollContextManager(opts);
  next.loadState(JSON.parse(JSON.stringify(state)));
  expect(next.toDict().summary_gaps).toEqual(state.summary_gaps);
  next.close();
  history.close();
});

test("tool result envelopes do not reset the active user turn", () => {
  const history = new HistoryStore(dbPath);
  const ids: (string | null)[] = [];
  const mgr = new ScrollContextManager({
    history,
    sessionId: "s",
    agentId: "a",
    ownsHistory: false,
    recallLoopGuard: {
      beginTurn(id) {
        ids.push(id);
      },
    },
  });
  const agent = fakeAgent([userTurn("first", "check")]);
  mgr.onSave(agent);
  const result = userTurn("result", "");
  result.content = [
    {
      type: "tool_result",
      name: "recall_history",
      id: "call",
      output: "ok",
      state: "success",
    },
  ];
  agent.state.context.push(result);
  mgr.onSave(agent);
  agent.state.context.push(userTurn("second", "check again"));
  mgr.onSave(agent);
  expect(ids).toEqual(["first", "first", "second"]);
  mgr.close();
  history.close();
});
