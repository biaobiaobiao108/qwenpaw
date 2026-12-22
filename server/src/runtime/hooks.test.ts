// Ported subsets of the Python hooks/prompt tests.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HookAction,
  HookBase,
  HookContext,
  HookCycleError,
  HookRegistry,
} from "./hooks.ts";
import { Phase } from "./phases.ts";
import { PromptManager, SyncPromptContributor } from "./prompt-manager.ts";
import {
  DirectoryContextContributor,
  buildDefaultPromptManager,
  formatMultimodalHint,
  readPromptFile,
} from "./prompt-contributors.ts";

function ctx(
  extra: Record<string, unknown> = {},
  workspaceDir: string | null = null,
): HookContext {
  const c = new HookContext({
    request: {},
    sessionId: "s1",
    agentId: "a1",
    rootSessionId: "s1",
    rootAgentId: "a1",
    workspaceDir,
  });
  Object.assign(c.extras, extra);
  return c;
}

class TestHook extends HookBase {
  calls: string[];
  result: { action: HookAction; payload?: unknown };
  constructor(
    name: string,
    calls: string[],
    opts: {
      priority?: number;
      before?: string[];
      after?: string[];
      owner?: string;
      phase?: Phase;
      action?: HookAction;
    } = {},
  ) {
    super({
      phase: opts.phase ?? Phase.PreExecute,
      name,
      priority: opts.priority,
      before: opts.before,
      after: opts.after,
      ownerPluginId: opts.owner,
    });
    this.calls = calls;
    this.result = { action: opts.action ?? HookAction.Continue };
  }
  override async run(_ctx: HookContext) {
    void _ctx;
    this.calls.push(this.name);
    return this.result;
  }
}

describe("HookRegistry", () => {
  test("priority and before/after ordering", async () => {
    const calls: string[] = [];
    const reg = new HookRegistry();
    reg.register(new TestHook("c", calls, { priority: 100 }));
    reg.register(new TestHook("a", calls, { priority: 10 }));
    reg.register(new TestHook("b", calls, { priority: 50, after: ["a"] }));
    const r = await reg.run(Phase.PreExecute, ctx());
    expect(r.action).toBe(HookAction.Continue);
    expect(calls).toEqual(["a", "b", "c"]);
  });

  test("before constraint overrides priority", async () => {
    const calls: string[] = [];
    const reg = new HookRegistry();
    reg.register(new TestHook("late", calls, { priority: 1 }));
    reg.register(
      new TestHook("early", calls, { priority: 999, before: ["late"] }),
    );
    await reg.run(Phase.PreExecute, ctx());
    expect(calls).toEqual(["early", "late"]);
  });

  test("cycle raises HookCycleError", () => {
    const reg = new HookRegistry();
    reg.register(new TestHook("x", [], { before: ["y"] }));
    reg.register(new TestHook("y", [], { before: ["x"] }));
    expect(() => reg.hooksFor(Phase.PreExecute)).toThrow(HookCycleError);
  });

  test("duplicate name conflicts naming owner plugin", () => {
    const reg = new HookRegistry();
    reg.register(new TestHook("dup", [], { owner: "plugin-1" }));
    expect(() => reg.register(new TestHook("dup", []))).toThrow(/plugin-1/);
  });

  test("unknown constraint target is ignored", async () => {
    const calls: string[] = [];
    const reg = new HookRegistry();
    reg.register(
      new TestHook("solo", calls, { before: ["ghost"], after: ["ghost2"] }),
    );
    await reg.run(Phase.PreExecute, ctx());
    expect(calls).toEqual(["solo"]);
  });

  test("short circuit stops phase; skip_agent is sticky", async () => {
    const calls: string[] = [];
    const reg = new HookRegistry();
    reg.register(
      new TestHook("first", calls, {
        priority: 1,
        action: HookAction.SkipAgent,
      }),
    );
    reg.register(new TestHook("second", calls, { priority: 2 }));
    const r = await reg.run(Phase.PreExecute, ctx());
    expect(r.action).toBe(HookAction.SkipAgent);
    expect(calls).toEqual(["first", "second"]);

    const calls2: string[] = [];
    const reg2 = new HookRegistry();
    reg2.register(
      new TestHook("s1", calls2, {
        priority: 1,
        action: HookAction.ShortCircuit,
      }),
    );
    reg2.register(new TestHook("s2", calls2, { priority: 2 }));
    const r2 = await reg2.run(Phase.PreExecute, ctx());
    expect(r2.action).toBe(HookAction.ShortCircuit);
    expect(calls2).toEqual(["s1"]);
  });

  test("plugin hook errors isolated, host hook errors propagate", async () => {
    class Boom extends HookBase {
      override async run(_ctx: HookContext): Promise<never> {
        void _ctx;
        throw new Error("boom");
      }
    }
    const calls: string[] = [];
    const reg = new HookRegistry();
    reg.register(
      new Boom({
        phase: Phase.PreExecute,
        name: "plug",
        priority: 1,
        ownerPluginId: "p1",
      }),
    );
    reg.register(new TestHook("after", calls, { priority: 2 }));
    await reg.run(Phase.PreExecute, ctx());
    expect(calls).toEqual(["after"]);

    const reg2 = new HookRegistry();
    reg2.register(
      new Boom({ phase: Phase.PreExecute, name: "host", priority: 1 }),
    );
    await expect(reg2.run(Phase.PreExecute, ctx())).rejects.toThrow("boom");
  });

  test("unregister by identity; merge", async () => {
    const calls: string[] = [];
    const h1 = new TestHook("one", calls, { priority: 2 });
    const reg = new HookRegistry();
    reg.register(h1);
    expect(reg.unregister("one", new TestHook("one", calls))).toBe(false);
    expect(reg.unregister("one", h1)).toBe(true);
    const other = new HookRegistry();
    other.register(new TestHook("two", calls));
    const merged = HookRegistry.merge(reg, other);
    await merged.run(Phase.PreExecute, ctx());
    expect(calls).toEqual(["two"]);
  });

  test("context injection collects with defaults", () => {
    const c = ctx();
    c.injectContext("hello");
    expect(c.context_injections).toEqual([
      { content: "hello", priority: 100, source: "" },
    ]);
  });
});

class Frag extends SyncPromptContributor {
  private readonly frag: string | null;
  constructor(name: string, frag: string | null, priority = 100) {
    super({ name, priority });
    this.frag = frag;
  }
  contributeSync(_ctx: HookContext): string | null {
    void _ctx;
    return this.frag;
  }
}

describe("PromptManager", () => {
  test("build joins trimmed non-empty in priority order, skips failures", async () => {
    const pm = new PromptManager();
    pm.register(new Frag("b", " second ", 20));
    pm.register(new Frag("a", "first", 10));
    pm.register(new Frag("empty", "", 30));
    pm.register(new Frag("none", null, 40));
    class Boom extends SyncPromptContributor {
      constructor(name: string, priority: number) {
        super({ name, priority });
      }
      contributeSync(_ctx: HookContext): string | null {
        void _ctx;
        throw new Error("boom");
      }
    }
    pm.register(new Boom("boom", 25));
    expect(await pm.build(ctx())).toBe("first\n\nsecond");
    expect(pm.buildSync(ctx())).toBe("first\n\nsecond");
    expect(pm.names()).toEqual(["a", "b", "boom", "empty", "none"]);
    expect(pm.length).toBe(5);
  });
  test("duplicate contributor conflicts", () => {
    const pm = new PromptManager();
    pm.register(new Frag("dup", "x"));
    expect(() => pm.register(new Frag("dup", "y"))).toThrow(/占用/);
  });
});

describe("prompt contributors", () => {
  test("readPromptFile strips frontmatter and rejects escapes", () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-prompt-"));
    writeFileSync(join(dir, "AGENTS.md"), "---\ntitle: x\n---\nbody text\n");
    expect(readPromptFile(dir, "AGENTS.md")).toBe("body text");
    writeFileSync(
      join(dir, "AGENTS.md"),
      "---\ntitle: x\n---\nfirst\n---\nsecond",
    );
    expect(readPromptFile(dir, "AGENTS.md")).toBe("first\n---\nsecond");
    expect(readPromptFile(dir, "../outside.md")).toBe(null);
    expect(readPromptFile(dir, "missing.md")).toBe(null);
  });

  test("default manager assembles workspace files + env context", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-prompt-"));
    mkdirSync(join(dir, "ws"));
    writeFileSync(join(dir, "ws", "AGENTS.md"), "# Rules\nBe kind.\n");
    writeFileSync(join(dir, "ws", "SOUL.md"), "Soul here.\n");
    const pm = buildDefaultPromptManager();
    const out = await pm.build(
      ctx(
        {
          agent_config: { system_prompt_files: ["SOUL.md"] },
          env_context: "ENVBLOCK",
        },
        join(dir, "ws"),
      ),
    );
    expect(out).toContain("# QwenPaw");
    expect(out).toContain("# AGENTS.md\n\n# Rules\nBe kind.");
    expect(out).not.toContain("Soul here.");
    expect(out.split("# QwenPaw")).toHaveLength(2);
    expect(out).toContain("ENVBLOCK");
    expect(out.indexOf("QwenPaw")).toBeLessThan(out.indexOf("# AGENTS.md"));
  });
  test("memory survives a missing or empty AGENTS.md", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-memory-"));
    for (const empty of [false, true]) {
      if (empty) writeFileSync(join(dir, "AGENTS.md"), "");
      const out = await buildDefaultPromptManager().build(
        ctx(
          { memory_manager: { getMemoryPrompt: () => "memory-marker" } },
          dir,
        ),
      );
      expect(out).toContain("memory-marker");
      expect(out).not.toContain("# AGENTS.md");
    }
  });

  test("directory context same-path collapses; missing warns", () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-prompt-"));
    const d = new DirectoryContextContributor();
    const same = d.contributeSync(ctx({}, dir));
    // no project dirs stamped: project falls back to workspace
    expect(same).toContain("Working directory:");
    const missing = d.contributeSync(
      ctx(
        {
          project_dir: join(dir, "nope"),
          project_dir_source: "config",
          project_dirs: [
            { path: join(dir, "nope"), label: "P", exists: false },
            { path: dir, label: "Q", exists: true },
          ],
        },
        join(dir, "ws"),
      ),
    );
    expect(missing).toContain("does not currently");
    expect(missing).toContain("[MISSING]");
  });

  test("multimodal hint only for text-only models", () => {
    expect(formatMultimodalHint({ supports_image: true })).toBe("");
    expect(formatMultimodalHint({ supports_image: null })).toBe("");
    expect(formatMultimodalHint({ supports_image: false })).toContain(
      "only understand text",
    );
  });
});
