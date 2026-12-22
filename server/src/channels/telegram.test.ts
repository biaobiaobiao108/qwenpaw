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
});
