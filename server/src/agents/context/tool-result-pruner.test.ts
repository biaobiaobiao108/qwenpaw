import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { textMsg } from "../../agentscope/message.ts";
import type { Msg } from "../../agentscope/message.ts";
import {
  ToolResultPruner,
  pruneHistoryToolResults,
  pruneFreshToolOutput,
  pruningConfigFromSettings,
  type PruningRuntimeConfig,
} from "./tool-result-pruner.ts";
import { resolveLightContextConfig } from "./light-context-config.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-prune-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function config(
  overrides: Partial<PruningRuntimeConfig> = {},
): PruningRuntimeConfig {
  return {
    enabled: true,
    recentN: 2,
    oldMaxBytes: 100,
    recentMaxBytes: 1000,
    exemptExtensions: new Set([".md"]),
    exemptTools: new Set(),
    pruner: new ToolResultPruner(dir),
    ...overrides,
  };
}

function toolMsg(
  useId: string,
  useName: string,
  useInput: Record<string, unknown>,
  resultText: string,
): Msg[] {
  const assistant = textMsg("assistant", "");
  assistant.content = [
    { type: "tool_use", id: useId, name: useName, input: useInput },
  ];
  const user = textMsg("user", "");
  user.content = [
    {
      type: "tool_result",
      id: useId,
      name: useName,
      output: resultText,
      state: "success",
    },
  ];
  return [assistant, user];
}

describe("ToolResultPruner", () => {
  test("small text unchanged; oversized with dir truncates and saves full text", () => {
    const pruner = new ToolResultPruner(dir);
    const [small] = pruner.pruneText("hello", { maxBytes: 1000 });
    expect(small).toBe("hello");

    const big = Array.from(
      { length: 200 },
      (_, i) => `line ${i} ${"x".repeat(20)}`,
    ).join("\n");
    const [pruned, patch] = pruner.pruneText(big, { maxBytes: 500 });
    expect(pruned.length).toBeLessThan(big.length);
    expect(pruned).toContain("<<<TRUNCATED>>>");
    expect(JSON.stringify(patch)).toContain("qwenpaw_truncation");
    const files = readdirSync(dir);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^tool-result-[0-9a-f]+\.txt$/);
    expect(readFileSync(join(dir, files[0] as string), "utf8")).toBe(big);
  });

  test("oversized without output dir stays unchanged (fresh preservation)", () => {
    const pruner = new ToolResultPruner(null);
    const big = "y".repeat(5000);
    const [pruned] = pruner.pruneText(big, { maxBytes: 100 });
    expect(pruned).toBe(big);
  });

  test("pruneOutput handles string and block list outputs", () => {
    const cfg = config();
    const metadata: Record<string, unknown> = {};
    const text = "z".repeat(5000);
    const [stringOut] = cfg.pruner.pruneOutput(text, {
      maxBytes: 1000,
      metadata,
    });
    expect(String(stringOut)).toContain("<<<TRUNCATED>>>");
    const blocks = [{ type: "text" as const, text }];
    const [blockOut] = cfg.pruner.pruneOutput(blocks, {
      maxBytes: 1000,
      metadata: {},
    });
    const first = (blockOut as Array<{ text: string }>)[0];
    expect(first?.text).toContain("<<<TRUNCATED>>>");
  });

  test("history tiers: recent keeps recent limit, older shrinks to old limit", () => {
    // Python split is by raw messages: split = len - max(trailing
    // tool-result streak, recentN). With alternating use/result
    // messages and recentN=2, only the last result is recent.
    const big = Array.from(
      { length: 200 },
      (_, i) => `line ${i} ${"a".repeat(20)}`,
    ).join("\n");
    const messages: Msg[] = [
      ...toolMsg("c1", "execute_shell_command", { command: "ls" }, big),
      ...toolMsg("c2", "execute_shell_command", { command: "ls" }, big),
      ...toolMsg("c3", "execute_shell_command", { command: "ls" }, big),
      ...toolMsg("c4", "execute_shell_command", { command: "ls" }, big),
    ];
    pruneHistoryToolResults(messages, config());
    const lengths = messages
      .flatMap((m) => m.content)
      .filter((b) => b.type === "tool_result")
      .map((b) => (b.type === "tool_result" ? String(b.output).length : 0));
    // First three shrunk to ~100-byte tier (plus notice), last to ~1000 tier.
    expect(lengths[0]!).toBeLessThan(600);
    expect(lengths[1]!).toBeLessThan(600);
    expect(lengths[2]!).toBeLessThan(600);
    expect(lengths[2]!).toBeLessThan(lengths[3]!);
    expect(lengths[3]!).toBeGreaterThan(600);
  });

  test("read_file on exempt .md extension keeps recent limit at old tier", () => {
    const big = "b".repeat(5000);
    const messages: Msg[] = [
      ...toolMsg("c1", "read_file", { path: "notes.md" }, big),
      ...toolMsg("c2", "execute_shell_command", { command: "ls" }, big),
      ...toolMsg("c3", "execute_shell_command", { command: "ls" }, big),
      ...toolMsg("c4", "execute_shell_command", { command: "ls" }, big),
    ];
    pruneHistoryToolResults(messages, config());
    const lengths = messages
      .flatMap((m) => m.content)
      .filter((b) => b.type === "tool_result")
      .map((b) => (b.type === "tool_result" ? String(b.output).length : 0));
    expect(lengths[0]!).toBeGreaterThan(600);
    expect(lengths[1]!).toBeLessThan(600);
  });

  test("fresh output pruning respects disabled config", () => {
    const cfg = config({ enabled: false });
    const out = pruneFreshToolOutput("q".repeat(5000), cfg, {});
    expect(out).toHaveLength(5000);
  });

  test("settings mapping: scroll strategy uses recent limit for old tier", () => {
    const settings = resolveLightContextConfig({}).pruning;
    const scrollCfg = pruningConfigFromSettings(settings, dir, "scroll");
    expect(scrollCfg.oldMaxBytes).toBe(settings.recentMaxBytes);
    const nativeCfg = pruningConfigFromSettings(settings, dir, "native");
    expect(nativeCfg.oldMaxBytes).toBe(settings.oldMaxBytes);
    expect(existsSync(dir)).toBe(true);
  });
});
