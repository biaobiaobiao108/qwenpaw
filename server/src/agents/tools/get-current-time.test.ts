import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  formatTimeInZone,
  getCurrentTimeTool,
  isValidTimeZone,
  setUserTimezoneTool,
} from "./get-current-time.ts";
import { getTokenUsageTool } from "./get-token-usage.ts";
import { TokenUsageStore } from "../../token-usage/store.ts";

describe("formatTimeInZone", () => {
  test("matches the Python %Y-%m-%d %H:%M:%S TZ (Day) shape", () => {
    expect(
      formatTimeInZone(new Date("2026-02-13T11:30:45Z"), "Asia/Shanghai"),
    ).toBe("2026-02-13 19:30:45 Asia/Shanghai (Friday)");
    expect(formatTimeInZone(new Date("2026-02-13T11:30:45Z"), "UTC")).toBe(
      "2026-02-13 11:30:45 UTC (Friday)",
    );
    expect(isValidTimeZone("Asia/Shanghai")).toBe(true);
    expect(isValidTimeZone("Not/AZone")).toBe(false);
  });
});

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-time-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("get_current_time / set_user_timezone", () => {
  test("defaults to a formatted timestamp", async () => {
    const text = await getCurrentTimeTool({}, { workingDir: dir });
    expect(text).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \S+ \(\w+\)$/);
  });

  test("empty and invalid timezone are SUCCESS strings", async () => {
    expect(
      await setUserTimezoneTool({ timezone_name: "  " }, { workingDir: dir }),
    ).toBe("Error: timezone is empty.");
    expect(
      await setUserTimezoneTool(
        { timezone_name: "Mars/Olympus" },
        { workingDir: dir },
      ),
    ).toBe("Error: invalid timezone 'Mars/Olympus'.");
  });

  test("valid timezone persists and is trimmed", async () => {
    const text = await setUserTimezoneTool(
      { timezone_name: "  Asia/Shanghai  " },
      { workingDir: dir },
    );
    expect(text).toMatch(
      /^Timezone set to Asia\/Shanghai\. Current time: \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} Asia\/Shanghai \(\w+\)$/,
    );
    const saved = JSON.parse(
      readFileSync(join(dir, "config.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(saved.user_timezone).toBe("Asia/Shanghai");
    const now = await getCurrentTimeTool({}, { workingDir: dir });
    expect(now).toContain(" Asia/Shanghai (");
  });
});

describe("get_token_usage", () => {
  test("formats totals, by-model and by-date like Python", async () => {
    const store = new TokenUsageStore(join(dir, "token_usage.json"));
    store.recordUsage("openai", "gpt-5", 1000, 500, { date: new Date() });
    store.recordUsage("openai", "gpt-5", 2000, 0, { date: new Date() });
    await store.flush();

    const text = await getTokenUsageTool(
      {},
      { workingDir: dir, tokenUsageStore: store },
    );
    expect(text).toContain("all models):");
    expect(text).toContain("- Total tokens: 3,500");
    expect(text).toContain("- Prompt tokens: 3,000");
    expect(text).toContain("- Completion tokens: 500");
    expect(text).toContain("- Total calls: 2");
    expect(text).toContain("By model:");
    expect(text).toContain("  - openai:gpt-5: 3,500 tokens (2 calls)");
    expect(text).toContain("By date:");
  });

  test("model filter narrows the header and totals", async () => {
    const store = new TokenUsageStore(join(dir, "token_usage.json"));
    store.recordUsage("openai", "gpt-5", 100, 50, { date: new Date() });
    await store.flush();
    const text = await getTokenUsageTool(
      { model_name: "other", provider_id: "p1" },
      { workingDir: dir, tokenUsageStore: store },
    );
    expect(text).toContain("model=other, provider=p1");
    expect(text).toContain("- Total tokens: 0");
    expect(text).not.toContain("By model:");
  });
});
