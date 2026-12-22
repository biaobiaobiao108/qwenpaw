import { describe, expect, test } from "bun:test";
import {
  defaultRenderStyle,
  displayConfigFromConfig,
  messageToParts,
  partsToText,
} from "./renderer.ts";
import { normalizeCjkEmphasis } from "../utils/markdown-cjk.ts";
import { stripHeadline } from "../utils/strip-headline.ts";

describe("normalizeCjkEmphasis (cross-checked vs Python)", () => {
  const cases: Array<[string, string]> = [
    [
      "**没有改动任何设置。**所有内容保持不变。",
      "**没有改动任何设置**。所有内容保持不变。",
    ],
    ["plain text", "plain text"],
    ["**bold。**后续", "**bold**。后续"],
    ["*a。*b", "*a。*b"],
    [
      "**没有改动任何设置。**所有内容保持不变。还有**第二句！**继续",
      "**没有改动任何设置**。所有内容保持不变。还有**第二句**！继续",
    ],
    ["`code。**` 普通**强调。**后续", "`code。**` 普通**强调**。后续"],
    [
      "```\n**没有。**\n```\n正文**句。**后",
      "```\n**没有。**\n```\n正文**句**。后",
    ],
    ["**a。**和**b，**c", "**a**。和**b，**c"],
    ["未闭合**强调。后续", "未闭合**强调。后续"],
    ["\\**转义。**后续", "\\**转义。**后续"],
    ["__下划线。__后续", "__下划线__。后续"],
    ["***粗斜。***后续", "***粗斜***。后续"],
    [
      "para1 **句。**后\n\npara2 **句。**后",
      "para1 **句**。后\n\npara2 **句**。后",
    ],
  ];
  for (const [input, expected] of cases) {
    test(input.slice(0, 24), () => {
      expect(normalizeCjkEmphasis(input)).toBe(expected);
    });
  }
});

describe("stripHeadline (cross-checked vs Python)", () => {
  test("complete fence removed", () => {
    expect(stripHeadline("⟦ headline ⟧\nbody text")).toBe("body text");
  });
  test("trailing unclosed fence removed", () => {
    expect(stripHeadline("body\n⟦ unclosed trailing")).toBe("body");
  });
  test("legacy comment fence removed", () => {
    expect(stripHeadline("<!-- ⟦ legacy ⟧ -->\nbody")).toBe("body");
  });
  test("blank collapse", () => {
    expect(stripHeadline("a\n\n\n⟦x⟧\nb")).toBe("a\n\nb");
  });
  test("empty fence untouched", () => {
    expect(stripHeadline("⟦⟧\nbody")).toBe("⟦⟧\nbody");
  });
});

describe("messageToParts (cross-checked vs Python)", () => {
  const style = defaultRenderStyle();
  test("text with headline and CJK emphasis", () => {
    expect(
      messageToParts(
        {
          type: "message",
          content: [
            {
              type: "text",
              text: "⟦ head ⟧\n**没有改动任何设置。**所有内容保持不变。",
            },
          ],
        },
        style,
      ),
    ).toEqual([
      { type: "text", text: "**没有改动任何设置**。所有内容保持不变。" },
    ]);
  });
  test("media parts pass through", () => {
    expect(
      messageToParts(
        {
          type: "message",
          content: [
            { type: "image", image_url: "https://x/y.png" },
            { type: "audio", data: "AA==", format: "mp3" },
            { type: "file", file_url: "https://x/f.pdf", filename: "f.pdf" },
          ],
        },
        style,
      ),
    ).toEqual([
      { type: "image", image_url: "https://x/y.png" },
      { type: "audio", data: "AA==", format: "mp3" },
      { type: "file", file_url: "https://x/f.pdf", filename: "f.pdf" },
    ]);
  });
  test("function call rendering", () => {
    expect(
      messageToParts(
        {
          type: "function_call",
          content: [
            {
              type: "data",
              data: { name: "read_file", arguments: '{"path": "x"}' },
            },
          ],
        },
        style,
      ),
    ).toEqual([
      { type: "text", text: '🔧 **read_file**\n```\n{"path": "x"}\n```' },
    ]);
  });
  test("function call output string rendering", () => {
    expect(
      messageToParts(
        {
          type: "function_call_output",
          content: [
            {
              type: "data",
              data: { name: "read_file", output: "file contents here" },
            },
          ],
        },
        style,
      ),
    ).toEqual([
      { type: "text", text: "✅ **read_file**:\n```\nfile contents here\n```" },
    ]);
  });
  test("function call output list with media", () => {
    expect(
      messageToParts(
        {
          type: "function_call_output",
          content: [
            {
              type: "data",
              data: {
                name: "view_image",
                output: JSON.stringify([
                  {
                    type: "image",
                    source: { type: "url", url: "https://x/i.png" },
                  },
                  { type: "text", text: "seen" },
                ]),
              },
            },
          ],
        },
        style,
      ),
    ).toEqual([
      { type: "image", image_url: "https://x/i.png" },
      { type: "text", text: "✅ **view_image**:" },
      { type: "text", text: "seen" },
    ]);
  });
  test("reasoning message falls back to type label", () => {
    expect(
      messageToParts(
        {
          type: "reasoning",
          content: [{ type: "thinking", thinking: "deep thought" }],
        },
        style,
      ),
    ).toEqual([
      { type: "text", text: "[Message type: MessageType.REASONING]" },
    ]);
  });
  test("hidden thinking drops reasoning message", () => {
    const hidden = defaultRenderStyle({
      ...displayConfigFromConfig(null),
      showThinking: false,
    });
    expect(
      messageToParts(
        {
          type: "reasoning",
          content: [{ type: "text", text: "thought" }],
        },
        hidden,
      ),
    ).toEqual([]);
  });
  test("partsToText merges text and media fallbacks", () => {
    expect(
      partsToText(
        [
          { type: "text", text: "hello" },
          { type: "image", image_url: "https://x/y.png" },
        ],
        "Bot",
      ),
    ).toBe("Bot  hello\n[Image: https://x/y.png]");
  });
});
