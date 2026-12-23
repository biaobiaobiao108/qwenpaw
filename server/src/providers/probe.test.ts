import { describe, expect, test } from "bun:test";
import {
  hasNativeSearchEvidence,
  probeCapabilities,
  type ConnectionSettings,
} from "./probe.ts";

const settings: ConnectionSettings = {
  baseUrl: "https://api.example.com/v1",
  apiKey: "test-key",
  chatModel: "OpenAIChatModel",
  customHeaders: {},
  authMode: "api_key",
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("probeCapabilities", () => {
  test("detects OpenAI tool calling from a mock response", async () => {
    const urls: string[] = [];
    const fetchFn = (async (url: unknown) => {
      urls.push(String(url));
      return jsonResponse({
        choices: [
          {
            message: {
              tool_calls: [{ function: { name: "probe_ping" } }],
            },
          },
        ],
      });
    }) as typeof fetch;
    const result = await probeCapabilities(settings, "gpt-4.1", fetchFn);
    expect(result.supports_tool_calling).toBe(true);
    expect(result.supports_native_search).toBeNull();
    expect(urls[0]).toContain("/chat/completions");
  });

  test("distinguishes permission and unsupported failures", async () => {
    const denied = (async () =>
      jsonResponse({ error: "unauthorized" }, 401)) as unknown as typeof fetch;
    expect(
      (await probeCapabilities(settings, "gpt-4.1", denied))
        .supports_tool_calling,
    ).toBeNull();
    const unsupported = (async () =>
      jsonResponse(
        { error: "tools are not supported" },
        400,
      )) as unknown as typeof fetch;
    expect(
      (await probeCapabilities(settings, "gpt-4.1", unsupported))
        .supports_tool_calling,
    ).toBe(false);
  });

  test("truncated probe output is inconclusive, not unsupported", async () => {
    const lengths: Array<Record<string, unknown>> = [];
    const fetchFn = (async (_url: unknown, init?: RequestInit) => {
      lengths.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return jsonResponse({
        choices: [{ finish_reason: "length", message: { content: null } }],
      });
    }) as typeof fetch;
    const result = await probeCapabilities(settings, "gpt-4.1", fetchFn);
    expect(result.supports_tool_calling).toBeNull();
    expect(result.tool_message).toContain("truncated");
    expect(lengths[0]?.max_tokens).toBe(1024);
  });

  test("native search evidence requires adapter-specific markers", () => {
    expect(
      hasNativeSearchEvidence("responses", {
        output: [{ type: "web_search_call" }],
      }),
    ).toBe(true);
    expect(hasNativeSearchEvidence("responses", { output: [] })).toBe(false);
    expect(
      hasNativeSearchEvidence("anthropic", {
        content: [{ type: "web_search_tool_result" }],
      }),
    ).toBe(true);
    expect(
      hasNativeSearchEvidence("dashscope", {
        search_info: { search_results: [] },
      }),
    ).toBe(true);
    expect(hasNativeSearchEvidence("dashscope", {})).toBe(false);
  });

  test("probes Responses native search with the web_search tool", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    let call = 0;
    const fetchFn = (async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      call += 1;
      if (call === 1)
        return jsonResponse({
          choices: [
            { message: { tool_calls: [{ function: { name: "probe_ping" } }] } },
          ],
        });
      return jsonResponse({ output: [{ type: "web_search_call" }] });
    }) as typeof fetch;
    const result = await probeCapabilities(
      settings,
      "gpt-4.1",
      fetchFn,
      "responses",
    );
    expect(result.supports_native_search).toBe(true);
    expect(bodies[1]?.tools).toEqual([{ type: "web_search" }]);
  });
});
