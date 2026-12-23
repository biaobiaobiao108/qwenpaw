import { describe, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChannelInboundEvent } from "../../protocol.ts";
import { ILinkClient } from "./client.ts";
import { WeChatPlatform } from "./platform.ts";
import { aesEcbDecrypt, aesEcbEncrypt } from "./utils.ts";

type JsonObj = Record<string, unknown>;

interface Captured {
  url: string;
  method: string;
  body: JsonObj | null;
  rawBody: Buffer | null;
}

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
    ...init,
  });
}

const INBOUND_MSG: JsonObj = {
  message_type: 1,
  from_user_id: "user1@im.wechat",
  to_user_id: "bot@im.wechat",
  context_token: "ctx-1",
  msg_id: 42,
  item_list: [{ type: 1, text_item: { text: "你好" } }],
};

function makeFetch(opts: { updatesPerCall?: JsonObj[][] } = {}) {
  const captured: Captured[] = [];
  let getupdatesCalls = 0;
  const fetchFn = (async (
    url: string | URL | Request,
    init: RequestInit = {},
  ) => {
    const u = String(url);
    const method = init.method ?? "GET";
    let body: JsonObj | null = null;
    let rawBody: Buffer | null = null;
    if (init.body) {
      const text = String(init.body);
      try {
        body = JSON.parse(text) as JsonObj;
      } catch {
        rawBody = Buffer.from(text, "utf8");
      }
    }
    captured.push({ url: u, method, body, rawBody });

    if (u.includes("/ilink/bot/getupdates")) {
      const callIndex = getupdatesCalls++;
      if (callIndex === 0) {
        return jsonResponse({
          ret: 0,
          get_updates_buf: "cursor-1",
          msgs: opts.updatesPerCall?.[0] ?? [INBOUND_MSG],
        });
      }
      await Bun.sleep(15);
      return jsonResponse({ ret: 0, get_updates_buf: "cursor-1", msgs: [] });
    }
    if (u.includes("/ilink/bot/sendmessage")) {
      return jsonResponse({ ret: 0, errcode: 0 });
    }
    if (u.includes("/ilink/bot/getuploadurl")) {
      return jsonResponse({
        ret: 0,
        errcode: 0,
        upload_full_url: "https://cdn.example.test/upload",
      });
    }
    if (u.includes("cdn.example.test/upload")) {
      return new Response("{}", {
        status: 200,
        headers: { "x-encrypted-param": "enc-param-123" },
      });
    }
    if (u.includes("/ilink/bot/sendtyping")) {
      return jsonResponse({ ret: 0, errcode: 0 });
    }
    if (u.includes("/ilink/bot/getconfig")) {
      return jsonResponse({ typing_ticket: "ticket-1", ret: 0, errcode: 0 });
    }
    if (u.includes("novac2c.cdn.weixin.qq.com")) {
      const keyB64 = Buffer.alloc(16, 7).toString("base64");
      const encrypted = aesEcbEncrypt(Buffer.from("media-bytes"), keyB64);
      return new Response(new Uint8Array(encrypted));
    }
    return jsonResponse({ ret: 0, errcode: 0 });
  }) as unknown as typeof fetch;
  return { fetchFn, captured, getupdatesCalls: () => getupdatesCalls };
}

describe("ILinkClient", () => {
  test("sendText wraps msg with base_info and uuid client_id", async () => {
    const { fetchFn, captured } = makeFetch();
    const client = new ILinkClient("tok", "https://ilink.test", { fetchFn });
    client.start();
    await client.sendText("u@im.wechat", "hello", "ctx");
    const call = captured.find((c) => c.url.includes("sendmessage"));
    expect(call).toBeDefined();
    const body = call?.body as JsonObj;
    const msg = body.msg as JsonObj;
    expect(msg.to_user_id).toBe("u@im.wechat");
    expect(msg.message_type).toBe(2);
    expect(msg.context_token).toBe("ctx");
    expect(typeof msg.client_id).toBe("string");
    expect((body.base_info as JsonObj).channel_version).toBe("2.0.1");
    expect(msg.item_list).toEqual([{ type: 1, text_item: { text: "hello" } }]);
  });

  test("uploadMediaBytes encrypts and sends image item", async () => {
    const { fetchFn, captured } = makeFetch();
    const client = new ILinkClient("tok", "https://ilink.test", { fetchFn });
    client.start();
    const result = await client.sendImage(
      "u@im.wechat",
      Buffer.from("png-bytes"),
      "ctx",
    );
    expect(result.ret).toBe(0);
    const uploadCall = captured.find((c) => c.url.includes("getuploadurl"));
    const upBody = uploadCall?.body as JsonObj;
    expect(upBody.media_type).toBe(1);
    expect(upBody.rawsize).toBe(9);
    expect(upBody.filesize).toBe(16);
    const cdnCall = captured.find((c) => c.url.includes("cdn.example.test"));
    // Body was binary; captured via rawBody only when non-JSON. fetch init
    // body was Uint8Array so JSON.parse path differs; at minimum the CDN
    // call happened after getuploadurl.
    expect(captured.indexOf(cdnCall as Captured)).toBeGreaterThan(
      captured.indexOf(uploadCall as Captured),
    );
    const sendCall = captured.find((c) => c.url.includes("sendmessage"));
    const items = ((sendCall?.body as JsonObj).msg as JsonObj)
      .item_list as JsonObj[];
    expect(items[0]?.type).toBe(2);
    const imageItem = items[0]?.image_item as JsonObj;
    const media = imageItem.media as JsonObj;
    expect(media.encrypt_query_param).toBe("enc-param-123");
    expect(media.encrypt_type).toBe(1);
  });

  test("downloadMedia decrypts AES-ECB payload", async () => {
    const { fetchFn } = makeFetch();
    const client = new ILinkClient("tok", "https://ilink.test", { fetchFn });
    client.start();
    const keyB64 = Buffer.alloc(16, 7).toString("base64");
    const data = await client.downloadMedia("", keyB64, "enc-q");
    expect(data.toString("utf8")).toBe("media-bytes");
    // Roundtrip through utils directly.
    const enc = aesEcbEncrypt(Buffer.from("abc"), keyB64);
    expect(aesEcbDecrypt(enc, keyB64).toString("utf8")).toBe("abc");
  });
});

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 3000,
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await Bun.sleep(10);
  }
}

describe("WeChatPlatform", () => {
  test("polls, normalizes, dedupes, persists context, sends chunked text", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "qp-wechat-"));
    const { fetchFn, captured } = makeFetch({
      updatesPerCall: [[INBOUND_MSG, INBOUND_MSG]],
    });
    const events: ChannelInboundEvent[] = [];
    const platform = new WeChatPlatform(
      {
        workspace_dir: workspace,
        bot_token: "tok",
        base_url: "https://ilink.test",
      },
      async (event) => {
        events.push(event);
      },
      () => undefined,
      {
        clientFactory: (token, baseUrl) =>
          new ILinkClient(token, baseUrl, { fetchFn }),
      },
    );
    await platform.start();
    try {
      await waitFor(() => events.length >= 1);
      await Bun.sleep(120);
      const unique = new Set(events.map((e) => e.event_id));
      expect(unique.size).toBe(1);
      const event = events[0] as ChannelInboundEvent;
      expect(event.sender_id).toBe("user1@im.wechat");
      expect(event.session_id).toBe("wechat:user1@im.wechat");
      expect(event.user_id).toBe("user1@im.wechat");
      expect(event.content_parts).toEqual([{ type: "text", text: "你好" }]);
      expect(event.meta.wechat_context_token).toBe("ctx-1");
      const contextFile = join(
        workspace,
        "wechat",
        "wechat_context_tokens.json",
      );
      expect(existsSync(contextFile)).toBe(true);
      expect(JSON.parse(readFileSync(contextFile, "utf8"))).toEqual({
        "user1@im.wechat": "ctx-1",
      });

      const route = { ...event.meta };
      captured.length = 0;
      await platform.sendParts(route, [
        { type: "text", text: "x".repeat(3500) },
      ]);
      const sends = captured.filter((c) => c.url.includes("sendmessage"));
      expect(sends.length).toBe(2);
      const firstText = (
        ((sends[0]?.body as JsonObj).msg as JsonObj).item_list as JsonObj[]
      )[0] as JsonObj;
      expect(
        ((firstText.text_item as JsonObj).text as string).length,
      ).toBeLessThanOrEqual(3000);
    } finally {
      await platform.stop();
    }
  });

  test("sendParts errors: missing context, invalid media path, image happy path", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "qp-wechat-"));
    mkdirSync(join(workspace, "media"), { recursive: true });
    writeFileSync(join(workspace, "media", "pic.jpg"), "fake-jpeg");
    const { fetchFn, captured } = makeFetch();
    const platform = new WeChatPlatform(
      {
        workspace_dir: workspace,
        bot_token: "tok",
        base_url: "https://ilink.test",
      },
      async () => undefined,
      () => undefined,
      {
        clientFactory: (token, baseUrl) =>
          new ILinkClient(token, baseUrl, { fetchFn }),
      },
    );
    await platform.start();
    try {
      await expect(
        platform.sendParts({}, [{ type: "text", text: "hi" }]),
      ).rejects.toMatchObject({ reasonCode: "CONTEXT_TOKEN_MISSING" });

      await expect(
        platform.sendParts(
          { wechat_from_user_id: "u@im.wechat", wechat_context_token: "ctx" },
          [{ type: "image", image_url: "file:///etc/hostname" }],
        ),
      ).rejects.toMatchObject({ reasonCode: "MEDIA_PATH_INVALID" });

      captured.length = 0;
      await platform.sendParts(
        { wechat_from_user_id: "u@im.wechat", wechat_context_token: "ctx" },
        [
          {
            type: "image",
            image_url: `file://${join(workspace, "media", "pic.jpg")}`,
          },
        ],
      );
      const sendCall = captured.find((c) => c.url.includes("sendmessage"));
      expect(sendCall).toBeDefined();
    } finally {
      await platform.stop();
    }
  });

  function sleepUnlessAborted(
    ms: number,
    signal: AbortSignal | null,
  ): Promise<void> {
    return new Promise((resolvePromise) => {
      if (signal?.aborted) {
        resolvePromise();
        return;
      }
      const timer = setTimeout(resolvePromise, ms);
      signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          resolvePromise();
        },
        { once: true },
      );
    });
  }

  function makeTypingFetch(
    opts: {
      getconfigBody?: JsonObj;
      getconfigDelayMs?: number;
      sendtypingDelayMs?: number;
    } = {},
  ) {
    const captured: Captured[] = [];
    const fetchFn = (async (
      url: string | URL | Request,
      init: RequestInit = {},
    ) => {
      const u = String(url);
      const signal = init.signal ?? null;
      let body: JsonObj | null = null;
      if (init.body) {
        try {
          body = JSON.parse(String(init.body)) as JsonObj;
        } catch {
          body = null;
        }
      }
      captured.push({
        url: u,
        method: init.method ?? "GET",
        body,
        rawBody: null,
      });
      if (u.includes("/ilink/bot/getupdates")) {
        await Bun.sleep(15);
        return jsonResponse({ ret: 0, get_updates_buf: "c1", msgs: [] });
      }
      if (u.includes("/ilink/bot/getconfig")) {
        if (opts.getconfigDelayMs) {
          await sleepUnlessAborted(opts.getconfigDelayMs, signal);
          if (signal?.aborted) throw new DOMException("aborted", "AbortError");
        }
        return jsonResponse(
          opts.getconfigBody ?? {
            typing_ticket: "ticket-1",
            ret: 0,
            errcode: 0,
          },
        );
      }
      if (u.includes("/ilink/bot/sendtyping")) {
        const status = (body as JsonObj | null)?.status;
        if (opts.sendtypingDelayMs && status === 1) {
          await sleepUnlessAborted(opts.sendtypingDelayMs, signal);
          if (signal?.aborted) throw new DOMException("aborted", "AbortError");
        }
        return jsonResponse({ ret: 0, errcode: 0 });
      }
      return jsonResponse({ ret: 0, errcode: 0 });
    }) as unknown as typeof fetch;
    return { fetchFn, captured };
  }

  function makeTypingPlatform(fetchFn: typeof fetch) {
    const workspace = mkdtempSync(join(tmpdir(), "qp-wechat-typing-"));
    return new WeChatPlatform(
      {
        workspace_dir: workspace,
        bot_token: "tok",
        base_url: "https://ilink.test",
      },
      async () => undefined,
      () => undefined,
      {
        clientFactory: (token, baseUrl) =>
          new ILinkClient(token, baseUrl, { fetchFn }),
      },
    );
  }

  test("typing sends status 1 on start and status 2 on finish", async () => {
    const { fetchFn, captured } = makeTypingFetch();
    const platform = makeTypingPlatform(fetchFn);
    await platform.start();
    try {
      platform.startTyping("turn:1", {
        wechat_from_user_id: "user1@im.wechat",
        wechat_context_token: "ctx-1",
      });
      await waitFor(() =>
        captured.some(
          (c) =>
            c.url.includes("/ilink/bot/sendtyping") &&
            (c.body as JsonObj)?.status === 1,
        ),
      );
      await platform.finishResponse("turn:1");
      const statuses = captured
        .filter((c) => c.url.includes("/ilink/bot/sendtyping"))
        .map((c) => (c.body as JsonObj)?.status);
      expect(statuses).toEqual([1, 2]);
    } finally {
      await platform.stop();
    }
  });

  test("getconfig rejection logs a warning and sends no typing", async () => {
    const { fetchFn, captured } = makeTypingFetch({
      getconfigBody: { ret: -14, errcode: 401 },
    });
    const platform = makeTypingPlatform(fetchFn);
    const warns: string[] = [];
    const spy = spyOn(console, "warn").mockImplementation(
      (...args: unknown[]) => {
        warns.push(args.map(String).join(" "));
      },
    );
    await platform.start();
    try {
      platform.startTyping("turn:1", {
        wechat_from_user_id: "user1@im.wechat",
        wechat_context_token: "ctx-1",
      });
      await waitFor(() =>
        warns.some((line) =>
          line.includes(
            "WeChat getconfig response: ret=-14 errcode=401 has_ticket=false",
          ),
        ),
      );
      await Bun.sleep(60);
      expect(
        captured.some((c) => c.url.includes("/ilink/bot/sendtyping")),
      ).toBe(false);
      await platform.finishResponse("turn:1");
      expect(
        captured.some((c) => c.url.includes("/ilink/bot/sendtyping")),
      ).toBe(false);
    } finally {
      spy.mockRestore();
      await platform.stop();
    }
  });

  test("turn ending before the ticket arrives sends no typing at all", async () => {
    const { fetchFn, captured } = makeTypingFetch({ getconfigDelayMs: 150 });
    const platform = makeTypingPlatform(fetchFn);
    await platform.start();
    try {
      platform.startTyping("turn:1", {
        wechat_from_user_id: "user1@im.wechat",
        wechat_context_token: "ctx-1",
      });
      await Bun.sleep(20);
      await platform.finishResponse("turn:1");
      await Bun.sleep(300);
      expect(
        captured.some((c) => c.url.includes("/ilink/bot/sendtyping")),
      ).toBe(false);
    } finally {
      await platform.stop();
    }
  });

  test("finish aborts an in-flight typing request and sends status 2 promptly", async () => {
    const { fetchFn, captured } = makeTypingFetch({
      sendtypingDelayMs: 3000,
    });
    const platform = makeTypingPlatform(fetchFn);
    await platform.start();
    try {
      platform.startTyping("turn:1", {
        wechat_from_user_id: "user1@im.wechat",
        wechat_context_token: "ctx-1",
      });
      await waitFor(() =>
        captured.some(
          (c) =>
            c.url.includes("/ilink/bot/sendtyping") &&
            (c.body as JsonObj)?.status === 1,
        ),
      );
      const startedAt = Date.now();
      await platform.finishResponse("turn:1");
      expect(Date.now() - startedAt).toBeLessThan(1500);
      const statuses = captured
        .filter((c) => c.url.includes("/ilink/bot/sendtyping"))
        .map((c) => (c.body as JsonObj)?.status);
      expect(statuses).toEqual([1, 2]);
    } finally {
      await platform.stop();
    }
  });

  test("status 2 is sent without waiting a full refresh interval", async () => {
    // The ticket is cached from the first call, so the second turn takes
    // the cached path in typeLoop and the in-flight status 1 completes
    // before the abort. Regression: the stop used to wait out the 5s
    // refresh sleep even though the signal was already aborted.
    const { fetchFn, captured } = makeTypingFetch({
      sendtypingDelayMs: 60,
    });
    const platform = makeTypingPlatform(fetchFn);
    await platform.start();
    try {
      platform.startTyping("turn:1", {
        wechat_from_user_id: "user1@im.wechat",
        wechat_context_token: "ctx-1",
      });
      await waitFor(() =>
        captured.some(
          (c) =>
            c.url.includes("/ilink/bot/sendtyping") &&
            (c.body as JsonObj)?.status === 1,
        ),
      );
      await Bun.sleep(120);
      const startedAt = Date.now();
      await platform.finishResponse("turn:1");
      expect(Date.now() - startedAt).toBeLessThan(1500);
      const statuses = captured
        .filter((c) => c.url.includes("/ilink/bot/sendtyping"))
        .map((c) => (c.body as JsonObj)?.status);
      expect(statuses).toEqual([1, 2]);
    } finally {
      await platform.stop();
    }
  });
});
