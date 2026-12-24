import { describe, expect, test } from "bun:test";
import { createCipheriv } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BuiltinChannelKey } from "../channels/registry.ts";
import { validateBuiltinChannelConfig } from "./channel-routes.ts";
import {
  ChannelQRCodeSessions,
  type ManagementResultLike,
} from "./qrcode-sessions.ts";
import { createFetchHandler } from "./server.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonObj = Record<string, any>;

function encryptSecret(secret: string, keyB64: string): string {
  const key = Buffer.from(keyB64, "base64");
  const nonce = Buffer.from("0123456789ab");
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const cipherText = Buffer.concat([
    cipher.update(secret, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([nonce, cipherText, tag]).toString("base64");
}

async function setup(withQqRecord = true) {
  const dir = mkdtempSync(join(tmpdir(), "qp-qrroute-"));
  const workspace = join(dir, "workspaces", "default");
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
    JSON.stringify({
      id: "default",
      name: "Main",
      backend: "qwenpaw",
      channels: withQqRecord ? { qq: { enabled: false } } : {},
    }),
  );
  const fetchCalls: Array<{ url: string; body: JsonObj }> = [];
  const fakeFetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as JsonObj) : {};
    fetchCalls.push({ url, body });
    if (url.endsWith("/lite/create_bind_task")) {
      return new Response(
        JSON.stringify({ retcode: 0, data: { task_id: "task-1" } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/lite/poll_bind_result")) {
      return new Response(
        JSON.stringify({
          retcode: 0,
          data: {
            status: 2,
            bot_appid: "111222333",
            bot_encrypt_secret: lastEncryptedSecret,
            user_openid: "openid-9",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  let lastEncryptedSecret = "";
  const sessions = new ChannelQRCodeSessions({
    workingDir: dir,
    fetchFn: fakeFetch,
    validateConfig: (channelKey, config) =>
      validateBuiltinChannelConfig(channelKey as BuiltinChannelKey, config),
  });
  const handler = createFetchHandler({
    health: { startupReady: true, startedAt: 0, listLoadedAgents: () => [] },
    workingDir: dir,
    qrcodeSessions: sessions,
  });
  return {
    handler,
    dir,
    workspace,
    sessions,
    fetchCalls,
    setEncryptedSecret: (value: string) => {
      lastEncryptedSecret = value;
    },
  };
}

const call = (
  handler: ReturnType<typeof createFetchHandler>,
  path: string,
  init?: RequestInit,
) => handler(new Request("http://localhost" + path, init));

describe("channel qrcode routes", () => {
  test("fetch returns a png data payload and poll confirms credentials", async () => {
    const s = await setup();
    // The qq poll continuation carries the AES key generated at fetch
    // time; extract it from the recorded create_bind_task body by
    // re-running fetch to capture the key through the poll path.
    const fetchRes = await call(s.handler, "/api/config/channels/qq/qrcode");
    expect(fetchRes.status).toBe(200);
    const fetchBody = (await fetchRes.json()) as JsonObj;
    expect(typeof fetchBody.qrcode_img).toBe("string");
    expect(fetchBody.qrcode_img.length).toBeGreaterThan(100);
    expect(typeof fetchBody.poll_token).toBe("string");
    const createCall = s.fetchCalls.find((c) =>
      c.url.endsWith("/lite/create_bind_task"),
    )!;
    const aesKey = String(createCall.body.key);
    s.setEncryptedSecret(encryptSecret("qq-secret-value", aesKey));
    const pollRes = await call(
      s.handler,
      `/api/config/channels/qq/qrcode/status?token=${encodeURIComponent(fetchBody.poll_token)}`,
    );
    expect(pollRes.status).toBe(200);
    const pollBody = (await pollRes.json()) as JsonObj;
    expect(pollBody.status).toBe("success");
    expect(pollBody.credentials.app_id).toBe("111222333");
    expect(pollBody.credentials.client_secret).toBe("qq-secret-value");
    expect(pollBody.credentials.user_openid).toBe("openid-9");
  });

  test("fetch and confirmed save work without a pre-existing channel record", async () => {
    const s = await setup(false);
    const fetchRes = await call(s.handler, "/api/config/channels/qq/qrcode");
    expect(fetchRes.status).toBe(200);
    const { poll_token } = (await fetchRes.json()) as JsonObj;
    const createCall = s.fetchCalls.find((c) =>
      c.url.endsWith("/lite/create_bind_task"),
    )!;
    s.setEncryptedSecret(
      encryptSecret("qq-secret-value", String(createCall.body.key)),
    );
    const pollRes = await call(
      s.handler,
      `/api/config/channels/qq/qrcode/status?token=${encodeURIComponent(poll_token)}`,
    );
    expect(((await pollRes.json()) as JsonObj).status).toBe("success");
    const put = await call(s.handler, "/api/config/channels/qq", {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "x-channel-auth-session": poll_token,
      },
      body: JSON.stringify({
        enabled: true,
        app_id: "111222333",
        client_secret: "qq-secret-value",
        user_openid: "openid-9",
      }),
    });
    expect(put.status).toBe(200);
    const doc = JSON.parse(
      readFileSync(join(s.workspace, "agent.json"), "utf8"),
    ) as JsonObj;
    expect(doc.channels.qq.app_id).toBe("111222333");
  });

  test("confirmed session saves through PUT with X-Channel-Auth-Session once", async () => {
    const s = await setup();
    const fetchRes = await call(s.handler, "/api/config/channels/qq/qrcode");
    const { poll_token } = (await fetchRes.json()) as JsonObj;
    const createCall = s.fetchCalls.find((c) =>
      c.url.endsWith("/lite/create_bind_task"),
    )!;
    s.setEncryptedSecret(
      encryptSecret("qq-secret-value", String(createCall.body.key)),
    );
    await call(
      s.handler,
      `/api/config/channels/qq/qrcode/status?token=${encodeURIComponent(poll_token)}`,
    );
    const saveBody = {
      enabled: true,
      app_id: "111222333",
      client_secret: "qq-secret-value",
      user_openid: "openid-9",
    };
    const put = await call(s.handler, "/api/config/channels/qq", {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "x-channel-auth-session": poll_token,
      },
      body: JSON.stringify(saveBody),
    });
    expect(put.status).toBe(200);
    const doc = JSON.parse(
      readFileSync(join(s.workspace, "agent.json"), "utf8"),
    ) as JsonObj;
    expect(doc.channels.qq.app_id).toBe("111222333");
    expect(doc.channels.qq.client_secret).toBe("qq-secret-value");
    const replay = await call(s.handler, "/api/config/channels/qq", {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "x-channel-auth-session": poll_token,
      },
      body: JSON.stringify(saveBody),
    });
    expect(replay.status).toBe(400);
  });

  test("save with mismatched credentials is 403 and unknown token poll is 400", async () => {
    const s = await setup();
    const unknown = await call(
      s.handler,
      "/api/config/channels/qq/qrcode/status?token=deadbeef",
    );
    expect(unknown.status).toBe(400);
    const fetchRes = await call(s.handler, "/api/config/channels/qq/qrcode");
    const { poll_token } = (await fetchRes.json()) as JsonObj;
    const createCall = s.fetchCalls.find((c) =>
      c.url.endsWith("/lite/create_bind_task"),
    )!;
    s.setEncryptedSecret(
      encryptSecret("qq-secret-value", String(createCall.body.key)),
    );
    await call(
      s.handler,
      `/api/config/channels/qq/qrcode/status?token=${encodeURIComponent(poll_token)}`,
    );
    const put = await call(s.handler, "/api/config/channels/qq", {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "x-channel-auth-session": poll_token,
      },
      body: JSON.stringify({
        enabled: true,
        app_id: "999",
        client_secret: "qq-secret-value",
      }),
    });
    expect(put.status).toBe(403);
  });

  test("cancel revokes the session and unsupported channel is 404", async () => {
    const s = await setup();
    const fetchRes = await call(s.handler, "/api/config/channels/qq/qrcode");
    const { poll_token } = (await fetchRes.json()) as JsonObj;
    const del = await call(
      s.handler,
      `/api/config/channels/qq/qrcode?token=${encodeURIComponent(poll_token)}`,
      { method: "DELETE" },
    );
    expect(del.status).toBe(204);
    const poll = await call(
      s.handler,
      `/api/config/channels/qq/qrcode/status?token=${encodeURIComponent(poll_token)}`,
    );
    expect(poll.status).toBe(400);
    const unsupported = await call(
      s.handler,
      "/api/config/channels/discord/qrcode",
    );
    expect(unsupported.status).toBe(404);
  });

  test("injected executor results pass through fetch and poll", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-qrroute-exec-"));
    const workspace = join(dir, "workspaces", "default");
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
      JSON.stringify({
        id: "default",
        name: "Main",
        channels: { feishu: { enabled: false } },
      }),
    );
    const sessions = new ChannelQRCodeSessions({
      workingDir: dir,
      validateConfig: (channelKey, config) =>
        validateBuiltinChannelConfig(channelKey as BuiltinChannelKey, config),
      execute: async (req): Promise<ManagementResultLike> => {
        const identity = {
          plugin_id: req.pluginId,
          workspace_id: req.workspaceId,
          channel_key: req.channelKey,
          operation: req.operation,
        };
        if (req.operation === "qrcode.fetch") {
          return {
            ...identity,
            outcome: "ok",
            reason_code: null,
            result: {
              scan_url: "https://example.test/qr",
              continuation: "cont-1",
            },
          };
        }
        return {
          ...identity,
          outcome: "ok",
          reason_code: null,
          result: {
            status: "success",
            credentials: { app_id: "cli_x", app_secret: "sec_x" },
          },
        };
      },
    });
    const handler = createFetchHandler({
      health: { startupReady: true, startedAt: 0, listLoadedAgents: () => [] },
      workingDir: dir,
      qrcodeSessions: sessions,
    });
    const fetchRes = await call(handler, "/api/config/channels/feishu/qrcode");
    expect(fetchRes.status).toBe(200);
    const { poll_token } = (await fetchRes.json()) as JsonObj;
    const pollRes = await call(
      handler,
      `/api/config/channels/feishu/qrcode/status?token=${encodeURIComponent(poll_token)}`,
    );
    expect(pollRes.status).toBe(200);
    const pollBody = (await pollRes.json()) as JsonObj;
    expect(pollBody.credentials).toEqual({
      app_id: "cli_x",
      app_secret: "sec_x",
    });
  });
});

test("failed and cancelled QR sessions release active slots", async () => {
  const { dir, sessions } = await setup();
  const scope = await sessions.readScope("default", "qq");
  let calls = 0;
  const qr = new ChannelQRCodeSessions({
    workingDir: dir,
    execute: async () => {
      calls++;
      throw Error("offline");
    },
  });
  for (let i = 0; i < 129; i++)
    await expect(qr.fetch(scope, {})).rejects.toThrow("CHANNEL_UNAVAILABLE");
  expect(calls).toBe(129);
  for (let i = 0; i < 129; i++) {
    const { pollToken } = await sessions.fetch(scope, {});
    await sessions.cancel(scope, pollToken);
  }
});
