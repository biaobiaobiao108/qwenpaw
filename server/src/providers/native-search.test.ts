import { expect, test } from "bun:test";
import { nativeSearch, searchMode } from "./native-search.ts";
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
  expect(nativeSearch(proxy, "gpt-5", "native")).toBe("responses");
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
