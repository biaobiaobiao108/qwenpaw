import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BackgroundTaskStore,
  STATE_COMPLETED,
  STATE_FAILED,
  newTaskRecord,
  summarizeResult,
  taskView,
} from "./task-store.ts";

let dir: string;
let store: BackgroundTaskStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-taskstore-"));
  store = new BackgroundTaskStore(dir);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function record(
  taskId: string,
  overrides: Partial<Omit<Parameters<typeof newTaskRecord>[0], "taskId">> = {},
) {
  return newTaskRecord({
    taskId,
    callerSessionId: "caller-1",
    callerAgentId: "default",
    targetSessionId: "sess-1",
    targetChatId: "chat-1",
    targetAgentId: "default",
    title: "Job",
    timeoutS: 60,
    ...overrides,
  });
}

describe("BackgroundTaskStore", () => {
  test("create and client_request dedup; duplicate task_id rejected", async () => {
    const first = await store.createTask(
      record("task-1", { clientRequestId: "req-1" }),
    );
    expect(first.created).toBe(true);
    const again = await store.createTask(
      record("task-2", { clientRequestId: "req-1" }),
    );
    expect(again.created).toBe(false);
    expect(again.record["task_id"]).toBe("task-1");
    await expect(store.createTask(record("task-1"))).rejects.toThrow(
      "duplicate task_id: task-1",
    );
    const found = await store.findByClientRequest("caller-1", "req-1");
    expect(found?.["task_id"]).toBe("task-1");
  });

  test("transition CAS: first terminal writer wins; guards enforced", async () => {
    await store.createTask(record("task-1"));
    const won = await store.transitionTask("task-1", {
      toState: STATE_COMPLETED,
      fields: { result: { status: "completed" } },
    });
    expect(won.changed).toBe(true);
    const lost = await store.transitionTask("task-1", {
      toState: STATE_FAILED,
      fields: { result: { status: "failed" } },
    });
    expect(lost.changed).toBe(false);
    expect(lost.record?.["state"]).toBe(STATE_COMPLETED);
    await expect(
      store.transitionTask("task-1", { toState: "running" }),
    ).rejects.toThrow("not a terminal state: running");
    await expect(
      store.updateTask("task-1", { state: "failed" }),
    ).rejects.toThrow("use transition_task for state changes");
    await expect(store.updateTask("task-1", { task_id: "x" })).rejects.toThrow(
      "task_id is immutable",
    );
    const missing = await store.transitionTask("nope", {
      toState: STATE_COMPLETED,
    });
    expect(missing).toEqual({ record: null, changed: false });
  });

  test("list filters, newest-first ordering and cursor pagination", async () => {
    for (let i = 1; i <= 5; i++) {
      const rec = record(`task-${i}`, {
        parentTaskId: i > 3 ? "task-1" : null,
      });
      rec["created_at"] = 1000 + i;
      await store.createTask(rec);
    }
    await store.transitionTask("task-5", { toState: STATE_COMPLETED });
    const page1 = await store.listTasks({
      callerSessionId: "caller-1",
      limit: 2,
    });
    expect(page1.tasks.map((t) => t["task_id"])).toEqual(["task-5", "task-4"]);
    expect(page1.nextCursor).not.toBeNull();
    const page2 = await store.listTasks({
      callerSessionId: "caller-1",
      limit: 2,
      cursor: page1.nextCursor,
    });
    expect(page2.tasks.map((t) => t["task_id"])).toEqual(["task-3", "task-2"]);
    const byParent = await store.listTasks({ parentTaskId: "task-1" });
    expect(byParent.tasks).toHaveLength(2);
    const byState = await store.listTasks({ state: STATE_COMPLETED });
    expect(byState.tasks.map((t) => t["task_id"])).toEqual(["task-5"]);
    await expect(store.listTasks({ cursor: "!!!" })).rejects.toThrow(
      "invalid task cursor",
    );
  });

  test("task_view projections and summarize_result truncation", async () => {
    await store.createTask(record("task-1"));
    const raw = await store.getTask("task-1");
    const view = taskView(raw!, { includeStatus: true });
    expect(view["status"]).toBe("running");
    expect(view["result"]).toBeUndefined();
    expect(view["caller_session_id"]).toBeUndefined();
    const listView = taskView(raw!, { includeStatus: false });
    expect(listView["status"]).toBeUndefined();
    expect(listView["state"]).toBe("running");
    expect(
      summarizeResult({
        status: "completed",
        output: [{ content: [{ type: "text", text: "x".repeat(300) }] }],
      }),
    ).toBe(`${"x".repeat(277)}...`);
    expect(
      summarizeResult({ status: "failed", error: { message: "bad" } }),
    ).toBe("bad");
    expect(summarizeResult("nope")).toBeNull();
  });

  test("reconcile_running fails orphans; notified claim is single-winner", async () => {
    await store.createTask(record("task-1"));
    await store.createTask(record("task-2"));
    await store.transitionTask("task-2", { toState: STATE_COMPLETED });
    const changed = await store.reconcileRunning();
    expect(changed).toBe(1);
    const orphan = await store.getTask("task-1");
    expect(orphan?.["state"]).toBe(STATE_FAILED);
    expect(orphan?.["result_summary"]).toBe("process restarted");
    expect(await store.markNotified("task-2")).toBe(true);
    expect(await store.markNotified("task-2")).toBe(false);
    const pending = await store.listNotifiable({});
    expect(pending.map((t) => t["task_id"])).toEqual(["task-1"]);
    expect(await store.releaseNotification("task-2")).toBe(true);
    expect(await store.markNotified("task-2")).toBe(true);
  });

  test("purge_expired drops old terminal records and their artifacts", async () => {
    const rec = record("task-old");
    rec["created_at"] = 1000;
    await store.createTask(rec);
    await store.transitionTask("task-old", { toState: STATE_COMPLETED });
    const stored = await store.getTask("task-old");
    stored!["finished_at"] = 1000;
    await store.updateTask("task-old", { finished_at: 1000 });
    const big = {
      status: "completed",
      output: [{ content: [{ type: "text", text: "y".repeat(40000) }] }],
    };
    const prepared = await store.artifacts.prepareResult("task-old", big);
    expect(prepared.artifacts).toHaveLength(1);
    await store.updateTask("task-old", { artifacts: prepared.artifacts });
    const removed = await store.purgeExpired();
    expect(removed).toBe(1);
    expect(await store.getTask("task-old")).toBeNull();
    expect(existsSync(join(dir, "task_artifacts", "task-old"))).toBe(false);
  });

  test("corrupt store is quarantined instead of wiped", async () => {
    writeFileSync(store.tasksPath, "{not json");
    const tasks = await store.getTasks(["task-1"]);
    expect(tasks.size).toBe(0);
    await store.createTask(record("task-9"));
    const raw = readFileSync(store.tasksPath, "utf8");
    expect(raw).toContain("task-9");
  });

  test("record file is sorted-keys indent-2 JSON", async () => {
    await store.createTask(record("task-1"));
    const raw = readFileSync(store.tasksPath, "utf8");
    const parsed = JSON.parse(raw) as Array<Record<string, unknown>>;
    expect(Array.isArray(parsed)).toBe(true);
    // Keys sorted: caller_agent_id appears before task_id.
    expect(raw.indexOf('"caller_agent_id"')).toBeLessThan(
      raw.indexOf('"task_id"'),
    );
    expect(raw.startsWith("[\n  {")).toBe(true);
  });
});
