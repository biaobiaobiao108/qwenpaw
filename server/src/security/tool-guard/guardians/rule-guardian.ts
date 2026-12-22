// Port of guardians/rule_guardian.py: YAML regex rules, shared
// safety findings, and TOOL_CMD_DANGEROUS_RM workspace enhancement.
// Python regexes compile to JS after (?P<name> -> (?<name>; rule
// YAML ships byte-identical under ../rules/.
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  GuardFinding,
  type GuardSeverity,
  type GuardThreatCategory,
} from "../models.ts";
import { searchRulePattern } from "../outbound-shell.ts";
import {
  classifyDestructiveCommand,
  isPathOutsideBoundary,
} from "../safety-checks.ts";
import { expandPathToken, resolvePath, shlexSplit } from "../shell-words.ts";
import { resourceRoot } from "../../../config/resource-root.ts";
import {
  guardianConfig,
  resolveProjectDirs,
  resolveWorkspaceRoot,
  type CustomGuardRuleConfig,
  type GuardianContext,
} from "./context.ts";

const DEFAULT_RULES_DIR = join(
  resourceRoot(),
  "security",
  "tool-guard",
  "rules",
);
const DEFAULT_RULE_FILES = ["dangerous_shell_commands.yaml"];

const RE_COMMENT = /^\s*#/;
const RE_RM_COMMAND = /^\s*(?:rm|del)\b|^\s*Remove-Item\b/i;
const RE_RM_TOKEN = /^(?:rm|del|Remove-Item)$/i;

const RM_ESCAPE_PATTERNS: Array<[RegExp, string]> = [
  [/\$\([^)]*rm[^)]*\)/gi, "rm"],
  [/`[^`]*rm[^`]*`/gi, "rm"],
  [/[/\\](?:usr[/\\])?s?bin[/\\]rm\b/gi, "rm"],
  [/\\+rm\b/gi, "rm"],
  [/\b(?:command|env)\s+rm\b/gi, "rm"],
];
const RM_DETECTION_ONLY_PATTERNS: Array<[RegExp, string]> = [
  [/\$\{[^}]*rm[^}]*\}/gi, "rm"],
];

function getWorkspaceRoot(ctx?: GuardianContext | null): string {
  return resolveWorkspaceRoot(ctx);
}

function normalizePath(rawPath: string, ctx?: GuardianContext | null): string {
  try {
    const expanded = expandPathToken(rawPath);
    const abs =
      expanded.startsWith("/") || /^[A-Za-z]:/.test(expanded)
        ? expanded
        : join(getWorkspaceRoot(ctx), expanded);
    return resolvePath(abs);
  } catch {
    return join(getWorkspaceRoot(ctx), rawPath);
  }
}

function isOutsideWorkspace(
  absPath: string,
  ctx?: GuardianContext | null,
  pathIsResolved = false,
): boolean {
  try {
    let resolvedPath: string;
    if (pathIsResolved) {
      resolvedPath = absPath;
    } else {
      try {
        resolvedPath = resolvePath(absPath);
      } catch {
        return true;
      }
    }
    const boundaries: string[] = [resolvePath(getWorkspaceRoot(ctx))];
    for (const d of resolveProjectDirs(ctx)) boundaries.push(d);
    for (const boundary of boundaries) {
      if (
        !isPathOutsideBoundary(resolvedPath, boundary, {
          cwdIsResolved: true,
          pathIsResolved: true,
        })
      )
        return false;
    }
    return true;
  } catch {
    return true;
  }
}

export function extractRmTargets(command: string): string[] {
  const normalized = command.trim();
  if (RE_COMMENT.test(normalized)) return [];
  const parts: string[] = [];
  let current: string[] = [];
  let inQuote: string | null = null;
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i] as string;
    if ((ch === '"' || ch === "'") && (i === 0 || normalized[i - 1] !== "\\")) {
      if (inQuote === null) inQuote = ch;
      else if (inQuote === ch) inQuote = null;
      current.push(ch);
    } else if ((ch === "|" || ch === ";" || ch === "&") && inQuote === null) {
      if (current.length) {
        parts.push(current.join("").trim());
        current = [];
      }
      while (
        i + 1 < normalized.length &&
        (normalized[i + 1] === "|" ||
          normalized[i + 1] === ";" ||
          normalized[i + 1] === "&")
      )
        i += 1;
    } else {
      current.push(ch);
    }
  }
  if (current.length) parts.push(current.join("").trim());

  let rmPart: string | null = null;
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    let detectionPart = trimmed;
    for (const [pat, rep] of RM_ESCAPE_PATTERNS)
      detectionPart = detectionPart.replace(pat, rep);
    for (const [pat, rep] of RM_DETECTION_ONLY_PATTERNS)
      detectionPart = detectionPart.replace(pat, rep);
    if (RE_RM_COMMAND.test(detectionPart)) {
      let normalizedPart = trimmed;
      for (const [pat, rep] of RM_ESCAPE_PATTERNS)
        normalizedPart = normalizedPart.replace(pat, rep);
      rmPart = normalizedPart;
      break;
    }
  }
  if (rmPart === null) return [];

  let tokens: string[];
  try {
    tokens = shlexSplit(rmPart, true);
  } catch {
    tokens = rmPart.split(/\s+/).filter((s) => s !== "");
  }

  const targets: string[] = [];
  let foundRm = false;
  for (const token of tokens) {
    if (RE_RM_TOKEN.test(token)) {
      foundRm = true;
      continue;
    }
    if (!foundRm) continue;
    if (token.startsWith("-")) continue;
    if (["|", "||", "&&", ";", ">", ">>", "<", "&"].includes(token)) break;
    targets.push(token);
  }
  return targets;
}

export function checkRmTargetsOutsideWorkspace(
  command: string,
  ctx?: GuardianContext | null,
): [boolean, string[]] {
  const targets = extractRmTargets(command);
  if (!targets.length) return [false, []];
  const outside: string[] = [];
  for (const target of targets) {
    try {
      const absPath = normalizePath(target, ctx);
      if (isOutsideWorkspace(absPath, ctx, true))
        outside.push(`${target} \u2192 ${absPath}`);
    } catch {
      outside.push(`${target} \u2192 (could not resolve)`);
    }
  }
  return [outside.length > 0, outside];
}

export interface GuardRuleData {
  id: string;
  tools?: string[];
  tool?: string | string[] | undefined;
  params?: string[];
  param?: string | string[] | undefined;
  category: string;
  severity: string;
  patterns?: string[];
  exclude_patterns?: string[];
  excludePatterns?: string[];
  description?: string;
  remediation?: string;
}

function toJsRegexSource(pat: string): string {
  return pat.replace(/\(\?P<([A-Za-z_][A-Za-z0-9_]*)>/g, "(?<$1>");
}

export class GuardRule {
  readonly id: string;
  readonly tools: string[];
  readonly params: string[];
  readonly category: GuardThreatCategory;
  readonly severity: GuardSeverity;
  readonly patterns: string[];
  readonly excludePatterns: string[];
  readonly description: string;
  readonly remediation: string;
  readonly compiledPatterns: RegExp[] = [];
  readonly compiledExclude: RegExp[] = [];

  constructor(data: GuardRuleData) {
    this.id = data.id;
    const rawTool = data.tool ?? data.tools ?? [];
    this.tools =
      typeof rawTool === "string"
        ? rawTool
          ? [rawTool]
          : []
        : [...(rawTool ?? [])];
    const rawParams = data.param ?? data.params ?? [];
    this.params =
      typeof rawParams === "string"
        ? rawParams
          ? [rawParams]
          : []
        : [...(rawParams ?? [])];
    this.category = data.category as GuardThreatCategory;
    this.severity = data.severity as GuardSeverity;
    this.patterns = data.patterns ?? [];
    this.excludePatterns = data.exclude_patterns ?? data.excludePatterns ?? [];
    this.description = data.description ?? "";
    this.remediation = data.remediation ?? "";
    for (const pat of this.patterns) {
      try {
        this.compiledPatterns.push(new RegExp(toJsRegexSource(pat), "gi"));
      } catch (exc) {
        console.warn(
          `Bad regex in guard rule ${this.id}: ${exc instanceof Error ? exc.message : String(exc)}`,
        );
      }
    }
    for (const pat of this.excludePatterns) {
      try {
        this.compiledExclude.push(new RegExp(toJsRegexSource(pat), "gi"));
      } catch (exc) {
        console.warn(
          `Bad exclude regex in guard rule ${this.id}: ${exc instanceof Error ? exc.message : String(exc)}`,
        );
      }
    }
  }

  appliesToTool(toolName: string): boolean {
    return this.tools.length === 0 || this.tools.includes(toolName);
  }

  appliesToParam(paramName: string): boolean {
    return this.params.length === 0 || this.params.includes(paramName);
  }

  match(
    value: string,
    cwd?: string | null,
    ctx?: GuardianContext | null,
  ): [RegExpExecArray | null, string | null] {
    for (const ep of this.compiledExclude) {
      ep.lastIndex = 0;
      if (ep.test(value)) {
        ep.lastIndex = 0;
        return [null, null];
      }
      ep.lastIndex = 0;
    }
    for (let i = 0; i < this.compiledPatterns.length; i++) {
      const pattern = this.compiledPatterns[i] as RegExp;
      pattern.lastIndex = 0;
      const m = searchRulePattern(pattern, value, {
        cwd: cwd ?? null,
        workspaceRoot: getWorkspaceRoot(ctx),
      });
      pattern.lastIndex = 0;
      if (m) return [m, this.patterns[i] ?? pattern.source];
    }
    return [null, null];
  }
}

export function loadRulesFromYaml(yamlPath: string): GuardRule[] {
  try {
    const data = Bun.YAML.parse(readFileSync(yamlPath, "utf8")) as unknown;
    if (!Array.isArray(data)) {
      console.warn(`Expected a list in ${yamlPath}, got ${typeof data}`);
      return [];
    }
    const rules: GuardRule[] = [];
    for (const item of data) {
      if (!item || typeof item !== "object") continue;
      try {
        rules.push(new GuardRule(item as GuardRuleData));
      } catch (exc) {
        console.warn(
          `Skipping invalid rule ${(item as { id?: string }).id ?? "<no id>"} in ${yamlPath}: ${exc instanceof Error ? exc.message : String(exc)}`,
        );
      }
    }
    return rules;
  } catch (exc) {
    console.warn(
      `Failed to load guard rules from ${yamlPath}: ${exc instanceof Error ? exc.message : String(exc)}`,
    );
    return [];
  }
}

export function loadRulesFromDirectory(
  rulesDir?: string | null,
  ruleFiles?: string[] | null,
): GuardRule[] {
  const directory = rulesDir ?? DEFAULT_RULES_DIR;
  let isDir: boolean;
  try {
    isDir = statSync(directory).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) {
    console.warn(`Guard rules directory not found: ${directory}`);
    return [];
  }
  let yamlFiles: string[];
  if (ruleFiles !== undefined && ruleFiles !== null) {
    yamlFiles = ruleFiles.map((f) => join(directory, f));
  } else if (rulesDir !== undefined && rulesDir !== null) {
    const all = readdirSync(directory).filter(
      (f) => f.endsWith(".yaml") || f.endsWith(".yml"),
    );
    yamlFiles = [
      ...all.filter((f) => f.endsWith(".yaml")).sort(),
      ...all.filter((f) => f.endsWith(".yml")).sort(),
    ].map((f) => join(directory, f));
  } else {
    yamlFiles = DEFAULT_RULE_FILES.map((f) => join(directory, f));
  }
  const rules: GuardRule[] = [];
  for (const yamlFile of yamlFiles) {
    if (existsSync(yamlFile)) rules.push(...loadRulesFromYaml(yamlFile));
    else console.warn(`Guard rule file not found: ${yamlFile}`);
  }
  return rules;
}

function loadConfigRules(
  ctx?: GuardianContext | null,
): [GuardRule[], Set<string>] {
  const cfg = guardianConfig(ctx)?.toolGuard;
  if (!cfg) return [[], new Set()];
  const disabled = new Set(cfg.disabled_rules ?? []);
  const custom: GuardRule[] = [];
  for (const rc of cfg.custom_rules ?? []) {
    try {
      custom.push(guardRuleFromConfig(rc));
    } catch (exc) {
      console.warn(
        `Skipping invalid custom rule '${rc.id}': ${exc instanceof Error ? exc.message : String(exc)}`,
      );
    }
  }
  return [custom, disabled];
}

function guardRuleFromConfig(rc: CustomGuardRuleConfig): GuardRule {
  return new GuardRule({
    id: rc.id,
    tools: rc.tools ?? [],
    tool: rc.tool,
    params: rc.params ?? [],
    param: rc.param,
    category: rc.category,
    severity: rc.severity,
    patterns: rc.patterns ?? [],
    exclude_patterns: rc.exclude_patterns ?? rc.excludePatterns ?? [],
    description: rc.description ?? "",
    remediation: rc.remediation ?? "",
  });
}

function sharedSafetyFindings(
  toolName: string,
  params: Record<string, unknown>,
  guardianName: string,
  ctx?: GuardianContext | null,
): GuardFinding[] {
  if (toolName !== "execute_shell_command") return [];
  const findings: GuardFinding[] = [];
  for (const [paramName, paramValue] of Object.entries(params)) {
    if (paramName !== "command" && !paramName.includes("command")) continue;
    const valueStr =
      paramValue === null || paramValue === undefined ? "" : String(paramValue);
    if (!valueStr) continue;
    const kind = classifyDestructiveCommand(valueStr, {
      workspaceRoot: getWorkspaceRoot(ctx),
    });
    if (kind === null) continue;
    let ruleId: string;
    let title: string;
    let remediation: string;
    if (kind === "catastrophic") {
      ruleId = "SAFETY_CHECKS_DESTRUCTIVE_COMMAND";
      title = "[CRITICAL] Catastrophic command matched shared safety check";
      remediation =
        "Do not run catastrophic shell commands (e.g. recursive delete of system roots, mkfs, dd).";
    } else {
      ruleId = "SAFETY_CHECKS_SYSTEM_POWER";
      title = "[CRITICAL] System power command matched shared safety check";
      remediation = "Confirm before running shutdown/reboot/halt/poweroff.";
    }
    findings.push(
      new GuardFinding({
        id: `GUARD-${randomUUID().replaceAll("-", "")}`,
        rule_id: ruleId,
        category: "resource_abuse",
        severity: "CRITICAL",
        title,
        description:
          "Shared safety_checks.classify_destructive_command matched " +
          `parameter '${paramName}' of tool '${toolName}' (${kind}).`,
        tool_name: toolName,
        param_name: paramName,
        matched_value: valueStr.slice(0, 200),
        remediation,
        guardian: guardianName,
      }),
    );
  }
  return findings;
}

export class SharedSafetyToolGuardian {
  readonly name = "shared_safety_tool_guardian";
  readonly alwaysRun = true;
  private readonly ctx: GuardianContext | null;
  constructor(ctx?: GuardianContext | null) {
    this.ctx = ctx ?? null;
  }
  guard(toolName: string, params: Record<string, unknown>): GuardFinding[] {
    return sharedSafetyFindings(toolName, params, this.name, this.ctx);
  }
}

export class RuleBasedToolGuardian {
  readonly name = "rule_based_tool_guardian";
  readonly alwaysRun = false;
  private readonly rulesDir: string | null;
  private readonly extraRules: GuardRule[];
  private rules: GuardRule[] = [];
  private readonly ctx: GuardianContext | null;

  constructor(
    opts: {
      rulesDir?: string | null;
      extraRules?: GuardRule[];
      ctx?: GuardianContext | null;
    } = {},
  ) {
    this.ctx = opts.ctx ?? null;
    this.rulesDir = opts.rulesDir ?? null;
    this.extraRules = opts.extraRules ? [...opts.extraRules] : [];
    this.loadAllRules();
  }

  private loadAllRules(): void {
    const builtin = loadRulesFromDirectory(this.rulesDir);
    const [custom, disabled] = loadConfigRules(this.ctx);
    const merged = [...builtin, ...this.extraRules, ...custom];
    this.rules = merged.filter((r) => !disabled.has(r.id));
  }

  reload(): void {
    this.loadAllRules();
    console.info(`Reloaded guard rules: ${this.rules.length} active`);
  }

  get rulesList(): GuardRule[] {
    return [...this.rules];
  }

  get ruleCount(): number {
    return this.rules.length;
  }

  guard(toolName: string, params: Record<string, unknown>): GuardFinding[] {
    const findings: GuardFinding[] = [];
    const applicable = this.rules.filter((r) => r.appliesToTool(toolName));
    if (!applicable.length) return findings;
    for (const [paramName, paramValue] of Object.entries(params)) {
      const valueStr =
        paramValue === null || paramValue === undefined
          ? ""
          : String(paramValue);
      if (!valueStr) continue;
      for (const rule of applicable) {
        if (!rule.appliesToParam(paramName)) continue;
        const cwdRaw = params["cwd"];
        const cwd = typeof cwdRaw === "string" ? cwdRaw : null;
        const [m, patternStr] = rule.match(valueStr, cwd, this.ctx);
        if (!m) continue;
        const start = Math.max(0, m.index - 40);
        const end = Math.min(valueStr.length, m.index + m[0].length + 40);
        const snippet = valueStr.slice(start, end);
        let description = `Rule ${rule.id} matched parameter '${paramName}' of tool '${toolName}'.`;
        let remediation = rule.remediation;
        const metadata: Record<string, unknown> = {};
        if (
          rule.id === "TOOL_CMD_DANGEROUS_RM" &&
          toolName === "execute_shell_command" &&
          paramName === "command"
        ) {
          const [hasOutside, outsidePaths] = checkRmTargetsOutsideWorkspace(
            valueStr,
            this.ctx,
          );
          if (hasOutside) {
            const outsideList = outsidePaths
              .map((p) => `  \u2022 ${p}`)
              .join("\n");
            description += `\n\n\u4ee5\u4e0b\u6587\u4ef6\u4f4d\u4e8e\u5de5\u4f5c\u533a\u5916 Files outside workspace:\n${outsideList}`;
            remediation =
              `${remediation}\n\n` +
              "\u26a0\ufe0f  \u8b66\u544a\uff1a\u68c0\u6d4b\u5230\u5de5\u4f5c\u533a\u5916\u6587\u4ef6\uff0c\u8bf7\u8c28\u614e\u786e\u8ba4\uff01\n" +
              "\u26a0\ufe0f  Warning: Files outside workspace detected!\n\n" +
              `\u4ee5\u4e0b\u6587\u4ef6\u4f4d\u4e8e\u5de5\u4f5c\u533a\u5916 Files outside workspace:\n${outsideList}\n\n` +
              "\u26a0\ufe0f  \u5220\u9664\u5de5\u4f5c\u533a\u5916\u6587\u4ef6\u53ef\u80fd\u5bfc\u81f4\u7cfb\u7edf\u6587\u4ef6\u4e22\u5931\u6216\u6570\u636e\u635f\u574f\uff0c\u8bf7\u4ed4\u7ec6\u786e\u8ba4\u8def\u5f84\u3002\n" +
              "\u26a0\ufe0f  Deleting files outside workspace may cause data loss. Verify paths carefully.\n" +
              "\u274c \u5982\u4e0d\u786e\u5b9a\u6216\u975e\u9884\u671f\u5220\u9664\uff0c\u8bf7\u62d2\u7edd\u672c\u6b21\u64cd\u4f5c\u3002\n" +
              "\u274c If unsure or unexpected, please reject this operation.";
            metadata["custom_hint"] = {
              type: "outside_workspace",
              files: outsidePaths,
              messages: [
                "\u26a0\ufe0f  \u8b66\u544a\uff1a\u68c0\u6d4b\u5230\u5de5\u4f5c\u533a\u5916\u6587\u4ef6\uff0c\u8bf7\u8c28\u614e\u786e\u8ba4\uff01",
                "\u26a0\ufe0f  Warning: Files outside workspace detected!\n\n",
                `\u4ee5\u4e0b\u6587\u4ef6\u4f4d\u4e8e\u5de5\u4f5c\u533a\u5916 Files outside workspace:\n${outsideList}\n\n`,
                "\u26a0\ufe0f  \u5220\u9664\u5de5\u4f5c\u533a\u5916\u6587\u4ef6\u53ef\u80fd\u5bfc\u81f4\u7cfb\u7edf\u6587\u4ef6\u4e22\u5931\u6216\u6570\u636e\u635f\u574f\uff0c\u8bf7\u4ed4\u7ec6\u786e\u8ba4\u8def\u5f84\u3002",
                "\u26a0\ufe0f  Deleting files outside workspace may cause data loss. Verify paths carefully.\n\n",
                "\u274c \u5982\u4e0d\u786e\u5b9a\u6216\u975e\u9884\u671f\u5220\u9664\uff0c\u8bf7\u62d2\u7edd\u672c\u6b21\u64cd\u4f5c\u3002",
                "\u274c If unsure or unexpected, please reject this operation.",
              ],
            };
          } else {
            remediation =
              `${remediation}\n\n` +
              "\u{1f4a1}  \u63d0\u793a\uff1a\u8bf7\u786e\u8ba4\u5220\u9664\u7684\u6587\u4ef6\u4f4d\u7f6e\u548c\u5185\u5bb9\u3002" +
              "\u{1f4a1} Reminder: Please verify file location and content.\n\n" +
              "\u274c \u5982\u4e0d\u786e\u5b9a\uff0c\u8bf7\u62d2\u7edd\u672c\u6b21\u5220\u9664\u3002" +
              "\u274c If unsure, please reject this operation.";
            metadata["custom_hint"] = {
              type: "general_reminder",
              messages: [
                "\u{1f4a1}  \u63d0\u793a\uff1a\u8bf7\u786e\u8ba4\u5220\u9664\u7684\u6587\u4ef6\u4f4d\u7f6e\u548c\u5185\u5bb9\u3002",
                "\u{1f4a1} Reminder: Please verify file location and content.",
                "\u274c \u5982\u4e0d\u786e\u5b9a\uff0c\u8bf7\u62d2\u7edd\u672c\u6b21\u5220\u9664\u3002",
                "\u274c If unsure, please reject this operation.",
              ],
            };
          }
        }
        findings.push(
          new GuardFinding({
            id: `GUARD-${randomUUID().replaceAll("-", "")}`,
            rule_id: rule.id,
            category: rule.category,
            severity: rule.severity,
            title: `[${rule.severity}] ${rule.description}`,
            description,
            tool_name: toolName,
            param_name: paramName,
            matched_value: m[0],
            matched_pattern: patternStr,
            snippet,
            remediation,
            guardian: this.name,
            metadata,
          }),
        );
      }
    }
    return findings;
  }
}
