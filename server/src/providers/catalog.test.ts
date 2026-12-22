import { describe, expect, test } from "bun:test";

import { BUILTIN_CATALOG_KEYS, modelsForCatalogKey } from "./catalog.ts";
import { BUILTIN_PROVIDERS } from "./provider-catalog.ts";

describe("provider catalog", () => {
  test("builtin provider ids match the Python catalog", () => {
    expect(BUILTIN_PROVIDERS.map((p) => p.id)).toEqual([
      "openai",
      "openai-response",
      "deepseek",
      "minimax-cn",
      "minimax",
      "siliconflow-cn",
      "siliconflow-intl",
    ]);
  });

  test("every builtin provider has models and a base url", () => {
    for (const p of BUILTIN_PROVIDERS) {
      expect(p.baseUrl).toStartWith("https://");
      // SiliconFlow presets start empty (discovery fills them), as in Python.
      if (p.id.startsWith("siliconflow")) {
        expect(p.models.length).toBe(0);
      } else {
        expect(p.models.length).toBeGreaterThan(0);
      }
    }
  });

  test("defaults-only filtering follows default_model_ids order", () => {
    const models = modelsForCatalogKey("deepseek");
    expect(models.map((m) => m.id)).toEqual([
      "deepseek-flash",
      "deepseek-v4-pro",
    ]);
  });

  test("openai defaults are the curated 15, in order", () => {
    const models = modelsForCatalogKey("openai");
    expect(models.length).toBe(15);
    expect(models[0]?.id).toBe("gpt-6.1-sol");
  });

  test("siliconflow without defaults returns the full catalog list", () => {
    const models = modelsForCatalogKey("siliconflow-cn");
    expect(models.length).toBeGreaterThan(40);
  });

  test("returned models are independent copies", () => {
    const first = modelsForCatalogKey("deepseek");
    first[0]!.name = "mutated";
    const second = modelsForCatalogKey("deepseek");
    expect(second[0]?.name).not.toBe("mutated");
  });

  test("catalog keys cover all builtin providers", () => {
    for (const p of BUILTIN_PROVIDERS) {
      expect(BUILTIN_CATALOG_KEYS).toContain(p.id);
    }
  });
});
