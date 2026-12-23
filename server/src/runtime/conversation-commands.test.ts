import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { textMsg, type Msg } from "../agentscope/message.ts";
import { resolveLightContextConfig } from "../agents/context/light-context-config.ts";
import type { SessionIdentity } from "../chats/transcript-catalog.ts";
import type { RuntimeSnapshot } from "../chats/transcript-store.ts";
import { HookContext } from "./hooks.ts";
import { SlashCommandRegistry } from "./slash-command-registry.ts";
import {
  buildSkillInjection,
  collectConversationCommandSpecs,
  makeSkillFallbackHandler,
  parseSkillQuery,
  type ConversationAdapterDeps,
} from "./conversation-commands.ts";

class FakeCatalog {
  snapshot: RuntimeSnapshot | null = null;
  writes: Array<Record<string, unknown>> = [];

  readRuntimeState(_id: SessionIdentity): RuntimeSnapshot | null {
    return this.snapshot;
  }

  writeRuntimeState(args: {
    state: Record<string, unknown>;
    reset_context?: boolean;
  }): [number, boolean] {
    this.writes.push(args.state);
    this.snapshot = {
      state: args.state,
      context_generation: args.reset_context ? 1 : 0,
      current_usage: null,
    };
    return [1, false];
  }
}

function makeCtx(workspaceDir: string, inputText = "/clear"): HookContext {
  const ctx = new HookContext({
    request: { channel: "console", user_id: "u1" },
    sessionId: "sess-1",
    agentId: "default",
    rootSessionId: "sess-1",
    rootAgentId: "default",
    workspaceDir,
  });
  ctx.input_msgs = [textMsg("user", inputText)];
  return ctx;
}

function setupAdapter() {
  const dir = mkdtempSync(join(tmpdir(), "qp-convcmd-"));
  const catalog = new FakeCatalog();
  catalog.snapshot = {
    state: {
      state: {
        context: [
          { id: "1", role: "user", content: [{ type: "text", text: "hi" }] },
          {
            id: "2",
            role: "assistant",
            name: "Tester",
            content: [{ type: "text", text: "hello" }],
          },
        ],
        summary: "old summary",
        middle_context: {
          qwenpaw_pending_plan: [{ title: "inspect", status: "pending" }],
        },
        cur_iter: 3,
      },
      mode_state: {},
    },
    context_generation: 0,
    current_usage: null,
  };
  const profile = { id: "default", name: "Tester", running: {} };
  const deps: ConversationAdapterDeps = {
    catalogFor: () => catalog as never,
    loadProfile: () => profile,
    buildDeps: ({ ctx, profile: p }) => ({
      profile: p,
      light: resolveLightContextConfig(p),
      workspaceDir: dir,
      sessionId: ctx.session_id,
      hookContext: ctx,
      modesForReset: () => [],
      clearPendingGateState: () => undefined,
      offloader: null,
      memoryManager: null,
      buildStandaloneCompactor: async () => null,
      buildScrollCompactor: async () => null,
      currentSystemPrompt: async () => "PROMPT",
      modelMaxInputLength: () => 128000,
      parseContinuationSummary: () => "",
      agentLanguage: () => "en",
      enableProactive: () => {
        throw new Error("no memory manager");
      },
      disableProactive: async () => {
        throw new Error("no memory manager");
      },
      remeActionAuthorizer: null,
    }),
  };
  const registry = new SlashCommandRegistry();
  for (const spec of collectConversationCommandSpecs(deps)) {
    registry.register(spec);
  }
  registry.registerFallback(makeSkillFallbackHandler());
  return { dir, catalog, registry };
}

describe("conversation command adapter", () => {
  test("/clear dispatches through the registry and persists the reset", async () => {
    const { dir, catalog, registry } = setupAdapter();
    const ctx = makeCtx(dir, "/clear");
    const reply = await registry.dispatch("/clear", ctx);
    expect(reply).not.toBeNull();
    const text = (reply!.content[0] as { text: string }).text;
    expect(text).toContain("Context Reset");
    expect(catalog.writes).toHaveLength(1);
    const writtenState = catalog.writes[0]!["state"] as Record<string, unknown>;
    expect(writtenState["context"]).toEqual([]);
    expect(writtenState["summary"]).toBeNull();
    expect(writtenState["middle_context"]).not.toHaveProperty(
      "qwenpaw_pending_plan",
    );
    // Unrelated state fields survive the write-back.
    expect(writtenState["cur_iter"]).toBe(3);
  });

  test("/plan with arguments falls through to the agent", async () => {
    const { dir, registry } = setupAdapter();
    const ctx = makeCtx(dir, "/plan build it");
    const reply = await registry.dispatch("/plan build it", ctx);
    expect(reply).toBeNull();
  });

  test("unknown slash falls through to the skill fallback (null)", async () => {
    const { dir, registry } = setupAdapter();
    const ctx = makeCtx(dir, "/nosuchskill");
    const reply = await registry.dispatch("/nosuchskill", ctx);
    expect(reply).toBeNull();
  });
});

function skillWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), "qp-skillfb-"));
  mkdirSync(join(dir, "skills", "demo"), { recursive: true });
  writeFileSync(
    join(dir, "skills", "demo", "SKILL.md"),
    "---\nname: Demo Skill\ndescription: Does demo things\n---\n# Demo\nDo the demo steps.\n",
  );
  writeFileSync(
    join(dir, "skill.json"),
    JSON.stringify({ skills: { demo: { enabled: true } } }),
  );
  return dir;
}

describe("skill fallback handler", () => {
  test("bare invocation returns skill info", async () => {
    const dir = skillWorkspace();
    const ctx = makeCtx(dir, "/demo");
    const reply = await makeSkillFallbackHandler()("/demo", ctx);
    expect(reply).not.toBeNull();
    const text = (reply!.content[0] as { text: string }).text;
    expect(text).toContain("**demo**");
    expect(text).toContain("Demo Skill");
    expect(text).toContain("Does demo things");
  });

  test("invocation with input injects the skill block into the last user message", async () => {
    const dir = skillWorkspace();
    const ctx = makeCtx(dir, "/demo run it");
    const reply = await makeSkillFallbackHandler()("/demo run it", ctx);
    expect(reply).toBeNull();
    const last = ctx.input_msgs[0] as Msg;
    const text = (last.content[0] as { text: string }).text;
    expect(text).toContain("/demo run it");
    expect(text).toContain("<skill>");
    expect(text).toContain("Demo Skill");
    expect(text).toContain("Do the demo steps.");
  });

  test("unknown skill returns null", async () => {
    const dir = skillWorkspace();
    const ctx = makeCtx(dir, "/other thing");
    expect(await makeSkillFallbackHandler()("/other thing", ctx)).toBeNull();
  });
});

describe("parseSkillQuery / buildSkillInjection", () => {
  test("parses plain and bracketed forms", () => {
    expect(parseSkillQuery("/demo run it")).toEqual(["demo", "run it"]);
    expect(parseSkillQuery("/[my skill] do it")).toEqual(["my skill", "do it"]);
    expect(parseSkillQuery("/[unclosed")).toBeNull();
    expect(parseSkillQuery("plain text")).toBeNull();
    expect(parseSkillQuery("/")).toBeNull();
  });

  test("injection format matches Python", () => {
    const out = buildSkillInjection({
      originalText: "/demo go",
      displayName: "Demo",
      description: "Desc",
      skillDir: "/ws/skills/demo",
      skillBody: "Body text",
    });
    expect(out).toContain("<name>Demo</name>");
    expect(out).toContain("<dir>/ws/skills/demo</dir>");
    expect(out).toContain("Body text\n</content>");
    expect(out.startsWith("/demo go\n\n<skill>")).toBe(true);
  });
});

test("preferences are explicit, replaceable and removable", async () => {
  const { dir, registry } = setupAdapter();
  const send = async (args = "") =>
    JSON.stringify(
      await registry.dispatch("/prefs" + args, makeCtx(dir, "/prefs" + args)),
    );
  await send(" language zh");
  await send(" detail detailed");
  await send(" language en");
  await send(" format arbitrary");
  expect(await send()).toContain('language\\":\\"en');
  expect(await send()).not.toContain('format\\":');
  await send(" unset language");
  expect(await send()).not.toContain('language\\":');
  expect(await send()).toContain('detail\\":\\"detailed');
  await send(" clear");
  expect(await send()).toContain("{}");
});

test("/plan reads the saved checklist without invoking a model", async () => {
  const { dir, registry } = setupAdapter();
  const msg = await registry.dispatch("/plan", makeCtx(dir, "/plan"));
  expect(JSON.stringify(msg)).toContain("[pending] inspect");
});
