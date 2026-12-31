import { preferencesCommand, preferencePrompt } from "./preferences.ts";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { textMsg } from "../agentscope/message.ts";
import type { Tool } from "../agentscope/toolkit.ts";
import type { StoredProvider } from "../providers/store.ts";
import { HookContext } from "./hooks.ts";
import {
  AgentBuilder,
  ConfigurationException,
  parseModelSlot,
  resolveConfiguredIterations,
  resolveReactIterations,
  selectPrimaryModel,
  type BuilderModelSource,
} from "./builder.ts";
import { buildEnvContext } from "./env-context.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-builder-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function fakeSource(
  records: StoredProvider[],
  active: { provider_id: string; model: string } | null,
): BuilderModelSource {
  return {
    loadAll: () => records,
    loadActiveModel: () => active,
  };
}

const openaiRecord: StoredProvider = {
  id: "openai",
  name: "OpenAI",
  base_url: "https://api.openai.com/v1",
  api_key: "sk-test",
  chat_model: "OpenAIChatModel",
  generate_kwargs: {},
};

const textSse = [
  'data: {"choices":[{"delta":{"content":"done"}}]}',
  "data: [DONE]",
  "",
].join("\n\n");

interface CapturedRequest {
  url: string;
  body: Record<string, unknown>;
}

function capturingFetch(captured: CapturedRequest[]): typeof fetch {
  return (async (url: unknown, init?: { body?: string }) => {
    captured.push({
      url: String(url),
      body: JSON.parse(init?.body ?? "{}") as Record<string, unknown>,
    });
    return new Response(textSse, {
      headers: { "content-type": "text/event-stream" },
    });
  }) as unknown as typeof fetch;
}

async function runOnce(agent: {
  replyStream: (msgs: ReturnType<typeof textMsg>[]) => AsyncGenerator<unknown>;
}): Promise<void> {
  for await (const _ev of agent.replyStream([textMsg("user", "hi")])) {
    void _ev;
  }
}

function makeCtx(
  overrides: Partial<{
    agentConfig: Record<string, unknown>;
    request: Record<string, unknown>;
    sessionState: Record<string, unknown> | null;
  }> = {},
): HookContext {
  const ctx = new HookContext({
    request: overrides.request ?? {
      channel: "console",
      user_id: "u1",
    },
    sessionId: "sess-1",
    agentId: "default",
    rootSessionId: "",
    rootAgentId: "",
    workspaceDir: dir,
  });
  if (overrides.agentConfig) ctx.agent_config = overrides.agentConfig;
  if (overrides.sessionState) ctx.session_state = overrides.sessionState;
  return ctx;
}

function profile(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: "default",
    name: "Tester",
    workspace_dir: dir,
    active_model: { provider_id: "openai", model: "gpt-4o-mini" },
    ...overrides,
  };
}

describe("model slot selection (model_selection.py)", () => {
  test("request override beats agent slot; string form parses at first colon", () => {
    expect(
      selectPrimaryModel(
        { provider_id: "openai", model: "a" },
        {
          requestModel: { provider_id: "anthropic", model: "claude:x" },
          defaultModel: { provider_id: "deepseek", model: "d" },
        },
      ),
    ).toEqual({ provider_id: "anthropic", model: "claude:x" });
    expect(parseModelSlot("openai:gpt-4o:extra")).toEqual({
      provider_id: "openai",
      model: "gpt-4o:extra",
    });
    expect(parseModelSlot("nocolon")).toBeNull();
    expect(parseModelSlot(null)).toBeNull();
    expect(parseModelSlot(42)).toBeNull();
  });

  test("incomplete saved slot stays selected instead of default", () => {
    expect(
      selectPrimaryModel(
        { provider_id: "openai", model: "" },
        { defaultModel: { provider_id: "deepseek", model: "d" } },
      ),
    ).toEqual({ provider_id: "openai", model: "" });
  });
});

describe("iteration resolution", () => {
  test("loop iteration wins over max_iters; default 100", () => {
    expect(
      resolveConfiguredIterations({
        running: {
          max_iters: 10,
          loop: { iteration: { max_iterations: 7 } },
        },
      }),
    ).toBe(7);
    expect(resolveConfiguredIterations({ running: { max_iters: 10 } })).toBe(
      10,
    );
    expect(resolveConfiguredIterations({})).toBe(100);
  });

  test("portability source can raise iterations capped at 4000", () => {
    expect(
      resolveReactIterations(10, {
        source: "portability_adaptation",
        max_react_iterations: 5000,
      }),
    ).toBe(4000);
    expect(resolveReactIterations(10, { max_react_iterations: 5000 })).toBe(10);
    expect(
      resolveReactIterations(10, {
        source: "portability_adaptation",
        max_react_iterations: true,
      }),
    ).toBe(10);
  });
});

describe("AgentBuilder.build", () => {
  test("no active model anywhere throws ConfigurationException", async () => {
    const builder = new AgentBuilder({
      modelSource: fakeSource([], null),
      workingDir: dir,
    });
    const ctx = makeCtx({ agentConfig: profile({ active_model: null }) });
    let caught: unknown = null;
    try {
      await builder.build(ctx);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ConfigurationException);
    expect((caught as Error).message).toBe(
      "No active model configured; pick one in the UI",
    );
    expect((caught as ConfigurationException).errorCode).toBe(
      "MODEL_NOT_CONFIGURED",
    );
  });

  test("global default slot used when agent slot missing; unknown provider throws", async () => {
    const captured: CapturedRequest[] = [];
    const builder = new AgentBuilder({
      modelSource: fakeSource([openaiRecord], {
        provider_id: "openai",
        model: "gpt-global",
      }),
      workingDir: dir,
      fetchFn: capturingFetch(captured),
    });
    const ctx = makeCtx({ agentConfig: profile({ active_model: null }) });
    const agent = await builder.build(ctx);
    expect(agent.name).toBe("Tester");
    expect(agent.reactConfig.max_iters).toBe(100);
    await runOnce(agent);
    expect(captured[0]?.body.model).toBe("gpt-global");

    const ctx2 = makeCtx({
      agentConfig: profile({
        active_model: { provider_id: "missing", model: "m" },
      }),
    });
    let caught: unknown = null;
    try {
      await builder.build(ctx2);
    } catch (err) {
      caught = err;
    }
    expect((caught as Error).message).toContain("missing");
  });

  test("request_context model_slot_override string wins over agent slot", async () => {
    const captured: CapturedRequest[] = [];
    const builder = new AgentBuilder({
      modelSource: fakeSource([openaiRecord], null),
      workingDir: dir,
      fetchFn: capturingFetch(captured),
    });
    const ctx = makeCtx({
      agentConfig: profile(),
      request: {
        channel: "console",
        user_id: "u1",
        request_context: { model_slot_override: "openai:gpt-request" },
      },
    });
    const agent = await builder.build(ctx);
    await runOnce(agent);
    expect(captured[0]?.body.model).toBe("gpt-request");
    expect(captured[0]?.url).toBe("https://api.openai.com/v1/chat/completions");
  });

  test("request_context session_model wins when no global active model", async () => {
    const captured: CapturedRequest[] = [];
    const builder = new AgentBuilder({
      modelSource: fakeSource([openaiRecord], null),
      workingDir: dir,
      fetchFn: capturingFetch(captured),
    });
    const ctx = makeCtx({
      agentConfig: profile({ active_model: null }),
      request: {
        channel: "console",
        user_id: "u1",
        request_context: {
          session_model: { provider_id: "openai", model: "gpt-session" },
        },
      },
    });
    const agent = await builder.build(ctx);
    await runOnce(agent);
    expect(captured[0]?.body.model).toBe("gpt-session");
  });

  test("per-chat session model in chat meta wins over agent slot", async () => {
    const captured: CapturedRequest[] = [];
    const builder = new AgentBuilder({
      modelSource: fakeSource([openaiRecord], null),
      workingDir: dir,
      fetchFn: capturingFetch(captured),
    });
    const ctx = makeCtx({ agentConfig: profile() });
    (ctx as unknown as { workspace: unknown }).workspace = {
      chatManager: {
        getChatIdBySession: async () => "chat-1",
        getChat: async () => ({
          meta: {
            runtime_context: {
              model: { provider_id: "openai", model: "gpt-chat" },
            },
          },
        }),
      },
    };
    const agent = await builder.build(ctx);
    await runOnce(agent);
    expect(captured[0]?.body.model).toBe("gpt-chat");
  });

  test("builds toolkit with builtin gates, subagent whitelist and session state", async () => {
    const captured: CapturedRequest[] = [];
    const builder = new AgentBuilder({
      modelSource: fakeSource([openaiRecord], null),
      workingDir: dir,
      fetchFn: capturingFetch(captured),
    });
    const ctx = makeCtx({
      agentConfig: profile({
        tools: {
          builtin_tools: {
            execute_shell_command: { enabled: false },
            migration_compat_inspect: { enabled: true },
          },
        },
      }),
      request: {
        channel: "console",
        user_id: "u1",
        request_context: {
          subagent_allowed_tools: ["read_file", "migration_compat_inspect"],
        },
      },
      sessionState: {
        context: [
          {
            id: "m1",
            role: "user",
            content: [{ type: "text", text: "earlier" }],
            timestamp: "2026-01-01T00:00:00Z",
          },
        ],
      },
    });
    const agent = await builder.build(ctx);
    await runOnce(agent);
    const tools = captured[0]?.body.tools as Array<{
      function: { name: string };
    }>;
    const names = (tools ?? []).map((t) => t.function.name);
    expect(names).toContain("read_file");
    expect(names).toContain("migration_compat_inspect");
    expect(names).not.toContain("execute_shell_command");
    expect(names).not.toContain("write_file");
    expect(names).not.toContain("update_plan");
    expect(agent.state.context.length).toBeGreaterThanOrEqual(1);
    expect(agent.state.context[0]?.role).toBe("user");
  });

  test("system prompt contains env context and portability rules when sourced", async () => {
    const captured: CapturedRequest[] = [];
    const builder = new AgentBuilder({
      modelSource: fakeSource([openaiRecord], null),
      workingDir: dir,
      fetchFn: capturingFetch(captured),
    });
    const ctx = makeCtx({
      agentConfig: profile(),
      request: {
        channel: "console",
        user_id: "u1",
        request_context: { source: "portability_adaptation" },
      },
    });
    const agent = await builder.build(ctx);
    await runOnce(agent);
    const messages = captured[0]?.body.messages as Array<{
      content: string;
    }>;
    const system = String(messages[0]?.content ?? "");
    expect(system).toContain("You are a personal AI assistant");
    expect(system).toContain("portability_adaptation_security");
    expect(system).toContain("Session ID: sess-1");
  });

  test("channel turns get message-boundary rules, console turns do not", async () => {
    const captured: CapturedRequest[] = [];
    const builder = new AgentBuilder({
      modelSource: fakeSource([openaiRecord], null),
      workingDir: dir,
      fetchFn: capturingFetch(captured),
    });
    const channelCtx = makeCtx({
      agentConfig: profile(),
      request: { channel: "wechat", user_id: "u1" },
    });
    const channelAgent = await builder.build(channelCtx);
    await runOnce(channelAgent);
    const channelMessages = captured[0]?.body.messages as Array<{
      content: string;
    }>;
    const channelSystem = String(channelMessages[0]?.content ?? "");
    expect(channelSystem).toContain("replying through a chat app");
    expect(channelSystem).toContain("line containing only ---");

    const consoleCtx = makeCtx({
      agentConfig: profile(),
      request: { channel: "console", user_id: "u1" },
    });
    const consoleAgent = await builder.build(consoleCtx);
    await runOnce(consoleAgent);
    const consoleMessages = captured[1]?.body.messages as Array<{
      content: string;
    }>;
    const consoleSystem = String(consoleMessages[0]?.content ?? "");
    expect(consoleSystem).not.toContain("replying through a chat app");
  });

  test("temperature from provider generate_kwargs reaches the request", async () => {
    const captured: CapturedRequest[] = [];
    const rec: StoredProvider = {
      ...openaiRecord,
      generate_kwargs: { temperature: 0.3 },
    };
    const builder = new AgentBuilder({
      modelSource: fakeSource([rec], null),
      workingDir: dir,
      fetchFn: capturingFetch(captured),
    });
    const agent = await builder.build(makeCtx({ agentConfig: profile() }));
    await runOnce(agent);
    expect(captured[0]?.body.temperature).toBe(0.3);
  });
});

describe("buildEnvContext", () => {
  test("renders identity, shell, dirs, ids and date lines", () => {
    const text = buildEnvContext({
      agentId: "default",
      sessionId: "s1",
      userId: "u1",
      channel: "console",
      workingDir: "/ws",
      defaultShell: "/bin/bash",
      projectDir: "/proj",
      activeModelName: "gpt-4o",
      userTimezone: "Asia/Shanghai",
      now: new Date("2026-01-05T00:00:00Z"),
    });
    expect(text.startsWith("====================\n")).toBe(true);
    expect(text.endsWith("\n====================")).toBe(true);
    expect(text).toContain("powered by gpt-4o");
    expect(text).toContain("- Default Shell: /bin/bash");
    expect(text).toContain(
      "- Project directory (relative files and commands resolve here): /proj",
    );
    expect(text).toContain("- Agent workspace (internal");
    expect(text).toContain('- Agent Identity: Your agent id is "default".');
    expect(text).toContain("- Channel: console");
    expect(text).toContain("- User ID: u1");
    expect(text).toContain("- Session ID: s1");
    // 2026-01-05 00:00Z is 08:00 in Shanghai, still Jan 5 (Monday).
    expect(text).toContain("- Current date: 2026-01-05 Asia/Shanghai (Monday)");
  });

  test("workspace omitted when project equals workspace; invalid tz falls back", () => {
    const text = buildEnvContext({
      workingDir: "/same",
      projectDir: "/same",
      userTimezone: "Not/AZone",
      now: new Date("2026-01-05T12:00:00Z"),
    });
    expect(text).not.toContain("Agent workspace (internal");
    expect(text).toContain("- Current date: 2026-01-05 UTC (Monday)");
  });
});

describe("buildModel contextSize (light-context)", () => {
  test("record models[] max_input_length wins; unknown model yields none", () => {
    const rec: StoredProvider = {
      ...openaiRecord,
      models: [
        { id: "gpt-4o-mini", max_input_length: 12345 },
      ] as StoredProvider["models"],
    };
    const builder = new AgentBuilder({
      modelSource: fakeSource([rec], null),
    });
    const withSize = builder.buildModel(profile(), {
      provider_id: "openai",
      model: "gpt-4o-mini",
    });
    expect(withSize.contextSize).toBe(12345);
    const without = builder.buildModel(profile(), {
      provider_id: "openai",
      model: "no-such-model-xyz",
    });
    expect(without.contextSize).toBeUndefined();
  });

  test("preset model max_input_length used when record has no models entry", () => {
    const builder = new AgentBuilder({
      modelSource: fakeSource([openaiRecord], null),
    });
    const built = builder.buildModel(profile(), {
      provider_id: "openai",
      model: "gpt-4o-mini",
    });
    expect(built.contextSize).toBe(128000);
  });

  test("extra and discovered models keep configured and detected context sizes", () => {
    const rec: StoredProvider = {
      ...openaiRecord,
      extra_models: [
        {
          id: "group/flash",
          max_input_length: 300_000,
          max_input_length_configured: true,
          max_input_length_auto_detected: 400_000,
        },
      ],
      discovered_models: [
        {
          id: "group/deepseek",
          max_input_length_auto_detected: 400_000,
        },
      ],
    };
    const builder = new AgentBuilder({
      modelSource: fakeSource([rec], null),
    });
    expect(
      builder.buildModel(profile(), {
        provider_id: "openai",
        model: "group/flash",
      }).contextSize,
    ).toBe(300_000);
    expect(
      builder.buildModel(profile(), {
        provider_id: "openai",
        model: "group/deepseek",
      }).contextSize,
    ).toBe(400_000);
  });

  test("supportsImage requires explicit supports_image true on the record entry", () => {
    const rec: StoredProvider = {
      ...openaiRecord,
      models: [
        { id: "gpt-4o-mini", supports_image: true },
        { id: "text-only-model", supports_image: null },
      ] as StoredProvider["models"],
    };
    const builder = new AgentBuilder({
      modelSource: fakeSource([rec], null),
    });
    const withImage = builder.buildModel(profile(), {
      provider_id: "openai",
      model: "gpt-4o-mini",
    });
    expect(withImage.supportsImage).toBe(true);
    expect(withImage.modelKey).toBe("openai:gpt-4o-mini");
    const unknown = builder.buildModel(profile(), {
      provider_id: "openai",
      model: "text-only-model",
    });
    expect(unknown.supportsImage).toBe(false);
  });
});

describe("ContextVarsSetup resolved dirs consumption", () => {
  test("extras resolved dirs win over profile and deps projectDirs", async () => {
    const { PROJECT_DIRS_RESOLVED_KEY } = await import("./contextvars-hook.ts");
    const builder = new AgentBuilder({
      modelSource: fakeSource([openaiRecord], null),
      workingDir: dir,
    });
    const ctx = makeCtx({ agentConfig: profile() });
    ctx.extras[PROJECT_DIRS_RESOLVED_KEY] = {
      dirs: [{ path: dir, label: "L", exists: true, key: "" }],
      primaryPath: dir,
      source: "session",
      isWorkspaceFallback: false,
    };
    const agent = await builder.build(ctx);
    const context = (
      agent as unknown as {
        context: {
          workingDir?: string;
          projectDirs?: string[];
          agentContext?: {
            projectDirs?: Array<{ path: string; label?: string }>;
          };
        };
      }
    ).context;
    expect(context.workingDir).toBe(dir);
    expect(context.projectDirs).toEqual([dir]);
    expect(context.agentContext?.projectDirs).toEqual([
      { path: dir, label: "L" },
    ]);
  });
});

describe("fork project validation in builder (builder.py _apply_request_project)", () => {
  function builderContext(agent: unknown): {
    workingDir?: string;
    projectDirs?: string[];
  } {
    return (
      agent as unknown as {
        context: { workingDir?: string; projectDirs?: string[] };
      }
    ).context;
  }

  test("valid fork worktree under profile project is stamped and becomes tool workingDir", async () => {
    const worktree = join(dir, ".qwenpaw", "worktrees", "fork-1");
    mkdirSync(worktree, { recursive: true });
    const prof = profile({ project_dir: dir });
    const builder = new AgentBuilder({
      modelSource: fakeSource([openaiRecord], null),
      workingDir: dir,
    });
    const ctx = makeCtx({
      agentConfig: prof,
      request: {
        channel: "console",
        user_id: "u1",
        request_context: { fork_project_dir: worktree },
      },
    });
    const agent = await builder.build(ctx);
    expect(prof.project_dir).toBe(worktree);
    expect(builderContext(agent).workingDir).toBe(worktree);
    expect(builderContext(agent).projectDirs).toEqual([worktree]);
  });

  test("fork outside subtree is rejected even when ACP key is also set", async () => {
    const outside = mkdtempSync(join(tmpdir(), "qp-fork-outside-"));
    try {
      const prof = profile({ project_dir: dir });
      const builder = new AgentBuilder({
        modelSource: fakeSource([openaiRecord], null),
        workingDir: dir,
      });
      const ctx = makeCtx({
        agentConfig: prof,
        request: {
          channel: "console",
          user_id: "u1",
          request_context: {
            fork_project_dir: outside,
            "qwenpaw.project_dir": outside,
          },
        },
      });
      const agent = await builder.build(ctx);
      expect(prof.project_dir).toBe(dir);
      expect(builderContext(agent).workingDir).toBe(dir);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("fork key alone (no project_dir or ACP key) resolves via workspace base", async () => {
    const worktree = join(dir, ".qwenpaw", "worktrees", "fork-2");
    mkdirSync(worktree, { recursive: true });
    const prof = profile();
    delete prof.project_dir;
    const builder = new AgentBuilder({
      modelSource: fakeSource([openaiRecord], null),
      workingDir: dir,
    });
    const ctx = makeCtx({
      agentConfig: prof,
      request: {
        channel: "console",
        user_id: "u1",
        request_context: { fork_project_dir: worktree },
      },
    });
    const agent = await builder.build(ctx);
    expect(prof.project_dir).toBe(worktree);
    expect(builderContext(agent).workingDir).toBe(worktree);
  });
});

describe("AgentBuilder scroll wiring", () => {
  function scrollProfile(allowUnsandboxed = false): Record<string, unknown> {
    return profile({
      running: {
        light_context_config: {
          strategy: "scroll",
          scroll_config: { allow_unsandboxed: allowUnsandboxed },
        },
      },
    });
  }

  function toolNames(agent: unknown): string[] {
    const toolkit = (agent as { toolkit?: { list(): Array<{ name: string }> } })
      .toolkit;
    return toolkit ? toolkit.list().map((t) => t.name) : [];
  }

  test("scroll registers recall tools and persists ephemeral history", async () => {
    const { existsSync } = await import("node:fs");
    const builder = new AgentBuilder({
      modelSource: fakeSource([openaiRecord], {
        provider_id: "openai",
        model: "gpt-4o-mini",
      }),
      workingDir: dir,
      scrollEphemeral: true,
      fetchFn: capturingFetch([]),
    });
    const agent = await builder.build(
      makeCtx({ agentConfig: scrollProfile() }),
    );
    const names = toolNames(agent);
    expect(names).toContain("recall_history");
    expect(names).not.toContain("recall_history_python");
    await runOnce(agent);
    expect(existsSync(join(dir, "history.db"))).toBe(true);
  });

  test("structured recall works without governor or opt-in", async () => {
    const builder = new AgentBuilder({
      modelSource: fakeSource([openaiRecord], {
        provider_id: "openai",
        model: "gpt-4o-mini",
      }),
      workingDir: dir,
      scrollEphemeral: true,
      fetchFn: capturingFetch([]),
    });
    const agent = await builder.build(
      makeCtx({ agentConfig: scrollProfile() }),
    );
    expect(toolNames(agent)).toContain("recall_history");
  });

  test("env + config opt-in enables scroll without governor", async () => {
    const prev = process.env["QWENPAW_ALLOW_UNSANDBOXED_RECALL"];
    process.env["QWENPAW_ALLOW_UNSANDBOXED_RECALL"] = "1";
    try {
      const builder = new AgentBuilder({
        modelSource: fakeSource([openaiRecord], {
          provider_id: "openai",
          model: "gpt-4o-mini",
        }),
        workingDir: dir,
        scrollEphemeral: true,
        fetchFn: capturingFetch([]),
      });
      const agent = await builder.build(
        makeCtx({ agentConfig: scrollProfile(true) }),
      );
      const names = toolNames(agent);
      expect(names).toContain("recall_history");
      expect(names).not.toContain("recall_history_python");
    } finally {
      if (prev === undefined)
        delete process.env["QWENPAW_ALLOW_UNSANDBOXED_RECALL"];
      else process.env["QWENPAW_ALLOW_UNSANDBOXED_RECALL"] = prev;
    }
  });

  test("restricted agents receive neither scroll instructions nor inaccessible skills", async () => {
    const path = join(dir, "skills", "sample");
    mkdirSync(path, { recursive: true });
    writeFileSync(
      join(path, "SKILL.md"),
      "---\nname: sample\ndescription: sample instructions\n---\nprivate skill body",
    );
    for (const restricted of [true, false]) {
      const captured: CapturedRequest[] = [];
      const builder = new AgentBuilder({
        modelSource: fakeSource([openaiRecord], null),
        workingDir: dir,
        scrollEphemeral: true,
        effectiveSkills: ["sample"],
        fetchFn: capturingFetch(captured),
      });
      const agent = await builder.build(
        makeCtx({
          agentConfig: scrollProfile(),
          request: {
            channel: "console",
            user_id: "u1",
            request_context: restricted
              ? { subagent_allowed_tools: ["read_file"] }
              : {},
          },
        }),
      );
      await runOnce(agent);
      const system = (captured[0]!.body.messages as { content: string }[])[0]!
        .content;
      for (const name of ["recall_history", "load_skill"]) {
        expect(toolNames(agent).includes(name)).toBe(!restricted);
        expect(system.includes(name)).toBe(!restricted);
      }
      if (!restricted) {
        const loader = agent.toolkit.get("load_skill")!;
        expect(await loader.execute({ name: "sample" }, {})).toContain(
          "private skill body",
        );
        await expect(
          Promise.resolve(loader.execute({ name: "../sample" }, {})),
        ).rejects.toThrow("Skill unavailable");
      }
      expect(system).not.toContain("private skill body");
      expect(system.includes("sample instructions")).toBe(!restricted);
    }
  });
  test("visual compact enabled registers recall_context bound to live state", async () => {
    const builder = new AgentBuilder({
      modelSource: fakeSource([openaiRecord], {
        provider_id: "openai",
        model: "gpt-4o-mini",
      }),
      workingDir: dir,
      fetchFn: capturingFetch([]),
    });
    const agent = await builder.build(
      makeCtx({
        agentConfig: profile({
          running: {
            light_context_config: {
              strategy: "native",
              visual_compact_config: { enabled: true, effort: "high" },
            },
          },
        }),
      }),
    );
    expect(toolNames(agent)).toContain("recall_context");
    const tool = (
      agent as unknown as {
        toolkit: {
          get(name: string):
            | {
                execute(
                  input: Record<string, unknown>,
                  ctx: unknown,
                ): Promise<unknown>;
              }
            | undefined;
        };
        state: { context: unknown[] };
      }
    ).toolkit.get("recall_context");
    expect(tool).toBeDefined();
    (agent as unknown as { state: { context: unknown[] } }).state.context.push({
      id: "live-1",
      role: "user",
      content: [
        { type: "text", text: "the release port manifest is documented here" },
      ],
    });
    const out = await tool?.execute(
      { queries: [{ query: "release port" }] },
      {},
    );
    expect(typeof out).toBe("string");
    expect(out as string).toContain("release port manifest");
  });

  test("visual compact disabled does not register recall_context", async () => {
    const builder = new AgentBuilder({
      modelSource: fakeSource([openaiRecord], {
        provider_id: "openai",
        model: "gpt-4o-mini",
      }),
      workingDir: dir,
      fetchFn: capturingFetch([]),
    });
    const agent = await builder.build(
      makeCtx({
        agentConfig: profile({
          running: {
            light_context_config: {
              strategy: "native",
              visual_compact_config: { enabled: false },
            },
          },
        }),
      }),
    );
    expect(toolNames(agent)).not.toContain("recall_context");
  });
});

describe("AgentBuilder default skill resolution and preload", () => {
  test("resolves effective skills from the workspace manifest and injects preloads into the system prompt", async () => {
    const { SkillService } =
      await import("../agents/skill-system/workspace-service.ts");
    const svc = new SkillService(dir);
    svc.createSkill(
      "alpha",
      "---\nname: alpha\ndescription: Alpha skill\n---\n\nAlpha preload body.\n",
      { enable: true },
    );
    expect(svc.setSkillPreload("alpha", true)).toBe(true);

    const captured: CapturedRequest[] = [];
    const builder = new AgentBuilder({
      modelSource: fakeSource([openaiRecord], null),
      workingDir: dir,
      fetchFn: capturingFetch(captured),
    });
    const ctx = makeCtx({ agentConfig: profile() });
    const agent = await builder.build(ctx);
    await runOnce(agent);
    const messages = captured[0]?.body["messages"] as Array<{
      role: string;
      content: string;
    }>;
    const system = messages.find((m) => m.role === "system")?.content ?? "";
    expect(system).toContain("<preloaded-skills>");
    expect(system).toContain("Alpha preload body.");
    expect(ctx.extras["preloaded_skills"]).toBeUndefined();
  });
});

test("builder exposes the plan tool and respects agent-level budget and tool settings", async () => {
  const captured: CapturedRequest[] = [];
  const builder = new AgentBuilder({
    modelSource: fakeSource([openaiRecord], null),
    workingDir: dir,
    fetchFn: capturingFetch(captured),
  });
  const agent = await builder.build(
    makeCtx({
      agentConfig: profile({ running: { turn_budget: { max_tokens: 1 } } }),
    }),
  );
  expect(agent.toolkit.get("update_plan")).toBeDefined();
  await runOnce(agent);
  expect(captured).toHaveLength(0);
  const disabled = await builder.build(
    makeCtx({
      agentConfig: profile({
        tools: { builtin_tools: { update_plan: { enabled: false } } },
      }),
    }),
  );
  expect(disabled.toolkit.get("update_plan")).toBeUndefined();
});

test("persisted response defaults reach the model only for the same identity", async () => {
  await preferencesCommand.handler(makeCtx(), "detail concise");
  for (const request of [
    { channel: "console", user_id: "u2" },
    { channel: "other", user_id: "u1" },
    {
      channel: "console",
      user_id: "u1",
      request_context: { acp_ephemeral: true },
    },
    { channel: "console" },
  ]) {
    expect(preferencePrompt(makeCtx({ request }))).toBe("");
  }
  const captured: CapturedRequest[] = [];
  const builder = new AgentBuilder({
    modelSource: fakeSource([openaiRecord], null),
    workingDir: dir,
    fetchFn: capturingFetch(captured),
  });
  const agent = await builder.build(
    makeCtx({
      agentConfig: profile(),
      sessionState: {
        state: {
          context: [],
          middle_context: {
            qwenpaw_pending_plan: [{ title: "inspect", status: "blocked" }],
          },
        },
      },
    }),
  );
  await runOnce(agent);
  const prompt = JSON.stringify(captured[0]?.body.messages);
  expect(prompt).toContain("Default response preferences");
  expect(prompt).toContain("concise");
  expect(prompt).toContain("A previous plan exists");
});

test("native search and discovery respect the effective model and subagent whitelist", async () => {
  const captured: CapturedRequest[] = [];
  const builder = new AgentBuilder({
    modelSource: fakeSource(
      [
        {
          ...openaiRecord,
          id: "qwen",
          base_url: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        },
      ],
      null,
    ),
    workingDir: dir,
    fetchFn: capturingFetch(captured),
  });
  const agentConfig = profile({
    active_model: { provider_id: "qwen", model: "qwen-plus" },
    tools: {
      native_search: "auto",
      dynamic_loading: true,
      builtin_tools: { write_file: { enabled: false } },
    },
  });
  const main = await builder.build(makeCtx({ agentConfig }));
  await runOnce(main);
  expect(captured[0]?.body.enable_search).toBe(true);
  expect(JSON.stringify(captured[0]?.body.tools)).toContain("tool_search");
  expect(main.toolkit.get("write_file")).toBeUndefined();
  const child = await builder.build(
    makeCtx({
      agentConfig,
      request: {
        user_id: "u",
        channel: "console",
        request_context: { subagent_allowed_tools: ["read_file"] },
      },
    }),
  );
  await runOnce(child);
  expect(captured[1]?.body).not.toHaveProperty("enable_search");
  expect(child.toolkit.get("tool_search")).toBeUndefined();
});

test("unset tool loading auto-defers large catalogs and false keeps all schemas direct", async () => {
  const captured: CapturedRequest[] = [];
  const extraTools: Tool[] = Array.from({ length: 16 }, (_, index) => ({
    name: `extra_${index}`,
    description: "x".repeat(2048),
    parameters: { type: "object", properties: { value: { type: "string" } } },
    execute: () => "",
  }));
  const builder = new AgentBuilder({
    modelSource: fakeSource([openaiRecord], null),
    workingDir: dir,
    fetchFn: capturingFetch(captured),
    extraTools,
  });
  const auto = await builder.build(makeCtx({ agentConfig: profile() }));
  await runOnce(auto);
  expect(auto.toolkit.get("tool_search")).toBeDefined();
  expect(JSON.stringify(captured[0]?.body.messages)).toContain(
    "Use tool_search",
  );
  const sentNames = (
    captured[0]?.body.tools as Array<{
      function?: { name?: string };
      name?: string;
    }>
  ).map((tool) => tool.function?.name ?? tool.name ?? "");
  const extrasSent = sentNames.filter((name) => name.startsWith("extra_"));
  expect(extrasSent.length).toBeGreaterThan(0);
  expect(extrasSent.length).toBeLessThan(16);
  const deferredName = Array.from({ length: 16 }, (_, i) => `extra_${i}`).find(
    (name) => !extrasSent.includes(name),
  )!;
  expect(JSON.stringify(captured[0]?.body.messages)).toContain(deferredName);

  const off = await builder.build(
    makeCtx({
      agentConfig: profile({ tools: { dynamic_loading: false } }),
    }),
  );
  await runOnce(off);
  expect(off.toolkit.get("tool_search")).toBeUndefined();
  expect(JSON.stringify(captured[1]?.body.tools)).toContain("extra_0");
});

test("load_skill preloads deferred tools named in the skill text", async () => {
  const path = join(dir, "skills", "sample");
  mkdirSync(path, { recursive: true });
  writeFileSync(
    join(path, "SKILL.md"),
    "---\nname: sample\ndescription: sample instructions\n---\nUse `skill_mentioned_tool` to do the work.",
  );
  const captured: CapturedRequest[] = [];
  const builder = new AgentBuilder({
    modelSource: fakeSource([openaiRecord], null),
    workingDir: dir,
    effectiveSkills: ["sample"],
    fetchFn: capturingFetch(captured),
    extraTools: [
      {
        name: "skill_mentioned_tool",
        description: "do the skill work",
        parameters: { type: "object", properties: {} },
        execute: () => "done",
      },
    ],
  });
  const agent = await builder.build(
    makeCtx({
      agentConfig: profile({ tools: { dynamic_loading: true } }),
    }),
  );
  await runOnce(agent);
  expect(agent.toolkit.isVisible("skill_mentioned_tool")).toBe(false);
  const loader = agent.toolkit.get("load_skill")!;
  const out = String(await loader.execute({ name: "sample" }, {}));
  expect(out).toContain("skill_mentioned_tool");
  expect(out).toContain("preloaded for this session");
  expect(agent.toolkit.isVisible("skill_mentioned_tool")).toBe(true);
});

test("more than 200 deferred tools are grouped by namespace in the prompt", async () => {
  const captured: CapturedRequest[] = [];
  const extraTools: Tool[] = Array.from({ length: 210 }, (_, i) => ({
    name: `ns${i % 3}__tool_${i}`,
    description: `tool ${i}`,
    parameters: { type: "object", properties: {} },
    execute: () => "",
  }));
  const builder = new AgentBuilder({
    modelSource: fakeSource([openaiRecord], null),
    workingDir: dir,
    fetchFn: capturingFetch(captured),
    extraTools,
  });
  const agent = await builder.build(
    makeCtx({
      agentConfig: profile({ tools: { dynamic_loading: true } }),
    }),
  );
  await runOnce(agent);
  const messages = JSON.stringify(captured[0]?.body.messages);
  expect(messages).toContain("ns0__ (70)");
  expect(messages).toContain("ns1__ (70)");
  expect(messages).not.toContain("ns0__tool_0");
});

test("the built toolkit applies the configured denied list to extra tools", async () => {
  await Bun.write(
    join(dir, "config.json"),
    JSON.stringify({
      security: {
        tool_guard: {
          enabled: true,
          denied_tools: ["sample", "recall_history", "tool_search"],
        },
      },
    }),
  );
  let calls = 0;
  const builder = new AgentBuilder({
    workingDir: dir,
    scrollEphemeral: true,
    modelSource: fakeSource([openaiRecord], null),
    extraTools: [
      {
        name: "sample",
        description: "test",
        parameters: {},
        execute: () => {
          calls++;
          return "ok";
        },
      },
    ],
  });
  const agent = await builder.build(makeCtx({ agentConfig: profile() }));
  expect(agent.toolkit.get("sample")).toBeUndefined();
  expect(agent.toolkit.get("recall_history")).toBeUndefined();
  expect(agent.toolkit.get("tool_search")).toBeUndefined();
  expect(calls).toBe(0);
});

test("legacy coding flags cannot replace the standard toolkit or prompt", async () => {
  const captured: CapturedRequest[] = [];
  const builder = new AgentBuilder({
    modelSource: fakeSource([openaiRecord], null),
    workingDir: dir,
    fetchFn: capturingFetch(captured),
  });
  const agent = await builder.build(
    makeCtx({
      agentConfig: profile({
        coding_mode: { enabled: true },
        tools: { dynamic_loading: true },
      }),
      request: {
        channel: "console",
        user_id: "u1",
        request_context: { coding_mode: true },
      },
    }),
  );
  for (const name of [
    "read_file",
    "execute_shell_command",
    "update_plan",
    "tool_search",
  ])
    expect(agent.toolkit.get(name)).toBeDefined();
  expect(agent.toolkit.get("run_code")).toBeUndefined();
  await runOnce(agent);
  expect(JSON.stringify(captured[0]?.body)).not.toContain("Use run_code");
});

test("workspace prompts and browser references do not require obsolete tool names", async () => {
  for (const file of [
    "browser/tool.ts",
    "browser/browser-worker.ts",
    "agents/skills/browser-en/SKILL.md",
    "agents/skills/browser-zh/SKILL.md",
    "runtime/conversation-commands.ts",
    "runtime/protected-prompt.ts",
    "runtime/prompt-contributors.ts",
  ]) {
    const text = await Bun.file(join(import.meta.dir, "..", file)).text();
    expect(text, file).not.toMatch(
      /\bSkill (?:tool|Viewer|工具)|\brun_mcp\b|No skills are listed|client_read_file/,
    );
  }
});

test("workspace discovery respects tool_search denial regardless of provider ID", async () => {
  for (const providerId of ["custom-a", "custom-b"]) {
    for (const blocked of [false, true]) {
      const captured: CapturedRequest[] = [];
      await Bun.write(
        join(dir, "config.json"),
        JSON.stringify({
          security: {
            tool_guard: {
              enabled: true,
              denied_tools: blocked ? ["tool_search"] : [],
            },
          },
        }),
      );
      const builder = new AgentBuilder({
        workingDir: dir,
        modelSource: fakeSource([{ ...openaiRecord, id: providerId }], null),
        fetchFn: capturingFetch(captured),
        extraTools: [
          {
            name: "sample__echo",
            description: "sample",
            parameters: {},
            execute: () => "ok",
          },
        ],
      });
      const agent = await builder.build(
        makeCtx({
          agentConfig: profile({
            active_model: { provider_id: providerId, model: "test" },
            tools: { dynamic_loading: true },
          }),
        }),
      );
      await runOnce(agent);
      expect(Boolean(agent.toolkit.get("tool_search"))).toBe(!blocked);
      expect(
        JSON.stringify(captured[0]?.body.messages).includes("Use tool_search"),
      ).toBe(!blocked);
    }
  }
});
