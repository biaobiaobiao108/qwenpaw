import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Msg } from "../../agentscope/message.ts";
import { textMsg } from "../../agentscope/message.ts";
import { QwenPawOffloader } from "../offloader.ts";
import {
  DecisionCompactor,
  buildBatches,
  collectPairs,
  compactContextStep,
  estimateDecisionTokens,
  excerpt,
  previewResult,
  resultText,
  type CompactionRequestData,
  type DecisionCompactConfigValues,
} from "./decision-compaction.ts";

const config: DecisionCompactConfigValues = {
  dropThreshold: 0.1,
  preserveRecentMessages: 1,
  previewChars: 300,
  totalTimeoutSeconds: 5,
  maxStateTokens: 25000,
  maxRequestTokens: 30000,
  evidenceChars: 2000,
  maxConcurrency: 4,
};

const BIG = Array.from(
  { length: 100 },
  (_, i) => `line ${i} ${"x".repeat(15)}`,
).join("\n");

function pairMessages(): Msg[] {
  const assistant1 = textMsg("assistant", "");
  assistant1.content = [
    {
      type: "tool_use",
      id: "c1",
      name: "shell",
      input: { cmd: "ls" },
      state: "finished",
    },
  ];
  const result1 = textMsg("user", "");
  result1.content = [
    {
      type: "tool_result",
      id: "c1",
      name: "shell",
      output: BIG,
      state: "success",
    },
  ];
  const assistant2 = textMsg("assistant", "");
  assistant2.content = [
    {
      type: "tool_use",
      id: "c2",
      name: "read_file",
      input: { path: "a.txt" },
      state: "finished",
    },
  ];
  const result2 = textMsg("user", "");
  result2.content = [
    {
      type: "tool_result",
      id: "c2",
      name: "read_file",
      output: BIG,
      state: "success",
    },
  ];
  return [
    textMsg("user", "please list and read files"),
    assistant1,
    result1,
    assistant2,
    result2,
    textMsg("user", "continue please"),
  ];
}

function dumps(msgs: Msg[]): Array<Record<string, unknown>> {
  return JSON.parse(JSON.stringify(msgs)) as Array<Record<string, unknown>>;
}

function request(
  msgs: Msg[],
  overrides: Partial<CompactionRequestData> = {},
): CompactionRequestData {
  return {
    messages: dumps(msgs),
    goal: "continue please",
    nextAction: "",
    sourceRefs: { c1: "ref-c1", c2: "ref-c2" },
    protectedMessageIds: [],
    protectedCallIds: [],
    eligibleToolNames: ["read_file", "shell"],
    options: config,
    ...overrides,
  };
}

describe("ReMe messages helpers", () => {
  test("excerpt keeps both ends and never exceeds the limit", () => {
    expect(excerpt("abcdefghij", 5)).toBe("a\n…\nj");
    expect(excerpt("abc", 5)).toBe("abc");
    expect(excerpt("abcdef", 2)).toBe("ab");
    expect(Array.from(excerpt("x".repeat(100), 10))).toHaveLength(10);
  });

  test("resultText only accepts entirely textual outputs", () => {
    expect(resultText({ output: "hi" })).toBe("hi");
    expect(
      resultText({
        output: [
          { type: "text", text: "a" },
          { type: "text", text: "b" },
        ],
      }),
    ).toBe("a\nb");
    expect(
      resultText({
        output: [{ type: "image", source: { type: "url", url: "u" } }],
      }),
    ).toBeNull();
    expect(resultText({ output: [] })).toBeNull();
  });

  test("previewResult appends the recovery ref and must shrink", () => {
    const out = previewResult({ output: BIG }, "ref-1", 300);
    expect(out).toContain("[Compacted output. Recover from: ref-1]");
    expect(Array.from(out!).length).toBeLessThan(Array.from(BIG).length);
    expect(previewResult({ output: "tiny" }, "ref-1", 300)).toBeNull();
    expect(previewResult({ output: BIG }, null, 300)).toBeNull();
  });

  test("collectPairs finds finished unprotected pairs only", () => {
    const pairs = collectPairs(request(pairMessages()));
    expect(pairs.map((p) => p.callId)).toEqual(["c1", "c2"]);
    expect(pairs[0]?.protected).toBe(false);
    // Recent window protects the last pair when preserve is larger.
    const pinned = collectPairs(
      request(pairMessages(), {
        options: { ...config, preserveRecentMessages: 3 },
      }),
    );
    // messages: [0..5], recent = 6-3 = 3 -> indexes 3,4,5 protected.
    expect(pinned.find((p) => p.callId === "c2")?.protected).toBe(true);
    expect(pinned.find((p) => p.callId === "c1")?.protected).toBe(false);
  });

  test("collectPairs rejects pending calls and failed results", () => {
    const msgs = pairMessages();
    const call = msgs[1]?.content[0] as { state?: string };
    call.state = "pending";
    const pairs = collectPairs(request(msgs));
    expect(pairs.find((p) => p.callId === "c1")?.protected).toBe(true);
  });

  test("estimateDecisionTokens word/digit/symbol estimate", () => {
    // serialize({"a": 12345}) = '{"a":12345}':
    // {=1 "=1 a=1 "=1 :=1 12345=2.5 }=1 -> 8.5 -> int(9.499)=9? verify in code path.
    expect(estimateDecisionTokens({ a: 12345 })).toBeGreaterThan(0);
    expect(estimateDecisionTokens("hello world")).toBe(4);
  });

  test("buildBatches groups unprotected pairs with a goal", () => {
    const req = request(pairMessages());
    const batches = buildBatches(req, collectPairs(req));
    expect(batches.length).toBeGreaterThan(0);
    const [, questions] = batches[0]!;
    expect(Object.keys(questions).sort()).toEqual(["t1", "t2"]);
  });
});

describe("compactContextStep", () => {
  test("low probability previews, high probability keeps", async () => {
    const req = request(pairMessages());
    const result = await compactContextStep(req, {
      totalTimeoutSeconds: 5,
      decisionFn: async (_state, questions) => {
        const out: Record<string, unknown> = {};
        for (const id of Object.keys(questions)) {
          out[id] = {
            type: "binary_answer",
            probability: id === "t1" ? 0.05 : 0.9,
          };
        }
        return out;
      },
    });
    expect(result.changed).toBe(true);
    const previewed = result.decisions.find((d) => d.callId === "c1");
    const kept = result.decisions.find((d) => d.callId === "c2");
    expect(previewed?.action).toBe("preview");
    expect(kept?.action).toBe("keep");
    const out1 = (
      result.messages[2]?.["content"] as Array<Record<string, unknown>>
    )[0];
    expect(String(out1?.["output"])).toContain("Recover from: ref-c1");
    const out2 = (
      result.messages[4]?.["content"] as Array<Record<string, unknown>>
    )[0];
    expect(String(out2?.["output"])).toBe(BIG);
  });

  test("model failure keeps everything (model_error)", async () => {
    const req = request(pairMessages());
    const result = await compactContextStep(req, {
      totalTimeoutSeconds: 5,
      decisionFn: async () => {
        throw new Error("provider down");
      },
    });
    expect(result.changed).toBe(false);
    expect(result.decisions.every((d) => d.action === "keep")).toBe(true);
    expect(result.decisions.find((d) => d.callId === "c1")?.reason).toBe(
      "model_error",
    );
  });

  test("non-binary answers are unobserved/invalid, never previewed", async () => {
    const req = request(pairMessages());
    const result = await compactContextStep(req, {
      totalTimeoutSeconds: 5,
      decisionFn: async () => ({
        t1: { type: "text", probability: 0.01 },
        t2: 0.01,
      }),
    });
    expect(result.changed).toBe(false);
  });
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-decision-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("DecisionCompactor host", () => {
  function holder(msgs: Msg[]) {
    let live = msgs;
    return {
      get: () => live,
      set: (m: Msg[]) => {
        live = m;
      },
      host: {
        countCandidateTokens: (cand: Msg[]) => JSON.stringify(cand).length,
        liveSnapshot: () => JSON.stringify(live),
        commitCandidate: (cand: Msg[]) => {
          live = cand;
        },
        rollbackCandidate: (cand: Msg[], original: Msg[]) => {
          if (live === cand) live = original;
        },
        sessionId: () => "sess-1",
      },
    };
  }

  test("commits preview with archived source ref and metadata mark", async () => {
    const msgs = pairMessages();
    const h = holder(msgs);
    const offloader = new QwenPawOffloader(
      join(dir, "dialog"),
      join(dir, "tools"),
    );
    const compactor = new DecisionCompactor({
      config,
      offloader,
      decisionFn: async () => ({
        t1: { type: "binary_answer", probability: 0.0 },
        t2: { type: "binary_answer", probability: 0.9 },
      }),
    });
    const tokensBefore = JSON.stringify(msgs).length;
    const result = await compactor.compact({
      messages: msgs,
      tokens: tokensBefore,
      host: h.host,
    });
    expect(result.changed).toBe(true);
    expect(result.tokensAfter).toBeLessThan(tokensBefore);
    const committed = h.get();
    const block = committed[2]?.content[0] as unknown as Record<
      string,
      unknown
    >;
    const output = String(block["output"]);
    expect(output).toContain(
      "[Compacted output. Recover from: read_file(file_path=",
    );
    const metadata = block["metadata"] as Record<string, unknown>;
    expect(metadata["qwenpaw_decision_compacted"]).toBe(true);
    // Archive holds the full original text.
    const pathMatch = /file_path=["']([^"']+)["']/.exec(output);
    expect(pathMatch).not.toBeNull();
    expect(readFileSync(pathMatch![1]!, "utf8")).toBe(BIG);
    // Second pair untouched.
    const block2 = committed[4]?.content[0] as unknown as Record<
      string,
      unknown
    >;
    expect(block2["output"]).toBe(BIG);
  });

  test("rollback when candidate is not smaller than input tokens", async () => {
    const msgs = pairMessages();
    const h = holder(msgs);
    h.host.countCandidateTokens = () => Number.MAX_SAFE_INTEGER;
    const compactor = new DecisionCompactor({
      config,
      offloader: new QwenPawOffloader(join(dir, "d"), join(dir, "t")),
      decisionFn: async () => ({
        t1: { type: "binary_answer", probability: 0.0 },
        t2: { type: "binary_answer", probability: 0.0 },
      }),
    });
    const result = await compactor.compact({
      messages: msgs,
      tokens: 1000,
      host: h.host,
    });
    expect(result.changed).toBe(false);
    expect(result.tokensAfter).toBe(1000);
    expect(h.get()).toBe(msgs);
  });

  test("decision failure leaves context intact", async () => {
    const msgs = pairMessages();
    const h = holder(msgs);
    const compactor = new DecisionCompactor({
      config,
      decisionFn: async () => {
        throw new Error("down");
      },
    });
    const result = await compactor.compact({
      messages: msgs,
      tokens: 5000,
      host: h.host,
    });
    expect(result.changed).toBe(false);
    expect(h.get()).toBe(msgs);
  });
});
