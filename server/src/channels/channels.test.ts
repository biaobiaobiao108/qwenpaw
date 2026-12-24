import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseChannelDescriptor,
  DescriptorValidationError,
} from "../channel-protocol/descriptor.ts";
import {
  BUILTIN_CHANNEL_KEYS,
  builtinCatalogRow,
  loadBuiltinDescriptor,
} from "./registry.ts";
import { createBuiltinDriver } from "./drivers.ts";
import { splitMessageSegments, splitText } from "./utils.ts";
import {
  markdownToTelegramHtml,
  stripMarkdown,
} from "./builtin/telegram/format-html.ts";
import {
  TelegramChannel,
  chunkTextByUtf16,
  messageMeta,
  telegramSessionId,
  utf16Units,
} from "./builtin/telegram/platform.ts";

describe("channel descriptors", () => {
  test("all five builtin descriptors load and validate", () => {
    expect(BUILTIN_CHANNEL_KEYS).toEqual([
      "telegram",
      "discord",
      "feishu",
      "qq",
      "wechat",
    ]);
    for (const key of BUILTIN_CHANNEL_KEYS) {
      const descriptor = loadBuiltinDescriptor(key);
      expect(descriptor.channel_key).toBe(key);
      expect(descriptor.label.en).toBeTruthy();
      expect(descriptor.label.zh).toBeTruthy();
      expect(descriptor.capabilities.length).toBeGreaterThan(0);
      const properties = Object.keys(descriptor.config_schema.properties);
      expect(new Set(descriptor.config_fields)).toEqual(new Set(properties));
    }
  });

  test("catalog rows carry defaults and adapted fields", () => {
    const telegram = builtinCatalogRow("telegram");
    expect(telegram.label).toBe("Telegram");
    expect(telegram.defaults.enabled).toBe(false);
    expect(telegram.defaults.bot_token).toBe("");
    const botToken = telegram.config_fields.find((f) => f.name === "bot_token");
    expect(botToken?.type).toBe("password");
    const dmPolicy = telegram.config_fields.find((f) => f.name === "dm_policy");
    expect(dmPolicy?.type).toBe("select");
    expect(dmPolicy?.options).toEqual(["open", "allowlist"]);
    const wechat = builtinCatalogRow("wechat");
    expect(wechat.defaults.message_merge_enabled).toBeUndefined();
    expect(
      wechat.config_fields.some((f) => f.name === "message_merge_enabled"),
    ).toBe(false);
    expect(wechat.plugin_id).toBe("wechat");
    expect(wechat.owner).toBe("builtin");
    expect(telegram.availability).toBe("");
  });

  test("invalid descriptors are rejected", () => {
    const valid = loadBuiltinDescriptor("telegram");
    expect(() => parseChannelDescriptor({ ...valid, bogus: 1 })).toThrow(
      DescriptorValidationError,
    );
    expect(() =>
      parseChannelDescriptor({
        ...valid,
        label: { en: "Telegram" },
      }),
    ).toThrow("label requires en and zh");
    expect(() =>
      parseChannelDescriptor({
        ...valid,
        config_fields: ["enabled"],
      }),
    ).toThrow("config_fields must match schema properties exactly");
    expect(() =>
      parseChannelDescriptor({ ...valid, schema_version: 9 }),
    ).toThrow("schema_version must be integer 2 or 3");
  });

  test("driver factory covers all five builtin keys", async () => {
    const ws = mkdtempSync(join(tmpdir(), "qp-chan-"));
    expect(
      (await createBuiltinDriver("wechat", { workspace_dir: ws })).key,
    ).toBe("wechat");
    expect(
      (await createBuiltinDriver("telegram", { bot_token: "t" })).key,
    ).toBe("telegram");
    expect((await createBuiltinDriver("discord", { bot_token: "t" })).key).toBe(
      "discord",
    );
    expect(
      (
        await createBuiltinDriver("feishu", {
          app_id: "cli_x",
          app_secret: "s",
          workspace_dir: ws,
        })
      ).key,
    ).toBe("feishu");
    expect(
      (
        await createBuiltinDriver("qq", {
          app_id: "111",
          client_secret: "s",
          workspace_dir: ws,
        })
      ).key,
    ).toBe("qq");
    await expect(createBuiltinDriver("bogus", {})).rejects.toThrow(
      "not implemented yet",
    );
  });
});

describe("splitText", () => {
  test("short text passes through", () => {
    expect(splitText("hello")).toEqual(["hello"]);
  });

  test("long single line hard-splits losslessly", () => {
    const text = "a".repeat(7000);
    const chunks = splitText(text, 3000);
    expect(chunks.join("")).toBe(text);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(3000);
  });

  test("code fences are closed and reopened across chunks", () => {
    const body = Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n");
    const text = "```ts\n" + body + "\n```";
    const chunks = splitText(text, 500);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks.slice(0, -1)) {
      expect(chunk.endsWith("```")).toBe(true);
    }
    for (const chunk of chunks.slice(1)) {
      expect(chunk.startsWith("```ts")).toBe(true);
    }
  });

  test("tables repeat header in every chunk", () => {
    const rows = Array.from(
      { length: 50 },
      (_, i) => `| name-${i} | value-${i} |`,
    );
    const text = ["| Name | Value |", "| --- | --- |", ...rows].join("\n");
    const chunks = splitText(text, 300);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk).toContain("| Name | Value |");
      expect(chunk).toContain("| --- | --- |");
    }
    const joinedRows = chunks
      .join("\n")
      .split("\n")
      .filter((line) => line.startsWith("| name-"));
    expect(new Set(joinedRows).size).toBe(50);
  });
});

describe("splitMessageSegments", () => {
  test("no separator returns the text as one segment", () => {
    expect(splitMessageSegments("hello\n\nworld")).toEqual(["hello\n\nworld"]);
  });

  test("splits at standalone separator lines", () => {
    const text = "第一句\n\n---\n\n第二句\n\n---\n\n第三句";
    expect(splitMessageSegments(text)).toEqual(["第一句", "第二句", "第三句"]);
  });

  test("separator lines inside code fences do not split", () => {
    const text = "看代码：\n\n```md\n# 标题\n\n---\n\n正文\n```\n\n搞定";
    const segments = splitMessageSegments(text);
    expect(segments).toHaveLength(1);
    expect(segments[0]).toContain("```md");
    expect(segments[0]).toContain("正文");
  });

  test("table separator rows do not split", () => {
    const text = "| A | B |\n| --- | --- |\n| 1 | 2 |";
    expect(splitMessageSegments(text)).toEqual([text]);
  });

  test("leading, trailing, and repeated separators produce no empty segments", () => {
    const text = "\n\n---\n\n你好\n\n---\n\n---\n\n世界\n\n---\n\n";
    expect(splitMessageSegments(text)).toEqual(["你好", "世界"]);
  });

  test("separator with surrounding spaces still splits", () => {
    const text = "one\n\n  ---  \n\ntwo";
    expect(splitMessageSegments(text)).toEqual(["one", "two"]);
  });

  test("separator without surrounding blank lines does not split", () => {
    const text = "above\n---\nbelow";
    expect(splitMessageSegments(text)).toEqual([text]);
  });

  test("code block between segments stays complete in its segment", () => {
    const text = "第一条\n\n---\n\n```ts\nconst a = 1;\n```\n\n---\n\n第三条";
    const segments = splitMessageSegments(text);
    expect(segments).toHaveLength(3);
    expect(segments[1]).toBe("```ts\nconst a = 1;\n```");
  });
});

describe("telegram formatting", () => {
  test("markdown to html conversions", () => {
    expect(markdownToTelegramHtml("**bold**")).toBe("<b>bold</b>");
    expect(markdownToTelegramHtml("*it*")).toBe("<i>it</i>");
    expect(markdownToTelegramHtml("`code<`")).toBe("<code>code&lt;</code>");
    expect(markdownToTelegramHtml("[site](https://example.com?a=1&b=2)")).toBe(
      '<a href="https://example.com?a=1&b=2">site</a>',
    );
    expect(markdownToTelegramHtml("# Title")).toBe("<b>Title</b>");
    expect(markdownToTelegramHtml("> quoted")).toBe(
      "<blockquote>quoted</blockquote>",
    );
    expect(markdownToTelegramHtml("||secret||")).toBe(
      "<tg-spoiler>secret</tg-spoiler>",
    );
    expect(markdownToTelegramHtml("```ts\nconst x = 1;\n```")).toBe(
      '<pre><code class="language-ts">const x = 1;\n</code></pre>',
    );
    expect(markdownToTelegramHtml("- item")).toBe("• item");
    expect(markdownToTelegramHtml("a < b & c > d")).toBe(
      "a &lt; b &amp; c &gt; d",
    );
  });

  test("stripMarkdown for plain fallback", () => {
    expect(stripMarkdown("**bold** and [x](https://e.com)")).toBe(
      "bold and x (https://e.com)",
    );
    expect(stripMarkdown("# Head")).toBe("Head");
  });

  test("utf16 chunking respects surrogate pairs", () => {
    const text = "😀".repeat(3000);
    expect(utf16Units(text)).toBe(6000);
    const chunks = chunkTextByUtf16(text);
    expect(chunks.length).toBe(2);
    for (const chunk of chunks) {
      expect(utf16Units(chunk)).toBeLessThanOrEqual(4096);
      expect([...chunk].join("")).toBe(chunk);
    }
    expect(chunks.join("")).toBe(text);
  });

  test("session id splits per forum topic", () => {
    const meta = messageMeta({
      update_id: 1,
      message: {
        message_id: 9,
        chat: { id: 123, type: "supergroup", is_forum: true },
        from: { id: 7 },
        text: "hi",
        is_topic_message: true,
        message_thread_id: 5,
      },
    });
    expect(telegramSessionId(meta)).toBe("telegram:123:5");
    const general = messageMeta({
      update_id: 1,
      message: {
        message_id: 9,
        chat: { id: 123, type: "supergroup", is_forum: true },
        from: { id: 7 },
        text: "hi",
        is_topic_message: true,
        message_thread_id: 1,
      },
    });
    expect(telegramSessionId(general)).toBe("telegram:123");
  });
});

describe("telegram platform media and fallback", () => {
  test("photo inbound downloads via getFile", async () => {
    const mediaDir = mkdtempSync(join(tmpdir(), "qp-tg-media-"));
    const calls: string[] = [];
    const fetchFn = (async (url: string | URL | Request) => {
      const u = String(url);
      calls.push(u);
      if (u.includes("/getFile")) {
        return Response.json({
          ok: true,
          result: { file_path: "photos/file_1.jpg" },
        });
      }
      if (u.includes("/file/bot")) {
        return new Response(new Uint8Array([1, 2, 3, 4]));
      }
      return Response.json({ ok: true, result: {} });
    }) as unknown as typeof fetch;
    const channel = new TelegramChannel("123:abc", fetchFn, { mediaDir });
    const normalized = await channel.normalizeWithMedia({
      update_id: 5,
      message: {
        message_id: 3,
        chat: { id: 42, type: "private" },
        from: { id: 9 },
        caption: "look",
        photo: [{ file_id: "small" }, { file_id: "big" }],
      },
    });
    expect(normalized?.content_parts[0]).toEqual({
      type: "text",
      text: "look",
    });
    expect(normalized?.content_parts[1]?.type).toBe("image");
    const imageUrl = String(
      (normalized?.content_parts[1] as { image_url?: string }).image_url ?? "",
    );
    expect(imageUrl.startsWith("file://")).toBe(true);
    expect(existsSync(imageUrl.slice("file://".length))).toBe(true);
    expect(calls.some((u) => u.includes("file_id=big"))).toBe(false);
    expect(calls.some((u) => u.includes("getFile"))).toBe(true);
  });

  test("html send falls back to plain on 400", async () => {
    const bodies: Record<string, unknown>[] = [];
    let first = true;
    const fetchFn = (async (
      _url: string | URL | Request,
      init: RequestInit = {},
    ) => {
      bodies.push(
        JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>,
      );
      if (first) {
        first = false;
        return Response.json(
          { ok: false, description: "Bad Request: parse entities" },
          { status: 400 },
        );
      }
      return Response.json({ ok: true, result: { message_id: 1 } });
    }) as unknown as typeof fetch;
    const channel = new TelegramChannel("123:abc", fetchFn);
    await channel.sendParts({ telegram_chat_id: "42" }, [
      { type: "text", text: "**bold** text" },
    ]);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]?.parse_mode).toBe("HTML");
    expect(bodies[1]?.parse_mode).toBeUndefined();
    expect(bodies[1]?.text).toBe("bold text");
  });
});
