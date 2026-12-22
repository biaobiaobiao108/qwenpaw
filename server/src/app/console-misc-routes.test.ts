import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFetchHandler } from "./server.ts";
import { ConsolePushStore } from "./console-push-store.ts";
import { NotificationStore } from "./notification-store.ts";
import { ApprovalService } from "./approvals/service.ts";
import {
  GuardFinding,
  ToolGuardResult,
} from "../security/tool-guard/models.ts";

let dir: string;
let workspace: string;
let pushStore: ConsolePushStore;
let approvals: ApprovalService;

const PNG_1X1 = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489" +
    "0000000a49444154789c63c0000000020001e221bc330000000049454e44ae426082",
  "hex",
);

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "qp-console-misc-"));
  workspace = join(dir, "workspaces", "default");
  mkdirSync(workspace, { recursive: true });
  await Bun.write(
    join(dir, "config.json"),
    JSON.stringify({
      agents: {
        active_agent: "default",
        profiles: {
          default: { id: "default", workspace_dir: workspace },
        },
      },
    }),
  );
  await Bun.write(
    join(workspace, "agent.json"),
    JSON.stringify({ id: "default", name: "Main", backend: "qwenpaw" }),
  );
  pushStore = new ConsolePushStore();
  approvals = new ApprovalService();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function handler() {
  const notifications = new NotificationStore(() => 1000);
  notifications.publish({
    category: "cron",
    agentId: "default",
    title: "Cron",
    body: "hi",
  });
  return createFetchHandler({
    health: { startupReady: true, startedAt: 0, listLoadedAgents: () => [] },
    workingDir: dir,
    approvalService: approvals,
    notificationStore: notifications,
    consolePushStore: pushStore,
  });
}

const call = (path: string, init?: RequestInit) =>
  handler()(new Request(`http://localhost${path}`, init));

describe("console misc routes", () => {
  test("upload stores file under workspace media and returns url/size", async () => {
    const form = new FormData();
    form.append(
      "file",
      new File([PNG_1X1], "my pic.png", { type: "image/png" }),
    );
    const res = await call("/api/console/upload", {
      method: "POST",
      body: form,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      url: string;
      file_name: string;
      size: number;
    };
    expect(body.file_name).toBe("my_pic.png");
    expect(body.size).toBe(PNG_1X1.length);
    expect(body.url.startsWith(join(workspace, "media"))).toBe(true);
    expect(existsSync(body.url)).toBe(true);
  });

  test("upload rejects damaged image bytes", async () => {
    const form = new FormData();
    form.append(
      "file",
      new File(["not an image"], "fake.png", { type: "image/png" }),
    );
    const res = await call("/api/console/upload", {
      method: "POST",
      body: form,
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { detail: string };
    expect(body.detail).toBe(
      "The image is damaged or unsupported. Please upload it again.",
    );
  });

  test("push-messages without session returns recent plus approvals and notifications", async () => {
    pushStore.append("sess-1", "hello");
    const pending = await approvals.createPending({
      session_id: "sess-1",
      root_session_id: "root-1",
      owner_agent_id: "default",
      user_id: "u1",
      channel: "console",
      agent_id: "default",
      tool_name: "shell",
      result: new ToolGuardResult({
        tool_name: "shell",
        params: { command: "ls" },
        findings: [
          new GuardFinding({
            id: "GUARD-1",
            rule_id: "TEST",
            category: "command_injection",
            severity: "HIGH",
            title: "t",
            description: "d",
            tool_name: "shell",
          }),
        ],
      }),
      extra: { tool_call: { input: { command: "ls" } } },
    });
    expect(pending.request_id).toBeTruthy();
    const res = await call("/api/console/push-messages");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      messages: Array<{ text: string }>;
      pending_approvals: Array<Record<string, unknown>>;
      notification_events: Array<Record<string, unknown>>;
    };
    expect(body.messages.map((m) => m.text)).toEqual(["hello"]);
    expect(body.pending_approvals).toHaveLength(1);
    expect(body.pending_approvals[0]?.["session_id"]).toBe("sess-1");
    expect(body.pending_approvals[0]?.["tool_params"]).toEqual({
      command: "ls",
    });
    expect(body.notification_events).toHaveLength(1);
  });

  test("push-messages with session consumes only that session", async () => {
    pushStore.append("sess-1", "a");
    pushStore.append("sess-2", "b");
    const res = await call("/api/console/push-messages?session_id=sess-1");
    const body = (await res.json()) as {
      messages: Array<{ text: string }>;
    };
    expect(body.messages.map((m) => m.text)).toEqual(["a"]);
    const res2 = await call("/api/console/push-messages");
    const body2 = (await res2.json()) as {
      messages: Array<{ text: string }>;
    };
    expect(body2.messages.map((m) => m.text)).toEqual(["b"]);
  });

  test("debug backend-logs tails the working dir log file", async () => {
    await Bun.write(
      join(dir, "qwenpaw.log"),
      Array.from({ length: 30 }, (_, i) => `line-${i}`).join("\n") + "\n",
    );
    const res = await call("/api/console/debug/backend-logs?lines=25");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      path: string;
      exists: boolean;
      lines: number;
      content: string;
    };
    expect(body.exists).toBe(true);
    expect(body.lines).toBe(25);
    expect(body.content.split("\n").pop()).toBe("line-29");
    expect(body.content.split("\n")).toHaveLength(25);
  });

  test("debug backend-logs reports missing log file", async () => {
    const res = await call("/api/console/debug/backend-logs");
    const body = (await res.json()) as {
      exists: boolean;
      size: number;
      content: string;
    };
    expect(body.exists).toBe(false);
    expect(body.size).toBe(0);
    expect(body.content).toBe("");
  });
});
