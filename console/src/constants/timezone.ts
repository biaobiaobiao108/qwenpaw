const TIMEZONE_ID_SET = new Set([
  "America/Los_Angeles",
  "America/Denver",
  "America/Chicago",
  "America/New_York",
  "America/Toronto",
  "UTC",
  "Europe/London",
  "Europe/Paris",
  "Europe/Berlin",
  "Europe/Moscow",
  "Asia/Dubai",
  "Asia/Jakarta",
  "Asia/Shanghai",
  "Asia/Hong_Kong",
  "Asia/Singapore",
  "Asia/Tokyo",
  "Asia/Seoul",
  "Australia/Sydney",
  "Australia/Melbourne",
  "Pacific/Auckland",
]);

export interface TimezoneOption {
  value: string; // for timezone id
  label: string; // for display text
}

function getLocalizedName(tzName: string, lang: string): string {
  const locale = { zh: "zh-CN", en: "en" }[lang] || "en";
  try {
    const parts = new Intl.DateTimeFormat(locale, {
      timeZone: tzName,
      timeZoneName: "long",
    }).formatToParts(new Date());
    return parts.find((p) => p.type === "timeZoneName")?.value || tzName;
  } catch {
    return tzName;
  }
}

function offsetMinutes(tzName: string, now: Date): number {
  try {
    const text =
      new Intl.DateTimeFormat("en", {
        timeZone: tzName,
        timeZoneName: "longOffset",
      })
        .formatToParts(now)
        .find((p) => p.type === "timeZoneName")?.value ?? "";
    const match = text.match(/GMT([+-])(\d{1,2}):(\d{2})/);
    if (!match) return 0;
    const minutes = Number(match[2]) * 60 + Number(match[3]);
    return match[1] === "-" ? -minutes : minutes;
  } catch {
    return 0;
  }
}

function offsetLabel(tzName: string, now: Date): string {
  try {
    const text =
      new Intl.DateTimeFormat("en", {
        timeZone: tzName,
        timeZoneName: "longOffset",
      })
        .formatToParts(now)
        .find((p) => p.type === "timeZoneName")?.value ?? "";
    return text.replace(/^GMT/, "") || "+00:00";
  } catch {
    return "+00:00";
  }
}

export function getTimezoneOptions(lang: string = "en"): TimezoneOption[] {
  const now = new Date();
  return [...TIMEZONE_ID_SET]
    .map((value) => ({
      value,
      offset: offsetMinutes(value, now),
      label: `${getLocalizedName(value, lang)} (${offsetLabel(value, now)}, ${value})`,
    }))
    .sort((a, b) => a.offset - b.offset)
    .map(({ value, label }) => ({ value, label }));
}
