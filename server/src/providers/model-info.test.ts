import { describe, expect, test } from "bun:test";
import {
  effectiveModelContextWindow,
  resolveRecordModelInfo,
} from "./model-info.ts";

describe("effectiveModelContextWindow", () => {
  test("prefers an explicit user context window", () => {
    expect(
      effectiveModelContextWindow({
        id: "configured",
        name: "Configured",
        max_input_length: 300_000,
        max_input_length_configured: true,
        max_input_length_auto_detected: 400_000,
      }),
    ).toBe(300_000);
  });

  test("falls back to remote auto detection before the default", () => {
    expect(
      effectiveModelContextWindow({
        id: "detected",
        name: "Detected",
        max_input_length_auto_detected: 400_000,
      }),
    ).toBe(400_000);
  });

  test("uses catalog capacity and then the bounded default", () => {
    expect(
      effectiveModelContextWindow({
        id: "catalog",
        name: "Catalog",
        max_input_length: 200_000,
      }),
    ).toBe(200_000);
    expect(effectiveModelContextWindow(null)).toBe(131_072);
  });
});

describe("resolveRecordModelInfo", () => {
  test("prefers user models over remote and catalog entries", () => {
    const found = resolveRecordModelInfo(
      {
        extra_models: [{ id: "shared", max_input_length: 300_000 }],
        models: [{ id: "shared", max_input_length: 200_000 }],
        discovered_models: [{ id: "shared", max_input_length: 100_000 }],
      },
      "shared",
      [{ id: "shared", name: "Catalog", max_input_length: 128_000 }],
    );
    expect(found?.max_input_length).toBe(300_000);
  });

  test("falls back to catalog models and honors removed ids", () => {
    expect(
      resolveRecordModelInfo({}, "catalog", [
        { id: "catalog", name: "Catalog", max_input_length: 128_000 },
      ])?.max_input_length,
    ).toBe(128_000);
    expect(
      resolveRecordModelInfo({ removed_model_ids: ["catalog"] }, "catalog", [
        { id: "catalog", name: "Catalog" },
      ]),
    ).toBeNull();
  });
});
