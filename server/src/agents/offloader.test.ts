import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QwenPawOffloader } from "./offloader.ts";
import { textMsg } from "../agentscope/message.ts";

let dir: string;
let dialogDir: string;
let toolDir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-offload-"));
  dialogDir = join(dir, "dialog");
  toolDir = join(dir, "tool_results");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("QwenPawOffloader", () => {
  test("offloadContext groups by timestamp date, sorted, jsonl lines", () => {
    const offloader = new QwenPawOffloader(dialogDir, toolDir);
    const a = textMsg("user", "second");
    a.timestamp = "2026-01-02 10:00:00";
    const b = textMsg("assistant", "first");
    b.timestamp = "2026-01-02 09:00:00";
    const c = textMsg("user", "other-day");
    c.timestamp = "2026-01-03 08:00:00";
    const last = offloader.offloadContext([a, b, c]);
    expect(last).toBe(join(dialogDir, "2026-01-03.jsonl"));
    const lines = readFileSync(join(dialogDir, "2026-01-02.jsonl"), "utf8")
      .trim()
      .split("\n");
    expect(lines).toHaveLength(2);
    const parsed = lines.map(
      (l) => JSON.parse(l) as { content: Array<{ text: string }> },
    );
    expect(parsed[0]?.content[0]?.text).toBe("first");
    expect(parsed[1]?.content[0]?.text).toBe("second");
    // Python json.dumps default separators: ", " and ": ".
    expect(lines[0]).toContain(": ");
    expect(lines[0]).toContain(", ");
    // Append keeps earlier rows.
    offloader.offloadContext([c]);
    const day3 = readFileSync(join(dialogDir, "2026-01-03.jsonl"), "utf8")
      .trim()
      .split("\n");
    expect(day3).toHaveLength(2);
  });

  test("offloadContext empty and missing timestamp falls back to today", () => {
    const offloader = new QwenPawOffloader(dialogDir, toolDir);
    expect(offloader.offloadContext([])).toBe("");
    const m = textMsg("user", "now");
    delete m.timestamp;
    const path = offloader.offloadContext([m], new Date(2026, 0, 5));
    expect(path).toBe(join(dialogDir, "2026-01-05.jsonl"));
  });

  test("offloadToolResult fresh writes uuid file with joined text blocks", () => {
    const offloader = new QwenPawOffloader(dialogDir, toolDir);
    const path = offloader.offloadToolResult("sess", {
      type: "tool_result",
      id: "c1",
      name: "shell",
      output: [
        { type: "text", text: "part1" },
        { type: "text", text: "part2" },
      ],
      state: "success",
    });
    expect(readFileSync(path, "utf8")).toBe("part1\npart2");
    expect(path).toMatch(/[0-9a-f]{32}\.txt$/);
  });

  test("deduplicate reuses sha256 archive for same session+call+content", () => {
    const offloader = new QwenPawOffloader(dialogDir, toolDir);
    const block = {
      type: "tool_result" as const,
      id: "c9",
      name: "shell",
      output: "same",
      state: "success",
    };
    const p1 = offloader.offloadToolResult("sess", block, {
      deduplicate: true,
    });
    const p2 = offloader.offloadToolResult("sess", block, {
      deduplicate: true,
    });
    expect(p2).toBe(p1);
    expect(readdirSync(toolDir)).toHaveLength(1);
    const p3 = offloader.offloadToolResult(
      "sess",
      { ...block, output: "different" },
      { deduplicate: true },
    );
    expect(p3).not.toBe(p1);
    expect(readFileSync(p1, "utf8")).toBe("same");
  });

  test("cleanupExpired deletes only stale .txt files", () => {
    const offloader = new QwenPawOffloader(dialogDir, toolDir);
    const fresh = offloader.offloadToolResult("s", {
      type: "tool_result",
      id: "a",
      output: "fresh",
      state: "success",
    });
    const stale = offloader.offloadToolResult("s", {
      type: "tool_result",
      id: "b",
      output: "stale",
      state: "success",
    });
    const old = new Date(Date.now() - 40 * 24 * 3600 * 1000);
    utimesSync(stale, old, old);
    const deleted = offloader.cleanupExpired(30);
    expect(deleted).toBe(1);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(
      new QwenPawOffloader(dialogDir, join(dir, "missing")).cleanupExpired(),
    ).toBe(0);
  });
});
