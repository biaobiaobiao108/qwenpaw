import { describe, expect, test } from "bun:test";
import { ToolCoordinator, type ToolRunRequest } from "./coordinator.ts";
import {
  CancelReason,
  formatCancelMessage,
  getCallContext,
} from "./context.ts";
import { armKillDeadline, effectiveTimeout } from "./timeout-helper.ts";

function req(overrides: Partial<ToolRunRequest>): ToolRunRequest {
  return {
    toolCallId: "call-1",
    toolName: "echo",
    input: {},
    sessionId: "s1",
    agentId: "default",
    rootSessionId: "s1",
    run: async () => "ok",
    ...overrides,
  };
}

function sleepRun(ms: number, result = "done") {
  return async () => {
    await Bun.sleep(ms);
    return result;
  };
}

describe("formatCancelMessage", () => {
  test("matches Python texts", () => {
    expect(formatCancelMessage("echo", CancelReason.User)).toBe(
      "Tool `echo` was cancelled by the user. Do not retry this tool call unless the user explicitly asks.",
    );
    expect(formatCancelMessage("echo", CancelReason.Timeout)).toBe(
      "Tool `echo` was cancelled due to timeout. Do not retry with the same timeout unless the user asks; consider a longer timeout or a different approach.",
    );
    expect(formatCancelMessage("echo", null)).toBe(
      "Tool `echo` was cancelled (reason=unknown). Do not retry unless appropriate for the new situation.",
    );
  });
});

describe("ToolCoordinator.execute", () => {
  test("foreground completion returns tool output and caches entry", async () => {
    const coordinator = new ToolCoordinator();
    const resp = await coordinator.execute(
      req({ run: async () => [{ type: "text", text: "hi" }] }),
    );
    expect(resp.content).toEqual([{ type: "text", text: "hi" }]);
    expect(resp.state).toBe("success");
    const cached = coordinator.get("call-1");
    expect(cached?.status).toBe("completed");
    expect(cached?.endState).toBe("success");
  });

  test("call context visible inside run via ALS", async () => {
    const coordinator = new ToolCoordinator();
    let seen: string | null = "unset";
    await coordinator.execute(
      req({
        run: async () => {
          seen = getCallContext()?.toolCallId ?? null;
          return "ok";
        },
      }),
    );
    expect(seen).toBe("call-1");
  });

  test("throwing tool becomes error response", async () => {
    const coordinator = new ToolCoordinator();
    const resp = await coordinator.execute(
      req({
        run: async () => {
          throw new Error("kaboom");
        },
      }),
    );
    expect(resp.state).toBe("error");
    expect(resp.content[0]).toMatchObject({ text: "Tool error: kaboom" });
  });

  test("user cancel interrupts with user message", async () => {
    const coordinator = new ToolCoordinator({ cancelGracePeriodSecs: 0.05 });
    const promise = coordinator.execute(req({ run: sleepRun(5000, "late") }));
    await Bun.sleep(20);
    expect(await coordinator.cancel("call-1")).toBe(true);
    const resp = await promise;
    expect(resp.state).toBe("interrupted");
    expect(resp.content[0]).toMatchObject({
      text: "Tool `echo` was cancelled by the user. Do not retry this tool call unless the user explicitly asks.",
    });
    expect(resp.metadata).toMatchObject({ cancel_reason: "user" });
  }, 10000);

  test("kill deadline timeout returns error state", async () => {
    const coordinator = new ToolCoordinator({ cancelGracePeriodSecs: 0.05 });
    coordinator.hooks.register("echo", { defaultTimeoutSecs: 0.2 });
    const promise = coordinator.execute(req({ run: sleepRun(5000, "late") }));
    // Arm a short kill deadline like a cooperative tool would.
    await Bun.sleep(10);
    const entry = coordinator.get("call-1")!;
    armKillDeadline(entry.ctx, 0.15);
    // Offload deadline (0.1s) passes first; offload policy default is
    // keep_foreground, so the run continues until kill fires.
    const resp = await promise;
    expect(resp.state).toBe("error");
    expect(resp.content[0]).toMatchObject({
      text: expect.stringContaining("cancelled due to timeout"),
    });
  }, 10000);
});

describe("offload", () => {
  test("deadline offload returns placeholder and later hint", async () => {
    const coordinator = new ToolCoordinator({
      offloadOnDeadline: true,
      cancelGracePeriodSecs: 0.05,
    });
    coordinator.hooks.register("echo", { defaultTimeoutSecs: 0.4 });
    const resp = await coordinator.execute(
      req({ run: sleepRun(600, "bg-result") }),
    );
    expect(resp.state).toBe("success");
    expect(resp.metadata).toMatchObject({ offloaded: true });
    expect(resp.content[0]).toMatchObject({
      text: expect.stringContaining("automatically moved to the background"),
    });
    expect(coordinator.get("call-1")?.status).toBe("offloaded");
    // Wait for background completion + hint.
    for (let i = 0; i < 50; i++) {
      if ((await coordinator.popPendingHints("s1")).length > 0) break;
      await Bun.sleep(50);
    }
    const hints = await coordinator.popPendingHints("s1");
    // First poll above consumed hints if present; tolerate either by
    // checking the completed cache instead when already drained.
    if (hints.length === 0) {
      expect(coordinator.get("call-1")?.status).toBe("completed");
    } else {
      const hint = hints[0]!;
      expect(hint.content[0]).toMatchObject({
        text: expect.stringContaining("completed with state=success"),
      });
      expect(hint.content[1]).toMatchObject({ text: "bg-result" });
    }
  }, 10000);

  test("requestOffload refused without kill bound", async () => {
    const coordinator = new ToolCoordinator();
    const promise = coordinator.execute(req({ run: sleepRun(300) }));
    await Bun.sleep(10);
    expect(await coordinator.requestOffload("call-1")).toBe(false);
    await promise;
  });

  test("requestOffload accepted with timeout bound", async () => {
    const coordinator = new ToolCoordinator({ cancelGracePeriodSecs: 0.05 });
    coordinator.hooks.register("echo", { defaultTimeoutSecs: 5 });
    const promise = coordinator.execute(req({ run: sleepRun(400, "bg") }));
    await Bun.sleep(10);
    expect(await coordinator.requestOffload("call-1")).toBe(true);
    const resp = await promise;
    expect(resp.metadata).toMatchObject({
      offloaded: true,
      offload_reason: "user",
    });
  }, 10000);
});

describe("deadline extension", () => {
  test("extend kill respects internal cap", async () => {
    const coordinator = new ToolCoordinator();
    coordinator.hooks.register("echo", {
      defaultTimeoutSecs: 10,
      maxInternalTimeoutSecs: 12,
    });
    const promise = coordinator.execute(req({ run: sleepRun(200) }));
    await Bun.sleep(10);
    const entry = coordinator.get("call-1")!;
    armKillDeadline(entry.ctx, 5);
    expect(await coordinator.extendKillDeadline("call-1", { seconds: 5 })).toBe(
      true,
    );
    // 5(now)+5+5 = 15s from start > 12s cap.
    expect(await coordinator.extendKillDeadline("call-1", { seconds: 5 })).toBe(
      false,
    );
    expect(
      await coordinator.extendKillDeadline("call-1", { noDeadline: true }),
    ).toBe(false);
    await promise;
  });

  test("extend offload postpones foreground wait", async () => {
    const coordinator = new ToolCoordinator({ cancelGracePeriodSecs: 0.05 });
    coordinator.hooks.register("echo", { defaultTimeoutSecs: 0.3 });
    const promise = coordinator.execute(req({ run: sleepRun(250, "late-ok") }));
    await Bun.sleep(10);
    expect(
      await coordinator.extendOffloadDeadline("call-1", { seconds: 2 }),
    ).toBe(true);
    const resp = await promise;
    expect(resp.content[0]).toMatchObject({ text: "late-ok" });
  });
});

describe("session-scoped cancel", () => {
  test("cancelRunningForSession only hits matching session+agent", async () => {
    const coordinator = new ToolCoordinator({ cancelGracePeriodSecs: 0.05 });
    const p1 = coordinator.execute(
      req({ toolCallId: "a", sessionId: "s1", run: sleepRun(3000) }),
    );
    const p2 = coordinator.execute(
      req({
        toolCallId: "b",
        sessionId: "s2",
        rootSessionId: "s2",
        run: sleepRun(3000),
      }),
    );
    await Bun.sleep(20);
    const cancelled = await coordinator.cancelRunningForSession(
      "s1",
      "default",
    );
    expect(cancelled).toBe(1);
    const r1 = await p1;
    expect(r1.state).toBe("interrupted");
    expect(await coordinator.cancel("b", { force: true })).toBe(true);
    await p2;
  }, 15000);
});

describe("stream", () => {
  test("subscriber receives final blocks then closes", async () => {
    const coordinator = new ToolCoordinator();
    const promise = coordinator.execute(req({ run: sleepRun(50, "streamed") }));
    await Bun.sleep(10);
    const entry = coordinator.get("call-1")!;
    const chunks: unknown[] = [];
    const consume = (async () => {
      for await (const chunk of entry.stream.subscribe()) {
        chunks.push(chunk);
      }
    })();
    await promise;
    await consume;
    expect(chunks).toEqual([[{ type: "text", text: "streamed" }]]);
  });
});

describe("timeout helpers", () => {
  test("effectiveTimeout without context returns default", () => {
    expect(effectiveTimeout(10)).toBe(10);
  });

  test("armKillDeadline pulls offload earlier", async () => {
    const coordinator = new ToolCoordinator();
    const promise = coordinator.execute(req({ run: sleepRun(3000) }));
    await Bun.sleep(10);
    const entry = coordinator.get("call-1")!;
    entry.ctx.offloadDeadline = performance.now() + 60_000;
    expect(armKillDeadline(entry.ctx, 10, { onlyIfUnset: false })).toBe(true);
    expect(entry.ctx.offloadDeadline!).toBeLessThan(entry.ctx.killDeadline!);
    await coordinator.cancel("call-1", { force: true });
    await promise;
  }, 10000);
});

describe("per-agent timeouts", () => {
  test("setAgentToolTimeout validates cap and clears", async () => {
    const coordinator = new ToolCoordinator();
    coordinator.hooks.register("echo", { maxInternalTimeoutSecs: 10 });
    expect(coordinator.setAgentToolTimeout("default", "echo", 5)).toBe(true);
    expect(coordinator.setAgentToolTimeout("default", "echo", 50)).toBe(false);
    expect(coordinator.setAgentToolTimeout("default", "echo", 0)).toBe(false);
    expect(coordinator.setAgentToolTimeout("default", "echo", null)).toBe(true);
  });
});

test("overlapping provider IDs keep independent session cancellation", async () => {
  const coordinator = new ToolCoordinator();
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = coordinator.execute(
    req({
      run: async (_, ctx) => {
        await ctx.cancelEvent.wait();
        ctx.cancelEvent.signal.throwIfAborted();
        return "unexpected";
      },
    }),
  );
  const second = coordinator.execute(
    req({
      sessionId: "s2",
      rootSessionId: "s2",
      run: async () => {
        await pending;
        return "second";
      },
    }),
  );
  try {
    expect(await coordinator.cancelRunningForSession("s1", "default")).toBe(1);
    expect((await first).state).toBe("interrupted");
  } finally {
    release();
  }
  expect((await second).state).toBe("success");
});
