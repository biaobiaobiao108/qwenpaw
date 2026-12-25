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
for (const action of ["delete", "edit", "history failure", "stop"])
  test("queued cron run after " + action, async () => {
    const workspaceDir = mkdtempSync(join(tmpdir(), "qp-queue-"));
    const gate = Promise.withResolvers<void>();
    const signals: AbortSignal[] = [];
    const manager = new CronManager({
      workspaceDir,
      agentId: "a",
      executeJob: async ({ signal }) => {
        signals.push(signal);
        await gate.promise;
        return {};
      },
    });
    const job = normalizeJob({
      id: "a",
      task_type: "text",
      text: "test",
      schedule: { type: "once", run_at: "2030-01-01T00:00:00Z" },
    });
    try {
      manager.createOrReplaceJob(job);
      await manager.runJob("a");
      await manager.runJob("a");
      if (action === "delete") manager.deleteJob("a");
      if (action === "stop") manager.stop();
      if (action === "edit")
        manager.createOrReplaceJob({ ...job, text: "edited" });
      if (action === "history failure")
        spyOn(manager.store, "appendHistory").mockImplementationOnce(() => {
          throw Error("disk full");
        });
      gate.resolve();
      await Bun.sleep(0);
      expect(signals).toHaveLength(action === "history failure" ? 2 : 1);
      expect(signals[0]?.aborted).toBe(
        action === "delete" || action === "stop",
      );
      expect(manager.store.getHistory("a")).toHaveLength(
        action === "delete" || action === "stop" ? 0 : 1,
      );
    } finally {
      gate.resolve();
      manager.stop();
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

test("editing and deleting another job preserves invalid and legacy records", async () => {
  const workspaceDir = mkdtempSync(join(tmpdir(), "qp-store-"));
  const manager = new CronManager({ workspaceDir, agentId: "a" });
  try {
    const path = manager.store.path;
    const legacy = {
      id: "old",
      task_type: "text",
      text: "existing",
      schedule: { cron: "0 9 * * *" },
    };
    const invalid = { ...legacy, id: "invalid", text: "" };
    const original = { version: 1, jobs: [legacy, invalid] };
    await Bun.write(path, JSON.stringify(original));
    await Bun.write(manager.store.historyPath("invalid"), "[{}]");
    await Bun.write(manager.store.historyPath("removed"), "[{}]");
    manager.start();
    expect(await Bun.file(manager.store.historyPath("invalid")).exists()).toBe(
      true,
    );
    expect(await Bun.file(manager.store.historyPath("removed")).exists()).toBe(
      false,
    );
    expect(manager.store.listJobs()).toHaveLength(1);
    manager.createOrReplaceJob(normalizeJob({ ...legacy, id: "new" }));
    manager.deleteJob("new");
    expect(await Bun.file(path).json()).toEqual(original);
  } finally {
    manager.stop();
    rmSync(workspaceDir, { recursive: true, force: true });
  }
});

test("concurrent runs reuse free slots, keep separate histories and abort together", async () => {
  const workspaceDir = mkdtempSync(join(tmpdir(), "qp-parallel-"));
  const gates = Array.from({ length: 4 }, () => Promise.withResolvers<void>());
  const runs: Array<{ slot: number; signal: AbortSignal }> = [];
  const manager = new CronManager({
    workspaceDir,
    agentId: "a",
    executeJob: async (ctx) => {
      const gate = gates[runs.length]!;
      runs.push(ctx);
      await gate.promise;
      return {};
    },
  });
  try {
    manager.createOrReplaceJob(
      normalizeJob({
        id: "a",
        task_type: "text",
        text: "message",
        schedule: { cron: "0 8 * * *" },
        runtime: { max_concurrency: 2 },
      }),
    );
    for (let i = 0; i < 4; i++) await manager.runJob("a");
    expect(runs.map((r) => r.slot)).toEqual([0, 1]);
    gates[1]!.resolve();
    await Bun.sleep(0);
    expect(runs.map((r) => r.slot)).toEqual([0, 1, 1]);
    expect(manager.getState("a").last_status).toBe("running");
    gates[0]!.resolve();
    await Bun.sleep(0);
    expect(manager.getHistory("a")).toHaveLength(2);
    expect(runs.map((r) => r.slot)).toEqual([0, 1, 1, 0]);
    manager.deleteJob("a");
    expect(runs.map((r) => r.signal.aborted)).toEqual([
      false,
      false,
      true,
      true,
    ]);
  } finally {
    manager.stop();
    for (const gate of gates) gate.resolve();
    await Bun.sleep(0);
    rmSync(workspaceDir, { recursive: true, force: true });
  }
});
