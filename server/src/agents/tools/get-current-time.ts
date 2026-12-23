// Port of agents/tools/get_current_time.py. Both tools return their
// strings as SUCCESS results in Python, including the "Error: ..."
// texts, so this port returns strings and never throws for bad input.
import type { Tool, ToolContext } from "../../agentscope/toolkit.ts";
import {
  configPath,
  loadRootConfig,
  resolveWorkingDir,
  saveRootConfig,
} from "../../config/root-config.ts";
import { defineToolDescriptor } from "../../runtime/tool-registry.ts";

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function formatTimeInZone(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
    weekday: "long",
  }).formatToParts(date);
  const get = (type: string): string =>
    parts.find((p) => p.type === type)?.value ?? "";
  // h23 can yield "24" for midnight in some engines; fold to 00.
  const hour = get("hour") === "24" ? "00" : get("hour");
  return (
    `${get("year")}-${pad2(Number(get("month")))}-${pad2(Number(get("day")))} ` +
    `${pad2(Number(hour))}:${pad2(Number(get("minute")))}:${pad2(Number(get("second")))} ` +
    `${timeZone} (${get("weekday")})`
  );
}

export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

function workingDirFor(ctx: ToolContext): string {
  return ctx.workingDir ?? resolveWorkingDir();
}

export async function getCurrentTimeTool(
  _input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<string> {
  const path = configPath(workingDirFor(ctx));
  const config = await loadRootConfig(path);
  let userTz = config.user_timezone || "UTC";
  const now = new Date();
  if (!isValidTimeZone(userTz)) {
    console.warn(`Invalid timezone '${userTz}', falling back to UTC`);
    userTz = "UTC";
  }
  return formatTimeInZone(now, userTz);
}

export async function setUserTimezoneTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<string> {
  const raw =
    typeof input.timezone_name === "string" ? input.timezone_name : "";
  const tzName = raw.trim();
  if (!tzName) return "Error: timezone is empty.";
  if (!isValidTimeZone(tzName)) {
    return `Error: invalid timezone '${tzName}'.`;
  }
  const path = configPath(workingDirFor(ctx));
  const config = await loadRootConfig(path);
  config.user_timezone = tzName;
  await saveRootConfig(path, config);
  return `Timezone set to ${tzName}. Current time: ${formatTimeInZone(new Date(), tzName)}`;
}

export const getCurrentTimeToolDef: Tool = {
  name: "get_current_time",
  description:
    'Get the current time in format `%Y-%m-%d %H:%M:%S TZ (Day)`, e.g. "2026-02-13 19:30:45 Asia/Shanghai (Friday)". Call this tool when the user asks for the current time or when the current time is needed for other operations.',
  parameters: { type: "object", properties: {} },
  execute: getCurrentTimeTool,
};

export const setUserTimezoneToolDef: Tool = {
  name: "set_user_timezone",
  description:
    "Set the user timezone. Only call this tool when the user explicitly asks to change their timezone.",
  parameters: {
    type: "object",
    properties: { timezone_name: { type: "string" } },
    required: ["timezone_name"],
  },
  execute: setUserTimezoneTool,
};

export const currentTimeTools: Tool[] = [
  getCurrentTimeToolDef,
  setUserTimezoneToolDef,
];

defineToolDescriptor(getCurrentTimeTool, {
  name: "get_current_time",
  side_effect: "none",
  concurrency_safe: true,
  safe_retry: true,
  module: "server/src/agents/tools/get-current-time.ts",
  tool_type: "internal",
  policy_name: "GetCurrentTime",
  async_execution: true,
  ui_description: "Get current date and time",
  ui_icon: "🕐",
  metadata: { decision_model_no_target_read: true },
});

defineToolDescriptor(setUserTimezoneTool, {
  name: "set_user_timezone",
  module: "server/src/agents/tools/get-current-time.ts",
  tool_type: "internal",
  target_param: "timezone_name",
  policy_name: "SetUserTimezone",
  async_execution: true,
  ui_description: "Set user timezone",
  ui_icon: "🌍",
});
