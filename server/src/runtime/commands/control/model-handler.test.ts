// Ported subsets of model_selection/session_thinking/model handler tests.
import { describe, expect, test } from "bun:test";
import {
  currentModelSlot,
  isCompleteModelSlot,
  requestModelOverride,
  resolveDisabledProviderFallback,
  resolveModelSlotOverride,
  runWithRuntimeModel,
  selectPrimaryModel,
} from "../../../providers/model-selection.ts";
import {
  getSessionChat,
  selectChatModel,
  sessionModel,
} from "../../../services/session-thinking.ts";
import type { ControlContext } from "./base.ts";
import {
  ModelCommandHandler,
  type AgentConfigLike,
  type ModelInfoLike,
  type ProviderInfoLike,
  type ProviderLike,
} from "./model-handler.ts";

describe("model-selection", () => {
  test("slot override parsing forms", () => {
    expect(resolveModelSlotOverride(null)).toBe(null);
    expect(resolveModelSlotOverride("openai:gpt-4o")).toEqual({
      provider_id: "openai",
      model: "gpt-4o",
    });
    expect(resolveModelSlotOverride("openai:ns:model:v2")).toEqual({
      provider_id: "openai",
      model: "ns:model:v2",
    });
    expect(resolveModelSlotOverride("nocolon")).toBe(null);
    expect(resolveModelSlotOverride(":model")).toBe(null);
    expect(resolveModelSlotOverride({ provider_id: "p", model: "m" })).toEqual({
      provider_id: "p",
      model: "m",
    });
    expect(resolveModelSlotOverride({})).toEqual({
      provider_id: "",
      model: "",
    });
    expect(resolveModelSlotOverride({ provider_id: 3 })).toBe(null);
    expect(isCompleteModelSlot({ provider_id: "p", model: "m" })).toBe(true);
    expect(isCompleteModelSlot({ provider_id: "", model: "m" })).toBe(false);
  });
  test("runtime model context and primary selection precedence", () => {
    const slot = runWithRuntimeModel({ model_key: "openai:gpt-4o" }, () =>
      currentModelSlot(),
    );
    expect(slot).toEqual({ provider_id: "openai", model: "gpt-4o" });
    expect(currentModelSlot()).toBe(null);
    const agent = { provider_id: "a", model: "am" };
    const req = { provider_id: "r", model: "rm" };
    expect(selectPrimaryModel(agent, undefined, req)).toBe(req);
    expect(
      selectPrimaryModel(agent, undefined, { provider_id: "", model: "" }),
    ).toBe(agent);
    expect(selectPrimaryModel(null, agent)).toBe(agent);
  });
  test("request override prefers direct then context", () => {
    expect(
      requestModelOverride({
        model_slot_override: "x",
        request_context: { model_slot_override: "y" },
      }),
    ).toBe("x");
    expect(
      requestModelOverride({
        meta: { request_context: { model_slot_override: "y" } },
      }),
    ).toBe("y");
    expect(requestModelOverride(null)).toBe(undefined);
  });
  test("disabled provider fallback requires enabled global", () => {
    const mgr = {
      getActiveModel: () => ({ provider_id: "g", model: "gm" }),
      getProvider: (id: string) => (id === "g" ? { enabled: true } : null),
    };
    expect(resolveDisabledProviderFallback(mgr)[0]).toEqual({
      provider_id: "g",
      model: "gm",
    });
    const off = { ...mgr, getProvider: () => ({ enabled: false }) };
    expect(resolveDisabledProviderFallback(off)).toEqual([null, null]);
  });
  test("session model and select precedence", () => {
    const meta = {
      runtime_context: { model: { provider_id: "s", model: "sm" } },
    };
    expect(sessionModel(meta)).toEqual({ provider_id: "s", model: "sm" });
    expect(selectChatModel(meta, { modelOverride: "r:rm" })).toEqual([
      { provider_id: "r", model: "rm" },
      "request",
    ]);
    expect(selectChatModel(meta)[1]).toBe("session");
    expect(selectChatModel({})).toEqual([null, null]);
  });
  test("getSessionChat resolves via chat manager and spawned parent", async () => {
    const chat = { meta: {}, session_id: "s1" };
    const manager = {
      getChatIdBySession: async (sid: string) =>
        sid === "parent" ? "chat-9" : "chat-1",
      getChat: async () => chat,
    };
    const found = await getSessionChat({
      workspace: { chatManager: manager },
      payload: { channel: "console", user_id: "u1" },
      sessionId: "s1",
    });
    expect(found).toBe(chat);
    const spawned = await getSessionChat({
      workspace: { chatManager: manager },
      payload: {
        channel: "console",
        request_context: { _spawn_subagent: true, parent_session_id: "parent" },
      },
      sessionId: "child",
    });
    expect(spawned).toBe(chat);
  });
});

function fakeModel(
  id: string,
  over: Partial<ModelInfoLike> = {},
): ModelInfoLike {
  return { id, model_type: "chat", ...over };
}

function fakeProvider(over: Partial<ProviderLike> = {}): ProviderLike {
  const models = [
    fakeModel("gpt-4o", { supports_image: true }),
    fakeModel("text-only"),
  ];
  return {
    enabled: true,
    name: "OpenAI",
    base_url: "https://api.openai.com",
    hasModel: (id) => models.some((m) => m.id === id),
    validateChatModel: () => {},
    allModels: () => models,
    ...over,
  };
}

describe("ModelCommandHandler", () => {
  function setup() {
    const provider = fakeProvider();
    const updates: Array<[string, unknown]> = [];
    const config: AgentConfigLike = {
      id: "agent-A",
      active_model: { provider_id: "openai", model: "gpt-4o" },
    };
    const handler = new ModelCommandHandler({
      manager: {
        getActiveModel: () => ({ provider_id: "openai", model: "text-only" }),
        getProvider: (id) => (id === "openai" ? provider : null),
        listProviderInfo: async (): Promise<ProviderInfoLike[]> => [
          {
            id: "openai",
            name: "OpenAI",
            require_api_key: true,
            api_key: "k",
            models: [fakeModel("gpt-4o", { supports_image: true })],
            extra_models: [fakeModel("mine")],
          },
          {
            id: "nokey",
            name: "NoKey",
            require_api_key: true,
            api_key: null,
            models: [fakeModel("x")],
            extra_models: [],
          },
        ],
      },
      updateAgentConfig: async (id, mutate) => {
        const persisted: AgentConfigLike = {
          id,
          active_model: config.active_model ?? null,
        };
        mutate(persisted);
        updates.push([id, persisted.active_model]);
        config.active_model = persisted.active_model ?? null;
      },
    });
    const workspace = {
      config,
      chatManager: {
        getChatIdBySession: async () => null,
        getChat: async () => null,
      },
      taskTracker: { requestStop: async () => false },
      channelManager: { clearQueue: async () => 0 },
    };
    const ctx = (raw: string): ControlContext =>
      ({
        workspace,
        payload: { channel: "console", user_id: "u1" },
        channel: { channel: "console" },
        sessionId: "s1",
        userId: "u1",
        agentId: "agent-A",
        args: { _raw_args: raw },
      }) as unknown as ControlContext;
    return { handler, ctx, config, updates };
  }

  test("show current, help, list with active marker", async () => {
    const { handler, ctx } = setup();
    expect(await handler.handle(ctx(""))).toContain("Current Model");
    expect(await handler.handle(ctx(""))).toContain("agent-specific");
    expect(await handler.handle(ctx("--help"))).toContain("Model Management");
    const listed = await handler.handle(ctx("list"));
    expect(listed).toContain("**[ACTIVE]**");
    expect(listed).toContain("*(user-added)*");
    expect(listed).toContain("Total: 1 provider(s), 2 model(s)");
    expect(listed).not.toContain("nokey");
  });

  test("switch validates, persists, and reset clears to global", async () => {
    const { handler, ctx, config, updates } = setup();
    expect(await handler.handle(ctx("gpt-4o"))).toContain("Invalid Format");
    expect(await handler.handle(ctx("openai:missing"))).toContain(
      "Switch Failed",
    );
    expect(await handler.handle(ctx("nope:gpt-4o"))).toContain(
      "Provider `nope` not found",
    );
    const switched = await handler.handle(ctx("openai:text-only"));
    expect(switched).toContain("Model Switched");
    expect(config.active_model).toEqual({
      provider_id: "openai",
      model: "text-only",
    });
    expect(updates.length).toBe(1);
    expect(await handler.handle(ctx("reset"))).toContain("Model Reset");
    expect(config.active_model).toBe(null);
    expect(await handler.handle(ctx(""))).toContain("global default");
  });

  test("info shows capabilities and errors", async () => {
    const { handler, ctx } = setup();
    expect(await handler.handle(ctx("info"))).toContain(
      "Missing Model Specification",
    );
    expect(await handler.handle(ctx("info openai:gpt-4o"))).toContain("Image");
    expect(await handler.handle(ctx("info openai:nope"))).toContain(
      "Model Not Found",
    );
    expect(await handler.handle(ctx("info nope:gpt-4o"))).toContain(
      "Provider Not Found",
    );
  });
});
