export interface MemoryModelSlot {
  provider_id: string;
  model: string;
}

export interface EmbeddingSettings {
  backend: string;
  apiKey: string;
  baseUrl: string;
  modelName: string;
  dimensions: number;
  useDimensions: boolean;
  cacheSize: number;
  maxInputLength: number;
  maxBatchSize: number;
  timeoutSeconds: number;
}

export interface RerankerSettings {
  enabled: boolean;
  apiKey: string;
  baseUrl: string;
  modelName: string;
  candidateMultiplier: number;
  timeoutSeconds: number;
}

export interface ReMeLightSettings {
  metadataDir: string;
  dailyDir: string;
  digestDir: string;
  autoMemoryInterval: number | null;
  autoMemoryIncludeImages: boolean;
  autoMemoryGenerateTags: boolean;
  dreamCronEnabled: boolean;
  dreamCron: string;
  dailyPaperCronEnabled: boolean;
  dailyPaperCron: string;
  dailyPaperUseHfMirror: boolean;
  dailyPaperTopics: string;
  autoFinCronEnabled: boolean;
  autoFinCron: string;
  autoFinTopics: string;
  autoFinWindowHours: number;
  autoMemorySearchEnabled: boolean;
  autoMemorySearchMaxResults: number;
  memorySearchEnabled: boolean;
  memoryModel: MemoryModelSlot | null;
  needsReindex: boolean;
  pendingReindexEmbeddingConfig: EmbeddingSettings | null;
  embedding: EmbeddingSettings;
  reranker: RerankerSettings;
}

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : {};
}

function strField(rec: JsonRecord, key: string, fallback: string): string {
  return typeof rec[key] === "string" ? (rec[key] as string) : fallback;
}

function boolField(rec: JsonRecord, key: string, fallback: boolean): boolean {
  return typeof rec[key] === "boolean" ? (rec[key] as boolean) : fallback;
}

function intField(rec: JsonRecord, key: string, fallback: number): number {
  const v = rec[key];
  return typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : fallback;
}

function floatField(rec: JsonRecord, key: string, fallback: number): number {
  const v = rec[key];
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

export function resolveMemoryBackend(profile: JsonRecord): string {
  const running = asRecord(profile["running"]);
  const backend = running["memory_manager_backend"];
  if (typeof backend !== "string") return "remelight";
  const normalized = backend.trim().toLowerCase();
  return normalized !== "" ? normalized : "remelight";
}

const defaults: Record<string, string> = {
  gemini: "https://generativelanguage.googleapis.com/v1beta",
  ollama: "http://127.0.0.1:11434",
  dashscope: "https://dashscope.aliyuncs.com/api/v1",
  dashscope_multimodal: "https://dashscope.aliyuncs.com/api/v1",
  openai: "https://api.openai.com/v1",
};
export function resolveEmbedding(raw: unknown): EmbeddingSettings {
  const rec = asRecord(raw);
  return {
    backend: strField(rec, "backend", "openai"),
    cacheSize: boolField(rec, "enable_cache", true)
      ? Math.max(0, Math.min(10000, intField(rec, "max_cache_size", 10000)))
      : 0,
    apiKey: strField(rec, "api_key", ""),
    baseUrl:
      strField(rec, "base_url", "").trim() ||
      defaults[strField(rec, "backend", "openai")] ||
      "",
    modelName: strField(rec, "model_name", ""),
    useDimensions:
      strField(rec, "backend", "openai") === "openai" &&
      boolField(rec, "use_dimensions", false),
    maxInputLength: Math.max(1, intField(rec, "max_input_length", 8192)),
    maxBatchSize: Math.max(
      1,
      Math.min(64, intField(rec, "max_batch_size", 10)),
    ),
    timeoutSeconds: floatField(rec, "health_check_timeout", 15),
    dimensions: intField(rec, "dimensions", 1024),
  };
}

export function resolveReranker(raw: unknown): RerankerSettings {
  const rec = asRecord(raw);
  return {
    enabled: boolField(rec, "enabled", false),
    apiKey: strField(rec, "api_key", ""),
    baseUrl: strField(rec, "base_url", ""),
    modelName: strField(rec, "model_name", ""),
    candidateMultiplier: intField(rec, "candidate_multiplier", 3),
    timeoutSeconds: floatField(rec, "timeout", 10),
  };
}

export function resolveReMeLightSettings(
  profile: JsonRecord,
): ReMeLightSettings {
  const running = asRecord(profile["running"]);
  const cfg = asRecord(running["reme_light_memory_config"]);
  const searchCfg = asRecord(cfg["auto_memory_search_config"]);
  const rerankerCfg = asRecord(cfg["reranker_config"]);
  const intervalRaw = cfg["auto_memory_interval"];
  const memoryModelRaw = cfg["memory_model"];
  let memoryModel: MemoryModelSlot | null = null;
  if (typeof memoryModelRaw === "string" && memoryModelRaw.trim() !== "") {
    memoryModel = { provider_id: "", model: memoryModelRaw.trim() };
  } else if (typeof memoryModelRaw === "object" && memoryModelRaw !== null) {
    const rec = memoryModelRaw as JsonRecord;
    memoryModel = {
      provider_id: strField(rec, "provider_id", ""),
      model: strField(rec, "model", ""),
    };
  }
  return {
    metadataDir: strField(cfg, "metadata_dir", "mem_metadata"),
    dailyDir: strField(cfg, "daily_dir", "memory"),
    digestDir: strField(cfg, "digest_dir", "digest"),
    autoMemoryInterval:
      typeof intervalRaw === "number" && Number.isFinite(intervalRaw)
        ? Math.trunc(intervalRaw)
        : intervalRaw === null
          ? null
          : 5,
    autoMemoryIncludeImages: boolField(
      cfg,
      "auto_memory_include_images",
      false,
    ),
    autoMemoryGenerateTags: boolField(cfg, "auto_memory_generate_tags", false),
    dreamCronEnabled: boolField(cfg, "dream_cron_enabled", true),
    dreamCron: strField(cfg, "dream_cron", "0 23 * * *"),
    dailyPaperCronEnabled: boolField(cfg, "daily_paper_cron_enabled", false),
    dailyPaperCron: strField(cfg, "daily_paper_cron", "0 9 * * *"),
    dailyPaperUseHfMirror: boolField(cfg, "daily_paper_use_hf_mirror", false),
    dailyPaperTopics: strField(cfg, "daily_paper_topics", ""),
    autoFinCronEnabled: boolField(cfg, "auto_fin_cron_enabled", false),
    autoFinCron: strField(cfg, "auto_fin_cron", "0 18 * * *"),
    autoFinTopics: strField(
      cfg,
      "auto_fin_topics",
      "gold,robotics,semiconductors",
    ),
    autoFinWindowHours: floatField(cfg, "auto_fin_window_hours", 24),
    autoMemorySearchEnabled: boolField(searchCfg, "enabled", false),
    autoMemorySearchMaxResults: intField(searchCfg, "max_results", 2),
    memorySearchEnabled: boolField(cfg, "memory_search_enabled", true),
    memoryModel,
    needsReindex: boolField(cfg, "needs_reindex", false),
    pendingReindexEmbeddingConfig:
      cfg["pending_reindex_embedding_config"] !== undefined &&
      cfg["pending_reindex_embedding_config"] !== null
        ? resolveEmbedding(cfg["pending_reindex_embedding_config"])
        : null,
    embedding: resolveEmbedding(cfg["embedding_model_config"]),
    reranker: resolveReranker(rerankerCfg),
  };
}
