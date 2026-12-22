// Port of security/skill_scanner/models.py: scan result data models.
// Severity/ThreatCategory are frozen string unions mirroring the Python
// str enums (their .value is the wire string used everywhere).
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, relative } from "node:path";

export const SEVERITIES = [
  "CRITICAL",
  "HIGH",
  "MEDIUM",
  "LOW",
  "INFO",
  "SAFE",
] as const;
export type Severity = (typeof SEVERITIES)[number];

export const THREAT_CATEGORIES = [
  "prompt_injection",
  "command_injection",
  "data_exfiltration",
  "unauthorized_tool_use",
  "obfuscation",
  "hardcoded_secrets",
  "social_engineering",
  "resource_abuse",
  "policy_violation",
  "malware",
  "harmful_content",
  "skill_discovery_abuse",
  "transitive_trust_abuse",
  "autonomy_abuse",
  "tool_chaining_abuse",
  "unicode_steganography",
  "supply_chain_attack",
] as const;
export type ThreatCategory = (typeof THREAT_CATEGORIES)[number];

const FILE_TYPE_MAP: Record<string, string> = {
  ".md": "markdown",
  ".markdown": "markdown",
  ".py": "python",
  ".sh": "bash",
  ".bash": "bash",
  ".zsh": "bash",
  ".js": "javascript",
  ".ts": "typescript",
  ".yaml": "yaml",
  ".yml": "yaml",
  ".json": "json",
  ".toml": "toml",
};

export class SkillFile {
  readonly path: string;
  readonly relativePath: string;
  readonly fileType: string;
  content: string | null;
  readonly sizeBytes: number;

  constructor(args: {
    path: string;
    relativePath: string;
    fileType: string;
    content?: string | null;
    sizeBytes?: number;
  }) {
    this.path = args.path;
    this.relativePath = args.relativePath;
    this.fileType = args.fileType;
    this.content = args.content ?? null;
    this.sizeBytes = args.sizeBytes ?? 0;
  }

  readContent(): string {
    if (this.content === null && existsSync(this.path)) {
      try {
        this.content = new TextDecoder("utf-8", { fatal: true }).decode(
          readFileSync(this.path),
        );
      } catch {
        this.content = "";
      }
    }
    return this.content ?? "";
  }

  get isHidden(): boolean {
    return this.relativePath
      .split("/")
      .some((part) => part.startsWith(".") && part !== ".");
  }

  static fromPath(path: string, baseDir: string): SkillFile {
    let size: number;
    try {
      size = statSync(path).size;
    } catch {
      size = 0;
    }
    return new SkillFile({
      path,
      relativePath: relative(baseDir, path),
      fileType: FILE_TYPE_MAP[extname(path).toLowerCase()] ?? "other",
      sizeBytes: size,
    });
  }
}

export interface Finding {
  id: string;
  ruleId: string;
  category: ThreatCategory;
  severity: Severity;
  title: string;
  description: string;
  filePath: string | null;
  lineNumber: number | null;
  snippet: string | null;
  remediation: string | null;
  analyzer: string | null;
  metadata: Record<string, unknown>;
}

export function findingToDict(f: Finding): Record<string, unknown> {
  return {
    id: f.id,
    rule_id: f.ruleId,
    category: f.category,
    severity: f.severity,
    title: f.title,
    description: f.description,
    file_path: f.filePath,
    line_number: f.lineNumber,
    snippet: f.snippet,
    remediation: f.remediation,
    analyzer: f.analyzer,
    metadata: f.metadata,
  };
}

const SEVERITY_ORDER: Severity[] = [
  "CRITICAL",
  "HIGH",
  "MEDIUM",
  "LOW",
  "INFO",
];

export class ScanResult {
  skillName: string;
  skillDirectory: string;
  findings: Finding[];
  scanDurationSeconds: number;
  analyzersUsed: string[];
  analyzersFailed: Array<Record<string, string>>;
  timestamp: Date;

  constructor(args: {
    skillName: string;
    skillDirectory: string;
    findings?: Finding[];
    scanDurationSeconds?: number;
    analyzersUsed?: string[];
    analyzersFailed?: Array<Record<string, string>>;
    timestamp?: Date;
  }) {
    this.skillName = args.skillName;
    this.skillDirectory = args.skillDirectory;
    this.findings = args.findings ?? [];
    this.scanDurationSeconds = args.scanDurationSeconds ?? 0;
    this.analyzersUsed = args.analyzersUsed ?? [];
    this.analyzersFailed = args.analyzersFailed ?? [];
    this.timestamp = args.timestamp ?? new Date();
  }

  get isSafe(): boolean {
    return !this.findings.some(
      (f) => f.severity === "CRITICAL" || f.severity === "HIGH",
    );
  }

  get maxSeverity(): Severity {
    if (this.findings.length === 0) return "SAFE";
    for (const sev of SEVERITY_ORDER) {
      if (this.findings.some((f) => f.severity === sev)) return sev;
    }
    return "SAFE";
  }

  getFindingsBySeverity(severity: Severity): Finding[] {
    return this.findings.filter((f) => f.severity === severity);
  }

  getFindingsByCategory(category: ThreatCategory): Finding[] {
    return this.findings.filter((f) => f.category === category);
  }

  toDict(): Record<string, unknown> {
    const result: Record<string, unknown> = {
      skill_name: this.skillName,
      skill_path: this.skillDirectory,
      is_safe: this.isSafe,
      max_severity: this.maxSeverity,
      findings_count: this.findings.length,
      findings: this.findings.map(findingToDict),
      scan_duration_seconds: this.scanDurationSeconds,
      analyzers_used: this.analyzersUsed,
      timestamp: pythonIsoformat(this.timestamp),
    };
    if (this.analyzersFailed.length > 0) {
      result["analyzers_failed"] = this.analyzersFailed;
    }
    return result;
  }
}

// Python datetime.isoformat() with UTC offset: 6-digit microseconds.
export function pythonIsoformat(d: Date): string {
  const iso = d.toISOString(); // 2026-01-05T12:34:56.789Z
  const base = iso.slice(0, 19);
  const ms = Number(iso.slice(20, 23));
  const micros = String(ms * 1000).padStart(6, "0");
  return `${base}.${micros}+00:00`;
}
