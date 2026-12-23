import { describe, expect, test } from "bun:test";

import { normalizeUpdate, TelegramChannel } from "./telegram.ts";

const update = {
  update_id: 7,
  message: {
    message_id: 1,
    chat: { id: 42, type: "private" },
    from: { id: 9 },
    text: "hello",
  },
};

describe("telegram channel", () => {
  test("normalizes a text message into a content part", () => {
    const normalized = normalizeUpdate(update);
    expect(normalized?.conversation_id).toBe("42");
    expect(normalized?.content_parts).toEqual([
      { type: "text", text: "hello" },
    ]);
  });

  test("poll advances offset and sendText posts chat_id", async () => {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const fetchFn = (async (
      url: string | URL | Request,
      init: RequestInit = {},
    ) => {
      calls.push([
        String(url),
        JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>,
      ]);
      return new Response(JSON.stringify({ ok: true, result: [update] }), {
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const channel = new TelegramChannel("123:abc", fetchFn);
    const messages = await channel.pollOnce();
    expect(messages.length).toBe(1);
    expect(String(calls[0]![0])).toContain("getUpdates");
    await channel.sendText("42", "hi back");
    expect(calls[1]![1]).toEqual({ chat_id: "42", text: "hi back" });
    // second poll uses advanced offset
    await channel.pollOnce();
    expect(calls[2]![1].offset).toBe(8);
  });

  test("typing beats sendChatAction and stops on finish", async () => {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const fetchFn = (async (
      url: string | URL | Request,
      init: RequestInit = {},
    ) => {
      calls.push([
        String(url),
        JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>,
      ]);
      return new Response(JSON.stringify({ ok: true, result: true }), {
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const channel = new TelegramChannel("123:abc", fetchFn);
    try {
      channel.startTyping("h1", { telegram_chat_id: "42" });
      channel.startTyping("h1", { telegram_chat_id: "42" });
      await Bun.sleep(10);
      const beats = calls.filter(([u]) => u.includes("sendChatAction"));
      expect(beats.length).toBe(1);
      expect(beats[0]![1]).toEqual({ chat_id: "42", action: "typing" });
      await channel.finishTyping("h1");
      await channel.finishTyping("h1");
    } finally {
      await channel.stop();
    }
  });

  test("finish aborts an in-flight typing beat", async () => {
    let beats = 0;
    const fetchFn = (async (
      url: string | URL | Request,
      init: RequestInit = {},
    ) => {
      const u = String(url);
      if (u.includes("sendChatAction")) {
        beats++;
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
      }
      return new Response(JSON.stringify({ ok: true, result: true }), {
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const channel = new TelegramChannel("123:abc", fetchFn);
    try {
      channel.startTyping("h1", { telegram_chat_id: "42" });
      await Bun.sleep(20);
      const startedAt = Date.now();
      await channel.finishTyping("h1");
      expect(Date.now() - startedAt).toBeLessThan(1500);
      await Bun.sleep(60);
      expect(beats).toBe(1);
    } finally {
      await channel.stop();
    }
  });

  test("http proxy (with folded auth) reaches fetch init", async () => {
    const inits: Array<RequestInit | undefined> = [];
    const fetchFn = (async (
      _url: string | URL | Request,
      init?: RequestInit,
    ) => {
      inits.push(init);
      return new Response(JSON.stringify({ ok: true, result: [] }), {
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const channel = new TelegramChannel("123:abc", fetchFn, {
      proxyUrl: "http://user:pass@127.0.0.1:18118",
    });
    await channel.pollOnce();
    expect((inits[0] as { proxy?: string } | undefined)?.proxy).toBe(
      "http://user:pass@127.0.0.1:18118",
    );
  });
});

test("stop aborts the active long poll without waiting for a response", async () => {
  let aborted = false;
  const fetchFn = ((_url: unknown, init?: RequestInit) =>
    new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener(
        "abort",
        () => {
          aborted = true;
          reject(init.signal?.reason);
        },
        { once: true },
      );
    })) as typeof fetch;
  const channel = new TelegramChannel("test", fetchFn);
  await channel.start(async () => {});
  await channel.stop();
  expect(aborted).toBe(true);
}, 1000);

test("stop interrupts the polling retry delay", async () => {
  let requests = 0;
  const fetchFn = (async () => {
    requests++;
    throw Error("offline");
  }) as unknown as typeof fetch;
  const channel = new TelegramChannel("test", fetchFn);
  await channel.start(async () => {});
  await Bun.sleep(0);
  await channel.stop();
  expect(requests).toBe(1);
}, 800);
