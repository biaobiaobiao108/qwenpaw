// Port of the Console-managed MCP access-policy translation in
// app/mcp/config_service.py (mcp_access_policy_from_card /
// driver_policy_from_mcp_access_update and the rule classifiers).
import {
  defaultPolicyPrincipal,
  WILDCARD,
  type DriverCard,
  type DriverPolicy,
  type PolicyEffect,
  type PolicyPrincipal,
  type PolicyRule,
} from "./types";
import { McpHttpError } from "./errors";

export const VALID_EFFECTS = new Set(["allow", "ask", "deny"]);
const TOOL_KIND = "tool";
const SOURCE_CHANNEL = "channel";
const SUBJECT_ALL = "all";
const SUBJECT_USER = "user";

export interface McpAccessRule {
  source_type: string;
  source_value: string;
  subject_type: string;
  subject_value: string;
  effect: PolicyEffect;
}
export interface McpToolDefaultPolicy {
  tool_name: string;
  effect: PolicyEffect;
}
export type McpToolAccessOverride = McpAccessRule & { tool_name: string };
export interface McpAccessPolicy {
  default_effect: PolicyEffect;
  client_overrides: McpAccessRule[];
  tool_defaults: McpToolDefaultPolicy[];
  tool_overrides: McpToolAccessOverride[];
  unmanaged_rules_count: number;
}

export function mcpAccessPolicyFromCard(card: DriverCard): McpAccessPolicy {
  const clientOverrides: McpAccessRule[] = [];
  const toolDefaults: McpToolDefaultPolicy[] = [];
  const toolOverrides: McpToolAccessOverride[] = [];
  let unmanaged = 0;
  for (const rule of card.policy.rules) {
    const client = clientOverrideFromRule(rule);
    if (client) clientOverrides.push(client);
    const toolDefault = toolDefaultFromRule(rule);
    if (toolDefault) toolDefaults.push(toolDefault);
    const toolOverride = toolOverrideFromRule(rule);
    if (toolOverride) toolOverrides.push(toolOverride);
    if (!isConsoleManagedMcpPolicyRule(rule)) unmanaged++;
  }
  return {
    default_effect: card.policy.default_effect,
    client_overrides: clientOverrides,
    tool_defaults: toolDefaults,
    tool_overrides: toolOverrides,
    unmanaged_rules_count: unmanaged,
  };
}

export function driverPolicyFromMcpAccessUpdate(
  existing: DriverPolicy,
  access: McpAccessPolicy,
): DriverPolicy {
  const unmanagedRules = existing.rules.filter(
    (rule) => !isConsoleManagedMcpPolicyRule(rule),
  );
  const seenRules = new Set<string>();
  const seenDefaults = new Set<string>();
  const managedRules: PolicyRule[] = [];
  for (const toolDefault of access.tool_defaults) {
    const toolName = toolDefault.tool_name.trim();
    if (!toolName || toolName === WILDCARD) {
      throw new McpHttpError(400, "MCP tool default name is empty");
    }
    if (seenDefaults.has(toolName)) continue;
    seenDefaults.add(toolName);
    managedRules.push({
      subject: WILDCARD,
      effect: toolDefault.effect,
      target: { kind: TOOL_KIND, name: toolName },
      principal: defaultPolicyPrincipal(),
      condition: null,
    });
  }
  const overrides: { targetName: string; override: McpAccessRule }[] = [
    ...access.client_overrides.map((override) => ({
      targetName: WILDCARD,
      override,
    })),
    ...access.tool_overrides.map((override) => ({
      targetName: override.tool_name.trim(),
      override,
    })),
  ];
  for (const { targetName, override } of overrides) {
    if (!targetName) {
      throw new McpHttpError(400, "MCP tool override name is empty");
    }
    const sourceValue = override.source_value.trim();
    let subjectValue = override.subject_value.trim();
    if (!sourceValue) {
      throw new McpHttpError(400, "MCP policy source value is empty");
    }
    if (override.subject_type === SUBJECT_USER && !subjectValue) {
      throw new McpHttpError(400, "MCP policy user value is empty");
    }
    if (override.subject_type === SUBJECT_ALL) subjectValue = "";
    const key = JSON.stringify([
      targetName,
      override.source_type,
      sourceValue,
      override.subject_type,
      subjectValue,
    ]);
    if (seenRules.has(key)) continue;
    seenRules.add(key);
    const principal: PolicyPrincipal = {
      source_type: override.source_type,
      source_value: sourceValue,
      subject_type: override.subject_type,
      subject_value: subjectValue,
    };
    managedRules.push({
      subject: WILDCARD,
      effect: override.effect,
      target: { kind: TOOL_KIND, name: targetName },
      principal,
      condition: null,
    });
  }
  return {
    default_effect: access.default_effect,
    rules: [...unmanagedRules, ...managedRules],
  };
}

export function isConsoleManagedMcpPolicyRule(rule: PolicyRule): boolean {
  return (
    clientOverrideFromRule(rule) !== null ||
    toolDefaultFromRule(rule) !== null ||
    toolOverrideFromRule(rule) !== null
  );
}

function validEffect(effect: string): boolean {
  return VALID_EFFECTS.has(effect);
}

function accessRuleFromRule(rule: PolicyRule): McpAccessRule | null {
  if (
    rule.condition !== null ||
    rule.target.kind !== TOOL_KIND ||
    !rule.target.name ||
    !validEffect(rule.effect)
  ) {
    return null;
  }
  const principal = rule.principal;
  const sourceType = principal.source_type.trim().toLowerCase();
  const sourceValue = principal.source_value.trim();
  const subjectType = principal.subject_type.trim().toLowerCase();
  const subjectValue = principal.subject_value.trim();
  if (
    sourceType === SOURCE_CHANNEL &&
    (subjectType === SUBJECT_ALL || subjectType === SUBJECT_USER)
  ) {
    return {
      source_type: sourceType,
      source_value: sourceValue,
      subject_type: subjectType,
      subject_value: subjectType === SUBJECT_ALL ? "" : subjectValue,
      effect: rule.effect,
    };
  }
  return legacySubjectAccessRule(rule);
}

function legacySubjectAccessRule(rule: PolicyRule): McpAccessRule | null {
  const subject = rule.subject.trim();
  if (!subject) return null;
  if (subject === WILDCARD) {
    return {
      source_type: SOURCE_CHANNEL,
      source_value: "console",
      subject_type: SUBJECT_ALL,
      subject_value: "",
      effect: rule.effect,
    };
  }
  if (subject.startsWith("channel:")) {
    const rest = subject.slice("channel:".length);
    return {
      source_type: SOURCE_CHANNEL,
      source_value: rest || WILDCARD,
      subject_type: SUBJECT_ALL,
      subject_value: "",
      effect: rule.effect,
    };
  }
  if (subject.startsWith("user:")) {
    const user = subject.slice("user:".length);
    const isWildcardUser = user === WILDCARD;
    return {
      source_type: SOURCE_CHANNEL,
      source_value: "console",
      subject_type: isWildcardUser ? SUBJECT_ALL : SUBJECT_USER,
      subject_value: isWildcardUser ? "" : user,
      effect: rule.effect,
    };
  }
  return null;
}

function isToolDefaultRule(rule: PolicyRule): boolean {
  if (
    rule.condition !== null ||
    rule.target.kind !== TOOL_KIND ||
    rule.target.name === "" ||
    rule.target.name === WILDCARD ||
    !validEffect(rule.effect) ||
    rule.subject !== WILDCARD
  ) {
    return false;
  }
  const principal = rule.principal;
  const wildcardOrEmpty = (value: string) => value === "" || value === WILDCARD;
  return (
    wildcardOrEmpty(principal.source_type) &&
    wildcardOrEmpty(principal.source_value) &&
    wildcardOrEmpty(principal.subject_type) &&
    wildcardOrEmpty(principal.subject_value)
  );
}

function clientOverrideFromRule(rule: PolicyRule): McpAccessRule | null {
  if (rule.target.kind === WILDCARD && rule.target.name === WILDCARD) {
    if (rule.condition !== null || !validEffect(rule.effect)) return null;
    return legacySubjectAccessRule(rule);
  }
  if (rule.target.kind !== TOOL_KIND || rule.target.name !== WILDCARD) {
    return null;
  }
  return accessRuleFromRule(rule);
}

function toolDefaultFromRule(rule: PolicyRule): McpToolDefaultPolicy | null {
  if (!isToolDefaultRule(rule)) return null;
  return { tool_name: rule.target.name, effect: rule.effect };
}

function toolOverrideFromRule(rule: PolicyRule): McpToolAccessOverride | null {
  if (
    rule.target.kind !== TOOL_KIND ||
    rule.target.name === "" ||
    rule.target.name === WILDCARD ||
    isToolDefaultRule(rule)
  ) {
    return null;
  }
  const accessRule = accessRuleFromRule(rule);
  if (accessRule === null) return null;
  return { ...accessRule, tool_name: rule.target.name };
}
