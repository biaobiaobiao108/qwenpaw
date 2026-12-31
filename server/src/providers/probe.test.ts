import { describe, expect, test } from "bun:test";
import {
  fetchRemoteModels,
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

describe("fetchRemoteModels thinking derivation", () => {
  const gateway = (async () =>
    jsonResponse({
      data: [
        {
          id: "group/reasoner",
          reasoning: true,
          reasoning_levels: ["low", "high", "max"],
          supported_reasoning_levels: [
            { effort: "low" },
            { effort: "high" },
            { effort: "max" },
          ],
          supported_parameters: ["tools", "reasoning"],
        },
        { id: "plain-chat" },
        {
          id: "flag-only",
          reasoning: true,
          supported_parameters: ["reasoning"],
        },
      ],
    })) as unknown as typeof fetch;
  test("derives effort control from declared levels, omits plain models", async () => {
    const models = await fetchRemoteModels(settings, gateway);
    const byId = new Map(models.map((m) => [m.id, m]));
    expect(byId.get("group/reasoner")?.thinking_control).toEqual({
      kind: "effort",
      efforts: ["low", "high", "max"],
      supports_off: false,
      wire: "compat_effort",
    });
    expect(byId.get("plain-chat")?.thinking_control).toBeUndefined();
    expect(byId.get("flag-only")?.thinking_control).toEqual({
      kind: "effort",
      efforts: ["low", "medium", "high"],
      supports_off: false,
      wire: "compat_effort",
    });
  });
  test("uses native wire for Responses settings", async () => {
    const models = await fetchRemoteModels(
      { ...settings, chatModel: "OpenAIResponseModel" },
      gateway,
    );
    expect(models[0]?.thinking_control).toMatchObject({ wire: "native" });
  });
  test("maps declared modalities and tool support, and string-priced free models", async () => {
    const declared = (async () =>
      jsonResponse({
        data: [
          {
            id: "vendor/free-vision",
            tool_call: true,
            modalities: { input: ["text", "image", "video"] },
            pricing: { prompt: "0", completion: "0" },
          },
          { id: "vendor/text-only", modalities: { input: ["text"] } },
          { id: "vendor/undeclared" },
        ],
      })) as unknown as typeof fetch;
    const models = await fetchRemoteModels(settings, declared);
    const byId = new Map(models.map((m) => [m.id, m]));
    expect(byId.get("vendor/free-vision")).toMatchObject({
      supports_tool_calling: true,
      supports_image: true,
      supports_video: true,
      supports_audio: false,
      supports_multimodal: true,
      billing: "free",
      is_free: true,
    });
    expect(byId.get("vendor/text-only")).toMatchObject({
      supports_image: false,
      supports_multimodal: false,
    });
    expect(
      byId.get("vendor/undeclared")?.supports_tool_calling,
    ).toBeUndefined();
    expect(byId.get("vendor/undeclared")?.supports_image).toBeUndefined();
  });
});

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

  test("Responses settings probe tool calling via /responses", async () => {
    const urls: string[] = [];
    const bodies: Array<Record<string, unknown>> = [];
    const fetchFn = (async (url: unknown, init?: RequestInit) => {
      urls.push(String(url));
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return jsonResponse({
        status: "completed",
        output: [
          {
            type: "function_call",
            name: "probe_ping",
            call_id: "call_1",
            arguments: '{"value":"ping"}',
          },
        ],
      });
    }) as typeof fetch;
    const result = await probeCapabilities(
      { ...settings, chatModel: "OpenAIResponseModel" },
      "gpt-4.1",
      fetchFn,
    );
    expect(result.supports_tool_calling).toBe(true);
    expect(urls[0]).toContain("/responses");
    expect(urls[0]).not.toContain("/chat/completions");
    expect(bodies[0]?.max_output_tokens).toBe(1024);
    const tools = bodies[0]?.tools as Array<Record<string, unknown>>;
    expect(tools[0]).toMatchObject({ type: "function", name: "probe_ping" });
  });

  test("Responses probe without a function call is unsupported; truncation is inconclusive", async () => {
    const textOnly = (async () =>
      jsonResponse({
        status: "completed",
        output: [
          { type: "message", content: [{ type: "output_text", text: "pong" }] },
        ],
      })) as unknown as typeof fetch;
    const responsesSettings = {
      ...settings,
      chatModel: "OpenAIResponseModel",
    };
    expect(
      (await probeCapabilities(responsesSettings, "gpt-4.1", textOnly))
        .supports_tool_calling,
    ).toBe(false);
    const truncated = (async () =>
      jsonResponse({
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
        output: [],
      })) as unknown as typeof fetch;
    const result = await probeCapabilities(
      responsesSettings,
      "gpt-4.1",
      truncated,
    );
    expect(result.supports_tool_calling).toBeNull();
    expect(result.tool_message).toContain("truncated");
  });
});
