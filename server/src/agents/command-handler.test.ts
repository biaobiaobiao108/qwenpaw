import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentLoop } from "../agentscope/agent-loop.ts";
import { textMsg, type Msg } from "../agentscope/message.ts";
import { Toolkit } from "../agentscope/toolkit.ts";
import { BUILTIN_PROVIDERS } from "../providers/provider-catalog.ts";
import {
  ConversationCommandHandler,
  isConversationCommand,
  msgFromDumpDict,
  msgToDumpDict,
} from "./command-handler.ts";
import type { ConversationDeps } from "./conversation-deps.ts";
import { resolveLightContextConfig } from "./context/light-context-config.ts";
import type { MutableSessionState } from "./reme-command.ts";
import { HookContext } from "../runtime/hooks.ts";

const openai = BUILTIN_PROVIDERS.find((p) => p.id === "openai")!;

function msg(role: Msg["role"], text: string, name = ""): Msg {
  const m = textMsg(role, text, name || undefined);
  return m;
}

function setup(
  opts: {
    context?: Msg[];
    summary?: string | null;
    profile?: Record<string, unknown>;
    memoryManager?: ConversationDeps["memoryManager"];
    summarize?: (messages: Msg[]) => Promise<string | null>;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "qp-cmd-"));
  const profile = opts.profile ?? {
    id: "default",
    name: "Tester",
    running: {},
  };
  const state: MutableSessionState = {
    context: opts.context ?? [],
    summary: opts.summary ?? null,
    middleContext: {},
    scrollState: null,
    sessionId: "sess-1",
  };
  const hookContext = new HookContext({
    request: {},
    sessionId: "sess-1",
    agentId: "default",
    rootSessionId: "sess-1",
    rootAgentId: "default",
    workspaceDir: dir,
  });
  const summarizeCalls: Msg[][] = [];
  const deps: ConversationDeps = {
    profile,
    light: resolveLightContextConfig(profile),
    workspaceDir: dir,
    sessionId: "sess-1",
    hookContext,
    modesForReset: () => [],
    clearPendingGateState: () => undefined,
    offloader: null,
    memoryManager: opts.memoryManager ?? null,
    buildStandaloneCompactor: async ({ state: s }) => {
      const agent = new AgentLoop({
        preset: openai,
        apiKey: "sk",
        model: "gpt-5",
        toolkit: new Toolkit(),
        contextSize: 100000,
        summarizeFn: async (messages) => {
          summarizeCalls.push(messages);
          return opts.summarize
            ? await opts.summarize(messages)
            : "FAKE-SUMMARY";
        },
        agentName: "compactor",
      });
      agent.state.context = [...s.context];
      agent.state.summary = s.summary;
      agent.state.middle_context = { ...s.middleContext };
      return agent;
    },
    buildScrollCompactor: async () => null,
    currentSystemPrompt: async () => "SYSTEM-PROMPT-TEXT",
    modelMaxInputLength: () => 128000,
    parseContinuationSummary: () => "",
    agentLanguage: () => "en",
    enableProactive: (_agentName, minutes) => `enabled-${minutes}`,
    disableProactive: async () => "disabled",
    remeActionAuthorizer: null,
  };
  const handler = new ConversationCommandHandler({
    deps,
    state,
    agentName: "Tester",
  });
  return { dir, state, handler, deps, summarizeCalls };
}

function textOf(resultMsg: Msg): string {
  return resultMsg.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text)
    .join("");
}

describe("isConversationCommand", () => {
  test("bare /plan is a command, /plan with args is not", () => {
    expect(isConversationCommand("/plan")).toBe(true);
    expect(isConversationCommand("/plan build a thing")).toBe(false);
    expect(isConversationCommand("/unknown")).toBe(false);
    expect(isConversationCommand("hello")).toBe(false);
    expect(isConversationCommand("/compact focus on X")).toBe(true);
  });
});

describe("conversation commands", () => {
  test("/clear resets context and summary with reset metadata", async () => {
    const { state, handler } = setup({
      context: [msg("user", "hi"), msg("assistant", "hello", "Tester")],
      summary: "old summary",
    });
    const result = await handler.handle("/clear");
    expect(state.context).toEqual([]);
    expect(state.summary).toBeNull();
    expect(result.resetContext).toBe(true);
    expect(textOf(result.msg)).toContain("Context Reset");
    expect(result.msg.name).toBe("Tester");
  });

  test("/new without messages reports empty memory", async () => {
    const { handler } = setup({ summary: "old" });
    const result = await handler.handle("/new");
    expect(textOf(result.msg)).toContain("No messages for auto-memory");
    expect(result.resetContext).toBe(true);
  });

  test("/new with messages but no memory manager is disabled", async () => {
    const { handler } = setup({ context: [msg("user", "hi")] });
    const result = await handler.handle("/new");
    expect(textOf(result.msg)).toContain("Memory Manager Disabled");
  });

  test("/compact on empty context", async () => {
    const { handler } = setup();
    const result = await handler.handle("/compact");
    expect(textOf(result.msg)).toContain("No messages to compact");
  });

  test("/compact_disabled_by_config", async () => {
    const { handler } = setup({
      context: [msg("user", "hi")],
      profile: {
        id: "default",
        running: {
          light_context_config: {
            context_compact_config: { enabled: false },
          },
        },
      },
    });
    const result = await handler.handle("/compact");
    expect(textOf(result.msg)).toContain("Compact skipped");
  });

  test("/compact forces native compaction and passes the hint", async () => {
    const { state, handler, summarizeCalls } = setup({
      context: [
        msg("user", "u".repeat(400)),
        msg("assistant", "a".repeat(400), "Tester"),
        msg("user", "v".repeat(400)),
      ],
    });
    const result = await handler.handle("/compact focus on budgets");
    expect(textOf(result.msg)).toContain("Compact Complete");
    expect(state.summary).toBe("FAKE-SUMMARY");
    expect(state.context).toEqual([]);
    // The user hint reaches the summarizer ahead of the instruction.
    const seen = summarizeCalls[0] ?? [];
    expect(JSON.stringify(seen)).toContain("focus on budgets");
  });

  test("/compact failure restores previous state", async () => {
    const original = [msg("user", "keep-me")];
    const { state, handler } = setup({
      context: original,
      summarize: async () => {
        throw new Error("provider down");
      },
    });
    // summarizeFn failure in AgentLoop falls back to truncation, so
    // force a hard failure via a throwing compactor instead.
    void state;
    void handler;
    const failing = setup({ context: [msg("user", "keep-me")] });
    failing.deps.buildStandaloneCompactor = async () => {
      throw new Error("model init exploded");
    };
    const result = await failing.handler.handle("/compact");
    expect(textOf(result.msg)).toContain("Compact Failed");
    expect(failing.state.context).toHaveLength(1);
    expect(textOf(failing.state.context[0]!)).toBe("keep-me");
  });

  test("/compact_str without summary", async () => {
    const { handler } = setup({
      profile: {
        id: "default",
        running: { light_context_config: { strategy: "native" } },
      },
    });
    const result = await handler.handle("/compact_str");
    expect(textOf(result.msg)).toContain("No Compressed Summary");
  });

  test("/history renders stats and truncation hints", async () => {
    const { handler } = setup({
      context: [
        msg("user", "hello history"),
        msg("assistant", "reply", "Tester"),
      ],
      summary: "prior summary",
    });
    const result = await handler.handle("/history");
    const text = textOf(result.msg);
    expect(text).toContain("Conversation History");
    expect(text).toContain("Total messages: 2");
    expect(text).toContain("/message <index>");
    expect(text).toContain("/compact_str");
  });

  test("/message shows the indexed message and validates input", async () => {
    const { handler } = setup({
      context: [msg("user", "MARKER-123"), msg("assistant", "ok", "Tester")],
    });
    const shown = await handler.handle("/message 1");
    const text = textOf(shown.msg);
    expect(text).toContain("Message 1/2");
    expect(text).toContain("MARKER-123");
    expect(textOf((await handler.handle("/message")).msg)).toContain("Usage");
    expect(textOf((await handler.handle("/message abc")).msg)).toContain(
      "Invalid Index",
    );
    expect(textOf((await handler.handle("/message 9")).msg)).toContain(
      "Out of Range",
    );
  });

  test("/dump_history then /load_history round-trips", async () => {
    const { state, handler } = setup({
      context: [msg("user", "first"), msg("assistant", "second", "Tester")],
      summary: "dump summary",
      profile: {
        id: "default",
        name: "Tester",
        running: { light_context_config: { strategy: "native" } },
      },
    });
    const dumped = await handler.handle("/dump_history");
    expect(textOf(dumped.msg)).toContain("History Dumped");
    state.context = [];
    state.summary = null;
    const loaded = await handler.handle("/load_history");
    expect(textOf(loaded.msg)).toContain("History Loaded");
    expect(loaded.resetContext).toBe(true);
    expect(state.context).toHaveLength(2);
    expect(textOf(state.context[0]!)).toBe("first");
    // Native strategy: the summary marker becomes state.summary.
    expect((state as MutableSessionState).summary).toBe("dump summary");
  });

  test("/load_history without a dump file fails cleanly", async () => {
    const { handler } = setup();
    const result = await handler.handle("/load_history");
    expect(textOf(result.msg)).toContain("File not found");
  });

  test("/system_prompt and /plan", async () => {
    const { handler } = setup();
    expect(textOf((await handler.handle("/system_prompt")).msg)).toContain(
      "SYSTEM-PROMPT-TEXT",
    );
    expect(textOf((await handler.handle("/plan")).msg)).toContain(
      "temporarily unavailable",
    );
  });

  test("/auto_memory_status and /reme report disabled without a manager", async () => {
    const { handler } = setup();
    expect(textOf((await handler.handle("/auto_memory_status")).msg)).toContain(
      "Memory Manager Disabled",
    );
    expect(textOf((await handler.handle("/reme help")).msg)).toContain(
      "Memory Manager Disabled",
    );
  });

  test("/proactive on/off/invalid", async () => {
    const { handler } = setup();
    expect(textOf((await handler.handle("/proactive")).msg)).toContain(
      "Proactive Mode Enabled",
    );
    expect(textOf((await handler.handle("/proactive 45")).msg)).toContain(
      "45 minutes",
    );
    expect(textOf((await handler.handle("/proactive off")).msg)).toContain(
      "Proactive Mode Disabled",
    );
    expect(textOf((await handler.handle("/proactive banana")).msg)).toContain(
      "Error Enabling Proactive Mode",
    );
  });
});

describe("dump dict conversion", () => {
  test("msgToDumpDict/msgFromDumpDict round-trip tool blocks", () => {
    const original: Msg = {
      id: "m1",
      role: "assistant",
      name: "Tester",
      timestamp: "2026-01-01T00:00:00",
      content: [
        { type: "text", text: "hi" },
        {
          type: "tool_use",
          id: "c1",
          name: "shell",
          input: { cmd: "ls" },
        },
        {
          type: "tool_result",
          id: "c1",
          name: "shell",
          output: "files",
          state: "success",
        },
      ],
      metadata: {},
    };
    const dump = msgToDumpDict(original);
    expect(
      (dump["content"] as Array<Record<string, unknown>>)[1]?.["type"],
    ).toBe("tool_call");
    const back = msgFromDumpDict(dump);
    expect(back.content[1]).toEqual(original.content[1]);
    expect(back.content[2]).toEqual(original.content[2]);
  });

  test("dump file lines are valid JSONL matching AgentScope shapes", async () => {
    const { dir, handler } = setup({
      context: [msg("user", "jsonl-check")],
    });
    await handler.handle("/dump_history");
    const raw = readFileSync(join(dir, "debug_history.jsonl"), "utf8");
    const parsed = JSON.parse(raw.trim()) as Record<string, unknown>;
    expect(parsed["role"]).toBe("user");
    expect(parsed["name"]).toBe("");
  });
});
