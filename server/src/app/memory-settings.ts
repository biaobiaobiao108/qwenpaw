import { dirname, join } from "node:path";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolveSecretDir } from "../envs/store.ts";
import { SecretStore } from "../security/secret-store.ts";
import { asRecord } from "../runtime/model-selection.ts";
import {
  resolveEmbedding,
  resolveReMeLightSettings,
  resolveReranker,
} from "../agents/memory/memory-config.ts";
import { parseCronExpression } from "../crons/schedule.ts";
import { memoryPath } from "../agents/memory/memory-index.ts";
type Data = Record<string, unknown>;
const fields = [
  "embedding_model_config",
  "reranker_config",
  "pending_reindex_embedding_config",
];
const prefix = "memory-secret:";
function stripExternalKnowledgeSettings(config: Data) {
  for (const key of Object.keys(config)) {
    if (key.startsWith("daily_paper_") || key.startsWith("auto_fin_"))
      delete config[key];
  }
}
function pathFor(working: string, agent: string, id: string) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw Error("Invalid memory credential");
  const dir = join(
    resolveSecretDir(working),
    "memory",
    encodeURIComponent(agent).replaceAll(".", "%2E"),
  );
  return join(dir, id);
}
function endpoint(config: Data, includeBackend = true) {
  const baseUrl = resolveEmbedding(config).baseUrl;
  return JSON.stringify(
    includeBackend ? [config.backend ?? "openai", baseUrl] : baseUrl,
  );
}
function readKey(working: string, agent: string, config: Data) {
  const ref = config.api_key;
  if (typeof ref !== "string" || !ref.startsWith(prefix)) return ref;
  const path = pathFor(working, agent, ref.slice(prefix.length));
  const value = JSON.parse(
    new SecretStore(resolveSecretDir(working)).decrypt(
      readFileSync(path, "utf8"),
    ),
  );
  if (value.endpoint !== endpoint(config))
    throw Error("Re-enter key for changed memory endpoint");
  return value.key;
}
function storeKey(working: string, agent: string, config: Data) {
  const key = config.api_key;
  if (!key || typeof key !== "string" || key.startsWith(prefix)) return;
  const id = crypto.randomUUID();
  const path = pathFor(working, agent, id);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(
    path,
    new SecretStore(resolveSecretDir(working)).encrypt(
      JSON.stringify({ key, endpoint: endpoint(config) }),
    ),
    { mode: 0o600, flag: "wx" },
  );
  config.api_key = prefix + id;
}
export function copyMemoryCredentials(
  working: string,
  source: string,
  target: string,
  profile: Data,
) {
  const cfg = asRecord(asRecord(profile.running).reme_light_memory_config);
  const copies = fields.map((field) => {
    const config = asRecord(cfg[field]);
    return {
      field,
      config: { ...config, api_key: readKey(working, source, config) },
    };
  });
  for (const { field, config } of copies) {
    if (!config.api_key) continue;
    storeKey(working, target, config);
    cfg[field] = config;
  }
}

export function memoryProfile(working: string, agent: string, profile: Data) {
  const running = asRecord(profile.running);
  const cfg = structuredClone(asRecord(running.reme_light_memory_config));
  for (const field of fields.slice(0, 2)) {
    const config = asRecord(cfg[field]);
    config.api_key = readKey(working, agent, config);
  }
  return { ...profile, running: { ...running, reme_light_memory_config: cfg } };
}
export function testSettings(
  working: string,
  agent: string,
  body: Data,
  running: Data,
) {
  const cfg = asRecord(running.reme_light_memory_config);
  return resolveEmbedding(
    resolveTestKey(
      working,
      agent,
      body,
      asRecord(cfg.embedding_model_config),
      true,
    ),
  );
}
export function testRerankSettings(
  working: string,
  agent: string,
  body: Data,
  running: Data,
) {
  const cfg = asRecord(running.reme_light_memory_config);
  return resolveReranker(
    resolveTestKey(working, agent, body, asRecord(cfg.reranker_config), false),
  );
}
function resolveTestKey(
  working: string,
  agent: string,
  body: Data,
  old: Data,
  includeBackend: boolean,
) {
  if (body.api_key === "***") {
    if (endpoint(body, includeBackend) !== endpoint(old, includeBackend))
      throw Error("Re-enter key for changed endpoint");
    body.api_key = readKey(working, agent, old);
  }
  return body;
}
export function displaySettings(running: Data) {
  const cfg = asRecord(running.reme_light_memory_config);
  const s = resolveReMeLightSettings({ running });
  const e = s.embedding;
  const r = s.reranker;
  const result: Data = {
    needs_reindex: false,
    auto_memory_interval: s.autoMemoryInterval,
    auto_memory_generate_tags: s.autoMemoryGenerateTags,
    auto_memory_include_images: s.autoMemoryIncludeImages,
    auto_memory_search_config: {
      enabled: s.autoMemorySearchEnabled,
      max_results: s.autoMemorySearchMaxResults,
    },
    memory_search_enabled: s.memorySearchEnabled,
    dream_cron_enabled: s.dreamCronEnabled,
    dream_cron: s.dreamCron,
    ...cfg,
    embedding_model_config: {
      backend: e.backend,
      base_url: "",
      enable_cache: e.cacheSize > 0,
      max_cache_size: e.cacheSize || 10000,
      model_name: e.modelName,
      dimensions: e.dimensions,
      use_dimensions: e.useDimensions,
      max_input_length: e.maxInputLength,
      max_batch_size: e.maxBatchSize,
      health_check_timeout: e.timeoutSeconds,
      ...asRecord(cfg.embedding_model_config),
      api_key: e.apiKey ? "***" : "",
    },
    reranker_config: {
      enabled: r.enabled,
      model_name: r.modelName,
      base_url: r.baseUrl,
      candidate_multiplier: r.candidateMultiplier,
      timeout: r.timeoutSeconds,
      api_key: r.apiKey ? "***" : "",
    },
  };
  for (const action of ["auto_memory", "auto_dream"]) {
    const field = action + "_inbox_push_enabled";
    result[field] = cfg[field] ?? cfg.inbox_push_enabled ?? true;
  }
  stripExternalKnowledgeSettings(result);
  delete result.pending_reindex_embedding_config;
  return result;
}
export function stageSettings(
  working: string,
  agent: string,
  ws: string,
  submitted: Data,
  oldRunning: Data,
) {
  const old = asRecord(oldRunning.reme_light_memory_config);
  const cfg = structuredClone(
    asRecord(submitted.reme_light_memory_config ?? old),
  );
  stripExternalKnowledgeSettings(cfg);
  const s = resolveReMeLightSettings({
    running: { reme_light_memory_config: cfg },
  });
  for (const dir of [s.dailyDir, s.digestDir, s.metadataDir])
    memoryPath(ws, dir);
  if (s.dreamCronEnabled && s.dreamCron) parseCronExpression(s.dreamCron);
  for (const field of fields.slice(0, 2)) {
    const config = asRecord(cfg[field]);
    const prev = asRecord(old[field]);
    if (config.base_url) {
      const url = new URL(String(config.base_url));
      if (
        !["https:", "http:"].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      )
        throw Error("Invalid memory endpoint");
    }

    if (config.api_key === "***") {
      if (endpoint(config) !== endpoint(prev))
        throw Error("Re-enter key for changed endpoint");
      config.api_key = prev.api_key;
    } else if (
      typeof config.api_key === "string" &&
      config.api_key.startsWith(prefix) &&
      config.api_key !== prev.api_key
    )
      throw Error("Invalid credential reference");
    storeKey(working, agent, config);
  }
  const prior = asRecord(
    old.needs_reindex
      ? old.pending_reindex_embedding_config
      : old.embedding_model_config,
  );
  const before = resolveEmbedding(prior);
  const after = resolveEmbedding(cfg.embedding_model_config);
  const signature = (e: typeof before) =>
    [
      e.backend,
      e.baseUrl,
      e.modelName,
      e.dimensions,
      e.useDimensions,
      e.maxInputLength,
    ].join("\n");
  cfg.needs_reindex = Boolean(
    after.modelName && signature(before) !== signature(after),
  );
  if (cfg.needs_reindex) {
    const previous = structuredClone(prior);
    storeKey(working, agent, previous);
    cfg.pending_reindex_embedding_config = previous;
  } else delete cfg.pending_reindex_embedding_config;
  submitted.reme_light_memory_config = cfg;
}
