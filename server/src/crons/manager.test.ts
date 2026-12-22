import { test, expect, spyOn, setSystemTime } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeJob, normalizeSchedule } from "./models.ts";
import { nextJobFire } from "./schedule.ts";
import { CronManager } from "./manager.ts";

test("once uses the selected zone, preserves offsets and repeats on calendar days", () => {
  const next = (run_at: string, timezone: string, after: string, extra = {}) =>
    nextJobFire(
      {
        schedule: normalizeSchedule({
          type: "once",
          run_at,
          timezone,
          ...extra,
        }),
      },
      new Date(after),
    )?.toISOString();
  expect(next("2027-01-01T09:00:00", "Asia/Shanghai", "2026-12-31")).toBe(
    "2027-01-01T01:00:00.000Z",
  );
  expect(next("2027-01-01T09:00:00Z", "Asia/Shanghai", "2026-12-31")).toBe(
    "2027-01-01T09:00:00.000Z",
  );
  expect(
    next("2026-03-07T09:00:00", "America/New_York", "2026-03-07T14:00Z", {
      repeat_every_days: 1,
      repeat_end_type: "until",
      repeat_until: "2026-03-08T09:00",
    }),
  ).toBe("2026-03-08T13:00:00.000Z");
  expect(
    next("2026-03-07T09:00:00", "America/New_York", "2026-03-08T13:00Z", {
      repeat_every_days: 1,
      repeat_end_type: "count",
      repeat_count: 2,
    }),
  ).toBeUndefined();
});
for (const mode of ["failure", "replace", "long"])
  test("scheduled job: " + mode, async () => {
    const workspaceDir = mkdtempSync(join(tmpdir(), "qp-cron-"));
    const start = Date.UTC(2027, 0, 1);
    const due = start + (mode === "long" ? 30 * 86400000 : 1000);
    const job = normalizeJob({
      id: "a",
      task_type: "text",
      text: "test",
      schedule: {
        type: "once",
        run_at: new Date(due).toISOString(),
        repeat_every_days: 1,
      },
    });
    let runs = 0;
    const manager = new CronManager({
      workspaceDir,
      agentId: "a",
      executeJob: async () => {
        runs++;
        if (mode === "failure") throw Error("offline");
        if (mode === "replace") manager.createOrReplaceJob(job);
        return {};
      },
    });
    setSystemTime(start);
    const timers = spyOn(globalThis, "setTimeout");
    try {
      manager.start();
      manager.createOrReplaceJob(job);
      const fire = () => {
        const call = timers.mock.calls.at(-1)!;
        clearTimeout(
          timers.mock.results.at(-1)!.value as ReturnType<typeof setTimeout>,
        );
        (call[0] as () => void)();
      };
      if (mode === "long") {
        expect(timers.mock.calls[0]![1]).toBe(2147483647);
        setSystemTime(start + 2147483647);
        fire();
        expect(runs).toBe(0);
        expect(timers.mock.calls.at(-1)![1]).toBe(due - Date.now());
      }
      setSystemTime(due);
      fire();
      await Bun.sleep(0);
      expect(runs).toBe(1);
      expect(
        timers.mock.calls.filter((call) => call[1] === 86400000),
      ).toHaveLength(1);
      expect(manager.getState("a").last_status).toBe(
        mode === "failure" ? "error" : "success",
      );
    } finally {
      manager.stop();
      timers.mockRestore();
      setSystemTime();
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });
