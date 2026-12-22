import { describe, expect, test } from "bun:test";
import { parseYaml } from "./yaml.ts";

describe("yaml subset parser (PyYAML-compatible shapes)", () => {
  test("nested maps, flow collections and typed scalars", () => {
    expect(
      parseYaml(
        'metadata:\n  qwenpaw:\n    emoji: "X"\n    requires: {}\nversion: "1.8"\ncount: 3\nratio: 1.5\n',
      ),
    ).toEqual({
      metadata: { qwenpaw: { emoji: "X", requires: {} } },
      version: "1.8",
      count: 3,
      ratio: 1.5,
    });
  });

  test("sequence of mappings with nested sequences", () => {
    expect(
      parseYaml(
        "- id: A\n  patterns:\n    - \"p1\"\n    - 'p2: still string'\n  file_types: [python, bash]\n",
      ),
    ).toEqual([
      {
        id: "A",
        patterns: ["p1", "p2: still string"],
        file_types: ["python", "bash"],
      },
    ]);
  });

  test("YAML 1.1 scalar resolution matches PyYAML", () => {
    expect(
      parseYaml(
        "a: yes\nb: Off\nc: n\nd: 017\ne: 0x1F\nf: 1.5e3\ng: 1.5e+3\nh: 1:30\n",
      ),
    ).toEqual({
      a: true,
      b: false,
      c: "n",
      d: 15,
      e: 31,
      f: "1.5e3",
      g: 1500,
      h: 90,
    });
  });

  test("comments, quoted escapes and block scalars", () => {
    expect(parseYaml('# top\na: value # trailing\nb: "has # hash"\n')).toEqual({
      a: "value",
      b: "has # hash",
    });
    expect(parseYaml('a: "tab\\there"\n')).toEqual({ a: "tab\there" });
    expect(parseYaml("lit: |\n  line1\n  line2\n")).toEqual({
      lit: "line1\nline2\n",
    });
  });

  test("empty and null documents", () => {
    expect(parseYaml("")).toBeNull();
    expect(parseYaml("a:\nb: ~\n")).toEqual({ a: null, b: null });
  });
});
