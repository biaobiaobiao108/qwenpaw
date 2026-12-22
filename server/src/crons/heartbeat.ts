import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isCronExpression, parseHeartbeatEvery } from "./schedule.ts";
export { isCronExpression, parseHeartbeatEvery };
export function parseHeartbeatIntervalSeconds(every: string): number {
  return parseHeartbeatEvery(every);
}
export interface HeartbeatConfigValues {
  enabled: boolean;
  every: string;
  target: string;
  timeout_seconds?: number;
  active_hours?: { start: string; end: string } | null;
}
export function inActiveHours(
  activeHours: { start: string; end: string } | null | undefined,
  userTimezone: string,
  now: Date = new Date(),
): boolean {
  if (!activeHours) return true;
  const parse = (v: string): number => {
    const parts = v.trim().split(":");
    const h = Number(parts[0] ?? 0);
    const m = Number(parts[1] ?? 0);
    if (!Number.isInteger(h) || !Number.isInteger(m)) return Number.NaN;
    return h * 60 + m;
  };
  const start = parse(activeHours.start);
  const end = parse(activeHours.end);
  if (Number.isNaN(start) || Number.isNaN(end)) return true;
  let tz = userTimezone || "UTC";
  let parts: Intl.DateTimeFormatPart[] = [];
  try {
    parts = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(now);
  } catch {
    tz = "UTC";
    parts = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(now);
  }
  const get = (t: string) =>
    Number(parts.find((p) => p.type === t)?.value ?? 0);
  const nowMinutes = (get("hour") % 24) * 60 + get("minute");
  if (start <= end) return nowMinutes >= start && nowMinutes <= end;
  return nowMinutes >= start || nowMinutes <= end;
}
export function readHeartbeatQueryText(workspaceDir: string): string | null {
  const path = join(workspaceDir, "HEARTBEAT.md");
  if (!existsSync(path)) return null;
  try {
    const text = readFileSync(path, "utf8").trim();
    return text ? text : null;
  } catch {
    return null;
  }
}
export function extractMessagePreview(
  msg: Record<string, unknown>,
): string | null {
  const content = msg.content;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const blockRaw of content) {
    if (typeof blockRaw !== "object" || blockRaw === null) continue;
    const block = blockRaw as Record<string, unknown>;
    if (block.type === "text" && typeof block.text === "string")
      parts.push(block.text);
    else if (block.type === "thinking" && typeof block.thinking === "string")
      parts.push(block.thinking);
    else if (block.type === "tool_result" && Array.isArray(block.output)) {
      for (const outRaw of block.output) {
        if (typeof outRaw !== "object" || outRaw === null) continue;
        const out = outRaw as Record<string, unknown>;
        if (out.type === "text" && typeof out.text === "string")
          parts.push(out.text);
      }
    }
  }
  const text = parts
    .map((p) => p.trim())
    .filter(Boolean)
    .join("\n")
    .trim();
  return text || null;
}
