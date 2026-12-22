/// <reference lib="esnext.temporal" />

export function scheduleTime(value: string, zone: string) {
  try {
    if (/[T ]\d{2}:.*(?:Z|[+-]\d\d(?::?\d\d)?)$/i.test(value)) {
      return Temporal.Instant.from(value).toZonedDateTimeISO(zone);
    }
    return Temporal.PlainDateTime.from(value).toZonedDateTime(zone);
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}
