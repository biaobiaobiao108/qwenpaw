// Port of app/approvals/display.py.
import type { PendingApproval } from "./service.ts";

export function approvalDisplayFields(
  pending: PendingApproval,
): Record<string, unknown> {
  const raw = pending.extra["display"];
  const display =
    raw !== null && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  return {
    tool_display_name: String(display["tool_name"] || pending.tool_name),
    tool_source: String(display["tool_source"] || "No rule hit"),
    exact_target: String(display["exact_target"] || ""),
    similar_target: String(display["similar_target"] || ""),
    is_generalized: Boolean(display["is_generalized"]),
    approval_behavior: String(display["approval_behavior"] || "unknown"),
  };
}
