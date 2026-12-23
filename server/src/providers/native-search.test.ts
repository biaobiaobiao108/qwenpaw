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
