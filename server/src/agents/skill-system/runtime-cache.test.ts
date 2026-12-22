import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuntimeSkillCache } from "./runtime-cache.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-rtcache-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeSkill(name: string, body: string): string {
  const d = join(dir, name);
  mkdirSync(d, { recursive: true });
  writeFileSync(
    join(d, "SKILL.md"),
    `---\nname: ${name}\ndescription: Desc ${name}\n---\n\n${body}\n`,
  );
  return d;
}

describe("RuntimeSkillCache", () => {
  test("loads, caches by signature, and creates fresh objects", () => {
    const cache = new RuntimeSkillCache();
    const d = writeSkill("alpha", "Body text");
    const first = cache.load([d]);
    expect(first).toHaveLength(1);
    expect(first[0]?.name).toBe("alpha");
    expect(first[0]?.description).toBe("Desc alpha");
    expect(first[0]?.markdown).toBe("Body text");
    expect(first[0]?.dir).toBe(d);
    const second = cache.load([d]);
    expect(second[0]).toEqual(first[0]);
    expect(second[0]).not.toBe(first[0]);
  });

  test("skips missing fields and missing directories", () => {
    const cache = new RuntimeSkillCache();
    const bad = join(dir, "bad");
    mkdirSync(bad, { recursive: true });
    writeFileSync(join(bad, "SKILL.md"), "---\nname: bad\n---\n\nNo desc.\n");
    expect(cache.load([bad, join(dir, "ghost")])).toEqual([]);
  });

  test("invalid limits throw", () => {
    expect(() => new RuntimeSkillCache({ maxEntries: 0 })).toThrow(
      "cache limits must be positive",
    );
  });
});
