import { describe, expect, test } from "bun:test";
import { browserCell, codingCell, isExpressionCell } from "./cell-compile.ts";

describe("cell-compile", () => {
  test("expression cells return their value in both workers", async () => {
    const scope = { x: 21 };
    expect(await browserCell("x * 2")(scope)).toBe(42);
    expect(await codingCell("x * 2", ["x"])(21)).toBe(42);
    expect(isExpressionCell("x * 2")).toBe(true);
    expect(isExpressionCell("const y = 1; y")).toBe(false);
    expect(isExpressionCell("   ")).toBe(false);
  });

  test("statement cells run and return undefined", async () => {
    const scope: Record<string, unknown> = { count: 0 };
    expect(
      await browserCell("scope.count = 5; scope.count + 1")(scope),
    ).toBeUndefined();
    expect(scope.count).toBe(5);
    const fn = codingCell("globalThis.__cellProbe = 7", []);
    await fn();
    expect(
      (globalThis as Record<string, unknown>)["__cellProbe"],
    ).toBe(7);
    delete (globalThis as Record<string, unknown>)["__cellProbe"];
  });

  test("syntax errors surface from the statement compile", () => {
    expect(() => browserCell("const = ;")).toThrow();
    expect(() => codingCell("const = ;", [])).toThrow();
  });
});
