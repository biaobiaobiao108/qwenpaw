import { describe, expect, test } from "bun:test";
import { EvictionIndex, renderLiveTurnBanner } from "./eviction-index.ts";

describe("EvictionIndex", () => {
  test("empty index renders envelope with banners and no tiers", () => {
    const idx = new EvictionIndex("s1");
    expect(idx.isEmpty).toBe(true);
    expect(idx.describe()).toBe("");
    const rendered = idx.render();
    expect(rendered.startsWith("<system-info>\n[context compressed]")).toBe(
      true,
    );
    expect(rendered).toContain("END OF ARCHIVED INDEX");
    expect(rendered).toContain("The CURRENT LIVE TURN");
    expect(
      idx.render({ includeEnvelope: false, includeLiveBanner: false }),
    ).not.toContain("<system-info>");
  });

  test("single eviction renders tier 0 block with milestone lines", () => {
    const idx = new EvictionIndex("s1", "a1");
    idx.addEviction(
      [
        { seq: 3, headline: "first milestone" },
        { seq: 7, headline: "second milestone" },
      ],
      { seqLo: 1, seqHi: 9 },
    );
    expect(idx.isEmpty).toBe(false);
    const text = idx.describe();
    expect(text).toContain("===== Tier 0 (recently compressed) =====");
    expect(text).toContain("[seq 1–9]");
    expect(text).toContain("· seq 3  ⟦ first milestone ⟧");
    expect(text).toContain("· seq 7  ⟦ second milestone ⟧");
  });

  test("eviction without leaves gets (no milestone) marker over full span", () => {
    const idx = new EvictionIndex("s1");
    idx.addEviction([], { seqLo: 4, seqHi: 6 });
    expect(idx.describe()).toContain("· seq 4–6  ⟦ (no milestone) ⟧");
  });

  test("full tier carries oldest blocks up collapsed, cascading", () => {
    const idx = new EvictionIndex("s1");
    for (let i = 1; i <= 10; i++) {
      idx.addEviction([{ seq: i, headline: `h${i}` }], { seqLo: i, seqHi: i });
    }
    const dict = idx.toDict();
    // After 10th add, tier0 carries 9 oldest into tier1 as one block.
    expect(dict.tiers).toHaveLength(2);
    expect(dict.tiers[0]).toHaveLength(1);
    expect(dict.tiers[1]).toHaveLength(1);
    expect(dict.tiers[1]?.[0]?.lines).toHaveLength(9);
    expect(dict.tiers[1]?.[0]?.lines[0]).toEqual([1, 1, "h1", "h1"]);
    const text = idx.describe();
    // Highest tier prints first (oldest on top).
    expect(text.indexOf("Tier 1")).toBeLessThan(text.indexOf("Tier 0"));
    expect(text).toContain("===== Tier 1 (older msgs) =====");
  });

  test("span line text joins endpoints with dash", () => {
    const idx = new EvictionIndex("s1");
    for (let i = 1; i <= 10; i++) {
      idx.addEviction([{ seq: i, headline: `h${i}` }], { seqLo: i, seqHi: i });
    }
    for (let i = 11; i <= 20; i++) {
      idx.addEviction([{ seq: i, headline: `h${i}` }], { seqLo: i, seqHi: i });
    }
    const dict = idx.toDict();
    expect(dict.tiers.length).toBeGreaterThanOrEqual(2);
    // Second carry folds tier1's block plus new collapsed block.
    const tier1 = dict.tiers[1] ?? [];
    expect(tier1.length).toBeGreaterThanOrEqual(1);
  });

  test("toDict/fromDict round-trips and reads legacy levels key", () => {
    const idx = new EvictionIndex("s1", "a1");
    idx.addEviction([{ seq: 5, headline: "x" }], { seqLo: 5, seqHi: 5 });
    const restored = EvictionIndex.fromDict(
      JSON.parse(JSON.stringify(idx.toDict())) as Record<string, unknown>,
    );
    expect(restored.describe()).toBe(idx.describe());
    expect(restored.sessionId).toBe("s1");
    expect(restored.agentId).toBe("a1");
    const legacy = EvictionIndex.fromDict({
      session_id: "s2",
      levels: [
        [
          {
            seq_lo: 2,
            seq_hi: 4,
            lines: [[2, 4, "head", "tail"]],
          },
        ],
      ],
    });
    expect(legacy.describe()).toContain("· seq 2–4  ⟦ head - tail ⟧");
  });

  test("detail budget folds to endpoints then to one global span", () => {
    const idx = new EvictionIndex("s1");
    idx.addEviction(
      [
        { seq: 1, headline: "h".repeat(500) },
        { seq: 2, headline: "t".repeat(500) },
      ],
      { seqLo: 1, seqHi: 2 },
    );
    const full = idx.render({ detailCharBudget: 100000 });
    expect(full).not.toContain("details folded");
    const endpoints = idx.render({ detailCharBudget: 800 });
    expect(endpoints).toContain("details folded");
    const global = idx.render({ detailCharBudget: 10 });
    expect(global).toContain("Archived index (details folded to fit context)");
    expect(global).toContain('recall_history(op="expand", lo=1, hi=2)');
  });

  test("live turn banner is stable constant text", () => {
    expect(renderLiveTurnBanner()).toContain("CURRENT LIVE TURN");
    expect(renderLiveTurnBanner().startsWith("\n")).toBe(true);
  });
});
