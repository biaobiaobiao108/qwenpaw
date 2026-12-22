import { describe, expect, test } from "bun:test";
import {
  ContinuationSummary,
  SummaryItem,
  SummarySource,
  buildUpdatePrompt,
  containsSecret,
  extractIdentifiers,
  parsePlainMarkdown,
  redactSecrets,
  validateSummaryQuality,
} from "./continuation-summary.ts";

const GOOD = `## Active Task
Fix the tank widget
Status: in_progress

## Current State
- widget leaks pressure at seal-42

## Constraints
- keep API stable

## Decisions
- use gasket v2.1

## Open Work
- replace seal
`;

function src(lo: number, hi?: number): SummarySource {
  return new SummarySource({ type: "seq", lo, hi: hi ?? lo });
}

describe("parsePlainMarkdown", () => {
  test("parses well-formed summary with fallback sources", () => {
    const parsed = parsePlainMarkdown(GOOD, [1, 50]);
    expect(parsed).not.toBeNull();
    expect(parsed?.activeTask).toBe("Fix the tank widget");
    expect(parsed?.status).toBe("in_progress");
    expect(parsed?.currentState[0]?.text).toBe(
      "widget leaks pressure at seal-42",
    );
    expect(parsed?.currentState[0]?.sources[0]?.render()).toBe("[seq:1-50]");
    expect(parsed?.render()).toContain("## Open Work\n- replace seal");
  });

  test("strips fence and model-emitted source links", () => {
    const fenced =
      "```markdown\n" +
      GOOD.replace("- keep API stable", "- keep API stable [seq:3-4]") +
      "\n```";
    const parsed = parsePlainMarkdown(fenced, [1, 50]);
    expect(parsed?.constraints[0]?.text).toBe("keep API stable");
  });

  test("rejects wrong heading order, missing status, empty sections", () => {
    expect(
      parsePlainMarkdown(
        GOOD.replace("## Constraints", "## Decisions"),
        [1, 9],
      ),
    ).toBeNull();
    expect(
      parsePlainMarkdown(GOOD.replace("Status: in_progress\n", ""), [1, 9]),
    ).toBeNull();
    expect(
      parsePlainMarkdown(
        GOOD.replace("- keep API stable", "(none)\n- extra"),
        [1, 9],
      ),
    ).toBeNull();
    expect(parsePlainMarkdown("nonsense\n" + GOOD, [1, 9])).toBeNull();
  });

  test("all (none) sections rejected", () => {
    const none = GOOD.replace(/- .*/g, "(none)");
    expect(parsePlainMarkdown(none, [1, 9])).toBeNull();
  });
});

describe("render/toDict/fromDict", () => {
  test("roundtrip preserves fields", () => {
    const summary = new ContinuationSummary({
      coveredSeq: [1, 50],
      activeTask: "Fix it",
      status: "blocked",
      currentState: [new SummaryItem("fact one", [src(1, 9)])],
      openWork: [
        new SummaryItem("todo", [
          new SummarySource({ type: "file", value: "a/b.ts" }),
        ]),
      ],
    });
    const dict = summary.toDict();
    const back = ContinuationSummary.fromDict(dict);
    expect(back).not.toBeNull();
    expect(back?.render()).toBe(summary.render());
    expect(back?.seqSpans()).toEqual([[1, 9]]);
    expect(back?.renderBackground({ stale: true })).toContain("stale because");
    expect(back?.renderBackground({ includeEnvelope: false })).not.toContain(
      "<system-info>",
    );
  });

  test("fromDict rejects invalid data", () => {
    expect(ContinuationSummary.fromDict({})).toBeNull();
    expect(
      ContinuationSummary.fromDict({
        covered_seq: [5, 1],
        active_task: "x",
        status: "unknown",
      }),
    ).toBeNull();
    expect(
      ContinuationSummary.fromDict({
        covered_seq: [1, 2],
        active_task: "x",
        status: "bogus",
      }),
    ).toBeNull();
    expect(
      ContinuationSummary.fromDict({
        covered_seq: [1, 2],
        active_task: "x",
        status: "unknown",
        current_state: [{ text: "no sources" }],
      }),
    ).toBeNull();
  });
});

describe("secrets and identifiers", () => {
  test("redacts common secret shapes", () => {
    expect(redactSecrets("key api_key=supersecret1 ok")).toContain(
      "[secret redacted]",
    );
    expect(redactSecrets("Bearer abcdefghijklmno")).toContain(
      "[secret redacted]",
    );
    expect(containsSecret("token: hunter22")).toBe(true);
    expect(containsSecret("plain text here")).toBe(false);
  });

  test("extractIdentifiers finds opaque values", () => {
    const ids = extractIdentifiers(
      "error 503 on SEAL-42 uuid 3f9c2b8e-1234-4abc-8def-0123456789ab v1.2.3 #42",
    );
    expect(ids.has("SEAL-42")).toBe(true);
    expect(ids.has("503")).toBe(true);
    expect(ids.has("3f9c2b8e-1234-4abc-8def-0123456789ab")).toBe(true);
    expect(ids.has("v1.2.3")).toBe(true);
    expect(ids.has("#42")).toBe(true);
  });
});

describe("validateSummaryQuality", () => {
  test("flags invented identifiers and missing endpoints", () => {
    const summary = new ContinuationSummary({
      coveredSeq: [1, 50],
      activeTask: "t",
      status: "in_progress",
      currentState: [
        new SummaryItem("leak at seal-99 code 500", [
          new SummarySource({ type: "seq", lo: 1, hi: 77 }),
        ]),
      ],
    });
    const issues = validateSummaryQuality(
      summary,
      "leak at seal-42",
      new Set([1, 50]),
    );
    expect(issues.some((i) => i.includes("identifiers not present"))).toBe(
      true,
    );
    expect(issues.some((i) => i.includes("outside covered range"))).toBe(true);
  });

  test("clean summary passes", () => {
    const summary = new ContinuationSummary({
      coveredSeq: [1, 50],
      activeTask: "Fix seal-42",
      status: "in_progress",
      currentState: [new SummaryItem("pressure nominal", [src(1, 50)])],
    });
    expect(
      validateSummaryQuality(
        summary,
        "pressure nominal seal-42",
        new Set([1, 50]),
      ),
    ).toEqual([]);
  });
});

describe("buildUpdatePrompt", () => {
  test("embeds previous summary redacted and covered range", () => {
    const previous = new ContinuationSummary({
      coveredSeq: [1, 9],
      activeTask: "old task",
      status: "unknown",
      currentState: [new SummaryItem("fact", [src(1, 9)])],
    });
    const prompt = buildUpdatePrompt({
      mode: "update",
      previous,
      archivedContext: "ctx",
      coveredSeq: [1, 20],
    });
    expect(prompt).toContain("## Active Task\nold task");
    expect(prompt).toContain("1\u201320");
    expect(prompt).toContain("Newly archived context");
  });
});
