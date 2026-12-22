import { describe, expect, test } from "bun:test";
import { buildMemoryGuidancePrompt } from "./prompts.ts";

describe("buildMemoryGuidancePrompt", () => {
  test("zh default output has search guidance and dirs filled", () => {
    const out = buildMemoryGuidancePrompt("zh");
    expect(out).toContain("# 长期记忆");
    expect(out).toContain("`memory/YYYY-MM-DD.md`");
    expect(out).toContain("{topic}");
  });
  test("en without search drops the search block", () => {
    const out = buildMemoryGuidancePrompt("en", { memorySearchEnabled: false });
    expect(out).toContain("# Long-term Memory");
    expect(out).not.toContain("memory_search");
  });
  test("tags guidance appends when enabled", () => {
    const zh = buildMemoryGuidancePrompt("zh", { memoryTagsEnabled: true });
    expect(zh).toContain("memory_list_tags");
    const en = buildMemoryGuidancePrompt("en", { memoryTagsEnabled: true });
    expect(en).toContain("memory_list_tags");
  });
});
