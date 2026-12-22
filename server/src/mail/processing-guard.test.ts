import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MailProcessingGuard } from "./processing-guard.ts";

function tmpPath(): string {
  return join(mkdtempSync(join(tmpdir(), "qp-guard-")), "guard.json");
}

function guard(path = tmpPath(), fingerprint = "mailbox") {
  return new MailProcessingGuard(path, fingerprint);
}

function pauseBatch(g: MailProcessingGuard, source = "monitor") {
  const uids = Array.from({ length: 51 }, (_, i) => i + 1);
  expect(g.checkBatch(source, uids, 7)).toBe(false);
  const pause = g.getPause();
  expect(pause).not.toBeNull();
  return { pause: pause!, uids };
}

describe("MailProcessingGuard batch consent", () => {
  test("boundary counts and public pause shape", () => {
    for (const count of [0, 1, 50, 51, 1033]) {
      const path = tmpPath();
      const g = guard(path);
      const uids = Array.from({ length: count }, (_, i) => i + 1);
      expect(g.checkBatch("monitor", uids, 7)).toBe(count <= 50);
      const pause = g.getPause();
      if (count <= 50) {
        expect(pause).toBeNull();
      } else {
        expect(pause?.reason).toBe("batch");
        expect(pause?.count).toBe(count);
        expect(Object.keys(pause!).sort()).toEqual([
          "count",
          "notified",
          "pause_id",
          "reason",
        ]);
        expect(guard(path).getPause()).toEqual(pause);
      }
    }
  });

  test("confirmation survives restart and covers only shown uids", () => {
    const path = tmpPath();
    let g = guard(path);
    const { pause, uids } = pauseBatch(g);
    expect(g.resume(pause.pause_id)).toBe(true);
    g = guard(path);
    expect(g.checkBatch("monitor", uids, 7)).toBe(true);
    expect(g.checkBatch("monitor", uids.slice(20), 7)).toBe(true);
    expect(
      g.checkBatch(
        "monitor",
        [...uids.slice(20), ...Array.from({ length: 51 }, (_, i) => 101 + i)],
        7,
      ),
    ).toBe(false);
    const nextPause = g.getPause();
    expect(nextPause?.count).toBe(51);
    expect(nextPause?.pause_id).not.toBe(pause.pause_id);
    expect(g.resume(pause.pause_id)).toBe(false);
    expect(g.resume(nextPause!.pause_id)).toBe(true);
    expect(
      g.checkBatch(
        "monitor",
        [...uids.slice(20), ...Array.from({ length: 51 }, (_, i) => 101 + i)],
        7,
      ),
    ).toBe(true);
  });

  test("authorization is source and uidvalidity scoped", () => {
    const path = tmpPath();
    const g = guard(path);
    const { pause, uids } = pauseBatch(g);
    expect(g.resume(pause.pause_id)).toBe(true);
    for (const [source, validity] of [
      ["approved", 7],
      ["monitor", 8],
      ["monitor", null],
    ] as Array<[string, number | null]>) {
      expect(g.checkBatch(source, uids, validity)).toBe(false);
      expect(g.getPause()?.count).toBe(51);
      expect(g.resume(g.getPause()!.pause_id)).toBe(true);
      // re-pause: clear by resuming again would be needed; instead fresh guard per case below
      void path;
    }
  });

  test("new mailbox does not inherit consent", () => {
    const path = tmpPath();
    const original = guard(path);
    const { pause, uids } = pauseBatch(original);
    const replacement = guard(path, "new-mailbox");
    expect(replacement.getPause()).toBeNull();
    expect(replacement.resume(pause.pause_id)).toBe(false);
    expect(replacement.checkBatch("monitor", uids, 7)).toBe(false);
    expect(replacement.getPause()?.pause_id).not.toBe(pause.pause_id);
  });
});

describe("MailProcessingGuard failure circuit", () => {
  test("three consecutive failures pause; success resets", () => {
    const path = tmpPath();
    let g = guard(path);
    g.recordResult(false);
    g.recordResult(false);
    g = guard(path);
    expect(g.getPause()).toBeNull();
    g.recordResult(true);
    g.recordResult(false);
    g.recordResult(false);
    expect(g.getPause()).toBeNull();
    g.recordResult(false);
    const pause = g.getPause();
    expect(pause?.reason).toBe("failures");
    expect(pause?.count).toBe(3);
    expect(g.checkBatch("approved", [1], 7)).toBe(false);
    expect(guard(path).getPause()).toEqual(pause);
    expect(g.resume("stale")).toBe(false);
    expect(g.resume(pause!.pause_id)).toBe(true);
    expect(g.resume(pause!.pause_id)).toBe(false);
    g.recordResult(false);
    expect(g.getPause()).toBeNull();
    // Resuming a failure pause grants no batch permission.
    expect(
      g.checkBatch(
        "approved",
        Array.from({ length: 51 }, (_, i) => i + 1),
        7,
      ),
    ).toBe(false);
  });

  test("notification ack cannot ack a different pause", () => {
    const path = tmpPath();
    const g = guard(path);
    const { pause } = pauseBatch(g);
    g.markNotified("stale");
    expect(g.getPause()?.notified).toBe(false);
    g.markNotified(pause.pause_id);
    expect(guard(path).getPause()?.notified).toBe(true);
    expect(g.resume(pause.pause_id)).toBe(true);
  });

  test("corrupt state installs state_error pause", () => {
    const path = tmpPath();
    writeFileSync(path, "{not json", "utf8");
    const g = guard(path);
    expect(g.getPause()?.reason).toBe("state_error");
  });
});
