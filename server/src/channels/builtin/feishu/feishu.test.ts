import { describe, expect, test } from "bun:test";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChannelInboundEvent, ChannelState } from "../../protocol.ts";
import { FeishuDriver } from "./driver.ts";
import { FeishuDeliveryError } from "./errors.ts";
import { manageFeishu, FeishuManagementError } from "./management.ts";
import { LarkOapiPlatform } from "./platform.ts";
import { decodeFrame, encodeFrame, type FeishuFrame } from "./ws-frame.ts";
import type { FeishuSocket } from "./ws-client.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObj = Record<string, any>;

class FakeSocket implements FeishuSocket {
  sentFrames: FeishuFrame[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly url: string;
  constructor(url: string) {
    this.url = url;
  }
  send(data: Uint8Array): void {
    try {
      this.sentFrames.push(decodeFrame(data));
    } catch {
      // Ping frames decode fine; ignore assertions on raw sends.
    }
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    queueMicrotask(() => this.onclose?.({ code: 1000 }));
  }
  open(): void {
    this.onopen?.();
  }
  push(frame: FeishuFrame): void {
    this.onmessage?.({ data: encodeFrame(frame) });
  }
  responses(): AnyObj[] {
    return this.sentFrames
      .filter((f) => f.method === 1)
      .map((f) => JSON.parse(new TextDecoder().decode(f.payload)) as AnyObj);
  }
}

interface Captured {
  url: string;
  method: string;
  json: AnyObj | null;
  form: FormData | null;
  text: string;
}

function makeFetch(opts: { messageCode?: number; failImages?: boolean } = {}) {
  const calls: Captured[] = [];
  let msgSeq = 0;
  const fetchFn = (async (
    url: string | URL | Request,
    init: RequestInit = {},
  ) => {
    const u = String(url);
    const method = init.method ?? "GET";
    let json: AnyObj | null = null;
    let form: FormData | null = null;
    let text = "";
    if (init.body instanceof FormData) {
      form = init.body;
    } else if (typeof init.body === "string") {
      text = init.body;
      try {
        json = JSON.parse(init.body) as AnyObj;
      } catch {
        json = null;
      }
    }
    calls.push({ url: u, method, json, form, text });
    const jsonRes = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    if (u.endsWith("/tenant_access_token/internal")) {
      return jsonRes({ code: 0, tenant_access_token: "tok-1", expire: 7200 });
    }
    if (u.endsWith("/bot/v3/info")) {
      return jsonRes({ code: 0, bot: { open_id: "ou_bot" } });
    }
    if (u.includes("/callback/ws/endpoint")) {
      return jsonRes({
        code: 0,
        data: {
          URL: "wss://gw.test/?device_id=dev1&service_id=7",
          ClientConfig: {
            PingInterval: 120,
            ReconnectCount: -1,
            ReconnectInterval: 120,
            ReconnectNonce: 30,
          },
        },
      });
    }
    if (u.includes("/contact/v3/users/")) {
      return jsonRes({ code: 0, data: { user: { name: "Alice" } } });
    }
    if (u.includes("/resources/")) {
      return new Response(new Uint8Array([10, 20, 30]), { status: 200 });
    }
    if (u.includes("/reactions")) {
      return jsonRes({ code: 0, data: { reaction_id: "r-typing-1" } });
    }
    if (u.endsWith("/im/v1/images")) {
      if (opts.failImages) throw new Error("network down");
      return jsonRes({ code: 0, data: { image_key: "img-k" } });
    }
    if (u.endsWith("/im/v1/files")) {
      return jsonRes({ code: 0, data: { file_key: "file-k" } });
    }
    if (u.includes("/cardkit/v1/cards")) {
      if (method === "POST")
        return jsonRes({ code: 0, data: { card_id: "card-A" } });
      return jsonRes({ code: 0, data: {} });
    }
    if (method === "POST" && u.includes("/messages")) {
      if (opts.messageCode !== undefined && opts.messageCode !== 0) {
        return jsonRes({ code: opts.messageCode, msg: "rejected" });
      }
      msgSeq++;
      return jsonRes({ code: 0, data: { message_id: `mid-${msgSeq}` } });
    }
    if (method === "GET" && u.includes("/im/v1/messages/")) {
      return jsonRes({
        code: 0,
        data: {
          items: [{ msg_type: "text", body: { content: '{"text":"quoted"}' } }],
        },
      });
    }
    return jsonRes({ code: 0, data: {} });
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

function messagePayload(over: AnyObj = {}): AnyObj {
  const baseMsg = {
    message_id: "om_1",
    chat_id: "oc_chat1",
    chat_type: "p2p",
    message_type: "text",
    content: '{"text":"hello"}',
    mentions: [],
  };
  return {
    schema: "p2",
    header: {
      event_id: "ev1",
      event_type: "im.message.receive_v1",
      app_id: "cli_app123",
      create_time: String(Date.now()),
    },
    event: {
      sender: {
        sender_id: { open_id: "ou_alice" },
        name: "Alice",
      },
      message: { ...baseMsg, ...(over.message ?? {}) },
      ...(over.event ?? {}),
    },
    ...(over.header ? { header: { ...{}, ...over.header } } : {}),
  };
}

function dataFrame(
  payloadObj: unknown,
  opts: { type?: string; sum?: number; seq?: number; messageId?: string } = {},
): FeishuFrame {
  return {
    seqId: 11n,
    logId: 0n,
    service: 7,
    method: 1,
    headers: [
      { key: "type", value: opts.type ?? "event" },
      { key: "message_id", value: opts.messageId ?? "f1" },
      { key: "trace_id", value: "t1" },
      { key: "sum", value: String(opts.sum ?? 1) },
      { key: "seq", value: String(opts.seq ?? 0) },
    ],
    payload: new TextEncoder().encode(JSON.stringify(payloadObj)),
  };
}

interface Harness {
  platform: LarkOapiPlatform;
  sockets: FakeSocket[];
  natives: AnyObj[];
  cards: AnyObj[];
  states: string[];
  ws: string;
}

async function makeStartedPlatform(
  fetchFn: typeof fetch,
  opts: {
    config?: Record<string, unknown>;
    deps?: Record<string, unknown>;
  } = {},
): Promise<Harness> {
  const ws = mkdtempSync(join(tmpdir(), "qp-feishu-"));
  const sockets: FakeSocket[] = [];
  const natives: AnyObj[] = [];
  const cards: AnyObj[] = [];
  const states: string[] = [];
  const platform = new LarkOapiPlatform(
    {
      app_id: "cli_app123",
      app_secret: "secret-1",
      workspace_dir: ws,
      ...(opts.config ?? {}),
    },
    {
      fetchFn,
      socketFactory: (url: string) => {
        const s = new FakeSocket(url);
        sockets.push(s);
        return s;
      },
      pingIntervalMs: 60000,
      reconnectDelayMs: () => 5,
      healthCheckMs: 60000,
      ...(opts.deps ?? {}),
    },
  );
  const startPromise = platform.start(
    async (native) => {
      natives.push(native as unknown as AnyObj);
    },
    async (card) => {
      cards.push(card);
    },
    async (state) => {
      states.push(state);
    },
  );
  await until(() => sockets.length === 1);
  (sockets[0] as FakeSocket).open();
  await startPromise;
  return { platform, sockets, natives, cards, states, ws };
}

describe("feishu ws frame codec", () => {
  test("decodes a Python-produced frame byte-exactly", () => {
    const bytes = Buffer.from(
      "CIGAgICAgIAQECoYByABKg0KBHR5cGUSBWV2ZW50KhEKCm1lc3NhZ2VfaWQSA20tMUILeyJoZWxsbyI6MX0=",
      "base64",
    );
    const frame = decodeFrame(new Uint8Array(bytes));
    expect(frame.seqId).toBe(9007199254740993n);
    expect(frame.logId).toBe(42n);
    expect(frame.service).toBe(7);
    expect(frame.method).toBe(1);
    expect(frame.headers).toEqual([
      { key: "type", value: "event" },
      { key: "message_id", value: "m-1" },
    ]);
    expect(new TextDecoder().decode(frame.payload)).toBe('{"hello":1}');
  });

  test("round-trips ping frames", () => {
    const frame: FeishuFrame = {
      seqId: 0n,
      logId: 0n,
      service: 7,
      method: 0,
      headers: [{ key: "type", value: "ping" }],
    };
    const decoded = decodeFrame(encodeFrame(frame));
    expect(decoded.method).toBe(0);
    expect(decoded.service).toBe(7);
    expect(decoded.headers).toEqual([{ key: "type", value: "ping" }]);
  });
});

describe("FeishuWsClient via platform", () => {
  test("text DM dispatches native event and acks code 200", async () => {
    const { fetchFn, calls } = makeFetch();
    const h = await makeStartedPlatform(fetchFn);
    try {
      expect(h.states).toContain("connected");
      const sock = h.sockets[0] as FakeSocket;
      expect(calls.some((c) => c.url.includes("/callback/ws/endpoint"))).toBe(
        true,
      );
      sock.push(dataFrame(messagePayload()));
      await until(() => h.natives.length === 1);
      const native = h.natives[0] as AnyObj;
      expect(native.message_id).toBe("om_1");
      expect(native.sender_open_id).toBe("ou_alice");
      expect(native.sender_name).toBe("Alice");
      expect(native.content_parts).toEqual([{ type: "text", text: "hello" }]);
      await until(() => sock.responses().length >= 1);
      expect(sock.responses()[0]?.code).toBe(200);
      expect(
        sock.sentFrames.some((f) =>
          f.headers.some((hd) => hd.key === "biz_rt"),
        ),
      ).toBe(true);
    } finally {
      await h.platform.stop();
    }
  });

  test("duplicate message id is deduped", async () => {
    const { fetchFn } = makeFetch();
    const h = await makeStartedPlatform(fetchFn);
    try {
      const sock = h.sockets[0] as FakeSocket;
      sock.push(dataFrame(messagePayload(), { messageId: "a" }));
      sock.push(dataFrame(messagePayload(), { messageId: "b" }));
      await until(() => h.natives.length === 1);
      await Bun.sleep(30);
      expect(h.natives.length).toBe(1);
    } finally {
      await h.platform.stop();
    }
  });

  test("chunked payload combines before dispatch", async () => {
    const { fetchFn } = makeFetch();
    const h = await makeStartedPlatform(fetchFn);
    try {
      const sock = h.sockets[0] as FakeSocket;
      const full = new TextEncoder().encode(JSON.stringify(messagePayload()));
      const mid = Math.floor(full.length / 2);
      const mk = (bytes: Uint8Array, seq: number): FeishuFrame => ({
        seqId: 12n,
        logId: 0n,
        service: 7,
        method: 1,
        headers: [
          { key: "type", value: "event" },
          { key: "message_id", value: "chunked-1" },
          { key: "trace_id", value: "t" },
          { key: "sum", value: "2" },
          { key: "seq", value: String(seq) },
        ],
        payload: bytes,
      });
      sock.push(mk(full.subarray(0, mid), 0));
      await Bun.sleep(20);
      expect(h.natives.length).toBe(0);
      sock.push(mk(full.subarray(mid), 1));
      await until(() => h.natives.length === 1);
    } finally {
      await h.platform.stop();
    }
  });

  test("encrypted payload decrypts with encrypt_key", async () => {
    const { fetchFn } = makeFetch();
    const h = await makeStartedPlatform(fetchFn, {
      config: { encrypt_key: "enc-key-1" },
    });
    try {
      const sock = h.sockets[0] as FakeSocket;
      const plain = JSON.stringify(messagePayload());
      const key = createHash("sha256").update("enc-key-1").digest();
      const iv = randomBytes(16);
      const cipher = createCipheriv("aes-256-cbc", key, iv);
      const enc = Buffer.concat([
        iv,
        cipher.update(plain, "utf8"),
        cipher.final(),
      ]);
      sock.push(
        dataFrame({ encrypt: enc.toString("base64") }, { messageId: "enc1" }),
      );
      await until(() => h.natives.length === 1);
      expect(h.natives[0]?.message_id).toBe("om_1");
    } finally {
      await h.platform.stop();
    }
  });

  test("different-app and stale events are dropped; unknown type acks 500", async () => {
    const { fetchFn } = makeFetch();
    const h = await makeStartedPlatform(fetchFn);
    try {
      const sock = h.sockets[0] as FakeSocket;
      const other = messagePayload({
        header: { app_id: "cli_other" },
      });
      sock.push(dataFrame(other, { messageId: "x1" }));
      const stale = messagePayload({
        header: { create_time: String(Date.now() - 60000) },
      });
      stale.event.message.message_id = "om_stale";
      sock.push(dataFrame(stale, { messageId: "x2" }));
      await Bun.sleep(40);
      expect(h.natives.length).toBe(0);
      const unknown = messagePayload();
      unknown.header.event_type = "im.unknown.v1";
      sock.push(dataFrame(unknown, { messageId: "x3" }));
      await until(() => sock.responses().some((r) => r.code === 500));
    } finally {
      await h.platform.stop();
    }
  });

  test("bot self-message and group require-mention filters", async () => {
    const { fetchFn } = makeFetch();
    const h = await makeStartedPlatform(fetchFn, {
      config: { require_mention: true },
    });
    try {
      const sock = h.sockets[0] as FakeSocket;
      const selfMsg = messagePayload();
      selfMsg.event.sender.sender_id.open_id = "ou_bot";
      sock.push(dataFrame(selfMsg, { messageId: "s1" }));
      const group = messagePayload({
        message: { chat_type: "group", message_id: "om_g1" },
      });
      sock.push(dataFrame(group, { messageId: "s2" }));
      await Bun.sleep(40);
      expect(h.natives.length).toBe(0);
      const mentioned = messagePayload({
        message: {
          chat_type: "group",
          message_id: "om_g2",
          content: '{"text":"<at user_id=\\"ou_bot\\"> hi"}',
          mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" } }],
        },
      });
      sock.push(dataFrame(mentioned, { messageId: "s3" }));
      await until(() => h.natives.length === 1);
      expect(h.natives[0]?.bot_mentioned).toBe(true);
    } finally {
      await h.platform.stop();
    }
  });

  test("post message downloads inline image to media dir", async () => {
    const { fetchFn } = makeFetch();
    const h = await makeStartedPlatform(fetchFn);
    try {
      const sock = h.sockets[0] as FakeSocket;
      const post = messagePayload({
        message: {
          message_type: "post",
          content: JSON.stringify({
            content: [
              [{ tag: "text", text: "see pic" }],
              [{ tag: "img", image_key: "imgkey1" }],
            ],
          }),
        },
      });
      sock.push(dataFrame(post, { messageId: "p1" }));
      await until(() => h.natives.length === 1);
      const parts = (h.natives[0] as AnyObj).content_parts as AnyObj[];
      const image = parts.find((p) => p.type === "image") as AnyObj;
      expect(String(image.image_url)).toContain("imgkey1");
      expect(existsSync(String(image.image_url))).toBe(true);
    } finally {
      await h.platform.stop();
    }
  });
});

describe("LarkOapiPlatform sends", () => {
  test("text sends post md; table text becomes interactive card", async () => {
    const { fetchFn, calls } = makeFetch();
    const h = await makeStartedPlatform(fetchFn);
    try {
      const id1 = await h.platform.sendMessage("chat_id", "oc_1", [
        { type: "text", text: "hello world" },
      ]);
      expect(id1).toBe("mid-1");
      const post = calls.find(
        (c) => c.method === "POST" && c.url.includes("/im/v1/messages?"),
      );
      expect(post?.json?.msg_type).toBe("post");
      const content = JSON.parse(String(post?.json?.content)) as AnyObj;
      expect(content.zh_cn.content[0][0].text).toBe("hello world");
      const id2 = await h.platform.sendMessage("open_id", "ou_1", [
        {
          type: "text",
          text: "| A | B |\n| - | - |\n| 1 | 2 |",
        },
      ]);
      expect(id2).toBe("mid-2");
      const posts = calls.filter(
        (c) => c.method === "POST" && c.url.includes("/im/v1/messages?"),
      );
      const cardPost = posts[posts.length - 1] as Captured;
      expect(cardPost.json?.msg_type).toBe("interactive");
      const card = JSON.parse(String(cardPost.json?.content)) as AnyObj;
      expect((card.elements[0] as AnyObj).tag).toBe("table");
    } finally {
      await h.platform.stop();
    }
  });

  test("reply in thread uses reply endpoint", async () => {
    const { fetchFn, calls } = makeFetch();
    const h = await makeStartedPlatform(fetchFn);
    try {
      await h.platform.sendMessage(
        "chat_id",
        "oc_1",
        [{ type: "text", text: "in thread" }],
        { replyMessageId: "om_parent" },
      );
      const reply = calls.find((c) => c.url.includes("/reply"));
      expect(reply).toBeDefined();
      expect(reply?.json?.reply_in_thread).toBe(true);
    } finally {
      await h.platform.stop();
    }
  });

  test("image part uploads then sends image message", async () => {
    const { fetchFn, calls } = makeFetch();
    const h = await makeStartedPlatform(fetchFn);
    try {
      const local = join(h.ws, "pic.png");
      writeFileSync(local, Buffer.from([1, 2, 3, 4]));
      await h.platform.sendMessage("chat_id", "oc_1", [
        { type: "image", image_url: `file://${local}` },
      ]);
      const upload = calls.find((c) => c.url.endsWith("/im/v1/images"));
      expect(upload?.form?.get("image_type")).toBe("message");
      const send = calls.filter(
        (c) => c.method === "POST" && c.url.includes("/im/v1/messages?"),
      );
      const last = send[send.length - 1] as Captured;
      expect(last.json?.msg_type).toBe("image");
      expect(JSON.parse(String(last.json?.content))).toEqual({
        image_key: "img-k",
      });
    } finally {
      await h.platform.stop();
    }
  });

  test("docx file uploads as doc; ogg as opus audio", async () => {
    const { fetchFn, calls } = makeFetch();
    const h = await makeStartedPlatform(fetchFn);
    try {
      const mk = (name: string): string => {
        const p = join(h.ws, name);
        writeFileSync(p, Buffer.from("data"));
        return p;
      };
      await h.platform.sendMessage("chat_id", "oc_1", [
        { type: "file", file_url: `file://${mk("report.docx")}` },
      ]);
      let upload = calls.find((c) => c.url.endsWith("/im/v1/files"));
      expect(upload?.form?.get("file_type")).toBe("doc");
      expect(upload?.form?.get("file_name")).toBe("report.docx");
      await h.platform.sendMessage("chat_id", "oc_1", [
        { type: "audio", data: `file://${mk("voice.ogg")}` },
      ]);
      const uploads = calls.filter((c) => c.url.endsWith("/im/v1/files"));
      upload = uploads[uploads.length - 1] as Captured;
      expect(upload.form?.get("file_type")).toBe("opus");
      const sends = calls.filter(
        (c) => c.method === "POST" && c.url.includes("/im/v1/messages?"),
      );
      expect(sends[sends.length - 1]?.json?.msg_type).toBe("audio");
    } finally {
      await h.platform.stop();
    }
  });

  test("error mapping: rejected, upload unknown, empty content", async () => {
    const bad = makeFetch({ messageCode: 230001 });
    const h1 = await makeStartedPlatform(bad.fetchFn);
    try {
      let caught: unknown;
      try {
        await h1.platform.sendMessage("chat_id", "oc_1", [
          { type: "text", text: "hi" },
        ]);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(FeishuDeliveryError);
      const err = caught as FeishuDeliveryError;
      expect(err.reasonCode).toBe("MESSAGE_REJECTED");
      expect(err.sideEffectPossible).toBe(false);
      expect(err.retryable).toBe(true);
      caught = undefined;
      try {
        await h1.platform.sendMessage("chat_id", "oc_1", []);
      } catch (e) {
        caught = e;
      }
      expect((caught as FeishuDeliveryError).reasonCode).toBe(
        "EMPTY_OUTBOUND_CONTENT",
      );
    } finally {
      await h1.platform.stop();
    }
    const badImg = makeFetch({ failImages: true });
    const h2 = await makeStartedPlatform(badImg.fetchFn);
    try {
      const local = join(h2.ws, "x.png");
      writeFileSync(local, Buffer.from([1]));
      let caught: unknown;
      try {
        await h2.platform.sendMessage("chat_id", "oc_1", [
          { type: "image", image_url: `file://${local}` },
        ]);
      } catch (e) {
        caught = e;
      }
      expect((caught as FeishuDeliveryError).reasonCode).toBe(
        "IMAGE_UPLOAD_UNKNOWN",
      );
      expect((caught as FeishuDeliveryError).sideEffectPossible).toBe(true);
    } finally {
      await h2.platform.stop();
    }
  });

  test("streaming card lifecycle and approval card", async () => {
    const { fetchFn, calls } = makeFetch();
    const h = await makeStartedPlatform(fetchFn);
    try {
      const target = await h.platform.startStream("chat_id", "oc_1", "start", {
        collapsible: true,
      });
      expect(target).toEqual({ card_id: "card-A", message_id: "mid-1" });
      const create = calls.find((c) => c.url.endsWith("/cardkit/v1/cards"));
      const cardData = JSON.parse(String(create?.json?.data)) as AnyObj;
      expect(cardData.schema).toBe("2.0");
      const okFinal = await h.platform.updateStream(
        { card_id: "card-A" },
        "final text",
        3,
        { final: true },
      );
      expect(okFinal).toBe(true);
      const settings = calls.find((c) => c.url.endsWith("/settings"));
      expect(settings?.method).toBe("PATCH");
      expect(settings?.json?.sequence).toBe(4);
      expect(
        (JSON.parse(String(settings?.json?.settings)) as AnyObj).config
          .streaming_mode,
      ).toBe(false);
      const collapsed = await h.platform.collapseReasoningPanel("card-A", 9);
      expect(collapsed).toBe(true);
      const patch = calls.find(
        (c) =>
          c.method === "PATCH" && c.url.includes("/elements/reasoning_panel"),
      );
      expect(JSON.parse(String(patch?.json?.partial_element))).toEqual({
        expanded: false,
      });
      await h.platform.sendApproval(
        "chat_id",
        "oc_1",
        { request_id: "r1", tool_name: "bash", severity: "high" },
        "needs approval",
      );
      const approvalPost = calls.filter(
        (c) => c.method === "POST" && c.url.includes("/im/v1/messages?"),
      );
      const last = approvalPost[approvalPost.length - 1] as Captured;
      const card = JSON.parse(String(last.json?.content)) as AnyObj;
      expect((card.header as AnyObj).template).toBe("red");
      const actions = (card.elements[3] as AnyObj).actions as AnyObj[];
      const value = (actions[0] as AnyObj).value as AnyObj;
      expect(value.type).toBe("tool_guard_approval");
      expect(value.action).toBe("approve");
    } finally {
      await h.platform.stop();
    }
  });

  test("reaction posts emoji_type", async () => {
    const { fetchFn, calls } = makeFetch();
    const h = await makeStartedPlatform(fetchFn);
    try {
      expect(await h.platform.addReaction("om_1", "Typing")).toBe("r-typing-1");
      const call = calls.find((c) => c.url.includes("/reactions"));
      expect(call?.json).toEqual({ reaction_type: { emoji_type: "Typing" } });
      expect(await h.platform.removeReaction("om_1", "r-typing-1")).toBe(true);
      expect(
        calls.some(
          (c) =>
            c.method === "DELETE" && c.url.includes("/reactions/r-typing-1"),
        ),
      ).toBe(true);
    } finally {
      await h.platform.stop();
    }
  });

  test("credentials probe failure rejects start", async () => {
    const fetchFn = (async () =>
      new Response(JSON.stringify({ code: 10003, msg: "bad app" }), {
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;
    const platform = new LarkOapiPlatform(
      { app_id: "cli_x", app_secret: "bad" },
      { fetchFn },
    );
    await expect(
      platform.start(
        async () => undefined,
        async () => undefined,
      ),
    ).rejects.toThrow("Feishu credentials were rejected");
  });
});

describe("FeishuDriver binding", () => {
  async function makeDriver(
    fetchFn: typeof fetch,
    config: Record<string, unknown> = {},
  ): Promise<{
    driver: FeishuDriver;
    sockets: FakeSocket[];
    events: ChannelInboundEvent[];
    states: ChannelState[];
    ws: string;
  }> {
    const ws = mkdtempSync(join(tmpdir(), "qp-feishudrv-"));
    const sockets: FakeSocket[] = [];
    const events: ChannelInboundEvent[] = [];
    const states: ChannelState[] = [];
    const driver = new FeishuDriver(
      {
        app_id: "cli_app123",
        app_secret: "secret-1",
        workspace_dir: ws,
        ...config,
      },
      {
        fetchFn,
        socketFactory: (url: string) => {
          const s = new FakeSocket(url);
          sockets.push(s);
          return s;
        },
        pingIntervalMs: 60000,
        reconnectDelayMs: () => 5,
        healthCheckMs: 60000,
      },
    );
    const startPromise = driver.start(
      async (ev) => {
        events.push(ev);
      },
      async (s) => {
        states.push(s);
      },
    );
    await until(() => sockets.length === 1);
    (sockets[0] as FakeSocket).open();
    await startPromise;
    return { driver, sockets, events, states, ws };
  }

  test("DM maps to short session; group uses app suffix; reaction fires", async () => {
    const { fetchFn, calls } = makeFetch();
    const h = await makeDriver(fetchFn);
    try {
      const sock = h.sockets[0] as FakeSocket;
      sock.push(dataFrame(messagePayload(), { messageId: "d1" }));
      await until(() => h.events.length === 1);
      const ev = h.events[0] as ChannelInboundEvent;
      // shortSessionIdFromFullId("ou_alice") -> last 8 chars
      expect(ev.session_id).toBe(
        "alice".slice(-8) === "alice" ? "ou_alice".slice(-8) : "",
      );
      expect(ev.acl_sender_id).toBe("ou_alice");
      expect(ev.sender_id).toBe("Alice#lice");
      expect(ev.meta.feishu_receive_id).toBe("ou_alice");
      expect(ev.meta.feishu_receive_id_type).toBe("open_id");
      // Typing reaction is driven by startTyping/finishTyping, not inbound.
      expect(calls.some((c) => c.url.includes("/reactions"))).toBe(false);
      h.driver.startTyping("turn-1", ev.meta);
      await until(() =>
        calls.some((c) => c.url.includes("/reactions") && c.method === "POST"),
      );
      await h.driver.finishTyping("turn-1");
      await until(() =>
        calls.some(
          (c) =>
            c.url.includes("/reactions/r-typing-1") && c.method === "DELETE",
        ),
      );
      const group = messagePayload({
        message: {
          chat_type: "group",
          chat_id: "oc_groupchat99",
          message_id: "om_g1",
        },
      });
      sock.push(dataFrame(group, { messageId: "d2" }));
      await until(() => h.events.length === 2);
      const gev = h.events[1] as ChannelInboundEvent;
      // app_id last4 ("p123") + "_" + chat last8
      expect(gev.session_id).toBe(`p123_${"oc_groupchat99".slice(-8)}`);
      expect(gev.meta.feishu_receive_id_type).toBe("chat_id");
      const receiveFile = join(h.ws, "feishu_receive_ids.json");
      expect(existsSync(receiveFile)).toBe(true);
      const stored = JSON.parse(readFileSync(receiveFile, "utf8")) as AnyObj;
      expect(stored[gev.session_id]).toEqual(["chat_id", "oc_groupchat99"]);
    } finally {
      await h.driver.stop();
    }
  });

  test("finishTyping does not wait forever for a hung add-reaction request", async () => {
    const base = makeFetch();
    const fetchFn = (async (
      url: string | URL | Request,
      init: RequestInit = {},
    ) => {
      const u = String(url);
      if (u.includes("/reactions") && (init.method ?? "GET") === "POST") {
        return new Promise<Response>(() => undefined);
      }
      return base.fetchFn(url, init);
    }) as unknown as typeof fetch;
    const h = await makeDriver(fetchFn);
    try {
      h.driver.startTyping("turn-hung", { feishu_message_id: "om_1" });
      const beganAt = Date.now();
      await h.driver.finishTyping("turn-hung");
      const elapsed = Date.now() - beganAt;
      expect(elapsed).toBeGreaterThanOrEqual(2500);
      expect(elapsed).toBeLessThan(4500);
    } finally {
      await h.driver.stop();
    }
  });

  test("sendParts resolves meta target and applies bot prefix", async () => {
    const { fetchFn, calls } = makeFetch();
    const h = await makeDriver(fetchFn, { bot_prefix: "QP" });
    try {
      const sock = h.sockets[0] as FakeSocket;
      sock.push(dataFrame(messagePayload(), { messageId: "d1" }));
      await until(() => h.events.length === 1);
      const ev = h.events[0] as ChannelInboundEvent;
      await h.driver.sendParts(FeishuDriver.eventRoute(ev), [
        { type: "text", text: "reply text" },
      ]);
      const post = calls.find(
        (c) =>
          c.method === "POST" &&
          c.url.includes("/im/v1/messages?receive_id_type=open_id"),
      );
      expect(post?.json?.receive_id).toBe("ou_alice");
      const content = JSON.parse(String(post?.json?.content)) as AnyObj;
      expect(content.zh_cn.content[0][0].text).toBe("QP  reply text");
    } finally {
      await h.driver.stop();
    }
  });

  test("card action becomes approval command event with toast response", async () => {
    const { fetchFn } = makeFetch();
    const h = await makeDriver(fetchFn);
    try {
      const sock = h.sockets[0] as FakeSocket;
      const payload = {
        schema: "p2",
        header: {
          event_id: "cev1",
          event_type: "card.action.trigger",
          app_id: "cli_app123",
          create_time: String(Date.now()),
        },
        event: {
          operator: { open_id: "ou_op" },
          action: {
            value: {
              type: "tool_guard_approval",
              action: "approve",
              request_id: "req-9",
              tool_name: "bash",
              session_ctx: {
                chat_id: "oc_1",
                chat_type: "group",
                receive_id: "oc_1",
                receive_id_type: "chat_id",
                session_id: "sess9",
                is_group: true,
              },
            },
          },
        },
      };
      sock.push(dataFrame(payload, { messageId: "c1" }));
      await until(() => h.events.length === 1);
      const ev = h.events[0] as ChannelInboundEvent;
      expect(ev.content_parts).toEqual([
        { type: "text", text: "/approval approve req-9" },
      ]);
      expect(ev.session_id).toBe("sess9");
      expect(ev.meta.from_card_action).toBe("true");
      await until(() => sock.responses().length >= 1);
      const resp = sock.responses()[0] as AnyObj;
      expect(resp.code).toBe(200);
      const toast = JSON.parse(
        Buffer.from(String(resp.data), "base64").toString("utf8"),
      ) as AnyObj;
      expect((toast.toast as AnyObj).content).toContain(
        "awaiting authorization",
      );
    } finally {
      await h.driver.stop();
    }
  });

  test("dm_disabled suppresses DM events", async () => {
    const { fetchFn } = makeFetch();
    const h = await makeDriver(fetchFn, { dm_disabled: true });
    try {
      const sock = h.sockets[0] as FakeSocket;
      sock.push(dataFrame(messagePayload(), { messageId: "d1" }));
      await Bun.sleep(60);
      expect(h.events.length).toBe(0);
    } finally {
      await h.driver.stop();
    }
  });
});

describe("feishu management device flow", () => {
  function mgmtFetch(handler: (url: string, body: string) => unknown) {
    return (async (url: string | URL | Request, init: RequestInit = {}) => {
      const value = handler(String(url), String(init.body ?? ""));
      return new Response(JSON.stringify(value), {
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
  }

  test("fetch returns scan url with QwenPaw source and continuation", async () => {
    const fetchFn = mgmtFetch((_url, body) => {
      if (body.includes("action=init")) {
        return { supported_auth_methods: ["client_secret"] };
      }
      return {
        verification_uri_complete: "https://open.feishu.cn/verify?code=abc",
        device_code: "dev-1",
        expires_in: 600,
      };
    });
    const res = await manageFeishu(
      {
        plugin_id: "feishu",
        channel_key: "feishu",
        operation: "qrcode.fetch",
        parameters: { config: {} },
        timeout_ms: 30000,
      },
      { fetchFn },
    );
    expect(res.outcome).toBe("ok");
    const value = res.result as AnyObj;
    expect(value.scan_url).toBe(
      "https://open.feishu.cn/verify?code=abc&source=QwenPaw",
    );
    expect(value.expires_in_seconds).toBe(600);
    const decoded = JSON.parse(
      Buffer.from(String(value.continuation), "base64url").toString("utf8"),
    ) as AnyObj;
    expect(decoded).toEqual({ device_code: "dev-1", domain: "feishu" });
  });

  test("poll success and waiting/expired/denied mappings", async () => {
    const continuation = Buffer.from(
      JSON.stringify({ device_code: "dev-1", domain: "feishu" }),
      "utf8",
    ).toString("base64url");
    const mk = (body: unknown) =>
      manageFeishu(
        {
          plugin_id: "feishu",
          channel_key: "feishu",
          operation: "qrcode.poll",
          parameters: { config: {}, continuation },
          timeout_ms: 30000,
        },
        { fetchFn: mgmtFetch(() => body) },
      );
    const okRes = await mk({
      client_id: "cli_1",
      client_secret: "sec_1",
      user_info: { open_id: "ou_1", tenant_brand: "feishu" },
    });
    expect((okRes.result as AnyObj).credentials).toEqual({
      app_id: "cli_1",
      app_secret: "sec_1",
    });
    const waiting = await mk({ error: "authorization_pending" });
    expect((waiting.result as AnyObj).status).toBe("waiting");
    const expired = await mk({ error: "expired_token" });
    expect((expired.result as AnyObj).status).toBe("expired");
    const denied = await mk({ error: "access_denied" });
    expect((denied.result as AnyObj).credentials).toEqual({
      fail_reason: "User denied authorization",
    });
  });

  test("identity mismatch, unsupported op, bad continuation, 500s", async () => {
    const fetchFn = mgmtFetch(() => ({}));
    const mismatch = await manageFeishu(
      {
        plugin_id: "qq",
        channel_key: "qq",
        operation: "qrcode.fetch",
        parameters: {},
        timeout_ms: 5000,
      },
      { fetchFn },
    );
    expect(mismatch.outcome).toBe("failed");
    expect(mismatch.reason_code).toBe("IDENTITY_MISMATCH");
    const unsupported = await manageFeishu(
      {
        plugin_id: "feishu",
        channel_key: "feishu",
        operation: "connection.verify",
        parameters: {},
        timeout_ms: 5000,
      },
      { fetchFn },
    );
    expect(unsupported.outcome).toBe("unsupported");
    const badCont = await manageFeishu(
      {
        plugin_id: "feishu",
        channel_key: "feishu",
        operation: "qrcode.poll",
        parameters: { config: {}, continuation: "not-valid!!!" },
        timeout_ms: 5000,
      },
      { fetchFn },
    );
    expect(badCont.reason_code).toBe("MANAGEMENT_INVALID_REQUEST");
    const failing = (async () =>
      new Response("{}", { status: 502 })) as unknown as typeof fetch;
    await expect(
      manageFeishu(
        {
          plugin_id: "feishu",
          channel_key: "feishu",
          operation: "qrcode.fetch",
          parameters: { config: {} },
          timeout_ms: 5000,
        },
        { fetchFn: failing },
      ),
    ).rejects.toBeInstanceOf(FeishuManagementError);
  });
});
