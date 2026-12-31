import type { EmbeddingSettings, RerankerSettings } from "./memory-config.ts";

function record(v: unknown): Record<string, unknown> {
  if (typeof v !== "object" || !v || Array.isArray(v))
    throw Error("Malformed model response");
  return Object.fromEntries(Object.entries(v));
}
export function upstreamErrorDetail(text: string): string {
  let raw = text.trim();
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const err = parsed.error;
    const nested =
      typeof err === "object" && err !== null
        ? (err as Record<string, unknown>).message
        : undefined;
    const message =
      (typeof nested === "string" && nested) ||
      (typeof parsed.message === "string" && parsed.message) ||
      (typeof parsed.detail === "string" && parsed.detail) ||
      (typeof err === "string" && err) ||
      "";
    if (message) raw = message;
  } catch {
    // Plain-text error body; keep it as-is.
  }
  return raw.replace(/\s+/g, " ").slice(0, 240);
}
async function post(
  url: string,
  path: string,
  key: string,
  body: unknown,
  timeout: number,
  gemini = false,
) {
  const endpoint = new URL(url);
  if (
    !["http:", "https:"].includes(endpoint.protocol) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  )
    throw Error("Invalid memory endpoint");
  const base = endpoint.pathname.replace(/\/+$/, "");
  if (!base.endsWith(path)) endpoint.pathname = base + path;
  const res = await fetch(endpoint, {
    method: "POST",
    redirect: "error",
    headers: {
      "Content-Type": "application/json",
      ...(key
        ? gemini
          ? { "x-goog-api-key": key }
          : { Authorization: "Bearer " + key }
        : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(
      Math.max(1, Math.min(300000, Math.round(timeout * 1000))),
    ),
  });
  if (!res.ok) {
    const detail = upstreamErrorDetail(await res.text().catch(() => ""));
    throw Error(
      "Memory model HTTP " + res.status + (detail ? ": " + detail : ""),
    );
  }
  return record(await res.json());
}
export async function embed(
  cfg: EmbeddingSettings,
  texts: string[],
  verify = true,
) {
  const input = texts.map((t) => t.slice(0, cfg.maxInputLength));
  const model = cfg.modelName;
  const dimensions = cfg.useDimensions ? cfg.dimensions : undefined;
  let values: unknown;
  const call = (path: string, body: unknown) =>
    post(
      cfg.baseUrl,
      path,
      cfg.apiKey,
      body,
      cfg.timeoutSeconds,
      cfg.backend === "gemini",
    );
  switch (cfg.backend) {
    case "ollama":
      values = (await call("/api/embed", { model, input })).embeddings;
      break;
    case "gemini": {
      const name = "models/" + model.replace(/^models\//, "");
      const data = await call("/" + name + ":batchEmbedContents", {
        requests: input.map((text) => ({
          model: name,
          content: { parts: [{ text }] },
          outputDimensionality: dimensions,
        })),
      });
      if (Array.isArray(data.embeddings))
        values = data.embeddings.map((v) => record(v).values);
      break;
    }
    case "dashscope":
    case "dashscope_multimodal": {
      const multi = cfg.backend === "dashscope_multimodal";
      const response = await call(
        multi
          ? "/services/embeddings/multimodal-embedding/multimodal-embedding"
          : "/services/embeddings/text-embedding/text-embedding",
        {
          model,
          input: multi
            ? { contents: input.map((text) => ({ text })) }
            : { texts: input },
          parameters: { dimension: dimensions },
        },
      );
      const data = record(response.output).embeddings;
      if (Array.isArray(data)) values = data.map((v) => record(v).embedding);
      break;
    }
    case "openai": {
      const data = (await call("/embeddings", { model, input, dimensions }))
        .data;
      if (Array.isArray(data))
        values = data
          .map(record)
          .sort((a, b) => Number(a.index) - Number(b.index))
          .map((v) => v.embedding);
      break;
    }
    default:
      throw Error("Unknown embedding backend");
  }
  if (!Array.isArray(values) || values.length !== texts.length)
    throw Error("Unexpected embedding count");
  return values.map((v: unknown): number[] => {
    if (
      !Array.isArray(v) ||
      !v.length ||
      !v.every(Number.isFinite) ||
      (verify && v.length !== cfg.dimensions)
    )
      throw Error("Invalid embedding or dimension mismatch");
    return v;
  });
}
export async function rerank(
  cfg: RerankerSettings,
  query: string,
  documents: string[],
) {
  const { results } = await post(
    cfg.baseUrl,
    "/rerank",
    cfg.apiKey,
    { model: cfg.modelName, query, documents, top_n: documents.length },
    cfg.timeoutSeconds,
  );
  if (!Array.isArray(results) || !results.length)
    throw Error("Invalid reranking response");
  return results
    .map((v) => {
      const { index, relevance_score: score } = record(v);
      if (
        typeof index !== "number" ||
        !Number.isInteger(index) ||
        index < 0 ||
        index >= documents.length ||
        typeof score !== "number" ||
        !Number.isFinite(score)
      )
        throw Error("Invalid reranking result");
      return { index, score };
    })
    .sort((a, b) => b.score - a.score);
}
