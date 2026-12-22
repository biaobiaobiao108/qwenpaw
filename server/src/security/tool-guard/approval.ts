// Port of security/tool_guard/approval.py.
import type { ToolGuardResult } from "./models.ts";

export type ApprovalDecision = "approved" | "denied" | "timeout";
export type ApprovalScope = "once" | "exact" | "similar";

export function formatFindingsSummary(
  result: ToolGuardResult,
  maxItems = 3,
): string {
  if (result.findings.length === 0) return "No specific risk rules matched.";
  const lines: string[] = [];
  for (const finding of result.findings.slice(0, maxItems)) {
    lines.push(`- [${finding.severity}] ${finding.description}`);
  }
  const processed = Math.min(maxItems, result.findings.length);
  const remaining = result.findingsCount - processed;
  if (remaining > 0)
    lines.push(`- ... and ${remaining} more finding(s) omitted`);
  return lines.join("\n");
}

const SEVERITY_EMOJI: Record<string, string> = {
  CRITICAL: "\u{1F534}",
  HIGH: "\u{1F534}",
  MEDIUM: "\u{1F7E1}",
  LOW: "\u{1F7E2}",
  INFO: "\u2139\uFE0F",
};

export function formatChannelApprovalBody(
  result: ToolGuardResult,
  maxItems = 3,
): string {
  const sev = result.maxSeverity;
  const emoji = SEVERITY_EMOJI[sev] ?? "";
  const lines: string[] = [
    "\u{1F6E1}\uFE0F **Approval Required**",
    "",
    `\u2022 **Tool**: \`${result.tool_name}\``,
    `\u2022 **Severity**: ${emoji} ${sev}`,
    `\u2022 **Findings**: ${result.findingsCount}`,
  ];
  if (result.findings.length > 0) {
    lines.push("", "**Risk Details:**");
    for (const finding of result.findings.slice(0, maxItems)) {
      lines.push(`- [${finding.severity}] ${finding.description}`);
    }
    const remaining =
      result.findingsCount - Math.min(maxItems, result.findings.length);
    if (remaining > 0) lines.push(`- ... and ${remaining} more`);
  } else {
    lines.push("", "No specific risk rules matched.");
  }
  if (Object.keys(result.params).length > 0) {
    let paramsStr = JSON.stringify(result.params, null, 2);
    if (paramsStr.length > 500) paramsStr = `${paramsStr.slice(0, 497)}...`;
    lines.push("", "**Parameters:**", "```json\n" + paramsStr + "\n```");
  }
  lines.push(
    "",
    "\u{1F4A1} **Actions**",
    "- Approve: `/approval approve`",
    "- Deny: `/approval deny`",
    "- Cancel: `/approval cancel`",
    "- List: `/approval list`",
  );
  return lines.join("\n");
}
