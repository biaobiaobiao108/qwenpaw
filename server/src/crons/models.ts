import { scheduleTime } from "./once.ts";
// Port of app/crons/models.py validation. Normalization mirrors the
// pydantic model validators: cron day-of-week numbers become weekday
// abbreviations, once schedules drop irrelevant fields, agent tasks
// sync request user/session with the dispatch target, and
// save_result_to_inbox gets its product default.
export type ScheduleType = "cron" | "once";
export interface ScheduleSpec {
  type: ScheduleType;
  cron: string | null;
  run_at: string | null;
  timezone: string;
  repeat_every_days: number | null;
  repeat_end_type: "never" | "until" | "count" | null;
  repeat_until: string | null;
  repeat_count: number | null;
  [key: string]: unknown;
}
export interface DispatchTarget {
  user_id: string;
  session_id: string;
}
export interface DispatchSpec {
  type: "channel";
  channel: string;
  target: DispatchTarget;
  mode: "stream" | "final";
  silent: boolean;
  meta: Record<string, unknown>;
  [key: string]: unknown;
}
export interface JobRuntimeSpec {
  max_concurrency: number;
  timeout_seconds: number;
  misfire_grace_seconds: number;
  share_session: boolean;
  tool_safety: boolean;
  [key: string]: unknown;
}
export interface CronJobSpec {
  id: string | null;
  name: string;
  enabled: boolean;
  schedule: ScheduleSpec;
  task_type: "text" | "agent";
  text: string | null;
  request: Record<string, unknown> | null;
  dispatch: DispatchSpec;
  save_result_to_inbox: boolean | null;
  runtime: JobRuntimeSpec;
  meta: Record<string, unknown>;
  [key: string]: unknown;
}
export interface CronJobState {
  next_run_at: string | null;
  last_run_at: string | null;
  last_status: "success" | "error" | "running" | "skipped" | "cancelled" | null;
  last_error: string | null;
}
export interface CronExecutionRecord {
  run_at: string;
  status: "success" | "error" | "running" | "skipped" | "cancelled";
  error: string | null;
  trigger: "scheduled" | "manual";
}
const DOW_NUM_TO_NAME: Record<string, string> = {
  "0": "sun",
  "1": "mon",
  "2": "tue",
  "3": "wed",
  "4": "thu",
  "5": "fri",
  "6": "sat",
  "7": "sun",
};
export function crontabDowToName(field: string): string {
  if (field === "*") return field;
  const convert = (tok: string): string => {
    if (tok.includes("/")) {
      const idx = tok.lastIndexOf("/");
      return convert(tok.slice(0, idx)) + "/" + tok.slice(idx + 1);
    }
    if (tok.includes("-")) {
      return tok
        .split("-")
        .map((p) => DOW_NUM_TO_NAME[p] ?? p)
        .join("-");
    }
    return DOW_NUM_TO_NAME[tok] ?? tok;
  };
  return field.split(",").map(convert).join(",");
}
export function normalizeCron5Fields(v: string): string {
  const parts = v.split(/\s+/).filter(Boolean);
  if (parts.length === 5) {
    parts[4] = crontabDowToName(parts[4]!);
    return parts.join(" ");
  }
  if (parts.length === 4) {
    const [hour, dom, month, dow] = parts as [string, string, string, string];
    return `0 ${hour} ${dom} ${month} ${crontabDowToName(dow)}`;
  }
  if (parts.length === 3) {
    const [dom, month, dow] = parts as [string, string, string];
    return `0 0 ${dom} ${month} ${crontabDowToName(dow)}`;
  }
  throw new Error(
    "cron must have 5 fields (or 4/3 fields that can be normalized); seconds not supported",
  );
}
function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function strOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}
function intOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.trunc(value)
    : null;
}
export function isValidTimezone(name: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}
export function normalizeSchedule(raw: unknown): ScheduleSpec {
  const doc = asRecord(raw);
  const type: ScheduleType = doc.type === "once" ? "once" : "cron";
  const timezone =
    typeof doc.timezone === "string" && doc.timezone ? doc.timezone : "UTC";
  if (type === "cron") {
    const cronRaw = strOrNull(doc.cron);
    if (!cronRaw || !cronRaw.trim())
      throw new Error("schedule.type is cron but cron is empty");
    return {
      ...doc,
      type,
      cron: normalizeCron5Fields(cronRaw),
      run_at: null,
      timezone,
      repeat_every_days: null,
      repeat_end_type: null,
      repeat_until: null,
      repeat_count: null,
    };
  }
  const runAt = strOrNull(doc.run_at);
  if (!runAt) throw new Error("schedule.type is once but run_at is missing");
  if (!isValidTimezone(timezone))
    throw new Error("Invalid timezone: " + timezone);
  const startMs = scheduleTime(runAt, timezone)?.epochMilliseconds;
  if (startMs === undefined)
    throw new Error("schedule.run_at is not a valid datetime");
  const repeatEvery = intOrNull(doc.repeat_every_days);
  if (repeatEvery !== null && repeatEvery < 1)
    throw new Error("repeat_every_days must be at least 1");
  if (repeatEvery === null) {
    return {
      ...doc,
      type,
      cron: null,
      run_at: runAt,
      timezone,
      repeat_every_days: null,
      repeat_end_type: null,
      repeat_until: null,
      repeat_count: null,
    };
  }
  const endTypeRaw = doc.repeat_end_type;
  let endType: ScheduleSpec["repeat_end_type"] =
    endTypeRaw === "never" || endTypeRaw === "until" || endTypeRaw === "count"
      ? endTypeRaw
      : null;
  if (endType === null) endType = "never";
  if (endType === "never") {
    return {
      ...doc,
      type,
      cron: null,
      run_at: runAt,
      timezone,
      repeat_every_days: repeatEvery,
      repeat_end_type: "never",
      repeat_until: null,
      repeat_count: null,
    };
  }
  if (endType === "until") {
    const repeatUntil = strOrNull(doc.repeat_until);
    if (!repeatUntil)
      throw new Error("repeat_end_type is until but repeat_until is missing");
    const untilMs = scheduleTime(repeatUntil, timezone)?.epochMilliseconds;
    if (untilMs === undefined || untilMs <= startMs)
      throw new Error(
        "repeat_until must be later than run_at (deadline must be after execution time)",
      );
    return {
      ...doc,
      type,
      cron: null,
      run_at: runAt,
      timezone,
      repeat_every_days: repeatEvery,
      repeat_end_type: "until",
      repeat_until: repeatUntil,
      repeat_count: null,
    };
  }
  const repeatCount = intOrNull(doc.repeat_count);
  if (repeatCount === null || repeatCount < 1)
    throw new Error("repeat_end_type is count but repeat_count is missing");
  return {
    ...doc,
    type,
    cron: null,
    run_at: runAt,
    timezone,
    repeat_every_days: repeatEvery,
    repeat_end_type: "count",
    repeat_until: null,
    repeat_count: repeatCount,
  };
}
export function normalizeJob(
  raw: unknown,
  opts: { legacyRuntime?: boolean } = {},
): CronJobSpec {
  const doc = asRecord(raw);
  const schedule = normalizeSchedule(doc.schedule);
  const dispatchRaw = asRecord(doc.dispatch);
  const targetRaw = asRecord(dispatchRaw.target);
  const dispatch: DispatchSpec = {
    ...dispatchRaw,
    type: "channel",
    channel:
      typeof dispatchRaw.channel === "string" && dispatchRaw.channel
        ? dispatchRaw.channel
        : "console",
    target: {
      user_id: typeof targetRaw.user_id === "string" ? targetRaw.user_id : "",
      session_id:
        typeof targetRaw.session_id === "string" ? targetRaw.session_id : "",
    },
    mode: dispatchRaw.mode === "final" ? "final" : "stream",
    silent: dispatchRaw.silent === true,
    meta: asRecord(dispatchRaw.meta),
  };
  const taskType: "text" | "agent" =
    doc.task_type === "text" ? "text" : "agent";
  const text: string | null = strOrNull(doc.text);
  let request: Record<string, unknown> | null =
    typeof doc.request === "object" && doc.request !== null
      ? (structuredClone(doc.request) as Record<string, unknown>)
      : null;
  if (taskType === "text") {
    if (!text || !text.trim())
      throw new Error("task_type is text but text is empty");
    if (dispatch.silent)
      throw new Error("silent delivery is only supported for agent tasks");
    request = null;
  } else {
    if (request === null)
      throw new Error("task_type is agent but request is missing");
    request = {
      ...request,
      user_id: dispatch.target.user_id,
      session_id: dispatch.target.session_id,
    };
  }
  const runtimeRaw = asRecord(doc.runtime);
  const misfire = intOrNull(runtimeRaw.misfire_grace_seconds);
  const runtime: JobRuntimeSpec = {
    ...runtimeRaw,
    max_concurrency:
      intOrNull(runtimeRaw.max_concurrency) !== null &&
      (intOrNull(runtimeRaw.max_concurrency) as number) >= 1
        ? (intOrNull(runtimeRaw.max_concurrency) as number)
        : 1,
    timeout_seconds:
      intOrNull(runtimeRaw.timeout_seconds) !== null &&
      (intOrNull(runtimeRaw.timeout_seconds) as number) >= 1
        ? (intOrNull(runtimeRaw.timeout_seconds) as number)
        : 120,
    misfire_grace_seconds: misfire !== null && misfire >= 0 ? misfire : 600,
    share_session:
      typeof runtimeRaw.share_session === "boolean"
        ? runtimeRaw.share_session
        : opts.legacyRuntime === true,
    tool_safety: runtimeRaw.tool_safety === true,
  };
  let saveToInbox: boolean | null =
    typeof doc.save_result_to_inbox === "boolean"
      ? doc.save_result_to_inbox
      : null;
  if (saveToInbox === null) {
    saveToInbox = !(taskType === "text" && schedule.type === "cron");
  }
  return {
    ...doc,
    id: strOrNull(doc.id),
    name: typeof doc.name === "string" ? doc.name : "",
    enabled: doc.enabled !== false,
    schedule,
    task_type: taskType,
    text,
    request,
    dispatch,
    save_result_to_inbox: saveToInbox,
    runtime,
    meta: asRecord(doc.meta),
  };
}
export function emptyJobState(): CronJobState {
  return {
    next_run_at: null,
    last_run_at: null,
    last_status: null,
    last_error: null,
  };
}
