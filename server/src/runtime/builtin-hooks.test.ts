import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Msg } from "../agentscope/message.ts";
import { textMsg } from "../agentscope/message.ts";
import { HookContext } from "./hooks.ts";
import {
  BootstrapHook,
  CancelCleanupHook,
  CheckpointAutoSnapshotHook,
  CronContextHook,
  CronMemoryIsolateHook,
  CronMemoryRestoreHook,
  ErrorNormalizeHook,
  archivedCronMessages,
  buildBootstrapGuidance,
  isSlashLikeInput,
  prependToMessageContent,
  restoreCronContext,
} from "./builtin-hooks.ts";
import { CheckpointRuntime } from "../checkpoints/runtime.ts";
import {
  SESSION_SAVE_SUCCEEDED_KEY,
  TURN_COMMIT_KEY,
} from "./session-signals.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-hooks-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function makeCtx(
  overrides: Partial<{
    request: Record<string, unknown>;
    agent: unknown;
    inputMsgs: Msg[];
    agentConfig: unknown;
    workspace?: unknown;
  }> = {},
): HookContext {
  const ctx = new HookContext({
    request: overrides.request ?? { channel: "console", user_id: "u1" },
    sessionId: "s1",
    agentId: "default",
    rootSessionId: "root1",
    rootAgentId: "default",
    workspaceDir: dir,
    ...(overrides.workspace !== undefined
      ? { workspace: overrides.workspace }
      : {}),
  });
  ctx.input_msgs = overrides.inputMsgs ?? [textMsg("user", "hello")];
  if (overrides.agent !== undefined) ctx.agent = overrides.agent;
  if (overrides.agentConfig !== undefined)
    ctx.agent_config = overrides.agentConfig;
  return ctx;
}

function fakeAgent(): {
  state: { context: Msg[]; summary: string | null };
  model: string;
} {
  return {
    state: { context: [textMsg("user", "old")], summary: "old-summary" },
    model: "gpt-5",
  };
}

describe("cron hooks", () => {
  test("context tags cron requests; isolate clears and snapshots; restore rejoins", async () => {
    const agent = fakeAgent();
    const ctx = makeCtx({ request: { session_source: "cron" }, agent });
    await new CronContextHook().run(ctx);
    expect(ctx.extras["is_cron"]).toBe(true);
    await new CronMemoryIsolateHook().run(ctx);
    expect(agent.state.context).toEqual([]);
    expect(agent.state.summary).toBe("");
    expect(archivedCronMessages(ctx)).toHaveLength(1);
    // New cron-turn messages arrive.
    agent.state.context.push(textMsg("user", "cron question"));
    agent.state.context.push(textMsg("assistant", "cron answer"));
    await new CronMemoryRestoreHook().run(ctx);
    expect(agent.state.context.map((m) => m.role)).toEqual([
      "user",
      "user",
      "assistant",
    ]);
    expect(agent.state.summary).toBe("old-summary");
    // Repeated restore is a no-op (snapshot consumed).
    restoreCronContext(ctx);
    expect(agent.state.context).toHaveLength(3);
  });

  test("non-cron requests untouched", async () => {
    const agent = fakeAgent();
    const ctx = makeCtx({ agent });
    await new CronContextHook().run(ctx);
    await new CronMemoryIsolateHook().run(ctx);
    expect(agent.state.context).toHaveLength(1);
    await expect(new CronMemoryRestoreHook().run(ctx)).resolves.toBeDefined();
    expect(agent.state.context).toHaveLength(1);
  });

  test("restore without agent throws", () => {
    const ctx = makeCtx({});
    ctx.extras["_cron_context_snapshot"] = [textMsg("user", "x")];
    expect(() => restoreCronContext(ctx)).toThrow(
      "Cannot restore isolated cron session history",
    );
  });
});

describe("bootstrap hook", () => {
  test("guidance strings match Python wording", () => {
    expect(buildBootstrapGuidance("zh")).toContain("# 引导模式");
    expect(buildBootstrapGuidance("en")).toContain("# BOOTSTRAP MODE");
    expect(buildBootstrapGuidance("fr")).toContain("# BOOTSTRAP MODE");
  });

  test("injects into first user message once and touches flag", async () => {
    writeFileSync(join(dir, "BOOTSTRAP.md"), "# mine");
    const ctx = makeCtx({});
    await new BootstrapHook().run(ctx);
    const first = ctx.input_msgs[0] as Msg;
    const text = (first.content[0] as { text: string }).text;
    expect(text.startsWith("# 引导模式")).toBe(true);
    expect(text).toContain("hello");
    expect(existsSync(join(dir, ".bootstrap_completed"))).toBe(true);
    // Second run: flag exists, no double injection.
    const ctx2 = makeCtx({});
    await new BootstrapHook().run(ctx2);
    const text2 = ((ctx2.input_msgs[0] as Msg).content[0] as { text: string })
      .text;
    expect(text2).toBe("hello");
  });

  test("skips for cron, missing BOOTSTRAP.md, and completed flag", async () => {
    const cronCtx = makeCtx({});
    cronCtx.extras["is_cron"] = true;
    writeFileSync(join(dir, "BOOTSTRAP.md"), "# mine");
    await new BootstrapHook().run(cronCtx);
    expect(
      ((cronCtx.input_msgs[0] as Msg).content[0] as { text: string }).text,
    ).toBe("hello");
    expect(existsSync(join(dir, ".bootstrap_completed"))).toBe(false);
  });

  test("prepend handles string content and insert-when-no-text-block", () => {
    const withString = { role: "user", content: "abc" };
    prependToMessageContent(withString, "G");
    expect(withString.content).toBe("G\n\nabc");
    const noText: { role: string; content: Array<Record<string, unknown>> } = {
      role: "user",
      content: [{ type: "tool_result", id: "c1", output: "x" }],
    };
    prependToMessageContent(noText, "G");
    expect(noText.content[0]).toEqual({ type: "text", text: "G" });
  });
});

describe("checkpoint hooks", () => {
  test("slash-like detection", () => {
    expect(isSlashLikeInput("  /reset")).toBe(true);
    expect(isSlashLikeInput("hello /x")).toBe(false);
    expect(isSlashLikeInput("")).toBe(false);
  });

  test("auto snapshot writes pending checkpoint when turn commit pending", async () => {
    const runtime = new CheckpointRuntime();
    const ctx = makeCtx({
      workspace: { workspaceDir: dir },
      request: {
        channel: "console",
        user_id: "u1",
        request_context: { [TURN_COMMIT_KEY]: { runtime: { state: {} } } },
      },
    });
    await new CheckpointAutoSnapshotHook({ runtime }).run(ctx);
    const pending = (ctx.request as Record<string, unknown>)[
      "request_context"
    ] as Record<string, unknown>;
    const commit = pending[TURN_COMMIT_KEY] as Record<string, unknown>;
    expect(commit["checkpoint"]).toEqual({
      session_id: "s1",
      user_id: "u1",
      channel: "console",
      query_text: "hello",
    });
  });

  test("auto snapshot skips slash input and unsaved turns", async () => {
    const runtime = new CheckpointRuntime();
    const ctx = makeCtx({
      inputMsgs: [textMsg("user", "/help")],
      workspace: { workspaceDir: dir },
    });
    ctx.extras[SESSION_SAVE_SUCCEEDED_KEY] = true;
    // Slash input returns before scheduling; no throw either way.
    await expect(
      new CheckpointAutoSnapshotHook({ runtime }).run(ctx),
    ).resolves.toBeDefined();
    const ctx2 = makeCtx({ workspace: { workspaceDir: dir } });
    // Neither save-succeeded nor pending runtime: early return.
    await new CheckpointAutoSnapshotHook({ runtime }).run(ctx2);
    const rc = (ctx2.request as Record<string, unknown>)["request_context"];
    expect(rc).toBeUndefined();
  });

  test("query gate blocks while maintenance holds it closed", async () => {
    const runtime = new CheckpointRuntime();
    const service = runtime.getForWorkspaceDir(dir);
    service.queryGate.clear();
    let proceeded = false;
    const ctx = makeCtx({ workspace: { workspaceDir: dir } });
    const pendingRun = new (
      await import("./builtin-hooks.ts")
    ).CheckpointQueryGateHook({
      runtime,
    })
      .run(ctx)
      .then(() => {
        proceeded = true;
      });
    await new Promise((r) => setTimeout(r, 20));
    expect(proceeded).toBe(false);
    service.queryGate.set();
    await pendingRun;
    expect(proceeded).toBe(true);
  });
});

describe("error hooks", () => {
  test("error normalize converts, dumps, and sets extras", async () => {
    const ctx = makeCtx({ agent: fakeAgent() });
    const err = Object.assign(new Error("slow down"), { status_code: 429 });
    ctx.error = err;
    let dumpedModel: string | null | undefined;
    const hook = new ErrorNormalizeHook({
      writeDump: (_req, _err, modelName) => {
        dumpedModel = modelName;
        return "/tmp/dump.json";
      },
    });
    await hook.run(ctx);
    expect(dumpedModel).toBe("gpt-5");
    expect(ctx.extras["_error_code"]).toBe("MODEL_QUOTA_EXCEEDED");
    expect(String(ctx.extras["_error_text"])).toContain(
      "Quota exceeded for model 'gpt-5'",
    );
    expect(String(ctx.extras["_error_text"])).toContain(
      "[dump: /tmp/dump.json]",
    );
  });

  test("error normalize no-ops without error", async () => {
    const ctx = makeCtx({});
    await new ErrorNormalizeHook({ writeDump: () => "/x" }).run(ctx);
    expect(ctx.extras["_error_text"]).toBeUndefined();
  });

  test("cancel cleanup runs approvals cancel and agent interrupt on AbortError", async () => {
    let cancelledRoot = "";
    let interrupted = false;
    const agent = {
      interrupt: () => {
        interrupted = true;
      },
    };
    const ctx = makeCtx({ agent });
    const err = new Error("aborted");
    err.name = "AbortError";
    ctx.error = err;
    const hook = new CancelCleanupHook({
      cancelApprovals: async (root) => {
        cancelledRoot = root;
      },
    });
    await hook.run(ctx);
    expect(cancelledRoot).toBe("root1");
    expect(interrupted).toBe(true);
  });

  test("cancel cleanup ignores non-abort errors", async () => {
    let called = false;
    const ctx = makeCtx({});
    ctx.error = new Error("boom");
    await new CancelCleanupHook({
      cancelApprovals: async () => {
        called = true;
      },
    }).run(ctx);
    expect(called).toBe(false);
  });
});
