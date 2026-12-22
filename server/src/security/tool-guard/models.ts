// Port of security/tool_guard/models.py.
export const TOOL_GUARD_DENIED_MARK = "tool_guard_denied";

export type GuardSeverity =
  "CRITICAL" | "HIGH" | "MEDIUM" | "LOW" | "INFO" | "SAFE";

export type GuardThreatCategory =
  | "command_injection"
  | "data_exfiltration"
  | "path_traversal"
  | "sensitive_file_access"
  | "network_abuse"
  | "credential_exposure"
  | "resource_abuse"
  | "prompt_injection"
  | "code_execution"
  | "privilege_escalation";

export function pythonRepr(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "string") {
    return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
  }
  if (Array.isArray(value))
    return `[${value.map((v) => pythonRepr(v)).join(", ")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).map(
      ([k, v]) => `${pythonRepr(k)}: ${pythonRepr(v)}`,
    );
    return `{${entries.join(", ")}}`;
  }
  return String(value);
}

export function safeRepr(value: unknown, maxLen = 200): string {
  const s = String(
    value === null
      ? "None"
      : ((value as { toString?: () => string }).toString?.() ?? value),
  );
  return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s;
}

export interface GuardFindingInit {
  id: string;
  rule_id: string;
  category: GuardThreatCategory;
  severity: GuardSeverity;
  title: string;
  description: string;
  tool_name: string;
  param_name?: string | null;
  matched_value?: string | null;
  matched_pattern?: string | null;
  snippet?: string | null;
  remediation?: string | null;
  guardian?: string | null;
  metadata?: Record<string, unknown>;
}

export class GuardFinding {
  readonly id: string;
  readonly rule_id: string;
  category: GuardThreatCategory;
  severity: GuardSeverity;
  title: string;
  description: string;
  readonly tool_name: string;
  readonly param_name: string | null;
  readonly matched_value: string | null;
  readonly matched_pattern: string | null;
  readonly snippet: string | null;
  readonly remediation: string | null;
  readonly guardian: string | null;
  readonly metadata: Record<string, unknown>;
  constructor(init: GuardFindingInit) {
    this.id = init.id;
    this.rule_id = init.rule_id;
    this.category = init.category;
    this.severity = init.severity;
    this.title = init.title;
    this.description = init.description;
    this.tool_name = init.tool_name;
    this.param_name = init.param_name ?? null;
    this.matched_value = init.matched_value ?? null;
    this.matched_pattern = init.matched_pattern ?? null;
    this.snippet = init.snippet ?? null;
    this.remediation = init.remediation ?? null;
    this.guardian = init.guardian ?? null;
    this.metadata = init.metadata ?? {};
  }
  toDict(): Record<string, unknown> {
    return {
      id: this.id,
      rule_id: this.rule_id,
      category: this.category,
      severity: this.severity,
      title: this.title,
      description: this.description,
      tool_name: this.tool_name,
      param_name: this.param_name,
      matched_value: this.matched_value,
      matched_pattern: this.matched_pattern,
      snippet: this.snippet,
      remediation: this.remediation,
      guardian: this.guardian,
      metadata: this.metadata,
    };
  }
}

function utcNowIso(): string {
  return new Date().toISOString().replace(/(\.\d{3})Z$/, "$1000+00:00");
}

export class ToolGuardResult {
  readonly tool_name: string;
  readonly params: Record<string, unknown>;
  readonly findings: GuardFinding[];
  guard_duration_seconds = 0;
  readonly guardians_used: string[] = [];
  readonly guardians_failed: Array<{ name: string; error: string }> = [];
  readonly timestamp: string;
  constructor(args: {
    tool_name: string;
    params: Record<string, unknown>;
    findings?: GuardFinding[];
    timestamp?: string;
  }) {
    this.tool_name = args.tool_name;
    this.params = args.params;
    this.findings = args.findings ?? [];
    this.timestamp = args.timestamp ?? utcNowIso();
  }
  get isSafe(): boolean {
    return !this.findings.some(
      (f) => f.severity === "CRITICAL" || f.severity === "HIGH",
    );
  }
  get maxSeverity(): GuardSeverity {
    if (this.findings.length === 0) return "SAFE";
    for (const sev of ["CRITICAL", "HIGH", "MEDIUM", "LOW", "INFO"] as const) {
      if (this.findings.some((f) => f.severity === sev)) return sev;
    }
    return "SAFE";
  }
  get findingsCount(): number {
    return this.findings.length;
  }
  getFindingsBySeverity(severity: GuardSeverity): GuardFinding[] {
    return this.findings.filter((f) => f.severity === severity);
  }
  getFindingsByCategory(category: GuardThreatCategory): GuardFinding[] {
    return this.findings.filter((f) => f.category === category);
  }
  toDict(): Record<string, unknown> {
    const params: Record<string, string> = {};
    for (const [k, v] of Object.entries(this.params)) params[k] = safeRepr(v);
    const result: Record<string, unknown> = {
      tool_name: this.tool_name,
      params,
      is_safe: this.isSafe,
      max_severity: this.maxSeverity,
      findings_count: this.findingsCount,
      findings: this.findings.map((f) => f.toDict()),
      guard_duration_seconds: this.guard_duration_seconds,
      guardians_used: this.guardians_used,
      timestamp: this.timestamp,
    };
    if (this.guardians_failed.length > 0)
      result["guardians_failed"] = this.guardians_failed;
    return result;
  }
}
