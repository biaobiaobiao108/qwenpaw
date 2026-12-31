import { describe, expect, test } from "bun:test";
import { embed, rerank, upstreamErrorDetail } from "./model-search.ts";
import type { EmbeddingSettings, RerankerSettings } from "./memory-config.ts";

describe("upstreamErrorDetail", () => {
  test("extracts nested error.message and truncates long bodies", () => {
    expect(
      upstreamErrorDetail(
        JSON.stringify({ error: { message: "model not found" } }),
      ),
    ).toBe("model not found");
    expect(upstreamErrorDetail("  plain   text\nbody ")).toBe(
      "plain text body",
    );
    expect(upstreamErrorDetail("x".repeat(500)).length).toBe(240);
  });
});

const embeddingCfg: EmbeddingSettings = {
  backend: "openai",
  apiKey: "k",
  baseUrl: "",
  modelName: "m",
  dimensions: 2,
  useDimensions: false,
  cacheSize: 0,
  maxInputLength: 100,
  maxBatchSize: 10,
  timeoutSeconds: 5,
};

describe("model http errors", () => {
  test("embed and rerank surface status and upstream detail", async () => {
    const service = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        return Response.json(
          { error: { message: "magpie knows no such model" } },
          { status: 404 },
        );
      },
    });
    try {
      const cfg = { ...embeddingCfg, baseUrl: service.url.origin + "/v1" };
      await expect(embed(cfg, ["hi"], false)).rejects.toThrow(
        "Memory model HTTP 404: magpie knows no such model",
      );
      const rerankCfg: RerankerSettings = {
        enabled: true,
        apiKey: "k",
        baseUrl: service.url.origin + "/v1/rerank",
        modelName: "m",
        candidateMultiplier: 3,
        timeoutSeconds: 5,
      };
      await expect(rerank(rerankCfg, "q", ["a"])).rejects.toThrow(
        "Memory model HTTP 404: magpie knows no such model",
      );
    } finally {
      await service.stop(true);
    }
  });
});
