import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HookAction, HookContext } from "./hooks.ts";
import {
  ContextVarsSetupHook,
  MailF1CleanupHook,
  PROJECT_DIRS_RESOLVED_KEY,
  SessionProjectDirsUnavailable,
  backgroundTaskId,
  projectDirsUnavailableMsg,
  trustedRequestProjectDir,
  type ResolvedTurnExtras,
} from "./contextvars-hook.ts";

let dir: string;
let projA: string;
let projB: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-ctxvars-"));
  projA = join(dir, "a");
  projB = join(dir, "b");
  mkdirSync(projA);
  mkdirSync(projB);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function makeCtx(request: Record<string, unknown>): HookContext {
  return new HookContext({
    request,
    sessionId: "s1",
    agentId: "default",
    rootSessionId: "root1",
    rootAgentId: "default",
    workspaceDir: dir,
  });
}

describe("ContextVarsSetupHook", () => {
  test("backgroundTaskId trims and rejects non-strings", () => {
    expect(backgroundTaskId({ _background_task_id: " t1 " })).toBe("t1");
    expect(backgroundTaskId({ _background_task_id: "  " })).toBeNull();
    expect(backgroundTaskId({ _background_task_id: 7 })).toBeNull();
    expect(backgroundTaskId(null)).toBeNull();
    expect(backgroundTaskId(undefined)).toBeNull();
  });

  test("trusted request project dir precedence: ACP key then project_dir", () => {
    expect(
      trustedRequestProjectDir({
        "qwenpaw.project_dir": " /acp ",
        project_dir: "/plain",
      }),
    ).toBe("/acp");
    expect(trustedRequestProjectDir({ project_dir: "/plain" })).toBe("/plain");
    expect(trustedRequestProjectDir({})).toBeNull();
  });

  test("sets identity extras, approval route, and resolves agent default", async () => {
    const ctx = makeCtx({
      channel: "console",
      user_id: "u1",
      request_context: { _background_task_id: "task-9" },
    });
    const hook = new ContextVarsSetupHook({
      loadAgentContext: async () => ({
        projectDir: projA,
        recentMaxBytes: 1234,
        shellCommandTimeout: 30,
        shellCommandExecutable: "/bin/bash",
      }),
    });
    const result = await hook.run(ctx);
    expect(result.action).toBe(HookAction.Continue);
    expect(ctx.extras["current_task_id"]).toBe("task-9");
    expect(ctx.extras["current_recent_max_bytes"]).toBe(1234);
    expect(ctx.extras["current_shell_command_executable"]).toBe("/bin/bash");
    expect(ctx.extras["current_workspace_dir"]).toBe(dir);
    const route = ctx.extras["current_approval_route"] as Record<
      string,
      unknown
    >;
    expect(route["root_session_id"]).toBe("root1");
    expect(route["user_id"]).toBe("u1");
    const resolved = ctx.extras[
      PROJECT_DIRS_RESOLVED_KEY
    ] as ResolvedTurnExtras;
    expect(resolved.primaryPath).toBe(projA);
    expect(resolved.source).toBe("agent");
    expect(resolved.dirs.map((d) => d.path)).toEqual([projA]);
  });

  test("session override from seam wins over agent default", async () => {
    const ctx = makeCtx({ channel: "console", user_id: "u1" });
    const hook = new ContextVarsSetupHook({
      loadAgentContext: async () => ({ projectDir: projA }),
      sessionProjectDirs: async () => [{ path: projB, label: "B" }],
    });
    await hook.run(ctx);
    const resolved = ctx.extras[
      PROJECT_DIRS_RESOLVED_KEY
    ] as ResolvedTurnExtras;
    expect(resolved.source).toBe("session");
    expect(resolved.primaryPath).toBe(projB);
    expect(resolved.dirs[0]?.label).toBe("B");
  });

  test("pending picks fill in when no session override; non-dirs dropped", async () => {
    const ctx = makeCtx({
      channel: "console",
      user_id: "u1",
      request_context: {
        session_project_dirs: [join(dir, "nope"), projB],
      },
    });
    const hook = new ContextVarsSetupHook({
      loadAgentContext: async () => ({ projectDir: projA }),
      sessionProjectDirs: async () => null,
    });
    await hook.run(ctx);
    const resolved = ctx.extras[
      PROJECT_DIRS_RESOLVED_KEY
    ] as ResolvedTurnExtras;
    expect(resolved.primaryPath).toBe(projB);
  });

  test("inherited dirs fill session slot with inherited source", async () => {
    const ctx = makeCtx({
      channel: "console",
      user_id: "u1",
      request_context: {
        inherited_project_dirs: [projB],
        _spawn_subagent: true,
        root_session_id: "r",
        user_id: "u",
        channel: "console",
      },
    });
    const hook = new ContextVarsSetupHook({
      sessionProjectDirs: async () => null,
    });
    await hook.run(ctx);
    const resolved = ctx.extras[
      PROJECT_DIRS_RESOLVED_KEY
    ] as ResolvedTurnExtras;
    expect(resolved.source).toBe("inherited");
    expect(resolved.primaryPath).toBe(projB);
    const route = ctx.extras["current_approval_route"] as Record<
      string,
      unknown
    >;
    expect(route["root_session_id"]).toBe("r");
  });

  test("unreadable session dirs fail closed with short-circuit notice", async () => {
    const ctx = makeCtx({ channel: "console", user_id: "u1" });
    const hook = new ContextVarsSetupHook({
      sessionProjectDirs: async () => {
        throw new SessionProjectDirsUnavailable("could not read");
      },
    });
    const result = await hook.run(ctx);
    expect(result.action).toBe(HookAction.ShortCircuit);
    expect(ctx.extras[PROJECT_DIRS_RESOLVED_KEY]).toBeUndefined();
    const payload = result.payload as {
      role: string;
      content: Array<{ text: string }>;
    };
    expect(payload.role).toBe("system");
    expect(payload.content[0]?.text).toContain(
      "could not be read, so the turn was stopped",
    );
    expect(projectDirsUnavailableMsg().content[0]?.type).toBe("text");
  });

  test("spawn subagent approval route comes from request_context", async () => {
    const ctx = makeCtx({
      channel: "console",
      user_id: "u1",
      request_context: {
        _spawn_subagent: true,
        root_session_id: "rr",
        user_id: "uu",
        channel: "telegram",
        channel_meta: { chat: 1 },
        approval_level: "auto",
      },
    });
    await new ContextVarsSetupHook().run(ctx);
    const route = ctx.extras["current_approval_route"] as Record<
      string,
      unknown
    >;
    expect(route).toEqual({
      root_session_id: "rr",
      user_id: "uu",
      channel: "telegram",
      channel_meta: { chat: 1 },
      approval_level: "auto",
    });
  });

  test("MailF1CleanupHook deactivates via seam", async () => {
    let seen = "";
    const hook = new MailF1CleanupHook({
      deactivateF1ForSession: (sid) => {
        seen = sid;
      },
    });
    await hook.run(makeCtx({}));
    expect(seen).toBe("s1");
    // No seam: no-op, still continues.
    await new MailF1CleanupHook().run(makeCtx({}));
  });
});
