import { describe, expect, test } from "bun:test";

import { nextCronFire, parseCronExpression } from "./schedule.ts";

describe("cron day-of-week numbering (0-6, 0=Sunday)", () => {
  test("0 and 7 both mean Sunday", () => {
    expect(parseCronExpression("0 9 * * 0").dow.matches(0)).toBe(true);
    expect(parseCronExpression("0 9 * * 7").dow.matches(0)).toBe(true);
    expect(parseCronExpression("0 9 * * sun").dow.matches(0)).toBe(true);
    expect(parseCronExpression("0 9 * * 1").dow.matches(0)).toBe(false);
  });

  test("expands numeric Sunday endpoints before stepping", () => {
    const days = (raw: string) =>
      [0, 1, 2, 3, 4, 5, 6].filter(
        parseCronExpression("0 9 * * " + raw).dow.matches,
      );
    expect(days("0-7")).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(days("1-7/2")).toEqual([0, 1, 3, 5]);
    expect(days("0-7/2")).toEqual([0, 2, 4, 6]);
    expect(days("7-2")).toEqual([0, 1, 2]);
    expect(days("7-7")).toEqual([0]);
  });
  test("fri-sun wraps across the week boundary", () => {
    const dow = parseCronExpression("0 9 * * fri-sun").dow;
    expect(dow.matches(5)).toBe(true);
    expect(dow.matches(6)).toBe(true);
    expect(dow.matches(0)).toBe(true);
    expect(dow.matches(4)).toBe(false);
  });

  test("reversed ranges outside day-of-week throw", () => {
    expect(() => parseCronExpression("30-10 * * * *")).toThrow();
    expect(() => parseCronExpression("* * * * 8")).toThrow();
  });

  test("nextCronFire lands on Sunday for a Sunday schedule", () => {
    // 2026-12-19 is a Saturday; the next Sunday 09:00 UTC is 2026-12-20.
    const next = nextCronFire(
      "0 9 * * 0",
      "UTC",
      new Date("2026-12-19T10:00:00Z"),
    );
    expect(next?.toISOString()).toBe("2026-12-20T09:00:00.000Z");
  });
});
