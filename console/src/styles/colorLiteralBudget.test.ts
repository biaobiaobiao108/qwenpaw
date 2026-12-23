import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// design.md rule: components consume semantic --app-* tokens, no
// literal hex. Chart palettes, terminal themes and provider letter
// icons legitimately use categorical colors today, so the budget
// freezes the current count instead of asserting a flat zero.
// Lower it whenever a file is migrated to tokens; never raise it.
const MAX_LITERAL_HEX = 372;

const HEX_RE = /#[0-9a-fA-F]{3,8}\b/g;

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (/\.(less|css|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

describe("literal hex color budget", () => {
  it("stays within the frozen ceiling outside tokens.css", () => {
    const srcRoot = join(process.cwd(), "src");
    let count = 0;
    for (const file of walk(srcRoot)) {
      if (file.endsWith("tokens.css")) continue;
      if (file.includes(".test.")) continue;
      const text = readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => !line.includes("var(--"))
        .join("\n");
      count += text.match(HEX_RE)?.length ?? 0;
    }
    expect(count).toBeLessThanOrEqual(MAX_LITERAL_HEX);
  });
});
