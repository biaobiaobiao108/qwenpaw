import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

// Ratchet budget: each listed file may only shrink. Caps are the
// line counts at introduction time, rounded up to the next 50.
// Growing one requires either splitting the file or raising its
// cap deliberately in the same commit.
const BUDGET: Record<string, number> = {
  "console/src/pages/Chat/index.tsx": 6150,
  "server/src/chats/transcript-store.ts": 3050,
  "server/src/app/start.ts": 2700,
  "server/src/app/skills-routes.ts": 2650,
  "console/src/pages/Chat/sessionApi/index.ts": 2250,
  "server/src/agents/skill-system/hub.ts": 2200,
  "server/src/chats/transcript-catalog.ts": 2150,
  "server/src/agents/context/scroll/manager.ts": 2000,
  "server/src/agents/skill-system/registry.ts": 1950,
  "server/src/agents/context/scroll/memoryspace.ts": 1800,
  "server/src/agents/skill-system/store.ts": 1700,
  "server/src/app/chats-routes.ts": 1700,
  "server/src/channels/builtin/feishu/platform.ts": 1600,
  "server/src/providers/store.ts": 1550,
  "server/src/channels/builtin/qq/platform.ts": 1500,
  "server/src/agents/context/scroll/history.ts": 1500,
  "console/src/pages/Coding/TabbedEditor.tsx": 1500,
};

const GENERAL_CAP = 2500;
const repoRoot = join(import.meta.dir, "..", "..");

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(path));
    else if (
      entry.isFile() &&
      (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) &&
      !entry.name.includes(".test.")
    )
      out.push(path);
  }
  return out;
}

function lineCount(path: string): number {
  return readFileSync(path, "utf8").split("\n").length;
}

describe("module size budget", () => {
  test("largest modules stay within their ratchet caps", () => {
    for (const [rel, cap] of Object.entries(BUDGET)) {
      const path = join(repoRoot, rel);
      expect(statSync(path).isFile(), rel).toBe(true);
      expect(lineCount(path), rel).toBeLessThanOrEqual(cap);
    }
  });

  test("no unlisted module exceeds the general cap", () => {
    const offenders: string[] = [];
    for (const path of [
      ...sourceFiles(join(repoRoot, "server/src")),
      ...sourceFiles(join(repoRoot, "console/src")),
    ]) {
      const rel = relative(repoRoot, path).split("\\").join("/");
      if (rel in BUDGET) continue;
      const lines = lineCount(path);
      if (lines > GENERAL_CAP) offenders.push(`${rel}: ${lines}`);
    }
    expect(offenders).toEqual([]);
  });
});
