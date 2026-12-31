import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolResultError, type ToolContext } from "../../agentscope/toolkit.ts";
import {
  appendFileTool,
  editFileTool,
  readFileTool,
  resolveFilePath,
  writeFileTool,
} from "./file-io.ts";

let dir: string;
let ctx: ToolContext;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-fileio-"));
  ctx = { workspaceDir: dir };
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function expectToolError(
  promise: Promise<string>,
  message: string,
): Promise<void> {
  try {
    await promise;
    throw new Error("expected ToolResultError");
  } catch (err) {
    expect(err).toBeInstanceOf(ToolResultError);
    expect((err as Error).message).toBe(message);
  }
}

describe("read_file", () => {
  test("reads whole and ranged files, absolute and relative", async () => {
    writeFileSync(join(dir, "a.txt"), "l1\nl2\nl3\nl4\nl5");
    expect(await readFileTool({ file_path: "a.txt" }, ctx)).toBe(
      "l1\nl2\nl3\nl4\nl5",
    );
    const ranged = await readFileTool(
      { file_path: "a.txt", start_line: 2, end_line: 3 },
      ctx,
    );
    // e < total, so Python appends the continuation notice.
    expect(ranged.startsWith("l2\nl3")).toBe(true);
    expect(ranged).toContain("start_line=4 to read more");
    expect(
      await readFileTool(
        { file_path: join(dir, "a.txt"), start_line: "4" },
        ctx,
      ),
    ).toBe("l4\nl5");
  });

  test("partial read appends continuation notice", async () => {
    writeFileSync(join(dir, "a.txt"), "l1\nl2\nl3\nl4\nl5");
    const text = await readFileTool(
      { file_path: "a.txt", start_line: 1, end_line: 2 },
      ctx,
    );
    expect(text.startsWith("l1\nl2")).toBe(true);
    expect(text).not.toContain("<<<TRUNCATED>>>");
    expect(text).toContain("showing lines 1-2 of 5");
    expect(text).toContain("start_line=3 to read more");
  });

  test("exact error strings", async () => {
    writeFileSync(join(dir, "a.txt"), "l1\nl2\nl3");
    await expectToolError(
      readFileTool({ file_path: "missing.txt" }, ctx),
      `Error: The file ${join(dir, "missing.txt")} does not exist.`,
    );
    mkdirSync(join(dir, "sub"));
    await expectToolError(
      readFileTool({ file_path: "sub" }, ctx),
      `Error: The path ${join(dir, "sub")} is not a file.`,
    );
    await expectToolError(
      readFileTool({ file_path: "a.txt", start_line: "abc" }, ctx),
      "Error: start_line must be an integer, got 'abc'.",
    );
    await expectToolError(
      readFileTool({ file_path: "a.txt", end_line: [1] }, ctx),
      "Error: end_line must be an integer, got [1].",
    );
    await expectToolError(
      readFileTool({ file_path: "a.txt", start_line: 99 }, ctx),
      "Error: start_line 99 exceeds file length (3 lines).",
    );
    await expectToolError(
      readFileTool({ file_path: "a.txt", start_line: 3, end_line: 2 }, ctx),
      "Error: start_line (3) > end_line (2).",
    );
  });

  test("truncates large output with a resume notice", async () => {
    const lines = Array.from(
      { length: 2000 },
      (_, i) => `line-${i} ${"x".repeat(40)}`,
    );
    writeFileSync(join(dir, "big.txt"), lines.join("\n"));
    const text = await readFileTool({ file_path: "big.txt" }, ctx);
    expect(text).toContain("<<<TRUNCATED>>>");
    expect(text).toContain("to read more");
    expect(text.length).toBeLessThan(lines.join("\n").length);
  });
});

describe("write_file / append_file", () => {
  test("round-trip, code-point counts, parent creation", async () => {
    const content = "héllo😀";
    const result = await writeFileTool(
      { file_path: "nested/a.txt", content },
      ctx,
    );
    expect(result).toBe(`Wrote 6 bytes to ${join(dir, "nested", "a.txt")}.`);
    expect(await readFileTool({ file_path: "nested/a.txt" }, ctx)).toBe(
      content,
    );
  });

  test("empty path errors verbatim", async () => {
    await expectToolError(
      writeFileTool({ file_path: "", content: "x" }, ctx),
      "Error: No `file_path` provided.",
    );
    await expectToolError(
      appendFileTool({ file_path: "", content: "x" }, ctx),
      "Error: No `file_path` provided.",
    );
    await expectToolError(
      editFileTool({ file_path: "", old_text: "a", new_text: "b" }, ctx),
      "Error: No `file_path` provided.",
    );
  });

  test("new csv gets BOM, existing BOM retained, plain text has none", async () => {
    await writeFileTool({ file_path: "d.csv", content: "a,b" }, ctx);
    const csv = readFileSync(join(dir, "d.csv"));
    expect(Array.from(csv.subarray(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    await writeFileTool({ file_path: "d.csv", content: "x,y" }, ctx);
    const csv2 = readFileSync(join(dir, "d.csv"));
    expect(Array.from(csv2.subarray(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    await writeFileTool({ file_path: "p.txt", content: "hi" }, ctx);
    const plain = readFileSync(join(dir, "p.txt"));
    expect(Array.from(plain.subarray(0, 3))).not.toEqual([0xef, 0xbb, 0xbf]);
  });

  test("append creates files, honors BOM rules, counts code points", async () => {
    const result = await appendFileTool(
      { file_path: "n.txt", content: "ab" },
      ctx,
    );
    expect(result).toBe(`Appended 2 bytes to ${join(dir, "n.txt")}.`);
    await appendFileTool({ file_path: "n.txt", content: "cd" }, ctx);
    expect(readFileSync(join(dir, "n.txt"), "utf8")).toBe("abcd");

    writeFileSync(
      join(dir, "bom.txt"),
      Uint8Array.from([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("hi")]),
    );
    await appendFileTool({ file_path: "bom.txt", content: "!" }, ctx);
    expect(Array.from(readFileSync(join(dir, "bom.txt")))).toEqual([
      0xef, 0xbb, 0xbf, 0x68, 0x69, 0x21,
    ]);

    await appendFileTool({ file_path: "n.csv", content: "a" }, ctx);
    const csv = readFileSync(join(dir, "n.csv"));
    expect(Array.from(csv.subarray(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
  });
});

describe("edit_file", () => {
  test("replaces all occurrences, preserves CRLF, reports raw path", async () => {
    writeFileSync(join(dir, "c.txt"), "a\r\nb\r\nb\r\n");
    const result = await editFileTool(
      { file_path: "c.txt", old_text: "b", new_text: "c", replace_all: true },
      ctx,
    );
    expect(result).toBe("Successfully replaced text in c.txt.");
    expect(readFileSync(join(dir, "c.txt"), "utf8")).toBe("a\r\nc\r\nc\r\n");
  });

  test("exact errors for missing text and missing file", async () => {
    writeFileSync(join(dir, "c.txt"), "hello");
    await expectToolError(
      editFileTool({ file_path: "c.txt", old_text: "zzz", new_text: "q" }, ctx),
      "Error: The text to replace was not found in c.txt.",
    );
    await expectToolError(
      editFileTool(
        { file_path: "nope.txt", old_text: "a", new_text: "b" },
        ctx,
      ),
      `Error: The file ${join(dir, "nope.txt")} does not exist.`,
    );
    expect(readFileSync(join(dir, "c.txt"), "utf8")).toBe("hello");
    expect(existsSync(join(dir, "nope.txt"))).toBe(false);
  });
});

describe("resolveFilePath", () => {
  test("relative resolves against first project dir, absolute passes through", () => {
    expect(resolveFilePath("x/y.txt", { projectDirs: ["/p1", "/p2"] })).toBe(
      "/p1/x/y.txt",
    );
    expect(resolveFilePath("/abs/y.txt", ctx)).toBe("/abs/y.txt");
  });
});

describe("read_file line counting and bounds", () => {
  test("trailing newline does not invent a ghost line", async () => {
    writeFileSync(join(dir, "a.txt"), "a1\na2\na3\na4\na5\n");
    const ranged = await readFileTool(
      { file_path: "a.txt", start_line: 1, end_line: 2 },
      ctx,
    );
    expect(ranged).toContain("showing lines 1-2 of 5");
    expect(ranged).not.toContain("<<<TRUNCATED>>>");
    writeFileSync(join(dir, "one.txt"), "single\n");
    expect(await readFileTool({ file_path: "one.txt" }, ctx)).toBe("single");
    writeFileSync(join(dir, "empty.txt"), "");
    expect(await readFileTool({ file_path: "empty.txt" }, ctx)).toBe("");
  });

  test("start_line below 1 errors, end_line past EOF clamps", async () => {
    writeFileSync(join(dir, "a.txt"), "l1\nl2\nl3\n");
    await expectToolError(
      readFileTool({ file_path: "a.txt", start_line: 0 }, ctx),
      "Error: start_line must be at least 1, got 0.",
    );
    await expectToolError(
      readFileTool({ file_path: "a.txt", start_line: -5 }, ctx),
      "Error: start_line must be at least 1, got -5.",
    );
    expect(await readFileTool({ file_path: "a.txt", end_line: 99 }, ctx)).toBe(
      "l1\nl2\nl3",
    );
  });

  test("unknown parameters are rejected", async () => {
    writeFileSync(join(dir, "a.txt"), "x\n");
    await expectToolError(
      readFileTool({ file_path: "a.txt", bogus_key: 1 }, ctx),
      'Error: unknown parameter "bogus_key" for read_file. Allowed parameters: file_path, start_line, end_line.',
    );
  });
});

describe("edit_file guards", () => {
  test("empty old_text is rejected and the file is untouched", async () => {
    writeFileSync(join(dir, "one.txt"), "single\n");
    await expectToolError(
      editFileTool({ file_path: "one.txt", old_text: "", new_text: "X" }, ctx),
      "Error: `old_text` must not be empty.",
    );
    expect(readFileSync(join(dir, "one.txt"), "utf8")).toBe("single\n");
  });

  test("multiple matches require replace_all", async () => {
    writeFileSync(join(dir, "m.txt"), "same\nsame\nsame\n");
    await expectToolError(
      editFileTool(
        { file_path: "m.txt", old_text: "same", new_text: "X" },
        ctx,
      ),
      "Error: `old_text` matches 3 times in m.txt. Add more context to match exactly once, or pass replace_all=true.",
    );
    expect(readFileSync(join(dir, "m.txt"), "utf8")).toBe("same\nsame\nsame\n");
    await editFileTool(
      {
        file_path: "m.txt",
        old_text: "same",
        new_text: "X",
        replace_all: true,
      },
      ctx,
    );
    expect(readFileSync(join(dir, "m.txt"), "utf8")).toBe("X\nX\nX\n");
  });
});
