import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolContext } from "../../agentscope/toolkit.ts";
import {
  compileSearchPattern,
  fnmatch,
  globSearchTool,
  grepSearchTool,
  walkAndGrep,
  walkAndGlob,
} from "./file-search.ts";

let dir: string;
let ctx: ToolContext;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-filesearch-"));
  ctx = { workspaceDir: dir, projectDirs: [dir] };
  mkdirSync(join(dir, "sub", "deep"), { recursive: true });
  mkdirSync(join(dir, "node_modules"));
  writeFileSync(join(dir, "a.txt"), "hello world\nfoo bar\nHELLO again\n");
  writeFileSync(
    join(dir, "sub", "b.txt"),
    "nothing here\nfoo at line2\nmore foo\n",
  );
  writeFileSync(join(dir, "sub", "deep", "c.md"), "foo md\n");
  writeFileSync(join(dir, "sub", "d.py"), "foo = 1\n# Foo comment\n");
  writeFileSync(join(dir, "node_modules", "x.txt"), "foo skipped\n");
  writeFileSync(join(dir, "bin.dat"), Buffer.from([0x66, 0x6f, 0x6f, 0x00]));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("grep_search", () => {
  test("plain, pipe alternatives, case-insensitive", async () => {
    expect(await grepSearchTool({ pattern: "foo" }, ctx)).toBe(
      [
        "a.txt:2:> foo bar",
        "sub/b.txt:2:> foo at line2",
        "sub/b.txt:3:> more foo",
        "sub/d.py:1:> foo = 1",
        "sub/deep/c.md:1:> foo md",
      ].join("\n"),
    );
    expect(
      await grepSearchTool({ pattern: "HELLO", case_sensitive: false }, ctx),
    ).toBe("a.txt:1:> hello world\na.txt:3:> HELLO again");
    expect(await grepSearchTool({ pattern: "foo|nothing" }, ctx)).toContain(
      "sub/b.txt:1:> nothing here",
    );
  });

  test("context_lines and show_file=false grouping match Python", async () => {
    const withContext = await grepSearchTool(
      { pattern: "foo", context_lines: 1 },
      ctx,
    );
    expect(withContext).toContain("a.txt:1:  hello world");
    expect(withContext).toContain("a.txt:2:> foo bar");
    expect(withContext).toContain("a.txt:3:  HELLO again");
    expect(withContext).toContain("\n---\nsub/b.txt:1:  nothing here");

    const grouped = await grepSearchTool(
      { pattern: "foo", context_lines: 1, show_file: false },
      ctx,
    );
    expect(grouped.startsWith("a.txt\n1:  hello world")).toBe(true);
    expect(grouped).toContain("sub/d.py\n1:> foo = 1");
  });

  test("explicit paths, include_pattern, single file display name", async () => {
    expect(await grepSearchTool({ pattern: "foo", path: "sub" }, ctx)).toBe(
      [
        "b.txt:2:> foo at line2",
        "b.txt:3:> more foo",
        "d.py:1:> foo = 1",
        "deep/c.md:1:> foo md",
      ].join("\n"),
    );
    expect(await grepSearchTool({ pattern: "foo", path: "a.txt" }, ctx)).toBe(
      "a.txt:2:> foo bar",
    );
    expect(
      await grepSearchTool({ pattern: "foo", include_pattern: "*.py" }, ctx),
    ).toBe("sub/d.py:1:> foo = 1");
  });

  test("error and empty results are SUCCESS strings", async () => {
    expect(await grepSearchTool({ pattern: "" }, ctx)).toBe(
      "Error: No search `pattern` provided.",
    );
    expect(await grepSearchTool({ pattern: "zzz" }, ctx)).toBe(
      "No matches found for pattern: zzz",
    );
    expect(
      await grepSearchTool({ pattern: "foo", path: "/nonexistent-xyz" }, ctx),
    ).toBe("Error: The path /nonexistent-xyz does not exist.");
    const badRegex = await grepSearchTool(
      { pattern: "[", is_regex: true },
      ctx,
    );
    expect(badRegex.startsWith("Error: Invalid regex pattern — ")).toBe(true);
  });

  test("deadline yields timeout status with partial results", () => {
    let calls = 0;
    const now = (): number => {
      calls += 1;
      return calls > 3 ? Number.MAX_SAFE_INTEGER : 0;
    };
    const regex = compileSearchPattern("foo", false, true);
    const [lines, status] = walkAndGrep(dir, regex, 0, {
      deadlineMs: 1000,
      now,
    });
    expect(status).toBe("timeout");
    expect(Array.isArray(lines)).toBe(true);
  });
});

describe("glob_search", () => {
  test("patterns match Python Path.glob output incl. dirs and dotfiles", async () => {
    expect(await globSearchTool({ pattern: "*.txt" }, ctx)).toBe("a.txt");
    expect(await globSearchTool({ pattern: "**/*.txt" }, ctx)).toBe(
      "a.txt\nsub/b.txt",
    );
    expect(await globSearchTool({ pattern: "**/*.md" }, ctx)).toBe(
      "sub/deep/c.md",
    );
    expect(await globSearchTool({ pattern: "sub/*.txt" }, ctx)).toBe(
      "sub/b.txt",
    );
    const all = await globSearchTool({ pattern: "*" }, ctx);
    expect(all.split("\n")).toContain("sub/");
    expect(all.split("\n")).toContain("a.txt");
  });

  test("errors verbatim", async () => {
    expect(await globSearchTool({ pattern: "" }, ctx)).toBe(
      "Error: No glob `pattern` provided.",
    );
    expect(await globSearchTool({ pattern: "*.txt", path: "a.txt" }, ctx)).toBe(
      `Error: The path ${join(dir, "a.txt")} is not a directory.`,
    );
    expect(await globSearchTool({ pattern: "nomatch-*.xyz" }, ctx)).toBe(
      "No files matched pattern: nomatch-*.xyz",
    );
  });

  test("walkAndGlob skips SKIP_DIRS segments", () => {
    const [results] = walkAndGlob(dir, "**/*.txt");
    expect(results).not.toContain("node_modules/x.txt");
  });
});

describe("fnmatch / compileSearchPattern", () => {
  test("fnmatch basics", () => {
    expect(fnmatch("d.py", "*.py")).toBe(true);
    expect(fnmatch("d.py", "*.txt")).toBe(false);
    expect(fnmatch("ab", "a?")).toBe(true);
    expect(fnmatch("a1", "a[0-9]")).toBe(true);
    expect(fnmatch("aX", "a[!0-9]")).toBe(true);
  });

  test("pipe splits literal alternatives only when non-regex", () => {
    const literal = compileSearchPattern("a.b|c", false, true);
    expect(literal.test("a.b")).toBe(true);
    expect(literal.test("c")).toBe(true);
    expect(literal.test("axb")).toBe(false);
    const regex = compileSearchPattern("a.b", true, true);
    expect(regex.test("axb")).toBe(true);
  });
});

describe("grep_search limits and binary skipping", () => {
  test("max_results caps matches and marks truncation", async () => {
    const text = await grepSearchTool({ pattern: "foo", max_results: 2 }, ctx);
    expect(text).toContain("[truncated=true]");
    expect(text).toContain("a.txt:2:> foo bar");
    expect(await grepSearchTool({ pattern: "foo", max_results: 0 }, ctx)).toBe(
      "Error: `max_results` must be an integer between 1 and 200.",
    );
    expect(
      await grepSearchTool({ pattern: "foo", max_results: 201 }, ctx),
    ).toBe("Error: `max_results` must be an integer between 1 and 200.");
  });

  test("unknown parameters are rejected", async () => {
    expect(await grepSearchTool({ pattern: "foo", bogus: 1 }, ctx)).toContain(
      'unknown parameter "bogus" for grep_search',
    );
    expect(await globSearchTool({ pattern: "*.txt", bogus: 1 }, ctx)).toContain(
      'unknown parameter "bogus" for glob_search',
    );
  });

  test("binary files are skipped and counted", async () => {
    writeFileSync(
      join(dir, "binreal"),
      Buffer.from([0x66, 0x6f, 0x6f, 0x00, 0x62, 0x61, 0x72, 0x0a]),
    );
    const text = await grepSearchTool({ pattern: "foo" }, ctx);
    expect(text).toContain("[skipped 1 binary file(s)]");
    expect(text).not.toContain("binreal");
    expect(text).not.toContain("\0");
  });
});
