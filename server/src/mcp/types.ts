// Ports of drivers/contracts.py, policy_types.py (data shapes and
// coercion), and credentials/types.py. Coercion mirrors Python:
// loose legacy shapes normalize to the same defaults.
export type PolicyEffect = "allow" | "ask" | "deny";
export interface TimeRange {
  after: string | null;
  before: string | null;
  weekdays: number[] | null;
}
export interface PolicyCondition {
  time_range: TimeRange | null;
}
export interface PolicyTarget {
  kind: string;
  name: string;
}
export interface PolicyPrincipal {
  source_type: string;
  source_value: string;
  subject_type: string;
  subject_value: string;
}
export interface PolicyRule {
  subject: string;
  effect: PolicyEffect;
  target: PolicyTarget;
  principal: PolicyPrincipal;
  condition: PolicyCondition | null;
}
export interface DriverPolicy {
  default_effect: PolicyEffect;
  rules: PolicyRule[];
}
export interface CredentialRef {
  kind: string;
  ref: string;
}
export interface DriverCard {
  name: string;
  protocol: string;
  endpoint: Record<string, unknown>;
  credentials: Record<string, CredentialRef>;
  config: Record<string, unknown>;
  enabled: boolean;
  policy: DriverPolicy;
}
export interface CredentialRecord {
  ref: string;
  kind: string;
  public: Record<string, unknown>;
  secrets: Record<string, string>;
  meta: Record<string, unknown>;
}
export const WILDCARD = "*";
export function defaultPolicyPrincipal(): PolicyPrincipal {
  return {
    source_type: WILDCARD,
    source_value: WILDCARD,
    subject_type: WILDCARD,
    subject_value: WILDCARD,
  };
}
export function defaultPolicy(): DriverPolicy {
  return { default_effect: "deny", rules: [] };
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function coerceEffect(value: unknown, fallback: PolicyEffect): PolicyEffect {
  const text =
    value === null || value === undefined || value === ""
      ? fallback
      : String(value);
  if (text !== "allow" && text !== "ask" && text !== "deny") {
    throw new Error(`invalid policy effect: ${text}`);
  }
  return text;
}
function coerceSelector(value: unknown): string {
  if (value === undefined || value === null) return WILDCARD;
  return String(value);
}
export function coercePolicyRule(value: unknown): PolicyRule {
  const rule: PolicyRule = {
    subject: WILDCARD,
    effect: "ask",
    target: { kind: WILDCARD, name: WILDCARD },
    principal: defaultPolicyPrincipal(),
    condition: null,
  };
  if (!isRecord(value)) return rule;
  if (value.subject !== null && value.subject !== undefined) {
    rule.subject = String(value.subject);
  }
  rule.effect = coerceEffect(value.effect, "ask");
  if (isRecord(value.target)) {
    rule.target = {
      kind: String(value.target.kind ?? WILDCARD) || WILDCARD,
      name: String(value.target.name ?? WILDCARD) || WILDCARD,
    };
  }
  if (isRecord(value.principal)) {
    rule.principal = {
      source_type: coerceSelector(value.principal.source_type),
      source_value: coerceSelector(value.principal.source_value),
      subject_type: coerceSelector(value.principal.subject_type),
      subject_value: coerceSelector(value.principal.subject_value),
    };
  }
  if (value.condition === null || value.condition === undefined) {
    rule.condition = null;
  } else if (isRecord(value.condition)) {
    const timeRange = isRecord(value.condition.time_range)
      ? {
          after:
            typeof value.condition.time_range.after === "string"
              ? value.condition.time_range.after
              : null,
          before:
            typeof value.condition.time_range.before === "string"
              ? value.condition.time_range.before
              : null,
          weekdays: Array.isArray(value.condition.time_range.weekdays)
            ? (value.condition.time_range.weekdays as number[])
            : null,
        }
      : null;
    rule.condition = { time_range: timeRange };
  } else {
    rule.condition = value.condition as PolicyCondition;
  }
  return rule;
}
export function coerceDriverPolicy(value: unknown): DriverPolicy {
  if (value === null || value === undefined) return defaultPolicy();
  if (Array.isArray(value)) {
    return { default_effect: "deny", rules: value.map(coercePolicyRule) };
  }
  if (isRecord(value)) {
    const rules = value.rules ?? [];
    if (!Array.isArray(rules))
      throw new Error("DriverPolicy.rules must be a list");
    return {
      default_effect: coerceEffect(value.default_effect, "deny"),
      rules: rules.map(coercePolicyRule),
    };
  }
  return defaultPolicy();
}
export function coerceCredentialRefs(
  value: unknown,
): Record<string, CredentialRef> {
  const out: Record<string, CredentialRef> = {};
  if (!isRecord(value)) return out;
  for (const [alias, ref] of Object.entries(value)) {
    if (isRecord(ref)) {
      out[alias] = {
        kind: String(ref.kind ?? ""),
        ref: String(ref.ref ?? ""),
      };
    }
  }
  return out;
}
export function validateCardName(name: string): void {
  if (!name || typeof name !== "string") {
    throw new Error("DriverCard.name must be a non-empty string");
  }
  if (
    name.includes("\u0000") ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("..")
  ) {
    throw new Error(
      "DriverCard.name must not contain path separators, null bytes, or '..'",
    );
  }
  if (name === "." || name === "..") {
    throw new Error("DriverCard.name must be a safe file name");
  }
}
export function cardToMapping(card: DriverCard): Record<string, unknown> {
  return {
    name: card.name,
    protocol: card.protocol,
    endpoint: card.endpoint,
    credentials: Object.fromEntries(
      Object.entries(card.credentials).map(([alias, ref]) => [
        alias,
        { kind: ref.kind, ref: ref.ref },
      ]),
    ),
    config: card.config,
    enabled: card.enabled,
    policy: {
      default_effect: card.policy.default_effect,
      rules: card.policy.rules.map((rule) => ({
        subject: rule.subject,
        effect: rule.effect,
        target: { kind: rule.target.kind, name: rule.target.name },
        principal: { ...rule.principal },
        condition: rule.condition,
      })),
    },
  };
}
export function cardFromMapping(
  data: Record<string, unknown>,
  pathDescription: string,
): DriverCard {
  const required = ["name", "protocol", "endpoint"];
  const missing = required.filter((key) => !(key in data));
  if (missing.length > 0) {
    throw new Error(
      `DriverCard ${pathDescription} missing required fields: ${missing.join(", ")}`,
    );
  }
  if (!isRecord(data.endpoint)) {
    throw new Error(`DriverCard ${pathDescription} endpoint must be a mapping`);
  }
  const configRaw = data.config ?? {};
  if (!isRecord(configRaw)) {
    throw new Error(`DriverCard ${pathDescription} config must be a mapping`);
  }
  const card: DriverCard = {
    name: String(data.name),
    protocol: String(data.protocol),
    endpoint: { ...(data.endpoint as Record<string, unknown>) },
    credentials: coerceCredentialRefs(data.credentials ?? {}),
    config: { ...configRaw },
    enabled: Boolean(data.enabled ?? true),
    policy: coerceDriverPolicy(data.policy),
  };
  validateCard(card);
  return card;
}
export function validateCard(card: DriverCard): void {
  validateCardName(card.name);
  if (!card.protocol || typeof card.protocol !== "string") {
    throw new Error(`DriverCard.protocol must be non-empty for ${card.name}`);
  }
  for (const [alias, ref] of Object.entries(card.credentials)) {
    if (!alias) {
      throw new Error(
        `DriverCard ${card.name} credentials aliases must be non-empty strings`,
      );
    }
    if (!ref.kind) {
      throw new Error(
        `DriverCard ${card.name} credentials.${alias}.kind must be non-empty`,
      );
    }
  }
  if (!["allow", "ask", "deny"].includes(card.policy.default_effect)) {
    throw new Error(
      `DriverCard ${card.name} has invalid default policy effect: ${card.policy.default_effect}`,
    );
  }
  for (const rule of card.policy.rules) {
    if (!rule.target.kind) {
      throw new Error(
        `DriverCard ${card.name} policy target.kind must be non-empty`,
      );
    }
    if (!rule.target.name) {
      throw new Error(
        `DriverCard ${card.name} policy target.name must be non-empty`,
      );
    }
  }
}
export function cloneCard(card: DriverCard): DriverCard {
  return structuredClone(card);
}
export function cardsEqual(a: DriverCard, b: DriverCard): boolean {
  return JSON.stringify(cardToMapping(a)) === JSON.stringify(cardToMapping(b));
}
