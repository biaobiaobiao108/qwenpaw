import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MarkdownMemoryStore } from "./markdown-memory.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempWorkspace(): string {
  const d = mkdtempSync(join(tmpdir(), "qp-mem-"));
  dirs.push(d);
  return d;
}

describe("MarkdownMemoryStore", () => {
  test("append then lexical search finds the entry", async () => {
    const store = new MarkdownMemoryStore(tempWorkspace());
    await store.append("User prefers Shanghai timezone for reports.");
    await store.append("Deploy target is the steelway VPS.");
    const hits = await store.search("timezone reports");
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]!.text).toContain("Shanghai");
  });

  test("reads existing MEMORY.md headings", async () => {
    const dir = tempWorkspace();
    await Bun.write(
      join(dir, "MEMORY.md"),
      "# Memory\n\n## Fact one\n\nThe cat is orange.\n",
    );
    const store = new MarkdownMemoryStore(dir);
    const entries = await store.listEntries();
    expect(entries.map((e) => e.text)).toContain("The cat is orange.");
  });

  test("embedding search ranks by cosine similarity", async () => {
    const dir = tempWorkspace();
    const store = new MarkdownMemoryStore(dir, {
      embedding: {
        async embed(texts: string[]) {
          return texts.map((t) => [
            t.includes("cat") ? 1 : 0,
            t.includes("dog") ? 1 : 0,
          ]);
        },
      },
    });
    await store.append("the cat sits");
    await store.append("the dog runs");
    const hits = await store.search("cat");
    expect(hits[0]!.text).toContain("cat");
    expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score);
  });
});
