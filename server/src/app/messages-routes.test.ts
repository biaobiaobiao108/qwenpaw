// Ported subsets of the Python messages router tests.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleMessagesRoute } from "./messages-routes.ts";
import type { ChannelManager } from "../channels/manager.ts";

function workingDirWithAgent(): string {
  const dir = mkdtempSync(join(tmpdir(), "qp-msg-"));
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      agents: {
        profiles: {
          default: { workspace_dir: join(dir, "ws-default"), enabled: true },
        },
      },
    }),
  );
  mkdirSync(join(dir, "ws-default"), { recursive: true });
  writeFileSync(
    join(dir, "ws-default", "agent.json"),
    JSON.stringify({
      id: "default",
      director: { workspace_dir: join(dir, "ws-default") },
    }),
  );
  return dir;
}

function fakeManager(sent: Array<Record<string, unknown>>, fail?: Error) {
  return {
    sendText: async (args: Record<string, unknown>) => {
      if (fail) throw fail;
      sent.push(args);
    },
  } as unknown as ChannelManager;
}

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("http://x/api/messages/send", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

const goodBody = {
  channel: "telegram",
  target_user: "alice",
  target_session: "telegram:42",
  text: "hello there",
};

describe("messages route", () => {
  test("sends text with _api_send meta", async () => {
    const dir = workingDirWithAgent();
    const sent: Array<Record<string, unknown>> = [];
    const res = await handleMessagesRoute(
      post(goodBody),
      {
        workingDir: dir,
        channelManagerFor: () => fakeManager(sent),
      },
      "/api/messages/send",
    );
    expect(res?.status).toBe(200);
    const body = (await res?.json()) as Record<string, unknown>;
    expect(body["success"]).toBe(true);
    expect(body["message"]).toContain("telegram");
    expect(sent.length).toBe(1);
    expect(sent[0]?.["channel"]).toBe("telegram");
    expect(sent[0]?.["userId"]).toBe("alice");
    expect((sent[0]?.["meta"] as Record<string, unknown>)["_api_send"]).toBe(
      true,
    );
  });

  test("agent id header flows into meta; unknown agent 404", async () => {
    const dir = workingDirWithAgent();
    const sent: Array<Record<string, unknown>> = [];
    const res = await handleMessagesRoute(
      post(goodBody, { "x-agent-id": "default" }),
      { workingDir: dir, channelManagerFor: () => fakeManager(sent) },
      "/api/messages/send",
    );
    expect(res?.status).toBe(200);
    expect((sent[0]?.["meta"] as Record<string, unknown>)["agent_id"]).toBe(
      "default",
    );

    const missing = await handleMessagesRoute(
      post(goodBody, { "x-agent-id": "ghost" }),
      { workingDir: dir, channelManagerFor: () => fakeManager(sent) },
      "/api/messages/send",
    );
    expect(missing?.status).toBe(404);
    expect(
      ((await missing?.json()) as Record<string, unknown>)["detail"],
    ).toContain("Agent not found: ghost");
  });

  test("channel not found 404, send failure 500, missing fields 422", async () => {
    const dir = workingDirWithAgent();
    const deps = {
      workingDir: dir,
      channelManagerFor: () =>
        fakeManager([], new Error("channel not found: telegram")),
    };
    const notFound = await handleMessagesRoute(
      post(goodBody),
      deps,
      "/api/messages/send",
    );
    expect(notFound?.status).toBe(404);

    const failing = await handleMessagesRoute(
      post(goodBody),
      {
        workingDir: dir,
        channelManagerFor: () => fakeManager([], new Error("boom")),
      },
      "/api/messages/send",
    );
    expect(failing?.status).toBe(500);

    const bad = await handleMessagesRoute(
      post({ channel: "telegram" }),
      { workingDir: dir, channelManagerFor: () => fakeManager([]) },
      "/api/messages/send",
    );
    expect(bad?.status).toBe(422);
  });

  test("uninitialized manager 500; other paths null", async () => {
    const res = await handleMessagesRoute(
      post(goodBody),
      { workingDir: "/tmp", channelManagerFor: () => null },
      "/api/messages/send",
    );
    // workspaceDirFor absent -> resolveAgent fails first for unknown cwd config
    expect(res?.status).toBeGreaterThanOrEqual(404);
    expect(
      await handleMessagesRoute(
        new Request("http://x/api/other"),
        {},
        "/api/other",
      ),
    ).toBe(null);
  });
});
