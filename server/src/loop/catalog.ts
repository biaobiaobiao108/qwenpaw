// Port of loop/catalog.py: built-in gate catalog with pydantic-shaped
// JSON Schema describe() output and parameter validation. Field
// constraint violations raise Error with messages naming the field
// and constraint; model-level validators raise the same texts as
// Python. Defaults are applied by validateParams, matching
// pydantic model_validate.
import {
  CompletionRubricGate,
  ConfiguredGate,
  DoomLoopGate,
  IterationGate,
  QualitativeRubricGate,
  TimeoutGate,
  TokenBudgetGate,
  ToolCallBudgetGate,
  type StopGate,
} from "./gates/index.ts";
import {
  DEFAULT_DOOM_LOOP_STAGES,
  type DoomLoopStageConfig,
} from "./gates/doom-loop.ts";

type JsonRecord = Record<string, unknown>;

function isRecord(v: unknown): v is JsonRecord {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function fail(field: string, message: string): never {
  throw new Error(`${field}: ${message}`);
}

function checkExtra(params: JsonRecord, allowed: readonly string[]): void {
  for (const key of Object.keys(params)) {
    if (!allowed.includes(key)) {
      fail(key, "Extra inputs are not permitted");
    }
  }
}

function intField(
  params: JsonRecord,
  field: string,
  opts: { default: number; min?: number; max?: number },
): number {
  const raw = params[field] === undefined ? opts.default : params[field];
  if (typeof raw !== "number" || !Number.isInteger(raw)) {
    fail(field, "Input should be a valid integer");
  }
  const value = raw as number;
  if (opts.min !== undefined && value < opts.min) {
    fail(field, `Input should be greater than or equal to ${opts.min}`);
  }
  if (opts.max !== undefined && value > opts.max) {
    fail(field, `Input should be less than or equal to ${opts.max}`);
  }
  return value;
}

function nullableIntField(
  params: JsonRecord,
  field: string,
  opts: { default: number | null; min?: number; max?: number },
): number | null {
  const raw = params[field] === undefined ? opts.default : params[field];
  if (raw === null) return null;
  if (typeof raw !== "number" || !Number.isInteger(raw)) {
    fail(field, "Input should be a valid integer");
  }
  const value = raw as number;
  if (opts.min !== undefined && value < opts.min) {
    fail(field, `Input should be greater than or equal to ${opts.min}`);
  }
  if (opts.max !== undefined && value > opts.max) {
    fail(field, `Input should be less than or equal to ${opts.max}`);
  }
  return value;
}

function numberField(
  params: JsonRecord,
  field: string,
  opts: { default: number; min?: number; max?: number },
): number {
  const raw = params[field] === undefined ? opts.default : params[field];
  if (typeof raw !== "number" || Number.isNaN(raw)) {
    fail(field, "Input should be a valid number");
  }
  const value = raw as number;
  if (opts.min !== undefined && value < opts.min) {
    fail(field, `Input should be greater than or equal to ${opts.min}`);
  }
  if (opts.max !== undefined && value > opts.max) {
    fail(field, `Input should be less than or equal to ${opts.max}`);
  }
  return value;
}

function stringField(
  params: JsonRecord,
  field: string,
  opts: { default: string; minLength?: number; maxLength?: number },
): string {
  const raw = params[field] === undefined ? opts.default : params[field];
  if (typeof raw !== "string") {
    fail(field, "Input should be a valid string");
  }
  const value = raw as string;
  if (opts.minLength !== undefined && value.length < opts.minLength) {
    fail(field, `String should have at least ${opts.minLength} character(s)`);
  }
  if (opts.maxLength !== undefined && value.length > opts.maxLength) {
    fail(field, `String should have at most ${opts.maxLength} character(s)`);
  }
  return value;
}

function validateDoomStages(raw: unknown): DoomLoopStageConfig[] {
  if (raw === undefined) {
    return DEFAULT_DOOM_LOOP_STAGES.map((s) => ({ ...s }));
  }
  if (!Array.isArray(raw)) fail("stages", "Input should be a valid list");
  return raw.map((item, i) => {
    if (!isRecord(item)) fail(`stages.${i}`, "Input should be a valid object");
    const after = item["after"];
    if (typeof after !== "number" || !Number.isInteger(after)) {
      fail(`stages.${i}.after`, "Input should be a valid integer");
    }
    if ((after as number) < 1) {
      fail(`stages.${i}.after`, "Input should be greater than or equal to 1");
    }
    const action =
      item["action"] === undefined ? "modify_prompt" : item["action"];
    if (typeof action !== "string") {
      fail(`stages.${i}.action`, "Input should be a valid string");
    }
    const prompt = item["prompt"] === undefined ? "" : item["prompt"];
    if (typeof prompt !== "string") {
      fail(`stages.${i}.prompt`, "Input should be a valid string");
    }
    return {
      after: after as number,
      action: action as string,
      prompt: prompt as string,
    };
  });
}

export interface ValidatedGateParams {
  [key: string]: unknown;
}

type ParamsValidator = (params: JsonRecord) => ValidatedGateParams;
type GateFactory = (params: ValidatedGateParams) => StopGate;

const VALIDATORS: Record<string, ParamsValidator> = {
  iteration(params) {
    checkExtra(params, ["max_iterations"]);
    return {
      max_iterations: intField(params, "max_iterations", {
        default: 40,
        min: 1,
        max: 500,
      }),
    };
  },
  doom_loop(params) {
    checkExtra(params, ["window_size", "similarity_threshold", "stages"]);
    return {
      window_size: intField(params, "window_size", {
        default: 3,
        min: 2,
        max: 20,
      }),
      similarity_threshold: numberField(params, "similarity_threshold", {
        default: 1.0,
        min: 0.0,
        max: 1.0,
      }),
      stages: validateDoomStages(params["stages"]),
    };
  },
  token_budget(params) {
    checkExtra(params, [
      "max_total_tokens",
      "max_prompt_tokens",
      "max_completion_tokens",
    ]);
    const out = {
      max_total_tokens: nullableIntField(params, "max_total_tokens", {
        default: 120_000,
        min: 1,
      }),
      max_prompt_tokens: nullableIntField(params, "max_prompt_tokens", {
        default: null,
        min: 1,
      }),
      max_completion_tokens: nullableIntField(params, "max_completion_tokens", {
        default: null,
        min: 1,
      }),
    };
    if (
      !out.max_total_tokens &&
      !out.max_prompt_tokens &&
      !out.max_completion_tokens
    ) {
      throw new Error("At least one token limit is required");
    }
    return out;
  },
  timeout(params) {
    checkExtra(params, ["max_seconds"]);
    return {
      max_seconds: numberField(params, "max_seconds", {
        default: 1800.0,
        min: 1.0,
        max: 86400.0,
      }),
    };
  },
  tool_call_budget(params) {
    checkExtra(params, ["max_calls", "per_tool"]);
    const maxCalls = nullableIntField(params, "max_calls", {
      default: 30,
      min: 1,
      max: 10000,
    });
    const rawPerTool =
      params["per_tool"] === undefined ? {} : params["per_tool"];
    if (!isRecord(rawPerTool))
      fail("per_tool", "Input should be a valid object");
    const perTool: Record<string, number> = {};
    for (const [name, limit] of Object.entries(rawPerTool)) {
      if (typeof limit !== "number" || !Number.isInteger(limit)) {
        fail(`per_tool.${name}`, "Input should be a valid integer");
      }
      perTool[name] = limit as number;
    }
    if (maxCalls === null && Object.keys(perTool).length === 0) {
      throw new Error("At least one tool call limit is required");
    }
    if (Object.entries(perTool).some(([name, limit]) => !name || limit < 1)) {
      throw new Error("Per-tool limits require names and positive values");
    }
    return { max_calls: maxCalls, per_tool: perTool };
  },
  qualitative_rubric(params) {
    checkExtra(params, ["use_decision_model", "rubric", "max_evaluations"]);
    const rawUse =
      params["use_decision_model"] === undefined
        ? false
        : params["use_decision_model"];
    if (typeof rawUse !== "boolean") {
      fail("use_decision_model", "Input should be a valid boolean");
    }
    return {
      use_decision_model: rawUse as boolean,
      rubric: stringField(params, "rubric", {
        default: "Verify the task before stopping. Continue if work remains.",
        minLength: 1,
        maxLength: 8192,
      }),
      max_evaluations: intField(params, "max_evaluations", {
        default: 1,
        min: 1,
        max: 10,
      }),
    };
  },
  completion_rubric(params) {
    checkExtra(params, ["prompt", "completion_signal", "max_evaluations"]);
    const prompt = stringField(params, "prompt", {
      default:
        "Treat the task as complete only when every explicit user " +
        "requirement has been addressed. If any requirement remains, " +
        "the task is incomplete and work must continue until it is " +
        "addressed.",
      minLength: 1,
      maxLength: 8192,
    });
    let signal = stringField(params, "completion_signal", {
      default: "COMPLETED",
      minLength: 1,
      maxLength: 64,
    });
    if (/[\r\n]/.test(signal)) {
      fail("completion_signal", "String should match pattern '^[^\\r\\n]+$'");
    }
    const maxEvaluations = intField(params, "max_evaluations", {
      default: 3,
      min: 1,
      max: 10,
    });
    // Python model validator strips configured text after field checks.
    const strippedPrompt = prompt.trim();
    signal = signal.trim();
    if (!strippedPrompt || !signal) {
      throw new Error("Completion rubric text cannot be blank");
    }
    return {
      prompt: strippedPrompt,
      completion_signal: signal,
      max_evaluations: maxEvaluations,
    };
  },
};

const FACTORIES: Record<string, GateFactory> = {
  iteration: (p) => new IterationGate(p["max_iterations"] as number),
  doom_loop: (p) =>
    new DoomLoopGate({
      windowSize: p["window_size"] as number,
      similarityThreshold: p["similarity_threshold"] as number,
      stages: p["stages"] as DoomLoopStageConfig[],
    }),
  token_budget: (p) =>
    new TokenBudgetGate({
      maxTotalTokens: p["max_total_tokens"] as number | null,
      maxPromptTokens: p["max_prompt_tokens"] as number | null,
      maxCompletionTokens: p["max_completion_tokens"] as number | null,
    }),
  timeout: (p) => new TimeoutGate(p["max_seconds"] as number),
  tool_call_budget: (p) =>
    new ToolCallBudgetGate({
      maxCalls: p["max_calls"] as number | null,
      perTool: p["per_tool"] as Record<string, number>,
    }),
  qualitative_rubric: (p) =>
    new QualitativeRubricGate({
      rubric: p["rubric"] as string,
      maxEvaluations: p["max_evaluations"] as number,
      useDecisionModel: p["use_decision_model"] as boolean,
    }),
  completion_rubric: (p) =>
    new CompletionRubricGate({
      prompt: p["prompt"] as string,
      completionSignal: p["completion_signal"] as string,
      maxEvaluations: p["max_evaluations"] as number,
    }),
};

export interface GateCatalogEntry {
  type: string;
  title: string;
  description: string;
  category: string;
  cost: "none" | "model_call";
  exclusiveGroup: string | null;
  schema: JsonRecord;
}

function intProp(
  title: string,
  def: number,
  min: number,
  max: number,
): JsonRecord {
  return { default: def, maximum: max, minimum: min, title, type: "integer" };
}

function nullableIntProp(
  title: string,
  def: number | null,
  min: number,
  max?: number,
): JsonRecord {
  const first: JsonRecord = { minimum: min, type: "integer" };
  if (max !== undefined) first["maximum"] = max;
  // pydantic orders keys alphabetically in JSON output; object key
  // order here only matters for byte comparisons, tests compare parsed.
  return {
    anyOf: [first, { type: "null" }],
    default: def,
    title,
  };
}

const SCHEMAS: Record<string, JsonRecord> = {
  iteration: {
    additionalProperties: false,
    description: "Iteration gate parameters.",
    properties: { max_iterations: intProp("Max Iterations", 40, 1, 500) },
    title: "IterationParams",
    type: "object",
  },
  doom_loop: {
    $defs: {
      DoomLoopStageConfig: {
        description: "One escalation stage in doom loop detection.",
        properties: {
          after: {
            description: "Trigger after N consecutive repetitions",
            minimum: 1,
            title: "After",
            type: "integer",
          },
          action: {
            default: "modify_prompt",
            description: "Action when triggered: 'modify_prompt' or 'stop'",
            title: "Action",
            type: "string",
          },
          prompt: {
            default: "",
            description: "Warning text (modify_prompt) or stop reason (stop)",
            title: "Prompt",
            type: "string",
          },
        },
        required: ["after"],
        title: "DoomLoopStageConfig",
        type: "object",
      },
    },
    additionalProperties: false,
    description: "Repetition protection parameters.",
    properties: {
      window_size: intProp("Window Size", 3, 2, 20),
      similarity_threshold: {
        default: 1.0,
        maximum: 1.0,
        minimum: 0.0,
        title: "Similarity Threshold",
        type: "number",
      },
      stages: {
        items: { $ref: "#/$defs/DoomLoopStageConfig" },
        title: "Stages",
        type: "array",
      },
    },
    title: "DoomLoopParams",
    type: "object",
  },
  token_budget: {
    additionalProperties: false,
    description: "Token budget parameters.",
    properties: {
      max_total_tokens: nullableIntProp("Max Total Tokens", 120_000, 1),
      max_prompt_tokens: nullableIntProp("Max Prompt Tokens", null, 1),
      max_completion_tokens: nullableIntProp("Max Completion Tokens", null, 1),
    },
    title: "TokenBudgetParams",
    type: "object",
  },
  timeout: {
    additionalProperties: false,
    description: "Elapsed time limit checked only at loop boundaries.",
    properties: {
      max_seconds: {
        default: 1800.0,
        maximum: 86400.0,
        minimum: 1.0,
        title: "Max Seconds",
        type: "number",
      },
    },
    title: "TimeoutParams",
    type: "object",
  },
  tool_call_budget: {
    additionalProperties: false,
    description: "Global and per-tool call limits.",
    properties: {
      max_calls: nullableIntProp("Max Calls", 30, 1, 10000),
      per_tool: {
        additionalProperties: { type: "integer" },
        title: "Per Tool",
        type: "object",
      },
    },
    title: "ToolCallBudgetParams",
    type: "object",
  },
  qualitative_rubric: {
    additionalProperties: false,
    description: "Natural-language rubric parameters.",
    properties: {
      use_decision_model: {
        default: false,
        title: "Use Decision Model",
        type: "boolean",
      },
      rubric: {
        default: "Verify the task before stopping. Continue if work remains.",
        maxLength: 8192,
        minLength: 1,
        title: "Rubric",
        type: "string",
      },
      max_evaluations: intProp("Max Evaluations", 1, 1, 10),
    },
    title: "QualitativeRubricParams",
    type: "object",
  },
  completion_rubric: {
    additionalProperties: false,
    description: "Agent-native binary completion rubric parameters.",
    properties: {
      prompt: {
        default:
          "Treat the task as complete only when every explicit user " +
          "requirement has been addressed. If any requirement remains, " +
          "the task is incomplete and work must continue until it is " +
          "addressed.",
        maxLength: 8192,
        minLength: 1,
        title: "Prompt",
        type: "string",
      },
      completion_signal: {
        default: "COMPLETED",
        maxLength: 64,
        minLength: 1,
        pattern: "^[^\\r\\n]+$",
        title: "Completion Signal",
        type: "string",
      },
      max_evaluations: intProp("Max Evaluations", 3, 1, 10),
    },
    title: "CompletionRubricParams",
    type: "object",
  },
};

export class GateCatalog {
  private readonly entries: GateCatalogEntry[];
  private readonly byType = new Map<string, GateCatalogEntry>();

  constructor(entries: GateCatalogEntry[]) {
    this.entries = entries;
    for (const entry of entries) this.byType.set(entry.type, entry);
  }

  describe(): JsonRecord[] {
    return this.entries.map((entry) => ({
      type: entry.type,
      title: entry.title,
      description: entry.description,
      category: entry.category,
      schema: entry.schema,
      cost: entry.cost,
      exclusive_group: entry.exclusiveGroup,
    }));
  }

  validateParams(gateType: string, params: JsonRecord): ValidatedGateParams {
    this.entry(gateType);
    if (!isRecord(params)) {
      throw new Error("Input should be a valid object");
    }
    return VALIDATORS[gateType]!(params);
  }

  create(gateType: string, params: JsonRecord): StopGate {
    this.entry(gateType);
    const validated = this.validateParams(gateType, params);
    return FACTORIES[gateType]!(validated);
  }

  validateExclusiveGroups(gateTypes: string[]): void {
    const claimed = new Map<string, string>();
    for (const gateType of gateTypes) {
      const group = this.entry(gateType).exclusiveGroup;
      if (group === null) continue;
      const owner = claimed.get(group);
      if (owner !== undefined) {
        throw new Error(
          `Gates '${owner}' and '${gateType}' both claim exclusive group '${group}'`,
        );
      }
      claimed.set(group, gateType);
    }
  }

  private entry(gateType: string): GateCatalogEntry {
    const entry = this.byType.get(gateType);
    if (!entry) {
      throw new Error(`Unknown built-in gate type: ${gateType}`);
    }
    return entry;
  }
}

function buildCatalog(): GateCatalog {
  const defs: Array<
    [string, string, string, string, "none" | "model_call", string | null]
  > = [
    [
      "iteration",
      "Iteration limit",
      "Stop after a fixed number of loop iterations.",
      "limits",
      "none",
      null,
    ],
    [
      "doom_loop",
      "Repetition protection",
      "Detect repeated tool calls and change strategy.",
      "safety",
      "none",
      null,
    ],
    [
      "token_budget",
      "Token budget",
      "Limit prompt and completion token usage.",
      "limits",
      "none",
      null,
    ],
    [
      "timeout",
      "Loop time limit",
      "Stop at the next loop boundary after elapsed time.",
      "limits",
      "none",
      null,
    ],
    [
      "tool_call_budget",
      "Tool-call budget",
      "Limit all calls and selected tools.",
      "limits",
      "none",
      null,
    ],
    [
      "qualitative_rubric",
      "Qualitative completion check",
      "Check text responses without tool calls using natural-language criteria.",
      "quality",
      "model_call",
      "completion_rubric",
    ],
    [
      "completion_rubric",
      "Completion signal check",
      "Check text responses without tool calls for a completion signal.",
      "quality",
      "model_call",
      "completion_rubric",
    ],
  ];
  return new GateCatalog(
    defs.map(([type, title, description, category, cost, exclusiveGroup]) => ({
      type,
      title,
      description,
      category,
      cost,
      exclusiveGroup,
      schema: SCHEMAS[type]!,
    })),
  );
}

let singleton: GateCatalog | null = null;

export function getGateCatalog(): GateCatalog {
  if (singleton === null) singleton = buildCatalog();
  return singleton;
}

// Re-exported so compiler/config modules share one import site.
export { ConfiguredGate };
