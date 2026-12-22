// Port of security/skill_scanner/analyzers/pattern_analyzer.py:
// YAML-signature pattern matching with line-based matching and a
// multiline fallback for patterns that intentionally span newlines.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseYaml, type YamlValue } from "../../agents/skill-system/yaml.ts";
import {
  SEVERITIES,
  THREAT_CATEGORIES,
  type Finding,
  type Severity,
  type SkillFile,
  type ThreatCategory,
} from "./models.ts";
import { ScanPolicy } from "./scan-policy.ts";
import { compilePythonPattern } from "./python-regex.ts";
import { SCANNER_ASSET_DIR } from "./scan-policy.ts";

// Matches character-class contents so we can tell whether `\n` in a
// pattern is genuinely multiline vs. `[^\n]`.
const CHAR_CLASS_RE = /\[[^\]]*\]/g;
const DEFAULT_SIGNATURES_DIR = join(SCANNER_ASSET_DIR, "rules", "signatures");

export class SecurityRule {
  readonly id: string;
  readonly category: ThreatCategory;
  readonly severity: Severity;
  readonly patterns: string[];
  readonly excludePatterns: string[];
  readonly fileTypes: string[];
  readonly description: string;
  readonly remediation: string;
  readonly compiledPatterns: RegExp[];
  readonly compiledExcludePatterns: RegExp[];

  constructor(ruleData: Record<string, YamlValue>) {
    this.id = String(ruleData["id"]);
    const category = String(ruleData["category"]);
    if (!(THREAT_CATEGORIES as readonly string[]).includes(category)) {
      throw new Error(`unknown category ${category}`);
    }
    this.category = category as ThreatCategory;
    const severity = String(ruleData["severity"]);
    if (!(SEVERITIES as readonly string[]).includes(severity)) {
      throw new Error(`unknown severity ${severity}`);
    }
    this.severity = severity as Severity;
    this.patterns = (ruleData["patterns"] as YamlValue[]).map(String);
    const excludes = ruleData["exclude_patterns"];
    this.excludePatterns = Array.isArray(excludes) ? excludes.map(String) : [];
    const fileTypes = ruleData["file_types"];
    this.fileTypes = Array.isArray(fileTypes) ? fileTypes.map(String) : [];
    this.description = String(ruleData["description"]);
    this.remediation = String(ruleData["remediation"] ?? "");
    this.compiledPatterns = [];
    for (const pat of this.patterns) {
      const compiled = compilePythonPattern(pat);
      if (compiled === null) {
        console.warn(`Bad regex in rule ${this.id}: ${pat}`);
      } else {
        this.compiledPatterns.push(compiled);
      }
    }
    this.compiledExcludePatterns = [];
    for (const pat of this.excludePatterns) {
      const compiled = compilePythonPattern(pat);
      if (compiled === null) {
        console.warn(`Bad exclude regex in rule ${this.id}: ${pat}`);
      } else {
        this.compiledExcludePatterns.push(compiled);
      }
    }
  }

  matchesFileType(fileType: string): boolean {
    if (this.fileTypes.length === 0) return true;
    return this.fileTypes.includes(fileType);
  }

  scanContent(
    content: string,
    filePath: string | null,
  ): Array<{
    lineNumber: number;
    lineContent: string;
    matchedPattern: string;
    matchedText: string;
    filePath: string | null;
  }> {
    const matches: Array<{
      lineNumber: number;
      lineContent: string;
      matchedPattern: string;
      matchedText: string;
      filePath: string | null;
    }> = [];
    const lines = content.split("\n");

    // Pass 1: line-based matching (fast)
    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx] as string;
      const lineNum = idx + 1;
      const excluded = this.compiledExcludePatterns.some((ep) => {
        ep.lastIndex = 0;
        return ep.test(line);
      });
      if (excluded) continue;
      for (const pattern of this.compiledPatterns) {
        pattern.lastIndex = 0;
        const m = pattern.exec(line);
        if (m) {
          matches.push({
            lineNumber: lineNum,
            lineContent: line.trim(),
            matchedPattern: pattern.source,
            matchedText: m[0] as string,
            filePath,
          });
        }
      }
    }

    // Pass 2: multiline patterns
    for (const pattern of this.compiledPatterns) {
      const stripped = pattern.source.replace(CHAR_CLASS_RE, "");
      if (!stripped.includes("\\n")) continue;
      pattern.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = pattern.exec(content)) !== null) {
        const matchedText = m[0] as string;
        const excluded = this.compiledExcludePatterns.some((ep) => {
          ep.lastIndex = 0;
          return ep.test(matchedText);
        });
        if (!excluded) {
          const startLine = content.slice(0, m.index).split("\n").length;
          const snippetLine = lines[startLine - 1];
          matches.push({
            lineNumber: startLine,
            lineContent: snippetLine !== undefined ? snippetLine.trim() : "",
            matchedPattern: pattern.source,
            matchedText: [...matchedText].slice(0, 200).join(""),
            filePath,
          });
        }
        if (m[0].length === 0) pattern.lastIndex += 1;
      }
    }

    return matches;
  }
}

export class RuleLoader {
  readonly rulesPath: string;
  rules: SecurityRule[] = [];
  rulesById = new Map<string, SecurityRule>();
  rulesByCategory = new Map<ThreatCategory, SecurityRule[]>();

  constructor(rulesPath: string | null = null) {
    this.rulesPath = rulesPath ?? DEFAULT_SIGNATURES_DIR;
  }

  loadRules(): SecurityRule[] {
    const path = this.rulesPath;
    let raw: YamlValue[];
    let isDir: boolean;
    try {
      isDir = statSync(path).isDirectory();
    } catch {
      isDir = false;
    }
    if (isDir) {
      const all: YamlValue[] = [];
      const files = readdirSync(path)
        .filter((f) => f.endsWith(".yaml"))
        .sort();
      for (const file of files) {
        const yamlFile = join(path, file);
        let data: YamlValue;
        try {
          data = parseYaml(readFileSync(yamlFile, "utf8"));
        } catch (exc) {
          throw new Error(`Failed to load ${yamlFile}: ${String(exc)}`, {
            cause: exc,
          });
        }
        if (!Array.isArray(data)) {
          throw new Error(`Expected list in ${yamlFile}`);
        }
        all.push(...data);
      }
      raw = all;
    } else {
      let data: YamlValue;
      try {
        data = parseYaml(readFileSync(path, "utf8"));
      } catch (exc) {
        throw new Error(`Failed to load ${path}: ${String(exc)}`, {
          cause: exc,
        });
      }
      if (!Array.isArray(data)) {
        throw new Error(`Expected list in ${path}`);
      }
      raw = data;
    }

    this.rules = [];
    this.rulesById = new Map();
    this.rulesByCategory = new Map();

    for (const entry of raw) {
      try {
        const rule = new SecurityRule(entry as Record<string, YamlValue>);
        this.rules.push(rule);
        this.rulesById.set(rule.id, rule);
        const list = this.rulesByCategory.get(rule.category) ?? [];
        list.push(rule);
        this.rulesByCategory.set(rule.category, list);
      } catch (exc) {
        const id =
          entry !== null && typeof entry === "object" && !Array.isArray(entry)
            ? String((entry as Record<string, YamlValue>)["id"] ?? "?")
            : "?";
        console.warn(`Skipping rule ${id}: ${String(exc)}`);
      }
    }

    return this.rules;
  }

  getRule(ruleId: string): SecurityRule | undefined {
    return this.rulesById.get(ruleId);
  }

  getRulesForFileType(fileType: string): SecurityRule[] {
    return this.rules.filter((r) => r.matchesFileType(fileType));
  }

  getRulesForCategory(category: ThreatCategory): SecurityRule[] {
    return this.rulesByCategory.get(category) ?? [];
  }
}

export interface AnalyzerContext {
  policy: ScanPolicy;
}

export class PatternAnalyzer {
  readonly name: string = "pattern";
  readonly policy: ScanPolicy;
  private readonly rules: SecurityRule[];
  private readonly rulesByFileType = new Map<string, SecurityRule[]>();

  constructor(
    rulesPath: string | null = null,
    policy: ScanPolicy | null = null,
  ) {
    this.policy = policy ?? ScanPolicy.default();
    const loader = new RuleLoader(rulesPath);
    this.rules = loader.loadRules();
    console.debug(`PatternAnalyzer loaded ${this.rules.length} rules`);
  }

  analyze(
    _skillDir: string,
    files: SkillFile[],
    _skillName?: string,
  ): Finding[] {
    const findings: Finding[] = [];
    const skipInDocs = this.policy.ruleScoping.skipInDocs;

    for (const sf of files) {
      const content = sf.readContent();
      if (!content) continue;

      const isDoc = this.policy.isDocPath(sf.relativePath);
      const applicable = this.getRules(sf.fileType);
      for (const rule of applicable) {
        if (this.policy.isRuleDisabled(rule.id)) continue;
        if (isDoc && skipInDocs.has(rule.id)) continue;
        if (this.policy.ruleScoping.codeOnly.has(rule.id)) {
          if (
            sf.fileType !== "python" &&
            sf.fileType !== "bash" &&
            sf.fileType !== "javascript" &&
            sf.fileType !== "typescript"
          ) {
            continue;
          }
        }

        const matches = rule.scanContent(content, sf.relativePath);
        for (const match of matches) {
          let severity = rule.severity;
          const override = this.policy.getSeverityOverride(rule.id);
          if (
            override &&
            (SEVERITIES as readonly string[]).includes(override)
          ) {
            severity = override as Severity;
          }
          findings.push({
            id: `${rule.id}:${sf.relativePath}:${match.lineNumber}`,
            ruleId: rule.id,
            category: rule.category,
            severity,
            title: rule.description,
            description: rule.description,
            filePath: sf.relativePath,
            lineNumber: match.lineNumber,
            snippet: match.lineContent,
            remediation: rule.remediation,
            analyzer: this.name,
            metadata: {
              matched_pattern: match.matchedPattern,
              matched_text: match.matchedText,
            },
          });
        }
      }
    }

    const filtered = findings.filter((f) => !this.isKnownTestCredential(f));
    if (this.policy.ruleScoping.dedupeDuplicateFindings) {
      return PatternAnalyzer.dedupeFindings(filtered);
    }
    return filtered;
  }

  private isKnownTestCredential(finding: Finding): boolean {
    if (finding.category !== "hardcoded_secrets") return false;
    const snippet = (finding.snippet ?? "").toLowerCase();
    for (const cred of this.policy.credentials.knownTestValues) {
      if (snippet.includes(cred.toLowerCase())) return true;
    }
    for (const marker of this.policy.credentials.placeholderMarkers) {
      if (snippet.includes(marker.toLowerCase())) return true;
    }
    return false;
  }

  static dedupeFindings(findings: Finding[]): Finding[] {
    const seen = new Set<string>();
    const unique: Finding[] = [];
    for (const f of findings) {
      const key = `${f.ruleId}:${f.filePath}:${f.lineNumber}`;
      if (!seen.has(key)) {
        seen.add(key);
        unique.push(f);
      }
    }
    return unique;
  }

  private getRules(fileType: string): SecurityRule[] {
    let cached = this.rulesByFileType.get(fileType);
    if (!cached) {
      cached = this.rules.filter((r) => r.matchesFileType(fileType));
      this.rulesByFileType.set(fileType, cached);
    }
    return cached;
  }
}

export function defaultRulesPathExists(): boolean {
  return existsSync(DEFAULT_SIGNATURES_DIR);
}
