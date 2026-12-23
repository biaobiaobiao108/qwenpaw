import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContentPart } from "../../../channel-protocol/content-part.ts";
import type { ChannelInboundEvent, ChannelState } from "../../protocol.ts";
import { DiscordDriver } from "./driver.ts";
import { DiscordDeliveryError } from "./errors.ts";
import {
  buildStreamDisplayText,
  chunkText,
  classifyAttachment,
  resolveSessionId,
  routeFromHandle,
} from "./formatting.ts";
import {
  DiscordPlatform,
  type DiscordInboundPayload,
  type GatewaySocket,
} from "./platform.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObj = Record<string, any>;

class FakeSocket implements GatewaySocket {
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
  serverOpen(): void {
    this.onopen?.();
  }
  serverMessage(obj: unknown): void {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }
  serverClose(code = 1006): void {
    this.closed = true;
    this.onclose?.({ code });
  }
}

interface CapturedCall {
  url: string;
  method: string;
  json: AnyObj | null;
  form: FormData | null;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeFetch(opts: { messageStatuses?: number[] } = {}) {
  const calls: CapturedCall[] = [];
  let msgSeq = 0;
  let statusIdx = 0;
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
    } else if (init.body) {
      try {
        json = JSON.parse(String(init.body)) as AnyObj;
      } catch {
        json = null;
      }
    }
    calls.push({ url: u, method, json, form });
    if (u === "https://cdn.test/att.txt") {
      return new Response("hello-attachment", { status: 200 });
    }
    if (u === "https://cdn.test/pic.png") {
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    }
    if (u.includes("/users/") && u.endsWith("/channels")) {
      return jsonResponse({ id: "dmchan-1" });
    }
    if (u.endsWith("/typing")) {
      return jsonResponse({});
    }
    if (method === "DELETE") {
      return new Response(null, { status: 204 });
    }
    if (method === "PATCH") {
      return jsonResponse({ id: "patched" });
    }
    if (method === "POST" && u.includes("/messages")) {
      const statuses = opts.messageStatuses ?? [];
      const status = statuses[statusIdx++] ?? 200;
      if (status >= 400) return jsonResponse({ message: "err" }, status);
      msgSeq++;
      return jsonResponse({ id: `msg-${msgSeq}` });
    }
    return jsonResponse({});
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}

async function until(fn: () => boolean, timeoutMs = 1500): Promise<void> {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeoutMs) throw new Error("until timeout");
    await Bun.sleep(2);
  }
}

interface Harness {
  platform: DiscordPlatform;
  sockets: FakeSocket[];
  events: DiscordInboundPayload[];
  states: ChannelState[];
  ws: string;
  setAccept: (v: boolean) => void;
  onEventCalls: () => number;
}

function makePlatform(
  fetchFn: typeof fetch,
  opts: {
    config?: Record<string, unknown>;
    typingIntervalMs?: number;
  } = {},
): Harness {
  const ws = mkdtempSync(join(tmpdir(), "qp-discord-"));
  const sockets: FakeSocket[] = [];
  const events: DiscordInboundPayload[] = [];
  const states: ChannelState[] = [];
  let accept = true;
  let calls = 0;
  const platform = new DiscordPlatform(
    {
      bot_token: "tok",
      workspace_dir: ws,
      ...(opts.config ?? {}),
    },
    async (payload) => {
      calls++;
      if (!accept) return false;
      events.push(payload);
      return true;
    },
    async (state) => {
      states.push(state);
    },
    {
      fetchFn,
      socketFactory: (url: string) => {
        const s = new FakeSocket(url);
        sockets.push(s);
        return s;
      },
      reconnectDelayMs: () => 5,
      heartbeatJitter: () => 0.5,
      typingIntervalMs: opts.typingIntervalMs ?? 30,
    },
  );
  return {
    platform,
    sockets,
    events,
    states,
    ws,
    setAccept: (v) => {
      accept = v;
    },
    onEventCalls: () => calls,
  };
}

async function driveReady(h: Harness, botId = "111"): Promise<FakeSocket> {
  await h.platform.start();
  const sock = h.sockets[h.sockets.length - 1] as FakeSocket;
  sock.serverOpen();
  sock.serverMessage({ op: 10, d: { heartbeat_interval: 60000 } });
  sock.serverMessage({
    op: 0,
    t: "READY",
    s: 1,
    d: {
      session_id: "sess-1",
      resume_gateway_url: "wss://resume.test",
      user: { id: botId, username: "qpbot" },
    },
  });
  await until(() => h.platform.connected);
  return sock;
}

function dmMessage(over: AnyObj = {}): AnyObj {
  return {
    id: "m1",
    channel_id: "chan-dm",
    content: "hello",
    author: { id: "42", username: "alice" },
    attachments: [],
    mentions: [],
    flags: 0,
    ...over,
  };
}

function dispatch(sock: FakeSocket, d: AnyObj, s = 2): void {
  sock.serverMessage({ op: 0, t: "MESSAGE_CREATE", s, d });
}

describe("discord formatting", () => {
  test("classifyAttachment priority: content_type, extension, file", () => {
    expect(
      classifyAttachment({ content_type: "image/png", filename: "x.txt" }),
    ).toBe("image");
    expect(classifyAttachment({ filename: "clip.mp4" })).toBe("video");
    expect(classifyAttachment({ filename: "voice.ogg" })).toBe("audio");
    expect(classifyAttachment({ filename: "notes.txt" })).toBe("file");
    expect(classifyAttachment({})).toBe("file");
  });

  test("chunkText keeps short text and hard-splits long lines", () => {
    expect(chunkText("short")).toEqual(["short"]);
    const text = "a".repeat(4500);
    const chunks = chunkText(text);
    expect(chunks.map((c) => c.length)).toEqual([2000, 2000, 500]);
    expect(chunks.join("")).toBe(text);
  });

  test("chunkText closes and reopens code fences", () => {
    const body = Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n");
    const text = "```ts\n" + body + "\n```";
    const chunks = chunkText(text, 500);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks.slice(0, -1)) {
      expect(chunk.endsWith("```")).toBe(true);
    }
    for (const chunk of chunks.slice(1)) {
      expect(chunk.startsWith("```ts")).toBe(true);
    }
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(500);
  });

  test("routeFromHandle, resolveSessionId, stream display", () => {
    expect(routeFromHandle("discord:ch:123")).toEqual({ channel_id: "123" });
    expect(routeFromHandle("discord:dm:42")).toEqual({ user_id: "42" });
    expect(routeFromHandle("discord:reply:abc")).toEqual({});
    expect(routeFromHandle("")).toEqual({});
    expect(resolveSessionId("42", { is_dm: true })).toBe("discord:dm:42");
    expect(resolveSessionId("42", {})).toBe("discord:dm:42");
    expect(resolveSessionId("42", { channel_id: "c9" })).toBe("discord:ch:c9");
    expect(resolveSessionId("42", { user_id: "7", is_dm: "true" })).toBe(
      "discord:dm:7",
    );
    expect(buildStreamDisplayText("reasoning", "thinking")).toBe("💭 thinking");
    expect(buildStreamDisplayText("text", "hi", "pre")).toBe("pre  hi");
  });
});

describe("DiscordPlatform gateway", () => {
  test("start requires token", async () => {
    const { fetchFn } = makeFetch();
    const p = new DiscordPlatform(
      {},
      async () => true,
      async () => undefined,
      {
        fetchFn,
      },
    );
    await expect(p.start()).rejects.toThrow("DISCORD_TOKEN_REQUIRED");
  });

  test("Hello triggers Identify with discord.py intents; READY connects", async () => {
    const { fetchFn } = makeFetch();
    const h = makePlatform(fetchFn);
    try {
      const sock = await driveReady(h);
      const identify = sock.sent.find((m) => m.op === 2) as AnyObj;
      expect(identify).toBeDefined();
      expect(identify.d.token).toBe("tok");
      expect(identify.d.intents).toBe(53608189);
      expect(h.states).toContain("connected");
      expect(sock.url).toContain("gateway.discord.gg");
    } finally {
      await h.platform.stop();
    }
  });

  test("DM message becomes payload with meta", async () => {
    const { fetchFn } = makeFetch();
    const h = makePlatform(fetchFn);
    try {
      const sock = await driveReady(h);
      dispatch(sock, dmMessage());
      await until(() => h.events.length === 1);
      const ev = h.events[0] as DiscordInboundPayload;
      expect(ev.message_id).toBe("m1");
      expect(ev.sender_id).toBe("alice");
      expect(ev.acl_sender_id).toBe("42");
      expect(ev.content_parts).toEqual([{ type: "text", text: "hello" }]);
      expect(ev.meta.is_dm).toBe(true);
      expect(ev.meta.is_group).toBe(false);
      expect(ev.meta.guild_id).toBeNull();
      expect(ev.meta.channel_id).toBe("chan-dm");
      expect(ev.meta.bot_mentioned).toBe(false);
    } finally {
      await h.platform.stop();
    }
  });

  test("mention and role mention stripping", async () => {
    const { fetchFn } = makeFetch();
    const h = makePlatform(fetchFn);
    try {
      const sock = await driveReady(h);
      dispatch(
        sock,
        dmMessage({
          id: "g1",
          guild_id: "guild1",
          channel_id: "chan-g",
          content: "<@111> hello",
          mentions: [{ id: "111" }],
        }),
        2,
      );
      await until(() => h.events.length === 1);
      let ev = h.events[0] as DiscordInboundPayload;
      expect(ev.content_parts).toEqual([{ type: "text", text: "hello" }]);
      expect(ev.meta.bot_mentioned).toBe(true);
      expect(ev.meta.is_group).toBe(true);
      expect(ev.meta.guild_id).toBe("guild1");
      dispatch(
        sock,
        dmMessage({
          id: "g2",
          guild_id: "guild1",
          channel_id: "chan-g",
          content: "hi <@&r1> there",
          member: { roles: ["r1"] },
          role_mentions: ["r1"],
        }),
        3,
      );
      await until(() => h.events.length === 2);
      ev = h.events[1] as DiscordInboundPayload;
      expect(ev.content_parts).toEqual([{ type: "text", text: "hi  there" }]);
      expect(ev.meta.bot_mentioned).toBe(true);
    } finally {
      await h.platform.stop();
    }
  });

  test("self and bot authors are filtered unless accepted", async () => {
    const { fetchFn } = makeFetch();
    const h = makePlatform(fetchFn);
    try {
      const sock = await driveReady(h);
      dispatch(
        sock,
        dmMessage({ id: "self1", author: { id: "111", username: "qpbot" } }),
      );
      dispatch(
        sock,
        dmMessage({
          id: "bot1",
          author: { id: "99", username: "otherbot", bot: true },
        }),
        3,
      );
      await Bun.sleep(30);
      expect(h.events.length).toBe(0);
    } finally {
      await h.platform.stop();
    }
    const h2 = makePlatform(fetchFn, {
      config: { accept_bot_messages: true },
    });
    try {
      const sock2 = await driveReady(h2);
      dispatch(
        sock2,
        dmMessage({
          id: "bot2",
          author: { id: "99", username: "otherbot", bot: true },
        }),
      );
      await until(() => h2.events.length === 1);
    } finally {
      await h2.platform.stop();
    }
  });

  test("dedupe only after acceptance", async () => {
    const { fetchFn } = makeFetch();
    const h = makePlatform(fetchFn);
    try {
      const sock = await driveReady(h);
      dispatch(sock, dmMessage());
      dispatch(sock, dmMessage(), 3);
      await until(() => h.events.length === 1);
      await Bun.sleep(20);
      expect(h.events.length).toBe(1);
      expect(h.onEventCalls()).toBe(1);
    } finally {
      await h.platform.stop();
    }
    const h2 = makePlatform(fetchFn);
    try {
      const sock2 = await driveReady(h2);
      h2.setAccept(false);
      dispatch(sock2, dmMessage());
      await until(() => h2.onEventCalls() === 1);
      dispatch(sock2, dmMessage(), 3);
      await until(() => h2.onEventCalls() === 2);
      h2.setAccept(true);
      dispatch(sock2, dmMessage(), 4);
      await until(() => h2.events.length === 1);
    } finally {
      await h2.platform.stop();
    }
  });

  test("attachments download to media dir with kind fields", async () => {
    const { fetchFn } = makeFetch();
    const h = makePlatform(fetchFn);
    try {
      const sock = await driveReady(h);
      dispatch(
        sock,
        dmMessage({
          content: "",
          attachments: [
            {
              id: "a1",
              filename: "notes.txt",
              content_type: "text/plain",
              url: "https://cdn.test/att.txt",
            },
            {
              id: "a2",
              filename: "voice.ogg",
              content_type: "audio/ogg",
              url: "https://cdn.test/att.txt",
            },
          ],
        }),
      );
      await until(() => h.events.length === 1);
      const ev = h.events[0] as DiscordInboundPayload;
      const mediaDir = join(h.ws, "media");
      expect(ev.content_parts).toEqual([
        { type: "file", file_url: join(mediaDir, "a1_notes.txt") },
        { type: "audio", data: join(mediaDir, "a2_voice.ogg") },
      ]);
      expect(readFileSync(join(mediaDir, "a1_notes.txt"), "utf8")).toBe(
        "hello-attachment",
      );
    } finally {
      await h.platform.stop();
    }
  });

  test("thread starter race and thread channel resolution", async () => {
    const { fetchFn } = makeFetch();
    const h = makePlatform(fetchFn);
    try {
      const sock = await driveReady(h);
      sock.serverMessage({
        op: 0,
        t: "THREAD_CREATE",
        s: 2,
        d: { id: "t1", parent_id: "p1", starter_message_id: "555" },
      });
      await Bun.sleep(5);
      dispatch(
        sock,
        dmMessage({
          id: "555",
          guild_id: "guild1",
          channel_id: "p1",
          content: "thread opener",
          flags: 32,
        }),
        3,
      );
      await until(() => h.events.length === 1);
      let ev = h.events[0] as DiscordInboundPayload;
      expect(ev.meta.is_thread).toBe(true);
      expect(ev.meta.thread_id).toBe("t1");
      expect(ev.meta.parent_channel_id).toBe("p1");
      expect(ev.meta.channel_id).toBe("t1");
      dispatch(
        sock,
        dmMessage({
          id: "m9",
          guild_id: "guild1",
          channel_id: "t1",
          content: "inside thread",
        }),
        4,
      );
      await until(() => h.events.length === 2);
      ev = h.events[1] as DiscordInboundPayload;
      expect(ev.meta.is_thread).toBe(true);
      expect(ev.meta.parent_channel_id).toBe("p1");
    } finally {
      await h.platform.stop();
    }
  });

  test("disconnect drops events, reconnect resumes session", async () => {
    const { fetchFn } = makeFetch();
    const h = makePlatform(fetchFn);
    try {
      const sock = await driveReady(h);
      dispatch(sock, dmMessage());
      await until(() => h.events.length === 1);
      sock.serverClose();
      await until(() => h.sockets.length === 2);
      await until(() => h.states.includes("disconnected"));
      dispatch(sock, dmMessage({ id: "late" }), 5);
      await Bun.sleep(20);
      expect(h.events.length).toBe(1);
      const sock2 = h.sockets[1] as FakeSocket;
      expect(sock2.url).toContain("wss://resume.test");
      sock2.serverOpen();
      sock2.serverMessage({ op: 10, d: { heartbeat_interval: 60000 } });
      const resume = sock2.sent.find((m) => m.op === 6) as AnyObj;
      expect(resume).toBeDefined();
      expect(resume.d.session_id).toBe("sess-1");
      // seq tracks the last dispatch seen on the wire (the dropped
      // late dispatch carried s=5) even though its event was dropped.
      expect(resume.d.seq).toBe(5);
      sock2.serverMessage({ op: 0, t: "RESUMED", s: 3, d: {} });
      await until(() => h.platform.connected);
      dispatch(sock2, dmMessage({ id: "m2" }), 4);
      await until(() => h.events.length === 2);
    } finally {
      await h.platform.stop();
    }
  });
});

describe("DiscordPlatform sends", () => {
  test("text chunks at 2000 with joined receipt", async () => {
    const { fetchFn, calls } = makeFetch();
    const h = makePlatform(fetchFn);
    try {
      await driveReady(h);
      const receipt = await h.platform.sendParts({ channel_id: "c1" }, [
        { type: "text", text: "x".repeat(4500) },
      ]);
      expect(receipt.channel_id).toBe("c1");
      expect(receipt.message_id).toBe("msg-1,msg-2,msg-3");
      const posts = calls.filter(
        (c) => c.method === "POST" && c.url.includes("/channels/c1/messages"),
      );
      expect(posts.map((c) => (c.json?.content as string).length)).toEqual([
        2000, 2000, 500,
      ]);
    } finally {
      await h.platform.stop();
    }
  });

  test("DM route resolves once and caches", async () => {
    const { fetchFn, calls } = makeFetch();
    const h = makePlatform(fetchFn);
    try {
      await driveReady(h);
      await h.platform.sendParts({ user_id: "42" }, [
        { type: "text", text: "one" },
      ]);
      await h.platform.sendParts({ user_id: "42" }, [
        { type: "text", text: "two" },
      ]);
      const dmPosts = calls.filter((c) => c.url.includes("/users/42/channels"));
      expect(dmPosts.length).toBe(1);
      expect(dmPosts[0]?.json).toEqual({ recipient_id: "42" });
      const msgs = calls.filter((c) =>
        c.url.includes("/channels/dmchan-1/messages"),
      );
      expect(msgs.length).toBe(2);
    } finally {
      await h.platform.stop();
    }
  });

  test("file:// media confined to media/workspace roots", async () => {
    const { fetchFn, calls } = makeFetch();
    const h = makePlatform(fetchFn);
    try {
      await driveReady(h);
      const mediaDir = join(h.ws, "media");
      const inside = join(mediaDir, "pic.bin");
      writeFileSync(inside, Buffer.from([9, 9]));
      await h.platform.sendParts({ channel_id: "c1" }, [
        { type: "image", image_url: `file://${inside}` },
      ]);
      const formCall = calls.find((c) => c.form);
      expect(formCall).toBeDefined();
      const file = formCall?.form?.get("files[0]") as File;
      expect(file.name).toBe("pic.bin");
      const outside = join(tmpdir(), `qp-outside-${Date.now()}.bin`);
      writeFileSync(outside, Buffer.from([1]));
      let caught: unknown;
      try {
        await h.platform.sendParts({ channel_id: "c1" }, [
          { type: "image", image_url: `file://${outside}` },
        ]);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(DiscordDeliveryError);
      expect((caught as DiscordDeliveryError).reasonCode).toBe(
        "MEDIA_PATH_UNAUTHORIZED",
      );
    } finally {
      await h.platform.stop();
    }
  });

  test("data: and http media send as attachments", async () => {
    const { fetchFn, calls } = makeFetch();
    const h = makePlatform(fetchFn);
    try {
      await driveReady(h);
      const b64 = Buffer.from("imgbytes").toString("base64");
      await h.platform.sendParts({ channel_id: "c1" }, [
        {
          type: "image",
          image_url: `data:image/png;base64,${b64}`,
          filename: "a.png",
        },
      ]);
      await h.platform.sendParts({ channel_id: "c1" }, [
        { type: "image", image_url: "https://cdn.test/pic.png" },
      ]);
      const forms = calls.filter((c) => c.form);
      expect(forms.length).toBe(2);
      expect(existsSync(join(h.ws, "media"))).toBe(true);
    } finally {
      await h.platform.stop();
    }
  });

  test("error mapping: 403 rejected, 429 retryable, 500 unknown", async () => {
    for (const [status, code, side, retry] of [
      [403, "DISCORD_REJECTED", false, false],
      [429, "DISCORD_REJECTED", false, true],
      [500, "DISCORD_RESULT_UNKNOWN", true, false],
    ] as const) {
      const { fetchFn } = makeFetch({ messageStatuses: [status] });
      const h = makePlatform(fetchFn);
      try {
        await driveReady(h);
        let caught: unknown;
        try {
          await h.platform.sendParts({ channel_id: "c1" }, [
            { type: "text", text: "hi" },
          ]);
        } catch (e) {
          caught = e;
        }
        expect(caught).toBeInstanceOf(DiscordDeliveryError);
        const err = caught as DiscordDeliveryError;
        expect(err.reasonCode).toBe(code);
        expect(err.sideEffectPossible).toBe(side);
        expect(err.retryable).toBe(retry);
      } finally {
        await h.platform.stop();
      }
    }
  });

  test("partial send then rejection upgrades side_effect_possible", async () => {
    const { fetchFn } = makeFetch({ messageStatuses: [200, 403] });
    const h = makePlatform(fetchFn);
    try {
      await driveReady(h);
      let caught: unknown;
      try {
        await h.platform.sendParts({ channel_id: "c1" }, [
          { type: "text", text: "x".repeat(2500) },
        ]);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(DiscordDeliveryError);
      expect((caught as DiscordDeliveryError).reasonCode).toBe(
        "DISCORD_REJECTED",
      );
      expect((caught as DiscordDeliveryError).sideEffectPossible).toBe(true);
    } finally {
      await h.platform.stop();
    }
  });

  test("unknown route and not-connected errors", async () => {
    const { fetchFn } = makeFetch();
    const h = makePlatform(fetchFn);
    try {
      let caught: unknown;
      try {
        await h.platform.sendParts({ channel_id: "c1" }, [
          { type: "text", text: "hi" },
        ]);
      } catch (e) {
        caught = e;
      }
      expect((caught as DiscordDeliveryError)?.reasonCode).toBe(
        "NOT_CONNECTED",
      );
      await driveReady(h);
      caught = undefined;
      try {
        await h.platform.sendParts({}, [{ type: "text", text: "hi" }]);
      } catch (e) {
        caught = e;
      }
      expect((caught as DiscordDeliveryError)?.reasonCode).toBe(
        "OUTBOUND_TARGET_UNKNOWN",
      );
    } finally {
      await h.platform.stop();
    }
  });

  test("typing beats and stops", async () => {
    const { fetchFn, calls } = makeFetch();
    const h = makePlatform(fetchFn, { typingIntervalMs: 20 });
    try {
      await driveReady(h);
      await h.platform.startTyping("h1", { channel_id: "c1" });
      const count = () => calls.filter((c) => c.url.endsWith("/typing")).length;
      await until(() => count() >= 2);
      await h.platform.stopTyping("h1");
      const settled = count();
      await Bun.sleep(60);
      expect(count()).toBe(settled);
    } finally {
      await h.platform.stop();
    }
  });

  test("stopTyping during the first beat prevents later beats", async () => {
    const base = makeFetch();
    let typingCalls = 0;
    const fetchFn = (async (
      url: string | URL | Request,
      init: RequestInit = {},
    ) => {
      const u = String(url);
      if (u.endsWith("/typing")) {
        typingCalls++;
        await new Promise<void>((resolvePromise) => {
          const timer = setTimeout(resolvePromise, 3000);
          init.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolvePromise();
            },
            { once: true },
          );
        });
        if (init.signal?.aborted) {
          throw new DOMException("aborted", "AbortError");
        }
        return jsonResponse({});
      }
      return base.fetchFn(url, init);
    }) as unknown as typeof fetch;
    const h = makePlatform(fetchFn, { typingIntervalMs: 20 });
    const started = h.platform.startTyping("h1", { channel_id: "c1" });
    try {
      await Bun.sleep(20);
      const beganAt = Date.now();
      await h.platform.stopTyping("h1");
      expect(Date.now() - beganAt).toBeLessThan(1500);
      await started.catch(() => undefined);
      await Bun.sleep(120);
      expect(typingCalls).toBe(1);
    } finally {
      await started.catch(() => undefined);
      await h.platform.stop();
    }
  });

  test("stream final over limit deletes and replaces", async () => {
    const { fetchFn, calls } = makeFetch();
    const h = makePlatform(fetchFn);
    try {
      await driveReady(h);
      const receipt = await h.platform.updateStream(
        { channel_id: "c1", message_id: "mg1" },
        "y".repeat(2500),
        true,
      );
      expect(receipt.channel_id).toBe("c1");
      expect(calls.some((c) => c.method === "DELETE")).toBe(true);
      const posts = calls.filter(
        (c) => c.method === "POST" && c.url.includes("/messages"),
      );
      expect(posts.length).toBe(2);
    } finally {
      await h.platform.stop();
    }
  });
});

describe("DiscordDriver binding", () => {
  test("payload maps to inbound event; sends go through platform", async () => {
    const { fetchFn, calls } = makeFetch();
    const ws = mkdtempSync(join(tmpdir(), "qp-discorddrv-"));
    const sockets: FakeSocket[] = [];
    const driver = new DiscordDriver(
      { bot_token: "tok", workspace_dir: ws },
      {
        fetchFn,
        socketFactory: (url: string) => {
          const s = new FakeSocket(url);
          sockets.push(s);
          return s;
        },
        reconnectDelayMs: () => 10000,
        heartbeatJitter: () => 0.5,
      },
    );
    const events: ChannelInboundEvent[] = [];
    const states: ChannelState[] = [];
    try {
      let caught: unknown;
      try {
        await driver.sendParts({ channel_id: "c1" }, [
          { type: "text", text: "early" },
        ]);
      } catch (e) {
        caught = e;
      }
      expect(String(caught)).toContain("NOT_CONNECTED");
      await driver.start(
        async (ev) => {
          events.push(ev);
        },
        async (s) => {
          states.push(s);
        },
      );
      const sock = sockets[0] as FakeSocket;
      sock.serverOpen();
      sock.serverMessage({ op: 10, d: { heartbeat_interval: 60000 } });
      sock.serverMessage({
        op: 0,
        t: "READY",
        s: 1,
        d: {
          session_id: "s1",
          resume_gateway_url: "wss://resume.test",
          user: { id: "111", username: "qpbot" },
        },
      });
      await until(() => states.includes("connected"));
      dispatch(
        sock,
        dmMessage({
          id: "g1",
          guild_id: "guild1",
          channel_id: "chan-g",
          content: "hello guild",
        }),
      );
      await until(() => events.length === 1);
      const ev = events[0] as ChannelInboundEvent;
      expect(ev.event_id).toBe("g1");
      expect(ev.session_id).toBe("discord:ch:chan-g");
      expect(ev.user_id).toBe("42");
      expect(ev.meta.is_group).toBe("true");
      expect(ev.meta.session_id).toBe("discord:ch:chan-g");
      expect(ev.meta.debounce_key).toBe("discord:ch:chan-g");
      expect(DiscordDriver.eventRoute(ev).channel_id).toBe("chan-g");
      const parts: ContentPart[] = [{ type: "text", text: "reply" }];
      await driver.sendParts(
        { channel_id: ev.meta.channel_id as string },
        parts,
      );
      expect(
        calls.some((c) => c.url.includes("/channels/chan-g/messages")),
      ).toBe(true);
    } finally {
      await driver.stop();
    }
  });
});
