// Port of security/tool_guard/utils.py. The config-file tier is
// supplied by the caller as a ToolGuardConfigLike (builder wiring
// reads config.json security.tool_guard and passes it in); env and
// defaults match Python priority exactly.
import { pythonRepr, type ToolGuardResult } from "./models.ts";

export interface ToolGuardConfigLike {
  guarded_tools?: string[] | null;
  denied_tools?: string[] | null;
  auto_denied_rules?: string[] | null;
}

export const DEFAULT_GUARDED_TOOLS: ReadonlySet<string> = new Set([
  "execute_shell_command",
  "read_file",
  "write_file",
  "edit_file",
  "append_file",
  "send_file_to_user",
  "view_text_file",
  "write_text_file",
]);

const DEFAULT_AUTO_DENIED_RULES: ReadonlySet<string> = new Set([
  "SAFETY_CHECKS_DESTRUCTIVE_COMMAND",
]);
const AUTO_DENY_OPT_OUT: ReadonlySet<string> = new Set([
  "none",
  "-",
  "off",
  "disable",
  "disabled",
]);

function envStr(name: string): string | null {
  const value = process.env[name];
  return value === undefined || value === "" ? null : value;
}

export function parseGuardedTokens(
  tokens: Iterable<string>,
): Set<string> | null {
  const normalized = new Set<string>();
  for (const item of tokens) {
    const trimmed = item?.trim();
    if (trimmed) normalized.add(trimmed);
  }
  if (normalized.size === 0) return new Set();
  const lowered = new Set([...normalized].map((s) => s.toLowerCase()));
  if (lowered.has("*") || lowered.has("all")) return null;
  if ([...lowered].every((s) => ["none", "off", "false", "0"].includes(s))) {
    return new Set();
  }
  return normalized;
}

export function resolveGuardedTools(
  userDefined?: Iterable<string> | null,
  cfg?: ToolGuardConfigLike | null,
): Set<string> | null {
  if (userDefined !== undefined && userDefined !== null) {
    return parseGuardedTokens(userDefined);
  }
  const raw = envStr("QWENPAW_TOOL_GUARD_TOOLS");
  if (raw !== null) {
    const normalized = raw.trim().toLowerCase();
    if (normalized === "*" || normalized === "all") return null;
    if (
      normalized === "" ||
      normalized === "none" ||
      normalized === "off" ||
      normalized === "false" ||
      normalized === "0"
    ) {
      return new Set();
    }
    return parseGuardedTokens(raw.split(","));
  }
  if (cfg && cfg.guarded_tools !== undefined && cfg.guarded_tools !== null) {
    return parseGuardedTokens(cfg.guarded_tools);
  }
  return new Set(DEFAULT_GUARDED_TOOLS);
}

export function resolveDeniedTools(
  userDefined?: Iterable<string> | null,
  cfg?: ToolGuardConfigLike | null,
): Set<string> {
  if (userDefined !== undefined && userDefined !== null) {
    return new Set(userDefined);
  }
  const raw = envStr("QWENPAW_TOOL_GUARD_DENIED_TOOLS");
  if (raw !== null) {
    return new Set(
      raw
        .split(",")
        .map((t) => t.trim())
        .filter((t) => t.length > 0),
    );
  }
  if (cfg && cfg.denied_tools && cfg.denied_tools.length > 0) {
    return new Set(cfg.denied_tools);
  }
  return new Set();
}

export function resolveAutoDeniedRules(
  userDefined?: Iterable<string> | null,
  cfg?: ToolGuardConfigLike | null,
): Set<string> {
  if (userDefined !== undefined && userDefined !== null) {
    return new Set(
      [...userDefined].map((r) => r.trim()).filter((r) => r.length > 0),
    );
  }
  const raw = envStr("QWENPAW_TOOL_GUARD_AUTO_DENIED_RULES");
  if (raw !== null) {
    const tokens = new Set(
      raw
        .split(",")
        .map((r) => r.trim())
        .filter((r) => r.length > 0),
    );
    if (tokens.size > 0 && [...tokens].every((r) => AUTO_DENY_OPT_OUT.has(r))) {
      return new Set();
    }
    return tokens;
  }
  if (cfg && cfg.auto_denied_rules && cfg.auto_denied_rules.length > 0) {
    return new Set(
      cfg.auto_denied_rules.map((r) => r.trim()).filter((r) => r.length > 0),
    );
  }
  return new Set(DEFAULT_AUTO_DENIED_RULES);
}

export function logFindings(toolName: string, result: ToolGuardResult): void {
  const high = new Set(["CRITICAL", "HIGH"]);
  for (const finding of result.findings) {
    const line =
      `[TOOL GUARD] ${finding.severity} | tool=${toolName} ` +
      `param=${finding.param_name ?? "*"} rule=${finding.rule_id} | ` +
      `${finding.description} | matched=${pythonRepr(finding.matched_value)}`;
    if (high.has(finding.severity)) console.warn(line);
    else console.info(line);
  }
  const summary =
    `[TOOL GUARD] Summary for tool '${toolName}': ` +
    `${result.findingsCount} finding(s), max_severity=${result.maxSeverity}, ` +
    `duration=${result.guard_duration_seconds.toFixed(3)}s`;
  if (high.has(result.maxSeverity)) console.warn(summary);
  else console.info(summary);
}
