import { scheduleTime } from "./once.ts";
import type { CronJobSpec } from "./models.ts";
// Next-fire computation for cron/once schedules. Field matching mirrors
// APScheduler CronTrigger: month, day-of-month, day-of-week (all must
// match), hour, minute. Seconds are always 0 (89 cron fields have no
// seconds). All arithmetic happens in the schedule timezone by shifting
// the instant with the zone offset at that instant.
// Day-of-week numbering is 0=Sunday .. 6=Saturday (JS getUTCDay and
// standard crontab). The numeric token 7 also means Sunday.
const DOW_NAMES: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};
interface ParsedField {
  matches: (value: number) => boolean;
}
function parseField(
  raw: string,
  min: number,
  max: number,
  names?: Record<string, number>,
  opts: { wrapRange?: boolean } = {},
): ParsedField {
  const values = new Set<number>();
  const norm = (v: string, inRange = false): number | null => {
    const lower = v.trim().toLowerCase();
    if (names && lower in names) return names[lower]!;
    const n = Number(lower);
    if (!Number.isInteger(n)) return null;
    // Standard crontab allows 7 for Sunday in the dow field.
    if (names && n === 7 && !inRange) return 0;
    return n;
  };
  for (const partRaw of raw.split(",")) {
    const part = partRaw.trim();
    if (!part) throw new Error(`Invalid cron field: ${raw}`);
    let base = part;
    let step = 1;
    if (part.includes("/")) {
      const [b, s] = part.split("/");
      base = b!;
      step = Number(s);
      if (!Number.isInteger(step) || step < 1)
        throw new Error(`Invalid cron step: ${part}`);
    }
    let sequence: number[];
    if (base === "*") {
      sequence = range(min, max);
    } else if (base.includes("-")) {
      const [a, b] = base.split("-");
      const av = norm(a ?? "", true);
      const bv = norm(b ?? "", true);
      if (av === null || bv === null)
        throw new Error(`Invalid cron range: ${part}`);
      if (
        av < min ||
        av > (names ? 7 : max) ||
        bv < min ||
        bv > (names ? 7 : max)
      )
        throw new Error(`Cron value out of range: ${part}`);
      if (bv < av) {
        // Only day-of-week ranges wrap (fri-sun); other fields must
        // be written low-to-high so typos are not silently fixed.
        if (!opts.wrapRange)
          throw new Error(`Invalid cron range (reversed): ${part}`);
        sequence = [...range(av, max), ...range(min, bv)];
      } else {
        sequence = range(av, bv);
      }
    } else {
      const v = norm(base);
      if (v === null) throw new Error(`Invalid cron value: ${part}`);
      if (v < min || v > max)
        throw new Error(`Cron value out of range: ${part}`);
      sequence = step > 1 ? range(v, max) : [v];
    }
    for (let i = 0; i < sequence.length; i += step) {
      const value = sequence[i]!;
      values.add(names && value === 7 ? 0 : value);
    }
  }
  return { matches: (v: number) => values.has(v) };
}
function range(lo: number, hi: number): number[] {
  const out: number[] = [];
  for (let v = lo; v <= hi; v++) out.push(v);
  return out;
}
export interface ParsedCron {
  minute: ParsedField;
  hour: ParsedField;
  day: ParsedField;
  month: ParsedField;
  dow: ParsedField;
}
export function parseCronExpression(cron: string): ParsedCron {
  const parts = cron.trim().split(/\s+/).filter(Boolean);
  if (parts.length !== 5)
    throw new Error(`cron must have 5 fields, got ${parts.length}: ${cron}`);
  return {
    minute: parseField(parts[0]!, 0, 59),
    hour: parseField(parts[1]!, 0, 23),
    day: parseField(parts[2]!, 1, 31),
    month: parseField(parts[3]!, 1, 12),
    dow: parseField(parts[4]!, 0, 6, DOW_NAMES, { wrapRange: true }),
  };
}
function zoneOffsetMs(timeZone: string, date: Date): number {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const parts = dtf.formatToParts(date);
  const get = (t: string) =>
    Number(parts.find((p) => p.type === t)?.value ?? 0);
  const asUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour") % 24,
    get("minute"),
    get("second"),
  );
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}
function zonedParts(
  timeZone: string,
  date: Date,
): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number;
} {
  const shifted = new Date(date.getTime() + zoneOffsetMs(timeZone, date));
  const dow = shifted.getUTCDay();
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds(),
    weekday: dow,
  };
}
function zonedToUtc(
  timeZone: string,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
): Date {
  const guess = Date.UTC(year, month - 1, day, hour, minute, second);
  const offset = zoneOffsetMs(timeZone, new Date(guess));
  let utc = guess - offset;
  const offset2 = zoneOffsetMs(timeZone, new Date(utc));
  if (offset2 !== offset) utc = guess - offset2;
  return new Date(utc);
}
export function nextCronFire(
  cron: string,
  timeZone: string,
  after: Date,
): Date | null {
  const parsed = parseCronExpression(cron);
  const tz = timeZone || "UTC";
  const startParts = zonedParts(tz, after);
  let year = startParts.year;
  let month = startParts.month;
  let day = startParts.day;
  let hour = startParts.hour;
  let minute = startParts.minute + 1;
  for (let guard = 0; guard < 600_000; guard++) {
    if (minute > 59) {
      minute = 0;
      hour += 1;
      continue;
    }
    if (hour > 23) {
      hour = 0;
      day += 1;
      continue;
    }
    const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
    if (day > daysInMonth) {
      day = 1;
      month += 1;
      continue;
    }
    if (month > 12) {
      month = 1;
      year += 1;
      continue;
    }
    const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    if (!parsed.month.matches(month)) {
      month += 1;
      day = 1;
      hour = 0;
      minute = 0;
      continue;
    }
    if (!parsed.day.matches(day) || !parsed.dow.matches(weekday)) {
      day += 1;
      hour = 0;
      minute = 0;
      continue;
    }
    if (!parsed.hour.matches(hour)) {
      hour += 1;
      minute = 0;
      continue;
    }
    if (!parsed.minute.matches(minute)) {
      minute += 1;
      continue;
    }
    const candidate = zonedToUtc(tz, year, month, day, hour, minute, 0);
    if (candidate.getTime() > after.getTime()) return candidate;
    minute += 1;
  }
  return null;
}
export function nextJobFire(spec: CronJobSafe, after: Date): Date | null {
  const schedule = spec.schedule;
  if (schedule.type === "once") {
    if (!schedule.run_at) return null;
    const tz = schedule.timezone || "UTC";
    const start = scheduleTime(schedule.run_at, tz);
    if (!start) return null;
    if (start.epochMilliseconds > after.getTime())
      return new Date(start.epochMilliseconds);
    const every = schedule.repeat_every_days;
    if (!every) return null;
    const today = Temporal.Instant.fromEpochMilliseconds(after.getTime())
      .toZonedDateTimeISO(tz)
      .toPlainDate();
    const elapsed = start.toPlainDate().until(today).days;
    let k = Math.max(0, Math.floor(elapsed / every));
    let candidate = start.add({ days: k * every });
    if (candidate.epochMilliseconds <= after.getTime()) {
      k++;
      candidate = start.add({ days: k * every });
    }
    if (
      schedule.repeat_end_type === "count" &&
      schedule.repeat_count &&
      k >= schedule.repeat_count
    )
      return null;
    if (schedule.repeat_end_type === "until" && schedule.repeat_until) {
      const until = scheduleTime(schedule.repeat_until, tz);
      if (!until || candidate.epochMilliseconds > until.epochMilliseconds)
        return null;
    }
    return new Date(candidate.epochMilliseconds);
  }
  if (!schedule.cron) return null;
  return nextCronFire(schedule.cron, schedule.timezone || "UTC", after);
}
type CronJobSafe = Pick<CronJobSpec, "schedule">;
const EVERY_RE = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i;
const CRON_FIELD_RE = /^[\d*\-/,]+$/;
const DOW_FIELD_RE =
  /^(?:[\d*\-/,]+|(?:mon|tue|wed|thu|fri|sat|sun)(?:-(?:mon|tue|wed|thu|fri|sat|sun))?(?:\/[\d]+)?)$/i;
export function isCronExpression(every: string): boolean {
  const parts = (every ?? "").trim().split(/\s+/).filter(Boolean);
  if (parts.length !== 5) return false;
  if (!parts.slice(0, 4).every((p) => CRON_FIELD_RE.test(p))) return false;
  return DOW_FIELD_RE.test(parts[4]!);
}
export function parseHeartbeatEvery(every: string): number {
  const trimmed = (every ?? "").trim();
  if (!trimmed) return 30 * 60;
  const m = EVERY_RE.exec(trimmed);
  if (!m) return 30 * 60;
  const total =
    Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
  return total <= 0 ? 30 * 60 : total;
}
export function nextIntervalFire(
  every: string,
  timeZone: string,
  after: Date,
): Date | null {
  if (isCronExpression(every)) {
    const parts = every.trim().split(/\s+/);
    parts[4] = toDowName(parts[4]!);
    return nextCronFire(parts.join(" "), timeZone || "UTC", after);
  }
  const seconds = parseHeartbeatEvery(every);
  return new Date(after.getTime() + seconds * 1000);
}
function toDowName(field: string): string {
  const map: Record<string, string> = {
    "0": "sun",
    "1": "mon",
    "2": "tue",
    "3": "wed",
    "4": "thu",
    "5": "fri",
    "6": "sat",
    "7": "sun",
  };
  const convert = (tok: string): string => {
    if (tok.includes("/")) {
      const i = tok.lastIndexOf("/");
      return convert(tok.slice(0, i)) + "/" + tok.slice(i + 1);
    }
    if (tok.includes("-"))
      return tok
        .split("-")
        .map((p) => map[p] ?? p)
        .join("-");
    return map[tok] ?? tok;
  };
  return field === "*" ? field : field.split(",").map(convert).join(",");
}
