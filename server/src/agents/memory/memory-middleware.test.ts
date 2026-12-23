import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { textMsg, type Msg } from "../../agentscope/message.ts";
import {
  EXTERNAL_USER_QUERY_MESSAGE_TAG,
  MESSAGE_TAG_KEY,
} from "../../runtime/message-convert.ts";
import { AUTO_MEMORY_TURN_STATE_KEY } from "../reme-command.ts";
import { ReMeLightMemoryManager } from "./memory-manager.ts";
import {
  MemoryMiddlewareLogic,
  type MemoryLoopState,
} from "./memory-middleware.ts";
import { AgentLoop } from "../../agentscope/agent-loop.ts";
import { Toolkit } from "../../agentscope/toolkit.ts";
import { BUILTIN_PROVIDERS } from "../../providers/provider-catalog.ts";

function loopState(context: Msg[]): MemoryLoopState {
  return { context, summary: null, middleContext: {} };
}

function externalUserQuery(text: string, id: string): Msg {
  const msg = textMsg("user", text);
  msg.id = id;
  msg.metadata = { [MESSAGE_TAG_KEY]: EXTERNAL_USER_QUERY_MESSAGE_TAG };
  return msg;
}

async function setupManager(
  profile: Record<string, unknown> = {},
): Promise<{ mgr: ReMeLightMemoryManager; ws: string }> {
  const ws = mkdtempSync(join(tmpdir(), "qp-mw-"));
  const mgr = new ReMeLightMemoryManager({
    agentId: "default",
    workspaceDir: ws,
    profile,
    tokenEstimateDivisor: 4,
  });
  await mgr.start();
  return { mgr, ws };
}

describe("MemoryMiddlewareLogic search injection", () => {
  test("injects recall after the query and caches per turn", async () => {
    const ws = mkdtempSync(join(tmpdir(), "qp-mw-"));
    await Bun.write(
      join(ws, "memory", "note.md"),
      "Orion launch schedule details",
    );
    const mgr = new ReMeLightMemoryManager({
      agentId: "default",
      workspaceDir: ws,
      profile: {
        running: {
          reme_light_memory_config: {
            auto_memory_search_config: { enabled: true, max_results: 2 },
          },
        },
      },
      tokenEstimateDivisor: 4,
    });
    await mgr.start();
    const logic = new MemoryMiddlewareLogic(mgr, "", "sess-1");
    const query = externalUserQuery("when is the Orion launch?", "q1");
    const state = loopState([query]);
    const injected = await logic.prepareSearchInjection({
      state,
      requestMessages: [query],
    });
    expect(injected).toHaveLength(2);
    expect(injected[0]!.id).toBe("q1");
    expect(injected[1]!.name).toBe("memory_search");
    // second call reuses cache (same turn marker)
    const again = await logic.prepareSearchInjection({
      state,
      requestMessages: [query],
    });
    expect(again).toHaveLength(2);
    expect(again[1]!.id).toBe(injected[1]!.id);
  });

  test("automation sources skip injection and flush", async () => {
    const { mgr } = await setupManager();
    const logic = new MemoryMiddlewareLogic(mgr, "cron", "sess-1");
    const query = externalUserQuery("hello", "q1");
    const state = loopState([query]);
    const out = await logic.prepareSearchInjection({
      state,
      requestMessages: [query],
    });
    expect(out).toEqual([query]);
    await logic.afterReply({ state });
    // Automation short-circuits before any turn state is built.
    expect(state.middleContext[AUTO_MEMORY_TURN_STATE_KEY]).toBeUndefined();
  });
});

describe("MemoryMiddlewareLogic auto-memory flush", () => {
  test("interval 1 flushes after reply with session hint", async () => {
    const { mgr } = await setupManager({
      running: { reme_light_memory_config: { auto_memory_interval: 1 } },
    });
    const logic = new MemoryMiddlewareLogic(mgr, "", "sess-9");
    const query = externalUserQuery("remember this fact", "q1");
    const reply = textMsg("assistant", "noted");
    reply.id = "a1";
    const state = loopState([query, reply]);
    await logic.afterReply({ state });
    const submitted = mgr.listAutoMemoryTasks();
    expect(submitted).toHaveLength(1);
    expect(submitted[0]!.trigger).toBe("periodic");
    await mgr.shutdownAutoMemoryWorker(5);
    expect(mgr.listAutoMemoryTasks()[0]!.status).toBe("completed");
    expect(mgr.listAutoMemoryTasks()[0]!.result).toContain(
      "remember this fact",
    );
  });

  test("interval 0 clears pending without submitting", async () => {
    const { mgr } = await setupManager({
      running: { reme_light_memory_config: { auto_memory_interval: 0 } },
    });
    const logic = new MemoryMiddlewareLogic(mgr, "", "sess-1");
    const query = externalUserQuery("hello", "q1");
    const state = loopState([query, textMsg("assistant", "hi")]);
    await logic.afterReply({ state });
    expect(mgr.listAutoMemoryTasks()).toHaveLength(0);
    const inner = state.middleContext[AUTO_MEMORY_TURN_STATE_KEY] as Record<
      string,
      unknown
    >;
    expect(inner["pending"]).toEqual([]);
  });

  test("second reply for same turn marker does not double-pend", async () => {
    const { mgr } = await setupManager({
      running: { reme_light_memory_config: { auto_memory_interval: 5 } },
    });
    const logic = new MemoryMiddlewareLogic(mgr, "", "sess-1");
    const query = externalUserQuery("hello", "q1");
    const state = loopState([query, textMsg("assistant", "hi")]);
    await logic.afterReply({ state });
    await logic.afterReply({ state });
    const inner = state.middleContext[AUTO_MEMORY_TURN_STATE_KEY] as Record<
      string,
      unknown
    >;
    expect(inner["pending"]).toEqual(["q1"]);
  });
});

describe("MemoryMiddlewareLogic compression snapshots", () => {
  test("afterCompress flushes pending turns with compact trigger", async () => {
    const { mgr } = await setupManager({
      running: { reme_light_memory_config: { auto_memory_interval: 5 } },
    });
    const logic = new MemoryMiddlewareLogic(mgr, "", "sess-2");
    const query = externalUserQuery("keep this detail", "q1");
    const reply = textMsg("assistant", "saved");
    reply.id = "a1";
    const state = loopState([query, reply]);
    // interval 5: pending stays queued until compression flushes it
    await logic.afterReply({ state });
    const before = logic.snapshotPendingTurns(state);
    expect(before?.markers).toEqual(["q1"]);
    // simulate compression: context replaced
    state.context = [textMsg("user", "compressed remainder")];
    state.summary = "summary now";
    await logic.afterCompress({
      state,
      before,
      sessionIdHint: "sess-2",
    });
    await mgr.shutdownAutoMemoryWorker(5);
    const triggers = mgr
      .listAutoMemoryTasks()
      .map((t) => t.trigger)
      .sort();
    expect(triggers).toContain("compact");
  });

  test("unchanged compression does not flush", async () => {
    const { mgr } = await setupManager({
      running: { reme_light_memory_config: { auto_memory_interval: 5 } },
    });
    const logic = new MemoryMiddlewareLogic(mgr, "", "sess-3");
    const query = externalUserQuery("hello", "q1");
    const state = loopState([query, textMsg("assistant", "hi")]);
    await logic.afterReply({ state });
    const before = logic.snapshotPendingTurns(state);
    await logic.afterCompress({ state, before, sessionIdHint: "sess-3" });
    expect(mgr.listAutoMemoryTasks()).toHaveLength(0);
  });
});

describe("AgentLoop memory middleware integration", () => {
  test("recall reaches the model request and reply flushes auto-memory", async () => {
    const ws = mkdtempSync(join(tmpdir(), "qp-mw-loop-"));
    mkdirSync(join(ws, "memory"), { recursive: true });
    await Bun.write(join(ws, "memory", "note.md"), "Orion launch schedule");
    const mgr = new ReMeLightMemoryManager({
      agentId: "default",
      workspaceDir: ws,
      profile: {
        running: {
          reme_light_memory_config: {
            auto_memory_interval: 1,
            auto_memory_search_config: { enabled: true, max_results: 2 },
          },
        },
      },
      tokenEstimateDivisor: 4,
    });
    await mgr.start();
    const logic = new MemoryMiddlewareLogic(mgr, "", "sess-loop");
    const bodies: string[] = [];
    const textSse = [
      'data: {"choices":[{"delta":{"content":"answer"}}]}',
      "data: [DONE]",
      "",
    ].join("\n\n");
    const fetchFn = (async (_url: unknown, init?: { body?: string }) => {
      bodies.push(String(init?.body ?? ""));
      return new Response(textSse, {
        headers: { "content-type": "text/event-stream" },
      });
    }) as unknown as typeof fetch;
    const openai = BUILTIN_PROVIDERS.find((p) => p.id === "openai")!;
    const loop = new AgentLoop({
      preset: openai,
      apiKey: "sk-test",
      model: "gpt-5",
      toolkit: new Toolkit(),
      fetchFn,
      sessionId: "sess-loop",
      memoryMiddleware: logic,
    });
    const query = externalUserQuery("when is the Orion launch?", "q1");
    for await (const _ev of loop.replyStream([query])) {
      // drain
    }
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("auto_memory_recall");
    expect(bodies[0]).toContain("Orion launch schedule");
    // injected recall does not leak into persisted context
    expect(loop.state.context.some((m) => m.name === "memory_search")).toBe(
      false,
    );
    await mgr.shutdownAutoMemoryWorker(5);
    const tasks = mgr.listAutoMemoryTasks();
    expect(tasks.map((t) => t.trigger)).toEqual(["periodic"]);
    expect(tasks[0]!.status).toBe("completed");
  });
});

test("explicit requests flush before the default five-turn threshold", async () => {
  const { mgr } = await setupManager();
  const logic = new MemoryMiddlewareLogic(mgr, "console", "s");
  const state = loopState([externalUserQuery("请记住我偏爱乌龙茶", "q1")]);
  await logic.afterReply({ state });
  await mgr.close();
  expect(mgr.listAutoMemoryTasks()[0]?.status).toBe("completed");
});
