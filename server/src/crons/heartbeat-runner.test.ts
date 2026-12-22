import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  runHeartbeatOnce,
  type HeartbeatInboxEvent,
  type HeartbeatRunnerDeps,
} from "./heartbeat-runner.ts";
import { InboxTraceStore } from "./trace-store.ts";

function setup(
  overrides: Partial<HeartbeatRunnerDeps> = {},
): HeartbeatRunnerDeps & { inbox: HeartbeatInboxEvent[]; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "qp-hb-"));
  mkdirSync(dir, { recursive: true });
  const inbox: HeartbeatInboxEvent[] = [];
  const deps: HeartbeatRunnerDeps = {
    agentId: "default",
    workspaceDir: dir,
    timezone: "UTC",
    heartbeatConfig: () => ({
      enabled: true,
      every: "30m",
      target: "main",
      timeoutSeconds: 30,
      activeHours: null,
    }),
    traceStore: new InboxTraceStore(join(dir, "traces")),
    onInboxEvent: (event) => {
      inbox.push(event);
    },
    ...overrides,
  };
  return Object.assign(deps, { inbox, dir });
}

describe("heartbeat runner", () => {
  test("no HEARTBEAT.md skips without touching stream", async () => {
    let called = false;
    const deps = setup({
      streamQuery: async function* () {
        called = true;
        yield { object: "message", status: "completed" };
      },
    });
    await runHeartbeatOnce(deps);
    expect(called).toBe(false);
  });

  test("empty HEARTBEAT.md skips", async () => {
    const deps = setup({
      streamQuery: () => {
        throw new Error("must not run");
      },
    });
    writeFileSync(join(deps.dir, "HEARTBEAT.md"), "   \n");
    await runHeartbeatOnce(deps);
  });

  test("main target runs stream without inbox event", async () => {
    const deps = setup({
      streamQuery: async function* (req) {
        expect(req["session_id"]).toBe("main");
        expect(req["channel"]).toBe("console");
        yield { object: "message", status: "completed" };
      },
    });
    writeFileSync(join(deps.dir, "HEARTBEAT.md"), "check things");
    await runHeartbeatOnce(deps);
    expect(deps.inbox.length).toBe(0);
  });

  test("missing streamQuery throws explicitly", async () => {
    const deps = setup();
    writeFileSync(join(deps.dir, "HEARTBEAT.md"), "check things");
    await expect(runHeartbeatOnce(deps)).rejects.toThrow(
      "streamQuery is not available",
    );
  });

  test("inbox target emits result with preview from session delta", async () => {
    const messages: Array<Record<string, unknown>> = [];
    const deps = setup({
      heartbeatConfig: () => ({
        enabled: true,
        every: "30m",
        target: "inbox",
        timeoutSeconds: 30,
        activeHours: null,
      }),
      sessionRunner: {
        session: {
          getSessionStateDict: async () => ({
            agent: { state: { context: [...messages] } },
          }),
        },
      },
      streamQuery: async function* () {
        messages.push({
          role: "assistant",
          created_at: "2026-01-01T00:00:00+00:00",
          content: [{ type: "text", text: "all good" }],
        });
        yield { object: "message", status: "completed" };
      },
    });
    writeFileSync(join(deps.dir, "HEARTBEAT.md"), "check things");
    await runHeartbeatOnce(deps);
    expect(deps.inbox.length).toBe(1);
    expect(deps.inbox[0]!.eventType).toBe("heartbeat_result");
    expect(deps.inbox[0]!.body).toBe("all good");
    expect(deps.inbox[0]!.payload["target"]).toBe("inbox");
  });

  test("last target forwards events to dispatch sendEvent", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const deps = setup({
      heartbeatConfig: () => ({
        enabled: true,
        every: "30m",
        target: "last",
        timeoutSeconds: 30,
        activeHours: null,
      }),
      lastDispatch: () => ({
        channel: "telegram",
        user_id: "u9",
        session_id: "s9",
      }),
      channelSender: {
        sendEvent: async (args) => {
          sent.push(args as unknown as Record<string, unknown>);
        },
      },
      streamQuery: async function* () {
        yield { object: "message", status: "completed" };
      },
    });
    writeFileSync(join(deps.dir, "HEARTBEAT.md"), "check things");
    await runHeartbeatOnce(deps);
    expect(sent.length).toBe(1);
    expect(sent[0]!["channel"]).toBe("telegram");
    expect(sent[0]!["userId"]).toBe("u9");
  });

  test("inbox timeout emits timeout event and trace timeout", async () => {
    const deps = setup({
      heartbeatConfig: () => ({
        enabled: true,
        every: "30m",
        target: "inbox",
        timeoutSeconds: 0.05,
        activeHours: null,
      }),
      streamQuery: async function* () {
        await new Promise((r) => setTimeout(r, 5000));
        yield { object: "message", status: "completed" };
      },
    });
    writeFileSync(join(deps.dir, "HEARTBEAT.md"), "check things");
    await runHeartbeatOnce(deps);
    expect(deps.inbox.length).toBe(1);
    expect(deps.inbox[0]!.eventType).toBe("heartbeat_timeout");
    expect(deps.inbox[0]!.severity).toBe("error");
  });
});
