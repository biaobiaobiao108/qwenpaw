import { CronManager } from "./manager.ts";
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CronExecutor,
  type CronChannelSender,
  type CronChatManagerLike,
} from "./executor.ts";
import {
  boundedTraceMeta,
  cronSessionId,
  CronExecutionTimeout,
  safeSessionComponent,
  validateExecutionModel,
} from "./execution-support.ts";
import { normalizeJob, type CronJobSpec } from "./models.ts";
import { InboxTraceStore } from "./trace-store.ts";

function agentJob(overrides: Record<string, unknown> = {}): CronJobSpec {
  return normalizeJob({
    id: "job1",
    name: "Test job",
    schedule: { type: "cron", cron: "0 9 * * *" },
    task_type: "agent",
    request: {
      input: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    },
    dispatch: {
      type: "channel",
      channel: "console",
      target: { user_id: "u1", session_id: "s1" },
      mode: "stream",
      silent: false,
      meta: {},
    },
    runtime: { timeout_seconds: 30, share_session: false, tool_safety: true },
    ...overrides,
  });
}

function textJob(): CronJobSpec {
  return normalizeJob({
    id: "t1",
    name: "Text job",
    schedule: { type: "cron", cron: "0 9 * * *" },
    task_type: "text",
    text: "  hello  ",
    dispatch: {
      type: "channel",
      channel: "console",
      target: { user_id: "u1", session_id: "s1" },
      mode: "stream",
      silent: false,
      meta: { k: "v" },
    },
    runtime: {},
  });
}

function makeExecutor(sender: CronChannelSender) {
  const dir = mkdtempSync(join(tmpdir(), "qp-exec-"));
  const store = new InboxTraceStore(join(dir, "traces"));
  const executor = new CronExecutor({
    agentId: "default",
    traceStore: store,
    channelSender: sender,
    streamQuery: async function* () {
      yield { object: "message", status: "completed", content: [] };
    },
  });
  return { executor, store };
}

describe("session id helpers", () => {
  test("safe component passthrough and fallback hashing", () => {
    expect(safeSessionComponent("abc-123", "session")).toBe("abc-123");
    expect(safeSessionComponent(null, "session")).toMatch(
      /^session-[0-9a-f]{10}$/,
    );
    expect(safeSessionComponent("a/b c", "session")).toMatch(
      /^a-b-c-[0-9a-f]{10}$/,
    );
    expect(safeSessionComponent("x".repeat(40), "session").length).toBe(32);
  });
  test("cron session id", () => {
    expect(cronSessionId({ targetSessionId: "s1", jobId: "job1" })).toBe(
      "cron:s1:job:job1",
    );
  });
  test("bounded trace meta", () => {
    expect(boundedTraceMeta("short")).toBe("short");
    const long = boundedTraceMeta("y".repeat(300));
    expect(long.length).toBe(256);
    expect(long).toMatch(/-[0-9a-f]{10}$/);
  });
});

describe("validateExecutionModel", () => {
  const lookup = (id: string) =>
    id === "deepseek"
      ? {
          models: [{ id: "deepseek-chat" }],
          extra_models: [],
          removed_model_ids: [],
        }
      : null;
  test("no override passes", () => {
    const req: Record<string, unknown> = { request_context: {} };
    validateExecutionModel(req, lookup);
    expect(req["model_slot_override"]).toBeUndefined();
  });
  test("string override validated and normalized to slot dict", () => {
    const req: Record<string, unknown> = {
      model_slot_override: "deepseek:deepseek-chat",
      request_context: {},
    };
    validateExecutionModel(req, lookup);
    expect(req["model_slot_override"]).toEqual({
      provider_id: "deepseek",
      model: "deepseek-chat",
    });
  });
  test("unknown provider and model fail explicitly", () => {
    expect(() =>
      validateExecutionModel({ model_slot_override: "nope:m1" }, lookup),
    ).toThrow("Cron execution model provider not found: nope");
    expect(() =>
      validateExecutionModel({ model_slot_override: "deepseek:other" }, lookup),
    ).toThrow("Cron execution model not found: deepseek/other");
    expect(() =>
      validateExecutionModel({ model_slot_override: "garbage" }, lookup),
    ).toThrow("Invalid execution model selected for cron task");
  });
  test("nested context override used only when key absent", () => {
    const req: Record<string, unknown> = {
      request_context: { model_slot_override: "deepseek:deepseek-chat" },
    };
    validateExecutionModel(req, lookup);
    expect(req["model_slot_override"]).toEqual({
      provider_id: "deepseek",
      model: "deepseek-chat",
    });
    const explicit: Record<string, unknown> = {
      model_slot_override: null,
      request_context: { model_slot_override: "deepseek:deepseek-chat" },
    };
    validateExecutionModel(req, lookup);
    validateExecutionModel(explicit, lookup);
    expect(
      (explicit["request_context"] as Record<string, unknown>)[
        "model_slot_override"
      ],
    ).toBeUndefined();
  });
});

describe("text path", () => {
  test("sends trimmed text and reports success", async () => {
    const sent: unknown[] = [];
    const { executor } = makeExecutor({
      sendText: async (args) => {
        sent.push(args);
      },
    });
    const result = await executor.execute(textJob());
    expect(result.delivery_status).toBe("success");
    expect(result.run_id).toBeNull();
    expect(result.final_text).toBe("hello");
    expect(sent).toEqual([
      {
        channel: "console",
        userId: "u1",
        sessionId: "s1",
        text: "hello",
        meta: { k: "v" },
      },
    ]);
  });
  test("delivery failure captured, not thrown", async () => {
    const { executor } = makeExecutor({
      sendText: async () => {
        throw new Error("boom");
      },
    });
    const result = await executor.execute(textJob());
    expect(result.delivery_status).toBe("failed");
    expect(result.delivery_error).toBe("Error('boom')");
  });
});

describe("agent path", () => {
  test("stream mode forwards every event with suppress meta", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const dir = mkdtempSync(join(tmpdir(), "qp-exec-"));
    const store = new InboxTraceStore(join(dir, "traces"));
    const executor = new CronExecutor({
      agentId: "default",
      traceStore: store,
      channelSender: {
        sendText: async () => undefined,
        sendEvent: async (args) => {
          sent.push(args as unknown as Record<string, unknown>);
        },
      },
      streamQuery: async function* (req) {
        expect(req["session_id"]).toBe("cron:s1:job:job1");
        expect(req["session_source"]).toBe("cron");
        const ctx = req["request_context"] as Record<string, unknown>;
        expect(ctx["source"]).toBe("cron");
        expect(ctx["approval_level"]).toBe("auto");
        yield { object: "response", status: "in_progress" };
        yield { object: "message", status: "completed" };
      },
    });
    const result = await executor.execute(agentJob());
    expect(result.delivery_status).toBe("success");
    expect(result.session_id).toBe("cron:s1:job:job1");
    expect(sent.length).toBe(2);
    expect(sent[0]!["meta"]).toEqual({ suppress_console_push: true });
    const trace = await store.getTrace(result.run_id!);
    expect(trace?.status).toBe("success");
    expect(trace?.meta["run_session_id"]).toBe("cron:s1:job:job1");
  });

  test("final mode delivers only last completed message", async () => {
    const sent: unknown[] = [];
    const dir = mkdtempSync(join(tmpdir(), "qp-exec-"));
    const executor = new CronExecutor({
      agentId: "default",
      traceStore: new InboxTraceStore(join(dir, "traces")),
      channelSender: {
        sendText: async () => undefined,
        sendEvent: async (args) => {
          sent.push(args.event);
        },
      },
      streamQuery: async function* () {
        yield { object: "message", status: "in_progress", n: 1 };
        yield { object: "message", status: "completed", n: 2 };
        yield { object: "message", status: "completed", n: 3 };
      },
    });
    const job = agentJob();
    job.dispatch.mode = "final";
    const result = await executor.execute(job);
    expect(result.delivery_status).toBe("success");
    expect(sent).toEqual([{ object: "message", status: "completed", n: 3 }]);
  });

  test("final mode without completed message reports no_content", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-exec-"));
    const executor = new CronExecutor({
      agentId: "default",
      traceStore: new InboxTraceStore(join(dir, "traces")),
      channelSender: {
        sendText: async () => undefined,
        sendEvent: async () => undefined,
      },
      streamQuery: async function* () {
        yield { object: "response", status: "completed" };
      },
    });
    const job = agentJob();
    job.dispatch.mode = "final";
    const result = await executor.execute(job);
    expect(result.delivery_status).toBe("no_content");
  });

  test("silent mode consumes without delivery", async () => {
    let sends = 0;
    const dir = mkdtempSync(join(tmpdir(), "qp-exec-"));
    const executor = new CronExecutor({
      agentId: "default",
      traceStore: new InboxTraceStore(join(dir, "traces")),
      channelSender: {
        sendText: async () => undefined,
        sendEvent: async () => {
          sends++;
        },
      },
      streamQuery: async function* () {
        yield { object: "message", status: "in_progress" };
        yield {
          object: "message",
          status: "completed",
          role: "assistant",
          content: [{ type: "text", text: "daily report" }],
        };
      },
    });
    const job = agentJob();
    job.dispatch.silent = true;
    const result = await executor.execute(job);
    expect(result.delivery_status).toBe("suppressed");
    expect(sends).toBe(0);
    expect(result.final_text).toBe("daily report");
    const trace = await new InboxTraceStore(join(dir, "traces")).getTrace(
      result.run_id!,
    );
    expect(trace?.events).toHaveLength(1);
    expect(trace?.events[0]?.event).toMatchObject({ role: "assistant" });
  });

  test("delivery error recorded once, run still succeeds", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-exec-"));
    const executor = new CronExecutor({
      agentId: "default",
      traceStore: new InboxTraceStore(join(dir, "traces")),
      channelSender: {
        sendText: async () => undefined,
        sendEvent: async () => {
          throw new Error("down");
        },
      },
      streamQuery: async function* () {
        yield { object: "response", status: "in_progress" };
        yield { object: "response", status: "completed" };
      },
    });
    const result = await executor.execute(agentJob());
    expect(result.delivery_status).toBe("failed");
    expect(result.delivery_error).toBe("Error('down')");
  });

  test("timeout finalizes trace and throws CronExecutionTimeout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-exec-"));
    const store = new InboxTraceStore(join(dir, "traces"));
    let aborted = false;
    const executor = new CronExecutor({
      agentId: "default",
      traceStore: store,
      channelSender: { sendText: async () => undefined },
      streamQuery: async function* (_, signal) {
        await new Promise<void>((resolve) =>
          signal.addEventListener(
            "abort",
            () => {
              aborted = true;
              resolve();
            },
            { once: true },
          ),
        );
        yield { object: "message", status: "completed" };
      },
    });
    const job = agentJob();
    job.runtime.timeout_seconds = 0.05;
    let caught: unknown;
    try {
      await executor.execute(job);
    } catch (exc) {
      caught = exc;
    }
    expect(caught).toBeInstanceOf(CronExecutionTimeout);
    const trace = await store.getTrace((caught as CronExecutionTimeout).runId);
    expect(trace?.status).toBe("timeout");
    expect(aborted).toBe(true);
  });

  test("chat registration and touch when chat manager injected", async () => {
    const calls: string[] = [];
    const chatManager: CronChatManagerLike = {
      getOrCreateChat: async (args) => {
        calls.push(`create:${args.sessionId}:${args.source}`);
        return { id: "chat-1" };
      },
      touchChat: async (id) => {
        calls.push(`touch:${id}`);
      },
    };
    const dir = mkdtempSync(join(tmpdir(), "qp-exec-"));
    const executor = new CronExecutor({
      agentId: "default",
      traceStore: new InboxTraceStore(join(dir, "traces")),
      channelSender: { sendText: async () => undefined },
      streamQuery: async function* () {
        yield { object: "message", status: "completed" };
      },
      chatManager,
    });
    await executor.execute(agentJob());
    expect(calls).toEqual(["create:cron:s1:job:job1:cron", "touch:chat-1"]);
  });

  test("missing streamQuery fails explicitly with trace error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-exec-"));
    const store = new InboxTraceStore(join(dir, "traces"));
    const executor = new CronExecutor({
      agentId: "default",
      traceStore: store,
      channelSender: { sendText: async () => undefined },
    });
    let caught: unknown;
    try {
      await executor.execute(agentJob());
    } catch (exc) {
      caught = exc;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("streamQuery is not available");
  });
});

for (const silent of [true, false])
  test(
    "manager retains the answer and trace for " +
      (silent ? "silent" : "failed delivery"),
    async () => {
      const workspaceDir = mkdtempSync(join(tmpdir(), "qp-result-"));
      const traceStore = new InboxTraceStore(join(workspaceDir, "traces"));
      const executor = new CronExecutor({
        agentId: "a",
        traceStore,
        channelSender: {
          async sendText() {},
          async sendEvent() {
            throw Error("offline");
          },
        },
        streamQuery: async function* () {
          yield {
            object: "message",
            type: "message",
            status: "completed",
            role: "assistant",
            content: [{ type: "text", text: "answer" }],
          };
          yield {
            object: "message",
            type: "plugin_call_output",
            status: "completed",
            content: "tool output",
          };
        },
      });
      const inbox = Promise.withResolvers<{
        body: string;
        payload: Record<string, unknown>;
        eventType: string;
      }>();
      const manager = new CronManager({
        agentId: "a",
        workspaceDir,
        executeJob: ({ job, signal }) => executor.execute(job, { signal }),
        onInboxEvent: inbox.resolve,
      });
      const job = agentJob({ save_result_to_inbox: silent });
      job.dispatch.silent = silent;
      manager.createOrReplaceJob(job);
      await manager.runJob(job.id!);
      const event = await inbox.promise;
      expect(event.eventType).toBe(
        silent ? "cron_result" : "cron_delivery_failed_fallback",
      );
      expect(event.body).toBe("answer");
      const trace = await traceStore.getTrace(String(event.payload.run_id));
      expect(trace?.events).toHaveLength(2);
      expect(trace?.meta.run_session_id).toBe(event.payload.run_session_id);
      manager.stop();
    },
  );

test("external cancellation interrupts a pending runtime query", async () => {
  const started = Promise.withResolvers<void>();
  const controller = new AbortController();
  let interrupted = false;
  const executor = new CronExecutor({
    agentId: "a",
    traceStore: new InboxTraceStore(mkdtempSync(join(tmpdir(), "qp-cancel-"))),
    channelSender: { async sendText() {} },
    streamQuery: async function* (_, signal) {
      started.resolve();
      await new Promise<void>((resolve) =>
        signal.addEventListener(
          "abort",
          () => {
            interrupted = true;
            resolve();
          },
          { once: true },
        ),
      );
      yield {};
    },
  });
  const result = executor.execute(agentJob(), { signal: controller.signal });
  await started.promise;
  controller.abort();
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  expect(interrupted).toBe(true);
});

test("only independent jobs use separate concurrent sessions", async () => {
  const { executor } = makeExecutor({
    sendText: async () => {},
    sendEvent: async () => {},
  });
  const job = agentJob();
  expect((await executor.execute(job, { slot: 1 })).session_id).toBe(
    "cron:s1:job:job1:slot:1",
  );
  job.runtime.share_session = true;
  expect((await executor.execute(job, { slot: 1 })).session_id).toBe("s1");
});
