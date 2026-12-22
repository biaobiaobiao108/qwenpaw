// Port of security/tool_guard/execution_level.py.
export type ToolExecutionLevel = "strict" | "smart" | "jev" | "auto" | "off";

export function toolExecutionLevelFromConfig(
  value: string | null | undefined,
): ToolExecutionLevel {
  if (!value) return "auto";
  const normalized = value.toLowerCase().trim();
  if (
    normalized === "strict" ||
    normalized === "smart" ||
    normalized === "jev" ||
    normalized === "auto" ||
    normalized === "off"
  ) {
    return normalized;
  }
  return "auto";
}

export function levelRequiresApprovalForAllTools(
  level: ToolExecutionLevel,
): boolean {
  return level === "strict";
}

export function levelIsDisabled(level: ToolExecutionLevel): boolean {
  return level === "off";
}

export function levelIsSmartMode(level: ToolExecutionLevel): boolean {
  return level === "smart" || level === "jev";
}
