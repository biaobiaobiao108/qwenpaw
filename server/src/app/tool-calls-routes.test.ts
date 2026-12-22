import { describe, expect, test } from "bun:test";
import { ToolCoordinator } from "../tool-calls/coordinator.ts";
import { handleToolCallsRoute } from "./tool-calls-routes.ts";

function req(path: string, init?: RequestInit): Request {
  return new Request(`http://localhost${path}`, init);
}

async function startLongRun(coordinator: ToolCoordinator, id = "call-1") {
  coordinator.hooks.register("echo", { defaultTimeoutSecs: 10 });
  const promise = coordinator.execute({
    toolCallId: id,
    toolName: "echo",
    input: {},
    sessionId: "s1",
    agentId: "default",
    rootSessionId: "s1",
    run: async () => {
      await Bun.sleep(400);
      return "bg-done";
    },
  });
  await Bun.sleep(15);
  return { promise };
}

describe("tool-calls routes", () => {
  test("503 without coordinator", async () => {
    const res = await handleToolCallsRoute(
      req("/api/tool-calls/s1"),
      {},
      "/api/tool-calls/s1",
    );
    expect(res?.status).toBe(503);
  });

  test("list/get/output shape and session scoping", async () => {
    const coordinator = new ToolCoordinator();
    const { promise } = await startLongRun(coordinator);
    const deps = { coordinator };
    const list = await handleToolCallsRoute(
      req("/api/tool-calls/s1"),
      deps,
      "/api/tool-calls/s1",
    );
    const listBody = (await list!.json()) as {
      items: Array<Record<string, unknown>>;
      total: number;
    };
    expect(listBody.total).toBe(1);
    expect(listBody.items[0]).toMatchObject({
      tool_call_id: "call-1",
      tool_name: "echo",
      session_id: "s1",
      agent_id: "default",
      status: "running",
      end_state: null,
      force_cancelled: false,
    });
    const wrongSession = await handleToolCallsRoute(
      req("/api/tool-calls/other/call-1"),
      deps,
      "/api/tool-calls/other/call-1",
    );
    expect(wrongSession?.status).toBe(404);
    const output = await handleToolCallsRoute(
      req("/api/tool-calls/s1/call-1/output"),
      deps,
      "/api/tool-calls/s1/call-1/output",
    );
    const outBody = (await output!.json()) as Record<string, unknown>;
    expect(outBody["tool_call_id"]).toBe("call-1");
    expect(outBody["is_closed"]).toBe(false);
    await promise;
  });

  test("offload accepts with bound, then output after completion", async () => {
    const coordinator = new ToolCoordinator({ offloadOnDeadline: true });
    const { promise } = await startLongRun(coordinator);
    const deps = { coordinator };
    const off = await handleToolCallsRoute(
      req("/api/tool-calls/s1/call-1/offload", { method: "POST" }),
      deps,
      "/api/tool-calls/s1/call-1/offload",
    );
    expect(off?.status).toBe(202);
    expect(await off!.json()).toEqual({
      status: "accepted",
      tool_call_id: "call-1",
    });
    await promise;
    for (let i = 0; i < 40; i++) {
      if (coordinator.get("call-1")?.status === "completed") break;
      await Bun.sleep(25);
    }
    const output = await handleToolCallsRoute(
      req("/api/tool-calls/s1/call-1/output"),
      deps,
      "/api/tool-calls/s1/call-1/output",
    );
    const body = (await output!.json()) as Record<string, unknown>;
    expect(body["final_state"]).toBe("success");
    expect(body["content"]).toEqual([{ type: "text", text: "bg-done" }]);
  }, 10000);

  test("cancel and extend-deadline", async () => {
    const coordinator = new ToolCoordinator();
    const { promise } = await startLongRun(coordinator);
    const deps = { coordinator };
    const ext = await handleToolCallsRoute(
      req("/api/tool-calls/s1/call-1/extend-deadline", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ seconds: 30, target: "kill" }),
      }),
      deps,
      "/api/tool-calls/s1/call-1/extend-deadline",
    );
    expect(ext?.status).toBe(202);
    const extBody = (await ext!.json()) as Record<string, unknown>;
    expect(extBody["status"]).toBe("accepted");
    expect(typeof extBody["kill_remaining"]).toBe("number");
    const cancel = await handleToolCallsRoute(
      req("/api/tool-calls/s1/call-1/cancel", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ force: true }),
      }),
      deps,
      "/api/tool-calls/s1/call-1/cancel",
    );
    expect(cancel?.status).toBe(202);
    await promise;
  });

  test("unknown tool call is 404", async () => {
    const coordinator = new ToolCoordinator();
    const res = await handleToolCallsRoute(
      req("/api/tool-calls/s1/nope"),
      { coordinator },
      "/api/tool-calls/s1/nope",
    );
    expect(res?.status).toBe(404);
  });
});
