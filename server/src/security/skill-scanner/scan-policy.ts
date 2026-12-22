// Port of security/skill_scanner/scan_policy.py: org-customisable
// allowlists and rule scoping, loaded from the bundled default policy
// YAML (assets/skill-scanner/data/default_policy.yaml, byte-identical
// to the Python data) or a user YAML merged on top of the defaults.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseYaml, type YamlValue } from "../../agents/skill-system/yaml.ts";
import { compilePythonPattern } from "./python-regex.ts";

const MAX_PATTERN_LENGTH = 1000;

export const SCANNER_ASSET_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "assets",
  "skill-scanner",
);
const DEFAULT_POLICY_PATH = join(
  SCANNER_ASSET_DIR,
  "data",
  "default_policy.yaml",
);
const PRESET_POLICIES: Record<string, string> = {
  balanced: DEFAULT_POLICY_PATH,
};

function safeCompile(
  pattern: string,
  flags: string = "",
  maxLength: number = MAX_PATTERN_LENGTH,
): RegExp | null {
  if ([...pattern].length > maxLength) {
    console.warn(
      `Regex pattern too long (${[...pattern].length} chars), skipping: ${pattern.slice(0, 60)}...`,
    );
    return null;
  }
  try {
    const compiled = compilePythonPattern(pattern, flags);
    if (compiled === null) throw new Error("invalid pattern");
    return compiled;
  } catch (err) {
    console.warn(
      `Invalid regex pattern ${JSON.stringify(pattern)}: ${String(err)}`,
    );
    return null;
  }
}

export interface HiddenFilePolicy {
  benignDotfiles: Set<string>;
  benignDotdirs: Set<string>;
}

export interface RuleScopingPolicy {
  skillmdAndScriptsOnly: Set<string>;
  skipInDocs: Set<string>;
  codeOnly: Set<string>;
  docPathIndicators: Set<string>;
  docFilenamePatterns: string[];
  dedupeDuplicateFindings: boolean;
}

export interface CredentialPolicy {
  knownTestValues: Set<string>;
  placeholderMarkers: Set<string>;
}

export interface FileClassificationPolicy {
  inertExtensions: Set<string>;
  structuredExtensions: Set<string>;
  archiveExtensions: Set<string>;
  codeExtensions: Set<string>;
}

export interface FileLimitsPolicy {
  maxFileCount: number;
  maxFileSizeBytes: number;
  maxReferenceDepth: number;
  maxNameLength: number;
  maxDescriptionLength: number;
  minDescriptionLength: number;
}

export interface AnalysisThresholdsPolicy {
  minConfidencePct: number;
  maxRegexPatternLength: number;
}

export interface SeverityOverride {
  ruleId: string;
  severity: string;
  reason: string;
}

type Dict = Record<string, YamlValue>;

function asDict(v: YamlValue | undefined): Dict {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Dict)
    : {};
}
function asSet(v: YamlValue | undefined): Set<string> {
  return new Set(Array.isArray(v) ? v.map((x) => String(x)) : []);
}
function asList(v: YamlValue | undefined): string[] {
  return Array.isArray(v) ? v.map((x) => String(x)) : [];
}
function asNum(v: YamlValue | undefined, fallback: number): number {
  return typeof v === "number" ? v : fallback;
}
function asBool(v: YamlValue | undefined, fallback: boolean): boolean {
  return typeof v === "boolean" ? v : fallback;
}
function asStr(v: YamlValue | undefined, fallback: string): string {
  return typeof v === "string" ? v : fallback;
}

export class ScanPolicy {
  policyName: string;
  policyVersion: string;
  presetBase: string;
  hiddenFiles: HiddenFilePolicy;
  ruleScoping: RuleScopingPolicy;
  credentials: CredentialPolicy;
  fileClassification: FileClassificationPolicy;
  fileLimits: FileLimitsPolicy;
  analysisThresholds: AnalysisThresholdsPolicy;
  severityOverrides: SeverityOverride[];
  disabledRules: Set<string>;
  private docFnReCache: RegExp | null | undefined = undefined;

  constructor(partial: Partial<ScanPolicy> = {}) {
    this.policyName = partial.policyName ?? "default";
    this.policyVersion = partial.policyVersion ?? "1.0";
    this.presetBase = partial.presetBase ?? "balanced";
    this.hiddenFiles = partial.hiddenFiles ?? {
      benignDotfiles: new Set(),
      benignDotdirs: new Set(),
    };
    this.ruleScoping = partial.ruleScoping ?? {
      skillmdAndScriptsOnly: new Set(),
      skipInDocs: new Set(),
      codeOnly: new Set(),
      docPathIndicators: new Set(),
      docFilenamePatterns: [],
      dedupeDuplicateFindings: true,
    };
    this.credentials = partial.credentials ?? {
      knownTestValues: new Set(),
      placeholderMarkers: new Set(),
    };
    this.fileClassification = partial.fileClassification ?? {
      inertExtensions: new Set(),
      structuredExtensions: new Set(),
      archiveExtensions: new Set(),
      codeExtensions: new Set(),
    };
    this.fileLimits = partial.fileLimits ?? {
      maxFileCount: 100,
      maxFileSizeBytes: 5_242_880,
      maxReferenceDepth: 5,
      maxNameLength: 64,
      maxDescriptionLength: 1024,
      minDescriptionLength: 20,
    };
    this.analysisThresholds = partial.analysisThresholds ?? {
      minConfidencePct: 80,
      maxRegexPatternLength: 1000,
    };
    this.severityOverrides = partial.severityOverrides ?? [];
    this.disabledRules = partial.disabledRules ?? new Set();
  }

  getSeverityOverride(ruleId: string): string | null {
    for (const ovr of this.severityOverrides) {
      if (ovr.ruleId === ruleId) return ovr.severity;
    }
    return null;
  }

  isRuleDisabled(ruleId: string): boolean {
    return this.disabledRules.has(ruleId);
  }

  isDocPath(relPath: string): boolean {
    const parts = relPath.split("/").filter((p) => p !== "" && p !== ".");
    const indicators = this.ruleScoping.docPathIndicators;
    if (parts.some((p) => indicators.has(p.toLowerCase()))) return true;
    const docRe = this.compiledDocFilenameRe;
    if (docRe) {
      const base = parts[parts.length - 1] ?? "";
      const dot = base.lastIndexOf(".");
      const stem = dot > 0 ? base.slice(0, dot) : base;
      if (docRe.test(stem)) return true;
    }
    return false;
  }

  private get compiledDocFilenameRe(): RegExp | null {
    if (this.docFnReCache !== undefined) return this.docFnReCache;
    const patterns = this.ruleScoping.docFilenamePatterns;
    if (patterns.length === 0) {
      this.docFnReCache = null;
      return null;
    }
    const maxPatLen = this.analysisThresholds.maxRegexPatternLength;
    const valid: RegExp[] = [];
    for (const p of patterns) {
      const c = safeCompile(p, "i", maxPatLen);
      if (c) valid.push(c);
    }
    if (valid.length === 0) {
      this.docFnReCache = null;
      return null;
    }
    const combined = valid.map((c) => `(?:${c.source})`).join("|");
    const limit = maxPatLen * Math.max(valid.length, 1) + valid.length * 4;
    this.docFnReCache = safeCompile(combined, "i", limit);
    return this.docFnReCache;
  }

  static default(): ScanPolicy {
    if (existsSync(DEFAULT_POLICY_PATH)) {
      return ScanPolicy.fromYaml(DEFAULT_POLICY_PATH);
    }
    return new ScanPolicy();
  }

  static fromPreset(name: string): ScanPolicy {
    const lower = name.toLowerCase();
    const path = PRESET_POLICIES[lower];
    if (!path) {
      throw new Error(
        `Unknown preset '${name}'. Available: ${Object.keys(PRESET_POLICIES).sort().join(", ")}`,
      );
    }
    return ScanPolicy.fromYaml(path);
  }

  static presetNames(): string[] {
    return Object.keys(PRESET_POLICIES).sort();
  }

  static fromYaml(path: string): ScanPolicy {
    if (!existsSync(path)) {
      throw new Error(`Policy file not found: ${path}`);
    }
    const raw = asDict(parseYaml(readFileSync(path, "utf8")));
    const isDefault = resolve(path) === resolve(DEFAULT_POLICY_PATH);
    if (isDefault) return ScanPolicy.fromDict(raw);
    const merged = ScanPolicy.deepMerge(ScanPolicy.loadDefaultRaw(), raw);
    return ScanPolicy.fromDict(merged);
  }

  toYaml(path: string): void {
    const data = this.toDict();
    const header =
      "# QwenPaw Skill Scanner \u2013 Scan Policy\n" +
      "# Customise this file to match your organisation's security bar.\n" +
      "# Only include sections you want to override; omitted sections\n" +
      "# will use the built-in defaults.\n\n";
    writeFileSync(path, header + dumpYaml(data), "utf8");
  }

  private static loadDefaultRaw(): Dict {
    if (existsSync(DEFAULT_POLICY_PATH)) {
      return asDict(parseYaml(readFileSync(DEFAULT_POLICY_PATH, "utf8")));
    }
    return {};
  }

  private static deepMerge(base: Dict, override: Dict): Dict {
    const result: Dict = { ...base };
    for (const [key, val] of Object.entries(override)) {
      const existing = result[key];
      if (
        existing !== undefined &&
        existing !== null &&
        typeof existing === "object" &&
        !Array.isArray(existing) &&
        val !== null &&
        typeof val === "object" &&
        !Array.isArray(val)
      ) {
        result[key] = ScanPolicy.deepMerge(existing as Dict, val as Dict);
      } else {
        result[key] = val as YamlValue;
      }
    }
    return result;
  }

  static fromDict(d: Dict): ScanPolicy {
    const hf = asDict(d["hidden_files"]);
    const rs = asDict(d["rule_scoping"]);
    const cr = asDict(d["credentials"]);
    const fc = asDict(d["file_classification"]);
    const fl = asDict(d["file_limits"]);
    const at = asDict(d["analysis_thresholds"]);
    const overrides = Array.isArray(d["severity_overrides"])
      ? (d["severity_overrides"] as YamlValue[]).map((ovr) => {
          const o = asDict(ovr);
          return {
            ruleId: asStr(o["rule_id"], ""),
            severity: asStr(o["severity"], ""),
            reason: asStr(o["reason"], ""),
          };
        })
      : [];
    return new ScanPolicy({
      policyName: asStr(d["policy_name"], "default"),
      policyVersion: String(d["policy_version"] ?? "1.0"),
      presetBase: asStr(d["preset_base"], "balanced"),
      hiddenFiles: {
        benignDotfiles: asSet(hf["benign_dotfiles"]),
        benignDotdirs: asSet(hf["benign_dotdirs"]),
      },
      ruleScoping: {
        skillmdAndScriptsOnly: asSet(rs["skillmd_and_scripts_only"]),
        skipInDocs: asSet(rs["skip_in_docs"]),
        codeOnly: asSet(rs["code_only"]),
        docPathIndicators: asSet(rs["doc_path_indicators"]),
        docFilenamePatterns: asList(rs["doc_filename_patterns"]),
        dedupeDuplicateFindings: asBool(rs["dedupe_duplicate_findings"], true),
      },
      credentials: {
        knownTestValues: asSet(cr["known_test_values"]),
        placeholderMarkers: asSet(cr["placeholder_markers"]),
      },
      fileClassification: {
        inertExtensions: asSet(fc["inert_extensions"]),
        structuredExtensions: asSet(fc["structured_extensions"]),
        archiveExtensions: asSet(fc["archive_extensions"]),
        codeExtensions: asSet(fc["code_extensions"]),
      },
      fileLimits: {
        maxFileCount: asNum(fl["max_file_count"], 100),
        maxFileSizeBytes: asNum(fl["max_file_size_bytes"], 5_242_880),
        maxReferenceDepth: asNum(fl["max_reference_depth"], 5),
        maxNameLength: asNum(fl["max_name_length"], 64),
        maxDescriptionLength: asNum(fl["max_description_length"], 1024),
        minDescriptionLength: asNum(fl["min_description_length"], 20),
      },
      analysisThresholds: {
        minConfidencePct: asNum(at["min_confidence_pct"], 80),
        maxRegexPatternLength: asNum(at["max_regex_pattern_length"], 1000),
      },
      severityOverrides: overrides,
      disabledRules: asSet(d["disabled_rules"]),
    });
  }

  toDict(): Record<string, unknown> {
    return {
      policy_name: this.policyName,
      policy_version: this.policyVersion,
      preset_base: this.presetBase,
      hidden_files: {
        benign_dotfiles: [...this.hiddenFiles.benignDotfiles].sort(),
        benign_dotdirs: [...this.hiddenFiles.benignDotdirs].sort(),
      },
      rule_scoping: {
        skillmd_and_scripts_only: [
          ...this.ruleScoping.skillmdAndScriptsOnly,
        ].sort(),
        skip_in_docs: [...this.ruleScoping.skipInDocs].sort(),
        code_only: [...this.ruleScoping.codeOnly].sort(),
        doc_path_indicators: [...this.ruleScoping.docPathIndicators].sort(),
        doc_filename_patterns: this.ruleScoping.docFilenamePatterns,
        dedupe_duplicate_findings: this.ruleScoping.dedupeDuplicateFindings,
      },
      credentials: {
        known_test_values: [...this.credentials.knownTestValues].sort(),
        placeholder_markers: [...this.credentials.placeholderMarkers].sort(),
      },
      file_classification: {
        inert_extensions: [...this.fileClassification.inertExtensions].sort(),
        structured_extensions: [
          ...this.fileClassification.structuredExtensions,
        ].sort(),
        archive_extensions: [
          ...this.fileClassification.archiveExtensions,
        ].sort(),
        code_extensions: [...this.fileClassification.codeExtensions].sort(),
      },
      file_limits: {
        max_file_count: this.fileLimits.maxFileCount,
        max_file_size_bytes: this.fileLimits.maxFileSizeBytes,
        max_reference_depth: this.fileLimits.maxReferenceDepth,
        max_name_length: this.fileLimits.maxNameLength,
        max_description_length: this.fileLimits.maxDescriptionLength,
        min_description_length: this.fileLimits.minDescriptionLength,
      },
      analysis_thresholds: {
        min_confidence_pct: this.analysisThresholds.minConfidencePct,
        max_regex_pattern_length: this.analysisThresholds.maxRegexPatternLength,
      },
      severity_overrides: this.severityOverrides.map((o) => ({
        rule_id: o.ruleId,
        severity: o.severity,
        reason: o.reason,
      })),
      disabled_rules: [...this.disabledRules].sort(),
    };
  }
}

// Minimal YAML emitter for toDict() output (nested maps, string lists,
// scalars). Strings are emitted plain when safe, else double-quoted.
function dumpScalar(v: unknown): string {
  if (typeof v === "string") {
    if (
      /^[A-Za-z0-9_.-][A-Za-z0-9_. -]*$/.test(v) &&
      !/^(true|false|null|yes|no|on|off)$/i.test(v)
    ) {
      return v;
    }
    return JSON.stringify(v);
  }
  return String(v);
}

function dumpYaml(data: Record<string, unknown>): string {
  const lines: string[] = [];
  const emit = (obj: Record<string, unknown>, indent: number): void => {
    const pad = " ".repeat(indent);
    for (const [key, value] of Object.entries(obj)) {
      if (Array.isArray(value)) {
        if (value.length === 0) {
          lines.push(`${pad}${key}: []`);
        } else {
          lines.push(`${pad}${key}:`);
          for (const item of value) lines.push(`${pad}  - ${dumpScalar(item)}`);
        }
      } else if (value !== null && typeof value === "object") {
        lines.push(`${pad}${key}:`);
        emit(value as Record<string, unknown>, indent + 2);
      } else {
        lines.push(`${pad}${key}: ${dumpScalar(value)}`);
      }
    }
  };
  emit(data, 0);
  return lines.join("\n") + "\n";
}
