export type ThinkingLevel =
  | "inherit"
  | "off"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max"
  | "budget";

export interface ThinkingPreference {
  level: ThinkingLevel;
  budget_tokens: number | null;
}

export function defaultPreference(): ThinkingPreference {
  return { level: "inherit", budget_tokens: null };
}

type JsonObj = Record<string, unknown>;

const THINKING_LEVELS = new Set<string>([
  "inherit",
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "budget",
]);
const EFFORT_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"];
const EFFORT_SET = new Set(EFFORT_LEVELS);

// ThinkingPreference.model_validate: budget mode requires
// budget_tokens exclusively (exactly one of level=="budget" and a
// non-null budget). Returns null for malformed input, mirroring a
// validation failure the caller maps to 422.
export function parseThinkingPreference(
  raw: unknown,
): ThinkingPreference | null {
  if (raw === null || raw === undefined) return defaultPreference();
  if (typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as JsonObj;
  const level = rec["level"] ?? "inherit";
  if (typeof level !== "string" || !THINKING_LEVELS.has(level)) return null;
  const budget = rec["budget_tokens"] ?? null;
  if (budget !== null) {
    if (typeof budget !== "number" || !Number.isInteger(budget) || budget < 1) {
      return null;
    }
  }
  if ((level === "budget") !== (budget !== null)) return null;
  return { level: level as ThinkingLevel, budget_tokens: budget };
}

export interface ThinkingControl {
  kind: "unknown" | "unsupported" | "effort" | "budget";
  efforts: string[];
  supports_off: boolean;
  budget_min: number | null;
  budget_max: number | null;
  budget_default: number | null;
  wire: string;
}

export function defaultThinkingControl(): ThinkingControl {
  return {
    kind: "unknown",
    efforts: [],
    supports_off: false,
    budget_min: null,
    budget_max: null,
    budget_default: null,
    wire: "native",
  };
}

const CONTROL_KINDS = new Set(["unknown", "unsupported", "effort", "budget"]);
const CONTROL_WIRES = new Set([
  "native",
  "anthropic_budget",
  "gemini_budget",
  "anthropic_adaptive",
  "gemini_level",
  "compat_budget",
  "compat_effort",
]);

function controlInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 1
    ? value
    : null;
}

// ThinkingControl.model_validate: effort
// controls need efforts, budget controls need an ordered range, and
// budget_default must lie inside. Invalid cards fall back to the
// unknown control instead of breaking the display endpoint.
export function parseThinkingControl(raw: unknown): ThinkingControl {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return defaultThinkingControl();
  }
  const rec = raw as JsonObj;
  const kind =
    typeof rec["kind"] === "string" && CONTROL_KINDS.has(rec["kind"])
      ? (rec["kind"] as ThinkingControl["kind"])
      : "unknown";
  const efforts = Array.isArray(rec["efforts"])
    ? (rec["efforts"] as unknown[]).filter(
        (e): e is string => typeof e === "string" && EFFORT_SET.has(e),
      )
    : [];
  const budgetMin = controlInt(rec["budget_min"]);
  const budgetMax = controlInt(rec["budget_max"]);
  const budgetDefault = controlInt(rec["budget_default"]);
  if (kind === "effort" && efforts.length === 0) {
    return defaultThinkingControl();
  }
  if (kind === "budget") {
    if (budgetMin === null || budgetMax === null || budgetMin > budgetMax) {
      return defaultThinkingControl();
    }
  }
  if (
    budgetDefault !== null &&
    (kind !== "budget" ||
      budgetMin === null ||
      budgetMax === null ||
      budgetDefault < budgetMin ||
      budgetDefault > budgetMax)
  ) {
    return defaultThinkingControl();
  }
  return {
    kind,
    efforts,
    supports_off: rec["supports_off"] === true,
    budget_min: budgetMin,
    budget_max: budgetMax,
    budget_default: budgetDefault,
    wire:
      typeof rec["wire"] === "string" && CONTROL_WIRES.has(rec["wire"])
        ? rec["wire"]
        : "native",
  };
}

export function controlFromModel(
  model: JsonObj | null | undefined,
): ThinkingControl {
  if (!model) return defaultThinkingControl();
  return parseThinkingControl(model["thinking_control"]);
}

// resolve_thinking: returns [effective, reason]. Reason strings are
// part of the wire contract ("unknown", "cannot_disable",
// "adapted", "incompatible_control").
export function resolveThinking(
  preference: ThinkingPreference,
  control: ThinkingControl,
): [ThinkingPreference, string | null] {
  if (preference.level === "inherit") return [preference, null];
  if (control.kind === "unknown" || control.kind === "unsupported") {
    return [defaultPreference(), control.kind];
  }
  if (preference.level === "off") {
    if (control.supports_off) return [preference, null];
    return [defaultPreference(), "cannot_disable"];
  }
  if (control.kind === "budget") {
    const low = control.budget_min!;
    const high = control.budget_max!;
    const ratios: Record<string, number> = {
      minimal: 0,
      low: 0.15,
      medium: 0.4,
      high: 0.75,
      xhigh: 1,
      max: 1,
    };
    let requested = preference.budget_tokens;
    if (requested === null) {
      requested = Math.round(low + (high - low) * ratios[preference.level]!);
    }
    const budget = Math.min(high, Math.max(low, requested));
    return [
      { level: "budget", budget_tokens: budget },
      budget !== preference.budget_tokens ? "adapted" : null,
    ];
  }
  if (control.efforts.includes(preference.level)) return [preference, null];
  if (preference.level === "budget") {
    return [defaultPreference(), "incompatible_control"];
  }
  const allowed = control.efforts.filter((e) => EFFORT_LEVELS.includes(e));
  const target = preference.level;
  const effort =
    allowed.length > 0
      ? allowed.reduce((best, item) =>
          Math.abs(
            EFFORT_LEVELS.indexOf(item) - EFFORT_LEVELS.indexOf(target),
          ) <
          Math.abs(EFFORT_LEVELS.indexOf(best) - EFFORT_LEVELS.indexOf(target))
            ? item
            : best,
        )
      : (control.efforts[0] ?? "medium");
  return [{ level: effort as ThinkingLevel, budget_tokens: null }, "adapted"];
}

function asRecord(value: unknown): JsonObj {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObj)
    : {};
}

// model_default_thinking: read configured request values before
// model metadata defaults. The Python native-anthropic branch
// normalizes params through the Anthropic adapter first; TS catalog
// generate_kwargs for anthropic models already carry the normalized
// shape, so params are read directly.
export function modelDefaultThinking(
  paramsIn: JsonObj,
  control: ThinkingControl,
  opts: {
    defaultEnabled?: boolean | null;
    defaultEffort?: string | null;
    defaultBudget?: number | null;
    nativeAnthropic?: boolean;
  } = {},
): ThinkingPreference {
  const params: JsonObj = {
    ...paramsIn,
    ...asRecord(paramsIn["extra_body"]),
    ...asRecord(paramsIn["chat_template_kwargs"]),
  };
  const thinking = asRecord(params["thinking"]);
  const reasoning = asRecord(params["reasoning"]);
  const config = asRecord(params["thinking_config"]);
  let enabled = (params["enable_thinking"] ?? params["thinking_enable"]) as
    boolean | undefined;
  if (params["disable_thinking"] === true) enabled = false;
  let effort = (params["reasoning_effort"] ??
    reasoning["effort"] ??
    asRecord(params["output_config"])["effort"] ??
    config["thinking_level"]) as string | undefined;
  let budget = (params["thinking_budget"] ??
    thinking["budget_tokens"] ??
    config["thinking_budget"]) as number | undefined;
  const nativeAnthropic = opts.nativeAnthropic ?? false;
  if (budget === undefined && effort === undefined && !nativeAnthropic) {
    if (enabled === undefined) enabled = opts.defaultEnabled ?? undefined;
    effort = opts.defaultEffort ?? effort;
    budget = opts.defaultBudget ?? budget;
  }
  if (
    enabled === false ||
    thinking["type"] === "disabled" ||
    reasoning["enabled"] === false ||
    effort === "none" ||
    effort === "off" ||
    budget === 0
  ) {
    return { level: "off", budget_tokens: null };
  }
  if (budget === undefined && effort !== undefined && EFFORT_SET.has(effort)) {
    if (control.kind === "effort" && control.efforts.includes(effort)) {
      return { level: effort as ThinkingLevel, budget_tokens: null };
    }
    if (control.kind === "budget") {
      const ratios: Record<string, number> = {
        minimal: 0,
        low: 0.15,
        medium: 0.4,
        high: 0.75,
        xhigh: 1,
        max: 1,
      };
      const low = control.budget_min ?? 1;
      const high = control.budget_max ?? low;
      return {
        level: "budget",
        budget_tokens: Math.round(low + (high - low) * ratios[effort]!),
      };
    }
    return defaultPreference();
  }
  if (control.kind === "budget") {
    if (budget === undefined && !nativeAnthropic) {
      budget = control.budget_default ?? undefined;
    }
    if (
      budget !== undefined &&
      control.budget_min !== null &&
      control.budget_max !== null &&
      budget >= control.budget_min &&
      budget <= control.budget_max
    ) {
      return { level: "budget", budget_tokens: budget };
    }
  }
  return defaultPreference();
}

export function preferenceToWire(pref: ThinkingPreference): JsonObj {
  return { level: pref.level, budget_tokens: pref.budget_tokens };
}

export type ThinkingProtocol = "openai_chat" | "openai_responses" | "anthropic";

// Applies a resolved thinking preference (already run through
// resolveThinking) to a provider request body. The wire names come
// from control.wire and the locale labels (compat/anthropic/gemini):
// - effort/native: openai_chat reasoning_effort, responses
//   reasoning.effort, anthropic output_config.effort.
// - effort/compat_effort, effort/gemini_level: reasoning_effort /
//   thinking_level on the OpenAI-compatible (or Gemini) body.
// - effort/anthropic_adaptive: anthropic thinking adaptive plus
//   output_config.effort, the combination the Anthropic API uses.
// - budget/compat_budget and budget/gemini_budget: thinking_budget.
// - budget/anthropic_budget and budget/native on anthropic:
//   thinking enabled with budget_tokens.
// - off: effort controls use their documented disable fields;
//   budget controls use thinking disabled (anthropic) or
//   thinking_budget 0 (compat/gemini).
export function thinkingBodyParams(
  pref: ThinkingPreference,
  control: ThinkingControl,
  protocol: ThinkingProtocol,
): JsonObj {
  if (pref.level === "inherit") return {};
  const wire = control.wire;
  if (pref.level === "off") {
    if (protocol === "openai_responses") {
      return { reasoning: { effort: "none" } };
    }
    if (
      protocol === "anthropic" ||
      wire === "anthropic_budget" ||
      wire === "anthropic_adaptive"
    ) {
      return { thinking: { type: "disabled" } };
    }
    if (wire === "gemini_budget" || wire === "gemini_level") {
      return { thinking_config: { thinking_budget: 0 } };
    }
    if (wire === "compat_budget") {
      return { thinking_budget: 0 };
    }
    return { thinking: { type: "disabled" }, reasoning_effort: "none" };
  }
  if (pref.level === "budget") {
    const budget = pref.budget_tokens ?? control.budget_default ?? null;
    if (budget === null) return {};
    if (
      wire === "anthropic_budget" ||
      (wire === "native" && protocol === "anthropic")
    ) {
      return { thinking: { type: "enabled", budget_tokens: budget } };
    }
    if (wire === "native" && protocol === "openai_responses") {
      return { reasoning: { effort: "medium" } };
    }
    if (protocol === "anthropic") {
      return { thinking: { type: "enabled", budget_tokens: budget } };
    }
    return { thinking_budget: budget };
  }
  const effort = pref.level;
  if (
    wire === "anthropic_adaptive" ||
    (wire === "native" && protocol === "anthropic")
  ) {
    return {
      thinking: { type: "adaptive" },
      output_config: { effort },
    };
  }
  if (wire === "gemini_level") {
    return { thinking_config: { thinking_level: effort } };
  }
  if (protocol === "openai_responses") {
    return { reasoning: { effort } };
  }
  if (protocol === "anthropic") {
    // Unknown wire on the Anthropic protocol: fall back to the
    // native adaptive shape instead of emitting reasoning_effort,
    // which strict Anthropic-shaped gateways reject.
    return {
      thinking: { type: "adaptive" },
      output_config: { effort },
    };
  }
  return { reasoning_effort: effort };
}
