import { expect, test } from "bun:test";
import {
  formatSourceLinks,
  nativeSearch,
  searchMode,
  sourceLink,
} from "./native-search.ts";
test("search requires opt-in, a recognized model, protocol and endpoint", () => {
  const p = {
    baseUrl: "https://api.openai.com/v1",
    protocol: "openai_responses",
  } as const;
  expect(nativeSearch(p, "gpt-5", searchMode(undefined))).toBeNull();
  expect(nativeSearch(p, "gpt-5", "auto")).toBe("responses");
  expect(
    nativeSearch({ ...p, protocol: "openai_chat" }, "gpt-5", "auto"),
  ).toBeNull();
  expect(nativeSearch(p, "gpt-5-nano", "auto")).toBeNull();
  const proxy = { ...p, baseUrl: "https://api.openai.com.example.com" };
  expect(nativeSearch(proxy, "gpt-5", "auto")).toBeNull();
  expect(
    nativeSearch(
      {
        baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        protocol: "openai_chat",
      },
      "qwen-plus",
      "auto",
    ),
  ).toBe("dashscope");
  expect(
    nativeSearch(
      { baseUrl: "https://api.anthropic.com/v1", protocol: "anthropic" },
      "claude-sonnet-4-5",
      "auto",
    ),
  ).toBe("anthropic");
});

test("native mode dispatches by protocol without endpoint or model gating", () => {
  const custom = {
    baseUrl: "https://kara.example:666/v1",
    protocol: "openai_responses",
  } as const;
  expect(nativeSearch(custom, "group/workbuddy", "native")).toBe("responses");
  expect(
    nativeSearch(
      { baseUrl: "http://flymoo.example:3425", protocol: "openai_responses" },
      "group/workbuddy",
      "native",
    ),
  ).toBe("responses");
  expect(
    nativeSearch(
      { baseUrl: "https://gw.example/v1", protocol: "anthropic" },
      "some-model",
      "native",
    ),
  ).toBe("anthropic");
  expect(
    nativeSearch(
      { baseUrl: "https://gw.example/v1", protocol: "openai_chat" },
      "some-model",
      "native",
    ),
  ).toBe("dashscope");
  expect(
    nativeSearch(
      { baseUrl: "https://gw.example/v1", protocol: "openai_chat" },
      "some-model",
      "auto",
    ),
  ).toBeNull();
  expect(nativeSearch(custom, "group/workbuddy", "auto")).toBeNull();
  expect(nativeSearch(custom, "group/workbuddy", "off")).toBeNull();
});

test("formatSourceLinks renders a deduplicated capped markdown list", () => {
  expect(formatSourceLinks([])).toBe("");
  expect(
    formatSourceLinks([
      sourceLink("https://bun.com/blog"),
      sourceLink("https://bun.com/blog"),
      sourceLink("https://example.org/a"),
    ]),
  ).toBe(
    "\n\n- [bun.com](https://bun.com/blog)\n- [example.org](https://example.org/a)",
  );
  const many = Array.from({ length: 15 }, (_, i) =>
    sourceLink(`https://example.com/${i}`),
  );
  const rendered = formatSourceLinks(many);
  expect(rendered).not.toContain("/14");
  expect(rendered.split("\n").filter(Boolean)).toHaveLength(10);
});

test("sourceLink prefers a cleaned title and falls back to hostname", () => {
  expect(sourceLink("https://bun.com/blog", "Bun Blog: [News]")).toBe(
    " [Bun Blog: News](https://bun.com/blog)",
  );
  expect(sourceLink("https://bun.com/blog")).toBe(
    " [bun.com](https://bun.com/blog)",
  );
  expect(sourceLink("https://bun.com/blog", "   ")).toBe(
    " [bun.com](https://bun.com/blog)",
  );
  expect(sourceLink("https://bun.com/blog", 42)).toBe(
    " [bun.com](https://bun.com/blog)",
  );
  const long = sourceLink("https://bun.com/", "x".repeat(200));
  expect(long).toContain("x".repeat(120));
  expect(long).not.toContain("x".repeat(121));
});
