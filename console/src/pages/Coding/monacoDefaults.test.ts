import { describe, expect, it, vi } from "vitest";
import {
  configureMonacoTypescript,
  type MonacoTypescriptNamespace,
} from "./monacoDefaults";

function namespace(): MonacoTypescriptNamespace & {
  typescriptDefaults: {
    setCompilerOptions: ReturnType<typeof vi.fn>;
    setDiagnosticsOptions: ReturnType<typeof vi.fn>;
  };
} {
  return {
    typescriptDefaults: {
      setCompilerOptions: vi.fn(),
      setDiagnosticsOptions: vi.fn(),
    },
    ScriptTarget: { ESNext: 99 },
    ModuleResolutionKind: { NodeJs: 2 },
    JsxEmit: { ReactJSX: 4 },
  };
}

describe("configureMonacoTypescript", () => {
  it("uses the top-level typescript namespace (monaco 0.58 ESM)", () => {
    const ns = namespace();
    expect(configureMonacoTypescript({ typescript: ns })).toBe(true);
    expect(ns.typescriptDefaults.setCompilerOptions).toHaveBeenCalledWith({
      target: 99,
      moduleResolution: 2,
      allowSyntheticDefaultImports: true,
      jsx: 4,
    });
    expect(ns.typescriptDefaults.setDiagnosticsOptions).toHaveBeenCalledWith({
      noSemanticValidation: false,
      noSyntaxValidation: false,
    });
  });

  it("falls back to languages.typescript when it carries defaults", () => {
    const ns = namespace();
    expect(configureMonacoTypescript({ languages: { typescript: ns } })).toBe(
      true,
    );
    expect(ns.typescriptDefaults.setCompilerOptions).toHaveBeenCalledTimes(1);
  });

  it("does not throw when typescriptDefaults is absent everywhere", () => {
    expect(configureMonacoTypescript({})).toBe(false);
    expect(
      configureMonacoTypescript({
        typescript: {},
        languages: { typescript: { deprecated: true } as never },
      }),
    ).toBe(false);
  });
});
