import { describe, expect, test } from "bun:test";

import { collectChat, streamChat } from "./client.ts";
import { BUILTIN_PROVIDERS } from "./provider-catalog.ts";

const preset = (id: string) => BUILTIN_PROVIDERS.find((p) => p.id === id)!;

function sseFetch(
  body: string,
  capture?: (url: string, init: RequestInit) => void,
): typeof fetch {
  return (async (url: string | URL | Request, init: RequestInit = {}) => {
    capture?.(String(url), init);
    return new Response(body, {
      headers: { "content-type": "text/event-stream" },
    });
  }) as typeof fetch;
}

describe("openai chat client", () => {
  test("streams text deltas and parses tool calls", async () => {
    const body = [
      'data: {"choices":[{"delta":{"content":"Hel"}}]}',
      'data: {"choices":[{"delta":{"content":"lo"}}]}',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"shell","arguments":"{\\"cmd\\":"}}]}}]}',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":" \\"ls\\"}"}}]}}]}',
      "data: [DONE]",
      "",
    ].join("\n\n");
    let seenBody = "";
    const { text, toolCalls } = await collectChat(
      preset("openai"),
      "sk-test",
      {
        model: "gpt-5",
        messages: [
          { id: "1", role: "user", content: [{ type: "text", text: "hi" }] },
        ],
      },
      sseFetch(body, (_url, init) => {
        seenBody = String(init.body);
      }),
    );
    expect(text).toBe("Hello");
    expect(toolCalls).toEqual([
      { type: "tool_use", id: "call_1", name: "shell", input: { cmd: "ls" } },
    ]);
    expect(seenBody).toContain('"stream":true');
  });

  test("throws on http error with status", async () => {
    const fetchFn = (async () =>
      new Response("nope", { status: 401 })) as unknown as typeof fetch;
    const iter = streamChat(
      preset("deepseek"),
      "bad",
      {
        model: "deepseek-chat",
        messages: [],
      },
      fetchFn,
    );
    await expect(iter.next()).rejects.toThrow("401");
  });
});

describe("anthropic client (minimax preset)", () => {
  test("posts to /v1/messages and streams text", async () => {
    const body = [
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Ni"}}',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hao"}}',
      'data: {"type":"message_stop"}',
      "",
    ].join("\n\n");
    let seenUrl = "";
    const { text } = await collectChat(
      preset("minimax"),
      "key",
      {
        model: "MiniMax-M3",
        messages: [
          { id: "1", role: "user", content: [{ type: "text", text: "hi" }] },
        ],
      },
      sseFetch(body, (url) => {
        seenUrl = url;
      }),
    );
    expect(text).toBe("Nihao");
    expect(seenUrl).toBe("https://api.minimax.io/anthropic/v1/messages");
  });
});

describe("responses client", () => {
  test("streams output text deltas", async () => {
    const body = [
      'data: {"type":"response.output_text.delta","delta":"Yo"}',
      'data: {"type":"response.output_text.delta","delta":"!"}',
      "data: [DONE]",
      "",
    ].join("\n\n");
    let seenUrl = "";
    const { text } = await collectChat(
      preset("openai-response"),
      "sk",
      {
        model: "gpt-5",
        messages: [
          { id: "1", role: "user", content: [{ type: "text", text: "hi" }] },
        ],
      },
      sseFetch(body, (url) => {
        seenUrl = url;
      }),
    );
    expect(text).toBe("Yo!");
    expect(seenUrl).toBe("https://api.openai.com/v1/responses");
  });
});
