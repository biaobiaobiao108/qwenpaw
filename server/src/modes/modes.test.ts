import { describe, expect, test } from "bun:test";
import { textMsg, type Msg } from "../agentscope/message.ts";
import { defaultLoopConfig, type LoopConfigValues } from "./loop-config.ts";
import { buildLoopCatalog } from "./catalog.ts";
import { WorkspacePlugins, type ModeWorkspace } from "./workspace-plugins.ts";
import {
  DefaultMode,
  LOOP_CONFIG_EXTRAS_KEY,
  MAX_ITERS_EXTRAS_KEY,
} from "./default/mode.ts";
import { GoalMode } from "./goal/goal-mode.ts";
import {
  DeclarativeLoopMode,
  CustomLoopController,
  LoopModeActivationStore,
} from "./custom-loop/mode.ts";
import { loadCustomLoopModes } from "./custom-loop/loader.ts";
import { HookContext } from "../runtime/hooks.ts";
import { currentSessionId } from "../runtime/turn-context.ts";
import { recordSessionTokens } from "../token-usage/counter.ts";

function makeCtx(
  sessionId: string,
  workspace: ModeWorkspace,
  inputMsgs: Msg[] = [],
): HookContext {
  const ctx = new HookContext({
    request: {
      session_id: sessionId,
      user_id: "u1",
      channel: "console",
    } as never,
    sessionId,
    agentId: "default",
    rootSessionId: sessionId,
    rootAgentId: "default",
    workspace,
  });
  ctx.input_msgs = inputMsgs;
  return ctx;
}

function makeWorkspace(loop: LoopConfigValues): ModeWorkspace {
  return {
    plugins: new WorkspacePlugins(),
    config: { loopConfig: loop },
  };
}

describe("DefaultMode", () => {
  test("describeLoop exposes builtin with empty slash command", () => {
    const mode = new DefaultMode();
    const info = mode.describeLoop(makeWorkspace(defaultLoopConfig()));
    expect(info).toEqual({
      id: "default",
      name: "default",
      slash_command: "",
      description: "The standard guarded agent loop.",
      source: "builtin",
    });
  });

  test("onTurnStart builds gates from loop config and rebuilds on change", async () => {
    const ws = makeWorkspace(defaultLoopConfig());
    const mode = new DefaultMode();
    ws.plugins.registerMode(mode, ws);
    const ctx = makeCtx("s1", ws);
    ctx.extras[LOOP_CONFIG_EXTRAS_KEY] = defaultLoopConfig();
    ctx.extras[MAX_ITERS_EXTRAS_KEY] = 7;
    await currentSessionId.run("s1", () => mode.onTurnStart(ctx));
    // Defaults: iteration + doom enabled, rubric disabled. Handler
    // sorts by priority: doom (5) before iteration (10).
    expect(mode.handler.gates.map((g) => g.name)).toEqual([
      "doom-loop",
      "iteration",
    ]);
    const changed = defaultLoopConfig();
    changed.iteration.enabled = false;
    changed.rubric.enabled = true;
    ctx.extras[LOOP_CONFIG_EXTRAS_KEY] = changed;
    await currentSessionId.run("s1", () => mode.onTurnStart(ctx));
    expect(mode.handler.gates.map((g) => g.name)).toEqual([
      "doom-loop",
      "qualitative-rubric",
    ]);
  });

  test("catalog lists default mode", () => {
    const ws = makeWorkspace(defaultLoopConfig());
    ws.plugins.registerMode(new DefaultMode(), ws);
    const [catalog, runtime] = buildLoopCatalog(ws);
    expect(catalog.map((c) => c.id)).toEqual(["default"]);
    expect(runtime["default"]).toBe("default");
  });
});

describe("GoalMode", () => {
  test("/goal without args returns usage; with args activates and rewrites", async () => {
    const ws = makeWorkspace(defaultLoopConfig());
    const mode = new GoalMode();
    ws.plugins.registerMode(mode, ws);
    const spec = mode.commands()[0]!;
    const ctx = makeCtx("s1", ws, [textMsg("user", "/goal")]);
    const usage = await spec.handler(ctx, "");
    expect(usage?.content[0]).toEqual({
      type: "text",
      text: "Usage: /goal <description>\nExample: /goal fix all failing tests",
    });
    const ctx2 = makeCtx("s1", ws, [textMsg("user", "/goal ship it")]);
    const result = await spec.handler(ctx2, "ship it");
    expect(result).toBeNull();
    expect(ctx2.input_msgs[0]).toMatchObject({
      content: [{ type: "text", text: "ship it" }],
    });
    await currentSessionId.run("s1", async () => {
      expect(mode.isActive(ctx2)).toBe(true);
      const prompt = mode.promptProvider();
      expect(prompt).toContain("You are now in goal mode.");
      expect(prompt).toContain(
        "<untrusted_objective>\nship it\n</untrusted_objective>",
      );
      expect(prompt).toContain("Token budget: unlimited");
    });
  });

  test("goal tools lifecycle: create/get/update and budget gate", async () => {
    const ws = makeWorkspace(defaultLoopConfig());
    const mode = new GoalMode();
    ws.plugins.registerMode(mode, ws);
    const descs = mode.tools();
    const byName = new Map(
      descs.map(
        (d) =>
          [
            d.name,
            d.func as (
              ...args: Array<string | number | null | undefined>
            ) => string,
          ] as const,
      ),
    );
    await currentSessionId.run("s2", async () => {
      expect(byName.get("get_goal")!()).toBe('{"status": "no_active_goal"}');
      const created = byName.get("create_goal")!("ship the release", 1000);
      expect(created).toContain("Goal created: ship the release");
      expect(created).toContain("1000 tokens");
      recordSessionTokens("s2", 400);
      const status = JSON.parse(byName.get("get_goal")!()) as Record<
        string,
        unknown
      >;
      expect(status["tokens_used"]).toBe(400);
      expect(status["remaining_tokens"]).toBe(600);
      expect(byName.get("update_goal")!("bogus")).toContain("Invalid status");
      const done = byName.get("update_goal")!("complete");
      expect(done).toContain("Goal marked as complete. Iterations used: 0");
      // update_goal(complete) deactivates: session removed.
      expect(mode.activeSession()).toBeUndefined();
    });
  });

  test("catalog lists goal mode after command registration", () => {
    const ws = makeWorkspace(defaultLoopConfig());
    ws.plugins.registerMode(new GoalMode(), ws);
    const [catalog] = buildLoopCatalog(ws);
    expect(catalog.map((c) => c.id)).toEqual(["goal"]);
  });
});

describe("custom loop modes", () => {
  function setupCustom() {
    const ws = makeWorkspace(defaultLoopConfig());
    const store = new LoopModeActivationStore();
    const mode = new DeclarativeLoopMode(
      {
        id: "deep",
        name: "Deep",
        description: "deep work",
        slash_command: "deep",
        enabled: true,
        gates: [
          {
            id: "i1",
            type: "iteration",
            enabled: true,
            params: { max_iterations: 5 },
          },
        ],
      },
      store,
    );
    ws.plugins.registerMode(mode, ws);
    ws.plugins.registerMode(new CustomLoopController(store), ws);
    return { ws, mode, store };
  }

  test("activation, conflict, and /mode off", async () => {
    const { ws, store } = setupCustom();
    const spec = ws.plugins.slashCommandRegistry.resolve("/deep")![0];
    const ctx = makeCtx("s1", ws, [textMsg("user", "/deep task")]);
    const result = await spec.handler(ctx, "task");
    expect(result).toBeNull();
    expect(store.current("s1")).toBe("deep");
    expect(ctx.input_msgs[0]).toMatchObject({
      content: [{ type: "text", text: "task" }],
    });
    const modeSpec = ws.plugins.slashCommandRegistry.resolve("/mode")![0];
    const off = await modeSpec.handler(makeCtx("s1", ws), "off");
    expect(off?.content[0]).toMatchObject({
      text: "Custom loop mode disabled.",
    });
    expect(store.current("s1")).toBeNull();
    const again = await modeSpec.handler(makeCtx("s1", ws), "off");
    expect(again?.content[0]).toMatchObject({
      text: "No custom loop mode is active.",
    });
    const bad = await modeSpec.handler(makeCtx("s1", ws), "on");
    expect(bad?.content[0]).toMatchObject({ text: "Usage: /mode off" });
  });

  test("loader skips slash conflicts and registers controller once", () => {
    const ws = makeWorkspace(defaultLoopConfig());
    ws.plugins.registerMode(new GoalMode(), ws);
    loadCustomLoopModes(ws, [
      {
        id: "g",
        name: "G",
        description: "",
        slash_command: "goal",
        enabled: true,
        gates: [],
      },
      {
        id: "deep",
        name: "Deep",
        description: "",
        slash_command: "deep",
        enabled: true,
        gates: [],
      },
    ]);
    expect(ws.plugins.slashCommandRegistry.resolve("/goal")![0].name).toBe(
      "goal",
    );
    expect(ws.plugins.slashCommandRegistry.resolve("/deep")).not.toBeNull();
    expect(ws.plugins.slashCommandRegistry.resolve("/mode")).not.toBeNull();
    const [catalog] = buildLoopCatalog(ws);
    expect(catalog.map((c) => c.id)).toContain("custom:deep");
  });
});
