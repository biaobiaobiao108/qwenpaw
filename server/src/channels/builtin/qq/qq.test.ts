import { describe, expect, test } from "bun:test";
import { createCipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChannelInboundEvent, ChannelState } from "../../protocol.ts";
import { QQDriver } from "./driver.ts";
import { QQDeliveryError } from "./errors.ts";
import { manageQq, QqManagementError } from "./management.ts";
import {
  QQPlatform,
  type QqGatewaySocket,
  type QqInboundValue,
} from "./platform.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObj = Record<string, any>;

class FakeSocket implements QqGatewaySocket {
  sent: AnyObj[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly url: string;
  constructor(url: string) {
    this.url = url;
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data) as AnyObj);
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    queueMicrotask(() => this.onclose?.({ code: 1000 }));
  }
  open(): void {
    this.onopen?.();
  }
  push(obj: unknown): void {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }
  lastOp(op: number): AnyObj | undefined {
    return [...this.sent].reverse().find((m) => m.op === op);
  }
}

interface Captured {
  url: string;
  method: string;
  json: AnyObj | null;
  form: FormData | null;
}

function makeFetch(
  opts: {
    onMessagePost?: (
      call: Captured,
      seq: number,
    ) => { status: number; body: unknown } | null;
    tokenStatus?: number;
    gatewayOk?: boolean;
  } = {},
) {
  const calls: Captured[] = [];
  let msgSeq = 0;
  let postCount = 0;
  const fetchFn = (async (
    url: string | URL | Request,
    init: RequestInit = {},
  ) => {
    const u = String(url);
    const method = init.method ?? "GET";
    let json: AnyObj | null = null;
    let form: FormData | null = null;
    if (init.body instanceof FormData) {
      form = init.body;
    } else if (typeof init.body === "string") {
      try {
        json = JSON.parse(init.body) as AnyObj;
      } catch {
        json = null;
      }
    }
    const call: Captured = { url: u, method, json, form };
    calls.push(call);
    const jsonRes = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    if (u.startsWith("https://cdn.test/")) {
      return new Response(new TextEncoder().encode("cdn-bytes"), {
        status: 200,
      });
    }
    if (u.includes("getAppAccessToken") || u.includes("token.test")) {
      if (opts.tokenStatus !== undefined && opts.tokenStatus >= 400) {
        return jsonRes({ code: "bad" }, opts.tokenStatus);
      }
      return jsonRes({ access_token: "tok-1", expires_in: 7200 });
    }
    if (u.endsWith("/gateway")) {
      if (opts.gatewayOk === false) return jsonRes({ code: 40001 }, 401);
      return jsonRes({ url: "wss://gw.test/?x=1" });
    }
    if (u.includes("/interactions/")) {
      return jsonRes({});
    }
    if (u.endsWith("/files")) {
      return jsonRes({ file_info: "fi-1", id: "up-1" });
    }
    if (u.includes("/stream_messages")) {
      return jsonRes({ id: "stream-1" });
    }
    if (method === "POST" && u.includes("/messages")) {
      postCount++;
      const override = opts.onMessagePost?.(call, postCount);
      if (override) return jsonRes(override.body, override.status);
      msgSeq++;
      return jsonRes({ id: `mid-${msgSeq}` });
    }
    return jsonRes({});
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}

async function until(fn: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeoutMs) throw new Error("until timeout");
    await Bun.sleep(2);
  }
}

interface Harness {
  platform: QQPlatform;
  sockets: FakeSocket[];
  events: QqInboundValue[];
  states: ChannelState[];
  ws: string;
}

async function makePlatform(
  fetchFn: typeof fetch,
  opts: { config?: Record<string, unknown> } = {},
): Promise<Harness> {
  const ws = mkdtempSync(join(tmpdir(), "qp-qq-"));
  const sockets: FakeSocket[] = [];
  const events: QqInboundValue[] = [];
  const states: ChannelState[] = [];
  const platform = new QQPlatform(
    {
      app_id: "111222333",
      client_secret: "sec-1",
      workspace_dir: ws,
      ...(opts.config ?? {}),
    },
    async (value) => {
      events.push(value);
      return true;
    },
    async (state) => {
      states.push(state);
    },
    {
      fetchFn,
      apiBase: "https://api.test",
      tokenUrl: "https://token.test/getAppAccessToken",
      socketFactory: (url: string) => {
        const s = new FakeSocket(url);
        sockets.push(s);
        return s;
      },
      reconnectDelayMs: () => 5,
    },
  );
  await platform.start();
  await until(() => sockets.length === 1);
  const sock = sockets[0] as FakeSocket;
  sock.open();
  sock.push({ op: 10, d: { heartbeat_interval: 3600000 } });
  return { platform, sockets, events, states, ws };
}

async function driveReady(h: Harness, sockIdx = 0): Promise<FakeSocket> {
  const sock = h.sockets[sockIdx] as FakeSocket;
  sock.push({
    op: 0,
    t: "READY",
    s: 1,
    d: { session_id: "sess-1", user: { id: "bot" } },
  });
  await until(() => h.states.includes("connected"));
  return sock;
}

function dispatch(sock: FakeSocket, t: string, d: AnyObj, s: number): void {
  sock.push({ op: 0, t, s, d });
}

function c2cMessage(over: AnyObj = {}): AnyObj {
  return {
    id: "msg-1",
    content: "hello qq",
    author: { user_openid: "ou_alice", username: "Alice" },
    ...over,
  };
}

describe("QQPlatform gateway", () => {
  test("missing credentials throw", async () => {
    const { fetchFn } = makeFetch();
    const p = new QQPlatform(
      {},
      async () => true,
      async () => undefined,
      { fetchFn },
    );
    await expect(p.start()).rejects.toThrow("QQ_CREDENTIALS_REQUIRED");
  });

  test("HELLO triggers Identify; READY connects", async () => {
    const { fetchFn } = makeFetch();
    const h = await makePlatform(fetchFn);
    try {
      const sock = h.sockets[0] as FakeSocket;
      const identify = sock.lastOp(2) as AnyObj;
      expect(identify).toBeDefined();
      expect(identify.d.token).toBe("QQBot tok-1");
      const expected = (1 << 30) | (1 << 1) | (1 << 26) | (1 << 12) | (1 << 25);
      expect(identify.d.intents).toBe(expected);
      expect(identify.d.shard).toEqual([0, 1]);
      await driveReady(h);
      expect(h.states).toContain("connected");
    } finally {
      await h.platform.stop();
    }
  });

  test("C2C dispatch builds inbound value; dedupe and replay guards", async () => {
    const { fetchFn } = makeFetch();
    const h = await makePlatform(fetchFn);
    try {
      const sock = await driveReady(h);
      dispatch(sock, "C2C_MESSAGE_CREATE", c2cMessage(), 2);
      await until(() => h.events.length === 1);
      const ev = h.events[0] as QqInboundValue;
      expect(ev.event_id).toBe("message:msg-1");
      expect(ev.session_id).toBe("qq:c2c:ou_alice");
      expect(ev.content_parts).toEqual([{ type: "text", text: "hello qq" }]);
      expect(ev.meta.message_type).toBe("c2c");
      expect(ev.meta.bot_mentioned).toBe(false);
      dispatch(sock, "C2C_MESSAGE_CREATE", c2cMessage(), 3);
      await Bun.sleep(30);
      expect(h.events.length).toBe(1);
      dispatch(sock, "C2C_MESSAGE_CREATE", c2cMessage({ id: "msg-2" }), 2);
      await Bun.sleep(30);
      expect(h.events.length).toBe(1);
    } finally {
      await h.platform.stop();
    }
  });

  test("group mention variants and prefix drop", async () => {
    const { fetchFn } = makeFetch();
    const h = await makePlatform(fetchFn, {
      config: { bot_prefix: "QP" },
    });
    try {
      const sock = await driveReady(h);
      dispatch(
        sock,
        "GROUP_AT_MESSAGE_CREATE",
        {
          id: "g1",
          content: "hi bot",
          author: { member_openid: "ou_bob" },
          group_openid: "grp-1",
        },
        2,
      );
      await until(() => h.events.length === 1);
      let ev = h.events[0] as QqInboundValue;
      expect(ev.session_id).toBe("qq:group:grp-1");
      expect(ev.meta.bot_mentioned).toBe(true);
      dispatch(
        sock,
        "GROUP_MESSAGE_CREATE",
        {
          id: "g2",
          content: "<@bot-openid> strip me",
          author: { member_openid: "ou_bob" },
          group_openid: "grp-1",
          mentions: [{ member_openid: "bot-openid", is_you: true }],
        },
        3,
      );
      await until(() => h.events.length === 2);
      ev = h.events[1] as QqInboundValue;
      expect(ev.content_parts).toEqual([{ type: "text", text: "strip me" }]);
      expect(ev.meta.bot_mentioned).toBe(true);
      dispatch(
        sock,
        "C2C_MESSAGE_CREATE",
        c2cMessage({ id: "g3", content: "QP prefixed" }),
        4,
      );
      await Bun.sleep(30);
      expect(h.events.length).toBe(2);
    } finally {
      await h.platform.stop();
    }
  });

  test("quoted message embeds ref text", async () => {
    const { fetchFn } = makeFetch();
    const h = await makePlatform(fetchFn);
    try {
      const sock = await driveReady(h);
      dispatch(
        sock,
        "C2C_MESSAGE_CREATE",
        c2cMessage({
          id: "q1",
          content: "replying",
          msg_elements: [
            { msg_idx: "idx-ref", content: "original words", attachments: [] },
          ],
          message_scene: { ext: ["ref_msg_idx=idx-ref", "msg_idx=idx-own"] },
        }),
        2,
      );
      await until(() => h.events.length === 1);
      expect(h.events[0]?.content_parts).toEqual([
        { type: "text", text: "[quoted message: original words]\nreplying" },
      ]);
    } finally {
      await h.platform.stop();
    }
  });

  test("attachments download; voice ASR becomes text", async () => {
    const { fetchFn } = makeFetch();
    const h = await makePlatform(fetchFn);
    try {
      const sock = await driveReady(h);
      dispatch(
        sock,
        "C2C_MESSAGE_CREATE",
        c2cMessage({
          id: "a1",
          content: "",
          attachments: [
            {
              url: "https://cdn.test/pic.png",
              filename: "pic.png",
              content_type: "image",
            },
          ],
        }),
        2,
      );
      await until(() => h.events.length === 1);
      const part = (h.events[0]?.content_parts ?? []).find(
        (p) => p.type === "image",
      ) as AnyObj;
      expect(part).toBeDefined();
      expect(existsSync(String(part.image_url))).toBe(true);
      expect(readFileSync(String(part.image_url), "utf8")).toBe("cdn-bytes");
      dispatch(
        sock,
        "C2C_MESSAGE_CREATE",
        c2cMessage({
          id: "a2",
          content: "",
          attachments: [
            {
              url: "https://cdn.test/voice.amr",
              filename: "voice.amr",
              content_type: "voice",
              asr_refer_text: "spoken words",
            },
          ],
        }),
        3,
      );
      await until(() => h.events.length === 2);
      expect(h.events[1]?.content_parts).toEqual([
        { type: "text", text: "spoken words" },
      ]);
    } finally {
      await h.platform.stop();
    }
  });

  test("ack_message replies after acceptance", async () => {
    const { fetchFn, calls } = makeFetch();
    const h = await makePlatform(fetchFn, {
      config: { ack_message: "got it" },
    });
    try {
      const sock = await driveReady(h);
      dispatch(sock, "C2C_MESSAGE_CREATE", c2cMessage(), 2);
      await until(() =>
        calls.some(
          (c) =>
            c.method === "POST" &&
            c.url.includes("/v2/users/ou_alice/messages") &&
            c.json?.content === "got it",
        ),
      );
    } finally {
      await h.platform.stop();
    }
  });

  test("disconnect resumes with session and seq", async () => {
    const { fetchFn } = makeFetch();
    const h = await makePlatform(fetchFn);
    try {
      const sock = await driveReady(h);
      dispatch(sock, "C2C_MESSAGE_CREATE", c2cMessage(), 2);
      await until(() => h.events.length === 1);
      sock.close();
      await until(() => h.sockets.length === 2);
      const sock2 = h.sockets[1] as FakeSocket;
      sock2.open();
      sock2.push({ op: 10, d: { heartbeat_interval: 3600000 } });
      await until(() => sock2.lastOp(6) !== undefined);
      const resume = sock2.lastOp(6) as AnyObj;
      expect(resume).toBeDefined();
      expect(resume.d.session_id).toBe("sess-1");
      expect(resume.d.seq).toBe(2);
      expect(resume.d.token).toBe("QQBot tok-1");
    } finally {
      await h.platform.stop();
    }
  });
});

describe("QQPlatform sends", () => {
  test("c2c markdown send carries msg_type/msg_seq/msg_id", async () => {
    const { fetchFn, calls } = makeFetch();
    const h = await makePlatform(fetchFn);
    try {
      await driveReady(h);
      const receipt = await h.platform.sendParts(
        {
          message_type: "c2c",
          sender_id: "ou_alice",
          message_id: "msg-1",
        },
        [{ type: "text", text: "answer" }],
      );
      expect(receipt.message_type).toBe("c2c");
      expect(JSON.parse(receipt.message_ids)).toEqual(["mid-1"]);
      const post = calls.find((c) =>
        c.url.includes("/v2/users/ou_alice/messages"),
      );
      expect(post?.json?.markdown).toEqual({ content: "answer" });
      expect(post?.json?.msg_type).toBe(2);
      expect(post?.json?.msg_seq).toBe(1);
      expect(post?.json?.msg_id).toBe("msg-1");
    } finally {
      await h.platform.stop();
    }
  });

  test("guild and dm routes omit seq", async () => {
    const { fetchFn, calls } = makeFetch();
    const h = await makePlatform(fetchFn);
    try {
      await driveReady(h);
      await h.platform.sendParts(
        { message_type: "guild", channel_id: "ch-1" },
        [{ type: "text", text: "g" }],
      );
      const guild = calls.find((c) =>
        c.url.includes("/channels/ch-1/messages"),
      );
      expect(guild).toBeDefined();
      expect(guild?.json?.msg_seq).toBeUndefined();
      await h.platform.sendParts({ message_type: "dm", guild_id: "guild-9" }, [
        { type: "text", text: "d" },
      ]);
      expect(calls.some((c) => c.url.includes("/dms/guild-9/messages"))).toBe(
        true,
      );
    } finally {
      await h.platform.stop();
    }
  });

  test("long text splits into multiple posts", async () => {
    const { fetchFn, calls } = makeFetch();
    const h = await makePlatform(fetchFn);
    try {
      await driveReady(h);
      await h.platform.sendParts(
        { message_type: "c2c", sender_id: "ou_alice" },
        [{ type: "text", text: "x".repeat(6500) }],
      );
      const posts = calls.filter((c) =>
        c.url.includes("/v2/users/ou_alice/messages"),
      );
      expect(posts.length).toBe(3);
      for (const p of posts) {
        expect(
          String((p.json?.markdown as AnyObj)?.content).length,
        ).toBeLessThanOrEqual(3000);
      }
    } finally {
      await h.platform.stop();
    }
  });

  test("markdown rejection falls back to sanitized plain text", async () => {
    let n = 0;
    const { fetchFn, calls } = makeFetch({
      onMessagePost: () => {
        n++;
        if (n === 1) {
          return {
            status: 400,
            body: { code: 50056, message: "markdown not allowed" },
          };
        }
        return null;
      },
    });
    const h = await makePlatform(fetchFn);
    try {
      await driveReady(h);
      await h.platform.sendParts(
        { message_type: "c2c", sender_id: "ou_alice" },
        [{ type: "text", text: "see https://example.com/page now" }],
      );
      const posts = calls.filter((c) =>
        c.url.includes("/v2/users/ou_alice/messages"),
      );
      expect(posts.length).toBe(2);
      expect(posts[1]?.json?.content).toBe("see [链接已省略] now");
      expect(posts[1]?.json?.msg_type).toBe(0);
    } finally {
      await h.platform.stop();
    }
  });

  test("5xx rejection does not fall back and is side-effect possible", async () => {
    const { fetchFn, calls } = makeFetch({
      onMessagePost: () => ({ status: 500, body: { code: 500 } }),
    });
    const h = await makePlatform(fetchFn);
    try {
      await driveReady(h);
      let caught: unknown;
      try {
        await h.platform.sendParts(
          { message_type: "c2c", sender_id: "ou_alice" },
          [{ type: "text", text: "hi" }],
        );
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(QQDeliveryError);
      expect((caught as QQDeliveryError).reasonCode).toBe(
        "PLATFORM_RESULT_UNKNOWN",
      );
      expect((caught as QQDeliveryError).sideEffectPossible).toBe(true);
      const posts = calls.filter((c) =>
        c.url.includes("/v2/users/ou_alice/messages"),
      );
      expect(posts.length).toBe(1);
    } finally {
      await h.platform.stop();
    }
  });

  test("local image uploads rich media then sends msg_type 7", async () => {
    const { fetchFn, calls } = makeFetch();
    const h = await makePlatform(fetchFn);
    try {
      await driveReady(h);
      const local = join(h.ws, "pic.png");
      writeFileSync(local, Buffer.from([1, 2, 3]));
      const receipt = await h.platform.sendParts(
        { message_type: "c2c", sender_id: "ou_alice" },
        [{ type: "image", image_url: `file://${local}` }],
      );
      expect(JSON.parse(receipt.message_ids)).toEqual(["mid-1"]);
      const upload = calls.find((c) =>
        c.url.endsWith("/v2/users/ou_alice/files"),
      );
      expect(upload?.json?.file_type).toBe(1);
      expect(upload?.json?.file_name).toBe("pic.png");
      expect(upload?.json?.file_data).toBe(
        Buffer.from([1, 2, 3]).toString("base64"),
      );
      const send = calls.find(
        (c) =>
          c.method === "POST" &&
          c.url.includes("/v2/users/ou_alice/messages") &&
          c.json?.msg_type === 7,
      );
      expect(send?.json?.media).toEqual({ file_info: "fi-1" });
      expect(send?.json?.content).toBe("pic.png");
    } finally {
      await h.platform.stop();
    }
  });

  test("path escape and group file media are rejected", async () => {
    const { fetchFn } = makeFetch();
    const h = await makePlatform(fetchFn);
    try {
      await driveReady(h);
      const outside = join(tmpdir(), `qp-qq-out-${Date.now()}.png`);
      writeFileSync(outside, Buffer.from([1]));
      let caught: unknown;
      try {
        await h.platform.sendParts(
          { message_type: "c2c", sender_id: "ou_alice" },
          [{ type: "image", image_url: `file://${outside}` }],
        );
      } catch (e) {
        caught = e;
      }
      expect((caught as QQDeliveryError).reasonCode).toBe(
        "MEDIA_PATH_UNAUTHORIZED",
      );
      const inside = join(h.ws, "doc.pdf");
      writeFileSync(inside, Buffer.from("pdf"));
      caught = undefined;
      try {
        await h.platform.sendParts(
          { message_type: "group", group_openid: "grp-1" },
          [{ type: "file", file_url: `file://${inside}` }],
        );
      } catch (e) {
        caught = e;
      }
      expect((caught as QQDeliveryError).reasonCode).toBe(
        "MEDIA_TYPE_UNSUPPORTED",
      );
    } finally {
      await h.platform.stop();
    }
  });

  test("stream lifecycle on c2c; group unsupported", async () => {
    const { fetchFn, calls } = makeFetch();
    const h = await makePlatform(fetchFn);
    try {
      await driveReady(h);
      const resource = await h.platform.startStream(
        { message_type: "c2c", sender_id: "ou_alice", message_id: "m1" },
        "part1",
      );
      expect(resource.stream_msg_id).toBe("stream-1");
      const first = calls.find((c) => c.url.includes("/stream_messages"));
      expect(first?.json?.input_state).toBe(1);
      expect(first?.json?.index).toBe(0);
      await h.platform.updateStream(
        { message_type: "c2c", sender_id: "ou_alice" },
        resource,
        "part1 part2",
        { index: 1, final: true },
      );
      const posts = calls.filter((c) => c.url.includes("/stream_messages"));
      const last = posts[posts.length - 1] as Captured;
      expect(last.json?.input_state).toBe(10);
      expect(last.json?.stream_msg_id).toBe("stream-1");
      let caught: unknown;
      try {
        await h.platform.startStream(
          { message_type: "group", group_openid: "g1" },
          "x",
        );
      } catch (e) {
        caught = e;
      }
      expect((caught as QQDeliveryError).reasonCode).toBe(
        "STREAM_ROUTE_UNSUPPORTED",
      );
    } finally {
      await h.platform.stop();
    }
  });

  test("approval card send, interaction callback, dedupe ack 3, resolve", async () => {
    const { fetchFn, calls } = makeFetch();
    const h = await makePlatform(fetchFn);
    try {
      const sock = await driveReady(h);
      h.platform.setIdentity({ instance_id: "inst-1", generation: 3 });
      const receipt = await h.platform.sendApproval(
        {
          message_type: "c2c",
          sender_id: "ou_alice",
          message_id: "m1",
          session_id: "qq:c2c:ou_alice",
          root_session_id: "qq:c2c:ou_alice",
        },
        {
          approval: {
            request_id: "req-123456789",
            tool_name: "bash",
            severity: { value: "high" },
          },
          content_parts: [{ type: "text", text: "run it?" }],
          to_handle: "handle-1",
          delivery_id: "del-1",
        },
        { instance_id: "inst-1", generation: 3 },
      );
      expect(JSON.parse(receipt.message_ids)).toEqual(["mid-1"]);
      const post = calls.find((c) =>
        c.url.includes("/v2/users/ou_alice/messages"),
      );
      const keyboard = post?.json?.keyboard as AnyObj;
      const buttons = (
        ((keyboard.content as AnyObj).rows as AnyObj[])[0] as AnyObj
      ).buttons as AnyObj[];
      const approveData = String((buttons[0] as AnyObj).action.data);
      const parsed = JSON.parse(approveData) as AnyObj;
      expect(parsed.p).toBe("tg_");
      expect(parsed.rid).toBe("req-123456789");
      const nonce = String(parsed.bid);
      h.platform.completeCardDelivery("del-1", true);
      const interaction = (id: string): AnyObj => ({
        id,
        user_openid: "ou_op",
        data: {
          resolved: {
            button_data: approveData,
            user_id: "ou_op",
          },
        },
      });
      dispatch(sock, "INTERACTION_CREATE", interaction("int-1"), 2);
      await until(() => h.events.length === 1);
      const ev = h.events[0] as QqInboundValue;
      expect(ev.event_kind).toBe("callback");
      expect(ev.content_parts).toEqual([
        { type: "text", text: "/approval approve req-123456789" },
      ]);
      expect(ev.approval_binding_id).toBe(nonce);
      expect(ev.approval_actor_id).toBe("ou_op");
      await until(() =>
        calls.some(
          (c) => c.url.includes("/interactions/int-1") && c.json?.code === 0,
        ),
      );
      // resolveApproval sends resolved text once
      const route = {
        message_type: "c2c",
        sender_id: "ou_alice",
        message_id: "m1",
        session_id: "qq:c2c:ou_alice",
        root_session_id: "qq:c2c:ou_alice",
        approval_binding_id: nonce,
        approval_actor_id: "ou_op",
        operator_display: "op9999",
      };
      const resolved = await h.platform.resolveApproval(route, {
        approval_resolution: {
          request_id: "req-123456789",
          actor_user_id: "ou_op",
          outcome: { value: "approved" },
          tool_name: "bash",
        },
        content_parts: [{ type: "text", text: "done" }],
        to_handle: "handle-1",
        instance_id: "inst-1",
        generation: 3,
      });
      expect(JSON.parse(resolved.message_ids).length).toBeGreaterThan(0);
      const resolvedPost = calls.filter(
        (c) =>
          c.url.includes("/v2/users/ou_alice/messages") &&
          JSON.stringify(c.json ?? {}).includes("Approved"),
      );
      expect(resolvedPost.length).toBe(1);
      // A second click on the processed nonce acks 3 without re-emitting.
      dispatch(sock, "INTERACTION_CREATE", interaction("int-2"), 4);
      await until(() =>
        calls.some(
          (c) => c.url.includes("/interactions/int-2") && c.json?.code === 3,
        ),
      );
      expect(h.events.length).toBe(1);
    } finally {
      await h.platform.stop();
    }
  });
});

describe("QQDriver binding", () => {
  test("inbound event meta and sendParts reply anchor", async () => {
    const { fetchFn, calls } = makeFetch();
    const ws = mkdtempSync(join(tmpdir(), "qp-qqdrv-"));
    const sockets: FakeSocket[] = [];
    const events: ChannelInboundEvent[] = [];
    const states: ChannelState[] = [];
    const driver = new QQDriver(
      { app_id: "111222333", client_secret: "sec-1", workspace_dir: ws },
      {
        fetchFn,
        apiBase: "https://api.test",
        tokenUrl: "https://token.test/getAppAccessToken",
        socketFactory: (url: string) => {
          const s = new FakeSocket(url);
          sockets.push(s);
          return s;
        },
        reconnectDelayMs: () => 5,
      },
    );
    try {
      await driver.start(
        async (ev) => {
          events.push(ev);
        },
        async (s) => {
          states.push(s);
        },
      );
      await until(() => sockets.length === 1);
      const sock = sockets[0] as FakeSocket;
      sock.open();
      sock.push({ op: 10, d: { heartbeat_interval: 3600000 } });
      sock.push({ op: 0, t: "READY", s: 1, d: { session_id: "sess-1" } });
      await until(() => states.includes("connected"));
      dispatch(sock, "C2C_MESSAGE_CREATE", c2cMessage(), 2);
      await until(() => events.length === 1);
      const ev = events[0] as ChannelInboundEvent;
      expect(ev.session_id).toBe("qq:c2c:ou_alice");
      expect(ev.meta.message_type).toBe("c2c");
      expect(ev.meta.debounce_key).toBe("qq:c2c:ou_alice");
      expect(ev.meta.incoming_raw).toContain("hello qq");
      await driver.sendParts(QQDriver.eventRoute(ev), [
        { type: "text", text: "driver reply" },
      ]);
      const post = calls.find((c) =>
        c.url.includes("/v2/users/ou_alice/messages"),
      );
      expect(post?.json?.msg_id).toBe("msg-1");
      expect(post?.json?.markdown).toEqual({ content: "driver reply" });
    } finally {
      await driver.stop();
    }
  });

  test("token failure keeps driver disconnected without socket", async () => {
    const { fetchFn } = makeFetch({ tokenStatus: 400 });
    const sockets: FakeSocket[] = [];
    const driver = new QQDriver(
      { app_id: "1", client_secret: "s" },
      {
        fetchFn,
        apiBase: "https://api.test",
        tokenUrl: "https://token.test/getAppAccessToken",
        socketFactory: (url: string) => {
          const s = new FakeSocket(url);
          sockets.push(s);
          return s;
        },
        reconnectDelayMs: () => 5,
      },
    );
    const states: ChannelState[] = [];
    await driver.start(
      async () => undefined,
      async (s) => {
        states.push(s);
      },
    );
    await Bun.sleep(60);
    expect(sockets.length).toBe(0);
    expect(states).not.toContain("connected");
    await driver.stop();
  });
});

describe("qq management portal binding", () => {
  function mgmtFetch(
    handler: (
      url: string,
      body: AnyObj | null,
    ) => { status?: number; body: unknown },
  ) {
    return (async (url: string | URL | Request, init: RequestInit = {}) => {
      let parsed: AnyObj | null;
      try {
        parsed = JSON.parse(String(init.body ?? "")) as AnyObj;
      } catch {
        parsed = null;
      }
      const out = handler(String(url), parsed);
      return new Response(JSON.stringify(out.body), {
        status: out.status ?? 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
  }

  test("fetch returns scan url and poll token carrying the key", async () => {
    const fetchFn = mgmtFetch((url) => {
      if (url.includes("create_bind_task")) {
        return { body: { retcode: 0, data: { task_id: "task-42" } } };
      }
      return { body: { retcode: 0, data: { status: 0 } } };
    });
    const res = await manageQq(
      {
        plugin_id: "qq",
        channel_key: "qq",
        operation: "qrcode.fetch",
        parameters: { config: {} },
        timeout_ms: 30000,
      },
      { fetchFn, host: "q.qq.com" },
    );
    expect(res.outcome).toBe("ok");
    const value = res.result as AnyObj;
    expect(value.scan_url).toBe(
      "https://q.qq.com/qqbot/openclaw/connect.html?task_id=task-42&_wv=2&source=QwenPaw",
    );
    const token = JSON.parse(
      Buffer.from(String(value.continuation), "base64url").toString("utf8"),
    ) as AnyObj;
    expect(token.task_id).toBe("task-42");
    expect(Buffer.from(String(token.key), "base64").length).toBe(32);
  });

  test("poll decrypts secret on success; maps waiting/expired/fail", async () => {
    const keyB64 = randomBytes(32).toString("base64");
    const continuation = Buffer.from(
      JSON.stringify({ task_id: "task-42", key: keyB64 }),
      "utf8",
    ).toString("base64url");
    const encrypt = (plain: string): string => {
      const nonce = randomBytes(12);
      const cipher = createCipheriv(
        "aes-256-gcm",
        Buffer.from(keyB64, "base64"),
        nonce,
      );
      const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
      return Buffer.concat([nonce, ct, cipher.getAuthTag()]).toString("base64");
    };
    const mk = (data: AnyObj) =>
      manageQq(
        {
          plugin_id: "qq",
          channel_key: "qq",
          operation: "qrcode.poll",
          parameters: { config: {}, continuation },
          timeout_ms: 30000,
        },
        {
          fetchFn: mgmtFetch(() => ({ body: { retcode: 0, data } })),
          host: "q.qq.com",
        },
      );
    const okRes = await mk({
      status: 2,
      bot_appid: "111222333",
      bot_encrypt_secret: encrypt("s3cret-value"),
      user_openid: "ou_user",
    });
    const okValue = okRes.result as AnyObj;
    expect(okValue.status).toBe("success");
    expect(okValue.credentials).toEqual({
      app_id: "111222333",
      client_secret: "s3cret-value",
    });
    expect(okValue.metadata).toEqual({ user_openid: "ou_user" });
    expect(((await mk({ status: 0 })).result as AnyObj).status).toBe("waiting");
    expect(((await mk({ status: 3 })).result as AnyObj).status).toBe("expired");
    const missing = (await mk({ status: 2 })).result as AnyObj;
    expect(missing.credentials).toEqual({
      fail_reason: "Missing app_id or secret",
    });
  });

  test("identity, unsupported, bad continuation, bad host, 500", async () => {
    const fetchFn = mgmtFetch(() => ({ body: {} }));
    const mismatch = await manageQq(
      {
        plugin_id: "x",
        channel_key: "x",
        operation: "qrcode.fetch",
        parameters: {},
        timeout_ms: 5000,
      },
      { fetchFn },
    );
    expect(mismatch.reason_code).toBe("IDENTITY_MISMATCH");
    const unsupported = await manageQq(
      {
        plugin_id: "qq",
        channel_key: "qq",
        operation: "connection.verify",
        parameters: {},
        timeout_ms: 5000,
      },
      { fetchFn },
    );
    expect(unsupported.outcome).toBe("unsupported");
    expect(unsupported.reason_code).toBe("VERIFICATION_UNSUPPORTED");
    const badCont = await manageQq(
      {
        plugin_id: "qq",
        channel_key: "qq",
        operation: "qrcode.poll",
        parameters: { continuation: "%%%" },
        timeout_ms: 5000,
      },
      { fetchFn },
    );
    expect(badCont.reason_code).toBe("MANAGEMENT_INVALID_REQUEST");
    const badHost = await manageQq(
      {
        plugin_id: "qq",
        channel_key: "qq",
        operation: "qrcode.fetch",
        parameters: { config: {} },
        timeout_ms: 5000,
      },
      { fetchFn, host: "evil.example/path" },
    );
    expect(badHost.reason_code).toBe("MANAGEMENT_INVALID_REQUEST");
    const failing = mgmtFetch(() => ({ status: 502, body: {} }));
    await expect(
      manageQq(
        {
          plugin_id: "qq",
          channel_key: "qq",
          operation: "qrcode.fetch",
          parameters: { config: {} },
          timeout_ms: 5000,
        },
        { fetchFn: failing },
      ),
    ).rejects.toBeInstanceOf(QqManagementError);
  });
});
