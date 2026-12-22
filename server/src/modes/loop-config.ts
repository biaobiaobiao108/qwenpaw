// Port of the loop-related config models in config/config.py:
// GateInstanceConfig, CustomLoopModeConfig, LoopConfig defaults and
// normalize_custom_loop_mode_name. Validation raises Error with the
// same messages as the pydantic validators where Python defines
// custom texts.
import { getGateCatalog } from "../loop/catalog.ts";
import {
  DEFAULT_DOOM_LOOP_STAGES,
  type DoomLoopStageConfig,
} from "../loop/gates/doom-loop.ts";

type JsonRecord = Record<string, unknown>;

function isRecord(v: unknown): v is JsonRecord {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function normalizeCustomLoopModeName(name: string): string {
  // Python: name.strip().casefold(); casefold == lowercase for the
  // names validated here.
  return name.trim().toLowerCase();
}

export interface GateInstanceConfig {
  id: string;
  type: string;
  enabled: boolean;
  params: JsonRecord;
}

export interface CustomLoopModeConfig {
  id: string;
  name: string;
  description: string;
  slash_command: string;
  enabled: boolean;
  gates: GateInstanceConfig[];
}

const ID_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;
const TYPE_PATTERN = /^[a-z0-9][a-z0-9_]*$/;
const SLASH_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

function strField(
  obj: JsonRecord,
  field: string,
  opts: {
    required: boolean;
    min?: number;
    max?: number;
    pattern?: RegExp;
    fallback?: string;
  },
): string {
  const raw = obj[field];
  if (raw === undefined) {
    if (opts.fallback !== undefined) return opts.fallback;
    throw new Error(`${field}: Field required`);
  }
  if (typeof raw !== "string") {
    throw new Error(`${field}: Input should be a valid string`);
  }
  if (opts.min !== undefined && raw.length < opts.min) {
    throw new Error(
      `${field}: String should have at least ${opts.min} character(s)`,
    );
  }
  if (opts.max !== undefined && raw.length > opts.max) {
    throw new Error(
      `${field}: String should have at most ${opts.max} character(s)`,
    );
  }
  if (opts.pattern && !opts.pattern.test(raw)) {
    throw new Error(
      `${field}: String should match pattern '${opts.pattern.source}'`,
    );
  }
  return raw;
}

function boolField(obj: JsonRecord, field: string, fallback: boolean): boolean {
  const raw = obj[field];
  if (raw === undefined) return fallback;
  if (typeof raw !== "boolean") {
    throw new Error(`${field}: Input should be a valid boolean`);
  }
  return raw;
}

export function parseGateInstanceConfig(raw: unknown): GateInstanceConfig {
  if (!isRecord(raw)) throw new Error("Input should be a valid object");
  for (const key of Object.keys(raw)) {
    if (!["id", "type", "enabled", "params"].includes(key)) {
      throw new Error(`${key}: Extra inputs are not permitted`);
    }
  }
  const paramsRaw = raw["params"] === undefined ? {} : raw["params"];
  if (!isRecord(paramsRaw)) {
    throw new Error("params: Input should be a valid object");
  }
  return {
    id: strField(raw, "id", {
      required: true,
      min: 1,
      max: 64,
      pattern: ID_PATTERN,
    }),
    type: strField(raw, "type", {
      required: true,
      min: 1,
      max: 64,
      pattern: TYPE_PATTERN,
    }),
    enabled: boolField(raw, "enabled", true),
    params: paramsRaw,
  };
}

export function parseCustomLoopModeConfig(raw: unknown): CustomLoopModeConfig {
  if (!isRecord(raw)) throw new Error("Input should be a valid object");
  for (const key of Object.keys(raw)) {
    if (
      ![
        "id",
        "name",
        "description",
        "slash_command",
        "enabled",
        "gates",
      ].includes(key)
    ) {
      throw new Error(`${key}: Extra inputs are not permitted`);
    }
  }
  const gatesRaw = raw["gates"] === undefined ? [] : raw["gates"];
  if (!Array.isArray(gatesRaw)) {
    throw new Error("gates: Input should be a valid list");
  }
  if (gatesRaw.length > 20) {
    throw new Error("gates: List should have at most 20 item(s)");
  }
  // Name is stripped before length validation (Python field validator).
  const nameRaw = raw["name"];
  if (typeof nameRaw !== "string") {
    throw new Error("name: Input should be a valid string");
  }
  const name = nameRaw.trim();
  if (name.length < 1) {
    throw new Error("name: String should have at least 1 character(s)");
  }
  if (name.length > 80) {
    throw new Error("name: String should have at most 80 character(s)");
  }
  const gates = gatesRaw.map(parseGateInstanceConfig);
  const config: CustomLoopModeConfig = {
    id: strField(raw, "id", {
      required: true,
      min: 1,
      max: 64,
      pattern: ID_PATTERN,
    }),
    name,
    description: strField(raw, "description", {
      required: false,
      fallback: "",
      max: 500,
    }),
    slash_command: strField(raw, "slash_command", {
      required: true,
      min: 1,
      max: 64,
      pattern: SLASH_PATTERN,
    }),
    enabled: boolField(raw, "enabled", false),
    gates,
  };
  const gateIds = gates.map((g) => g.id);
  if (new Set(gateIds).size !== gateIds.length) {
    throw new Error("Gate instance IDs must be unique");
  }
  const gateTypes = gates.filter((g) => g.enabled).map((g) => g.type);
  if (new Set(gateTypes).size !== gateTypes.length) {
    throw new Error("Gate types cannot be repeated");
  }
  getGateCatalog().validateExclusiveGroups(gateTypes);
  return config;
}

export function serializeCustomLoopModeConfig(
  config: CustomLoopModeConfig,
): JsonRecord {
  return {
    id: config.id,
    name: config.name,
    description: config.description,
    slash_command: config.slash_command,
    enabled: config.enabled,
    gates: config.gates.map((g) => ({
      id: g.id,
      type: g.type,
      enabled: g.enabled,
      params: g.params,
    })),
  };
}

export interface IterationGateConfigValues {
  enabled: boolean;
  maxIterations: number | null;
}

export interface DoomLoopConfigValues {
  enabled: boolean;
  windowSize: number;
  similarityThreshold: number;
  stages: DoomLoopStageConfig[];
  inLoopModes: boolean;
}

export interface RubricGateConfigValues {
  enabled: boolean;
  useDecisionModel: boolean;
  prompt: string;
  maxInterventions: number;
  inLoopModes: boolean;
}

export interface GoalLoopModeConfigValues {
  maxIterations: number;
  maxTokens: number;
}

export interface LoopConfigValues {
  iteration: IterationGateConfigValues;
  doomLoop: DoomLoopConfigValues;
  rubric: RubricGateConfigValues;
  goal: GoalLoopModeConfigValues;
  customModes: CustomLoopModeConfig[];
}

export const DEFAULT_RUBRIC_PROMPT =
  "You did not call any tool in the last turn. If the task is truly " +
  "complete, confirm it. Otherwise, continue working with tool calls.";

export function defaultLoopConfig(): LoopConfigValues {
  return {
    iteration: { enabled: true, maxIterations: null },
    doomLoop: {
      enabled: true,
      windowSize: 3,
      similarityThreshold: 1.0,
      stages: DEFAULT_DOOM_LOOP_STAGES.map((s) => ({ ...s })),
      inLoopModes: false,
    },
    rubric: {
      enabled: false,
      useDecisionModel: false,
      prompt: DEFAULT_RUBRIC_PROMPT,
      maxInterventions: 1,
      inLoopModes: false,
    },
    goal: { maxIterations: 20, maxTokens: 0 },
    customModes: [],
  };
}

function numOr(v: unknown, fallback: number): number {
  return typeof v === "number" && !Number.isNaN(v) ? v : fallback;
}

function boolOr(v: unknown, fallback: boolean): boolean {
  return typeof v === "boolean" ? v : fallback;
}

function parseDoomStages(raw: unknown): DoomLoopStageConfig[] {
  if (!Array.isArray(raw)) {
    return DEFAULT_DOOM_LOOP_STAGES.map((s) => ({ ...s }));
  }
  const stages: DoomLoopStageConfig[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const after = item["after"];
    if (typeof after !== "number") continue;
    stages.push({
      after,
      action:
        typeof item["action"] === "string" ? item["action"] : "modify_prompt",
      prompt: typeof item["prompt"] === "string" ? item["prompt"] : "",
    });
  }
  return stages;
}

// Reads running.loop from an agent profile record with Python
// defaults. Invalid custom modes are skipped individually (Python
// _sanitize_custom_loop_modes): one stale mode must not make the
// whole profile unavailable.
export function loopConfigFromProfile(profile: JsonRecord): LoopConfigValues {
  const out = defaultLoopConfig();
  const running = isRecord(profile["running"]) ? profile["running"] : {};
  const loop = isRecord(running["loop"]) ? running["loop"] : {};
  const iteration = isRecord(loop["iteration"]) ? loop["iteration"] : {};
  out.iteration.enabled = boolOr(iteration["enabled"], true);
  out.iteration.maxIterations =
    typeof iteration["max_iterations"] === "number"
      ? (iteration["max_iterations"] as number)
      : null;
  const doom = isRecord(loop["doom_loop"]) ? loop["doom_loop"] : {};
  out.doomLoop.enabled = boolOr(doom["enabled"], true);
  out.doomLoop.windowSize = numOr(doom["window_size"], 3);
  out.doomLoop.similarityThreshold = numOr(doom["similarity_threshold"], 1.0);
  out.doomLoop.stages = parseDoomStages(doom["stages"]);
  out.doomLoop.inLoopModes = boolOr(doom["in_loop_modes"], false);
  const rubric = isRecord(loop["rubric"]) ? loop["rubric"] : {};
  out.rubric.enabled = boolOr(rubric["enabled"], false);
  out.rubric.useDecisionModel = boolOr(rubric["use_decision_model"], false);
  out.rubric.prompt =
    typeof rubric["prompt"] === "string"
      ? rubric["prompt"]
      : DEFAULT_RUBRIC_PROMPT;
  out.rubric.maxInterventions = numOr(rubric["max_interventions"], 1);
  out.rubric.inLoopModes = boolOr(rubric["in_loop_modes"], false);
  const goal = isRecord(loop["goal"]) ? loop["goal"] : {};
  out.goal.maxIterations = numOr(goal["max_iterations"], 20);
  out.goal.maxTokens = numOr(goal["max_tokens"], 0);
  const modesRaw = loop["custom_modes"];
  if (Array.isArray(modesRaw)) {
    const valid: CustomLoopModeConfig[] = [];
    for (const raw of modesRaw) {
      try {
        const parsed = parseCustomLoopModeConfig(raw);
        for (const gate of parsed.gates) {
          getGateCatalog().validateParams(gate.type, gate.params);
        }
        valid.push(parsed);
      } catch {
        // Skip invalid saved custom modes (Python sanitize step).
      }
    }
    out.customModes = valid;
  }
  return out;
}

export function maxIterationsFromProfile(profile: JsonRecord): number {
  const running = isRecord(profile["running"]) ? profile["running"] : {};
  const fallback = numOr(running["max_iters"], 100);
  const loop = loopConfigFromProfile(profile);
  return loop.iteration.maxIterations ?? fallback;
}
