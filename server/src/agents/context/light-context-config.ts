// Light-context configuration resolution mirroring
// config/config.py LightContextConfig defaults and
// runtime/builder.py _build_context_config mapping to AgentScope
// ContextConfig. Invalid values fall back to defaults field by
// field; the reserve-ratio clamp warning matches Python.
export interface ContextCompactSettings {
  enabled: boolean;
  triggerRatio: number;
  reserveRatio: number;
}

export interface ToolResultPruningSettings {
  enabled: boolean;
  recentN: number;
  oldMaxBytes: number;
  recentMaxBytes: number;
  exemptFileExtensions: string[];
  exemptToolNames: string[];
  toolResultsCache: string;
  offloadRetentionDays: number;
}

export interface DecisionCompactSettings {
  enabled: boolean;
  dropThreshold: number;
  preserveRecentMessages: number;
  previewChars: number;
  totalTimeoutSeconds: number;
  maxStateTokens: number;
  maxRequestTokens: number;
  evidenceChars: number;
  maxConcurrency: number;
}

export interface ScrollContextSettings {
  dbFilename: string;
  summaryTimeoutSeconds: number;
  historyRetentionDays: number;
  allowUnsandboxed: boolean;
  offloadDialog: boolean;
}

export interface LightContextSettings {
  strategy: string;
  dialogPath: string;
  scrollConfig: ScrollContextSettings;
  tokenCountEstimateDivisor: number;
  compact: ContextCompactSettings;
  pruning: ToolResultPruningSettings;
  decisionCompactEnabled: boolean;
  decisionCompact: DecisionCompactSettings;
  visualCompactEnabled: boolean;
  visualCompactEffort: string;
}

export interface ResolvedContextConfig {
  triggerRatio: number;
  reserveRatio: number;
  toolResultLimit: number;
  maxImageNum: number;
}

export const NON_BINDING_LIMIT = 2 ** 63 - 1;
const AGENTSCOPE_DEFAULT_TOOL_RESULT_LIMIT = 50000;

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : {};
}

function boolField(rec: JsonRecord, key: string, fallback: boolean): boolean {
  return typeof rec[key] === "boolean" ? (rec[key] as boolean) : fallback;
}

function numberField(
  rec: JsonRecord,
  key: string,
  fallback: number,
  range: { min?: number; max?: number; exclusiveMin?: boolean },
): number {
  const value = rec[key];
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  if (range.min !== undefined) {
    if (range.exclusiveMin ? value <= range.min : value < range.min)
      return fallback;
  }
  if (range.max !== undefined && value > range.max) return fallback;
  return value;
}

function stringList(
  rec: JsonRecord,
  key: string,
  fallback: string[],
): string[] {
  const value = rec[key];
  if (!Array.isArray(value)) return fallback;
  return value.filter((v): v is string => typeof v === "string");
}

export function resolveLightContextConfig(
  profile: JsonRecord,
): LightContextSettings {
  const running = asRecord(profile["running"]);
  const lcc = asRecord(running["light_context_config"]);
  const ccc = asRecord(lcc["context_compact_config"]);
  const trc = asRecord(lcc["tool_result_pruning_config"]);
  const dccc = asRecord(lcc["decision_compact_config"]);
  const vcc = asRecord(lcc["visual_compact_config"]);
  const scc = asRecord(lcc["scroll_config"]);
  const dbFilenameRaw =
    typeof scc["db_filename"] === "string" && scc["db_filename"].trim()
      ? (scc["db_filename"] as string).trim().replace(/\\/g, "/")
      : "history.db";
  const dbFilenameParts = dbFilenameRaw.split("/");
  const dbFilename =
    dbFilenameParts[dbFilenameParts.length - 1] &&
    dbFilenameParts[dbFilenameParts.length - 1] !== ".."
      ? dbFilenameRaw
      : "history.db";
  const strategy =
    lcc["strategy"] === "native" || lcc["strategy"] === "scroll"
      ? (lcc["strategy"] as string)
      : "scroll";
  return {
    strategy,
    tokenCountEstimateDivisor: numberField(
      lcc,
      "token_count_estimate_divisor",
      4,
      { min: 2, max: 5 },
    ),
    compact: {
      enabled: boolField(ccc, "enabled", true),
      triggerRatio: numberField(ccc, "compact_threshold_ratio", 0.8, {
        min: 0.1,
        max: 0.9,
      }),
      reserveRatio: numberField(ccc, "reserve_threshold_ratio", 0.1, {
        min: 0,
        max: 0.3,
        exclusiveMin: true,
      }),
    },
    pruning: {
      enabled: boolField(trc, "enabled", true),
      recentN: Math.trunc(
        numberField(trc, "pruning_recent_n", 2, { min: 1, max: 10 }),
      ),
      oldMaxBytes: Math.trunc(
        numberField(trc, "pruning_old_msg_max_bytes", 3000, { min: 100 }),
      ),
      recentMaxBytes: Math.trunc(
        numberField(trc, "pruning_recent_msg_max_bytes", 50000, {
          min: 1000,
        }),
      ),
      exemptFileExtensions: stringList(trc, "exempt_file_extensions", [
        ".md",
      ]).map((e) => e.toLowerCase()),
      exemptToolNames: stringList(trc, "exempt_tool_names", [
        "chat_with_agent",
      ]).map((e) => e.toLowerCase()),
      offloadRetentionDays: Math.trunc(
        numberField(trc, "offload_retention_days", 30, { min: 1, max: 365 }),
      ),
      toolResultsCache:
        typeof trc["tool_results_cache"] === "string" &&
        trc["tool_results_cache"]
          ? (trc["tool_results_cache"] as string)
          : "tool_results",
    },
    dialogPath:
      typeof lcc["dialog_path"] === "string" && lcc["dialog_path"]
        ? (lcc["dialog_path"] as string)
        : "dialog",
    decisionCompactEnabled: boolField(dccc, "enabled", false),
    decisionCompact: {
      enabled: boolField(dccc, "enabled", false),
      dropThreshold: numberField(dccc, "drop_threshold", 0.1, {
        min: 0,
        max: 1,
      }),
      preserveRecentMessages: Math.trunc(
        numberField(dccc, "preserve_recent_messages", 6, { min: 0 }),
      ),
      previewChars: Math.trunc(
        numberField(dccc, "preview_chars", 300, { min: 0 }),
      ),
      totalTimeoutSeconds: numberField(dccc, "total_timeout_seconds", 30, {
        min: 0,
        max: 300,
        exclusiveMin: true,
      }),
      maxStateTokens: Math.trunc(
        numberField(dccc, "max_state_tokens", 25000, {
          min: 0,
          exclusiveMin: true,
        }),
      ),
      maxRequestTokens: Math.trunc(
        numberField(dccc, "max_request_tokens", 30000, {
          min: 0,
          exclusiveMin: true,
        }),
      ),
      evidenceChars: Math.trunc(
        numberField(dccc, "evidence_chars", 2000, {
          min: 0,
          exclusiveMin: true,
        }),
      ),
      maxConcurrency: Math.trunc(
        numberField(dccc, "max_concurrency", 4, { min: 1, max: 32 }),
      ),
    },
    visualCompactEnabled: boolField(vcc, "enabled", false),
    visualCompactEffort:
      typeof vcc["effort"] === "string" && vcc["effort"]
        ? (vcc["effort"] as string)
        : "low",
    scrollConfig: {
      dbFilename,
      summaryTimeoutSeconds: numberField(scc, "summary_timeout_seconds", 300, {
        min: 0,
        exclusiveMin: true,
      }),
      historyRetentionDays: Math.trunc(
        numberField(scc, "history_retention_days", 30, { min: 0 }),
      ),
      allowUnsandboxed: boolField(scc, "allow_unsandboxed", false),
      offloadDialog: boolField(scc, "offload_dialog", false),
    },
  };
}

export function resolveContextConfig(
  settings: LightContextSettings,
): ResolvedContextConfig {
  try {
    const triggerRatio = settings.compact.triggerRatio;
    let reserveRatio = Math.min(
      settings.compact.reserveRatio,
      triggerRatio - 0.000001,
    );
    if (reserveRatio !== settings.compact.reserveRatio) {
      console.warn(
        `Context reserve ratio ${settings.compact.reserveRatio} must be smaller than trigger ratio ${triggerRatio}; using ${reserveRatio}.`,
      );
      reserveRatio = Math.min(reserveRatio, settings.compact.reserveRatio);
    }
    return {
      triggerRatio,
      reserveRatio,
      toolResultLimit: settings.pruning.enabled
        ? NON_BINDING_LIMIT
        : AGENTSCOPE_DEFAULT_TOOL_RESULT_LIMIT,
      maxImageNum: NON_BINDING_LIMIT,
    };
  } catch {
    return {
      triggerRatio: 0.8,
      reserveRatio: 0.1,
      toolResultLimit: AGENTSCOPE_DEFAULT_TOOL_RESULT_LIMIT,
      maxImageNum: NON_BINDING_LIMIT,
    };
  }
}

export function lightContextConfigForUi(running: unknown): JsonRecord {
  const profile = { running: asRecord(running) };
  const raw = asRecord(asRecord(profile.running).light_context_config);
  const resolved = resolveLightContextConfig(profile);
  return {
    ...raw,
    strategy: resolved.strategy,
    dialog_path: resolved.dialogPath,
    token_count_estimate_divisor: resolved.tokenCountEstimateDivisor,
    context_compact_config: {
      ...asRecord(raw.context_compact_config),
      enabled: resolved.compact.enabled,
      compact_threshold_ratio: resolved.compact.triggerRatio,
      reserve_threshold_ratio: resolved.compact.reserveRatio,
    },
    scroll_config: {
      ...asRecord(raw.scroll_config),
      db_filename: resolved.scrollConfig.dbFilename,
      summary_timeout_seconds: resolved.scrollConfig.summaryTimeoutSeconds,
      history_retention_days: resolved.scrollConfig.historyRetentionDays,
      allow_unsandboxed: resolved.scrollConfig.allowUnsandboxed,
      offload_dialog: resolved.scrollConfig.offloadDialog,
    },
    tool_result_pruning_config: {
      ...asRecord(raw.tool_result_pruning_config),
      enabled: resolved.pruning.enabled,
      pruning_recent_n: resolved.pruning.recentN,
      pruning_old_msg_max_bytes: resolved.pruning.oldMaxBytes,
      pruning_recent_msg_max_bytes: resolved.pruning.recentMaxBytes,
      exempt_file_extensions: resolved.pruning.exemptFileExtensions,
      exempt_tool_names: resolved.pruning.exemptToolNames,
      offload_retention_days: resolved.pruning.offloadRetentionDays,
      tool_results_cache: resolved.pruning.toolResultsCache,
    },
    decision_compact_config: {
      ...asRecord(raw.decision_compact_config),
      enabled: resolved.decisionCompactEnabled,
      drop_threshold: resolved.decisionCompact.dropThreshold,
      preserve_recent_messages: resolved.decisionCompact.preserveRecentMessages,
      preview_chars: resolved.decisionCompact.previewChars,
      total_timeout_seconds: resolved.decisionCompact.totalTimeoutSeconds,
      max_state_tokens: resolved.decisionCompact.maxStateTokens,
      max_request_tokens: resolved.decisionCompact.maxRequestTokens,
      evidence_chars: resolved.decisionCompact.evidenceChars,
      max_concurrency: resolved.decisionCompact.maxConcurrency,
    },
    visual_compact_config: {
      ...asRecord(raw.visual_compact_config),
      enabled: resolved.visualCompactEnabled,
      effort: resolved.visualCompactEffort,
    },
  };
}
