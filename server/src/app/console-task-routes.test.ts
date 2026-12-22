import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConsoleRunHub } from "./console-chat.ts";
import {
  createConsoleTaskDeps,
  handleConsoleTaskRoute,
  type ConsoleTaskDeps,
} from "./console-task-routes.ts";
import type { WorkspaceStreamQuery } from "./stream-query.ts";

let dir: string;
let workspaceDir: string;
let hub: ConsoleRunHub;
let gateResolve: () => void;
let gatePromise: Promise<void>;
let gateMode: boolean;
let bigText = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-tasks-"));
  workspaceDir = join(dir, "ws");
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      agents: {
        active_agent: "default",
        agent_order: ["default"],
        profiles: {
          default: { id: "default", workspace_dir: workspaceDir },
        },
        language: "zh",
      },
    }),
  );
  hub = new ConsoleRunHub();
  gateMode = false;
  bigText = "";
  gatePromise = new Promise<void>((resolve) => {
    gateResolve = resolve;
  });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function fakeQuery(): WorkspaceStreamQuery {
  return {
    streamQuery: async function* () {
      yield { object: "response", id: "r1", status: "in_progress" };
      if (gateMode) await gatePromise;
      yield {
        object: "response",
        id: "r1",
        status: "completed",
        output: [
          {
            id: "m1",
            role: "assistant",
            content: [{ type: "text", text: bigText || "task answer" }],
          },
        ],
      };
    },
  } as unknown as WorkspaceStreamQuery;
}

function makeDeps(): Required<ConsoleTaskDeps> {
  return createConsoleTaskDeps({
    workingDir: dir,
    hub,
    streamQueryFor: () => fakeQuery(),
  });
}

function submitBody(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    channel: "console",
    user_id: "u1",
    session_id: "sess-1",
    input: [
      {
        id: "m1",
        role: "user",
        content: [{ type: "text", text: "do the thing" }],
      },
    ],
    caller_session_id: "caller-1",
    ...overrides,
  };
}

function req(
  path: string,
  method: string,
  body?: Record<string, unknown>,
): Request {
  return new Request(`http://localhost${path}`, {
    method,
    headers: { "content-type": "application/json", "x-agent-id": "default" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

async function pollDetail(
  deps: ConsoleTaskDeps,
  taskId: string,
  caller = "caller-1",
): Promise<Record<string, unknown>> {
  for (let i = 0; i < 100; i++) {
    const res = await handleConsoleTaskRoute(
      req(
        `/api/console/chat/task/${taskId}?caller_session_id=${caller}`,
        "GET",
      ),
      deps,
      `/api/console/chat/task/${taskId}`,
    );
    const body = (await res!.json()) as Record<string, unknown>;
    if (body["status"] === "finished") return body;
    await Bun.sleep(10);
  }
  throw new Error("task did not finish");
}

describe("console task routes", () => {
  test("submit runs to completion; detail carries result; dedup by client_request_id", async () => {
    const deps = makeDeps();
    const res = await handleConsoleTaskRoute(
      req(
        "/api/console/chat/task",
        "POST",
        submitBody({ client_request_id: "req-9" }),
      ),
      deps,
      "/api/console/chat/task",
    );
    expect(res?.status).toBe(200);
    const submitted = (await res!.json()) as Record<string, unknown>;
    expect(String(submitted["task_id"])).toMatch(/^task-/);
    expect(submitted["timeout"]).toBe(3600);
    const taskId = String(submitted["task_id"]);

    const detailBody = await pollDetail(deps, taskId);
    expect(detailBody["state"]).toBe("completed");
    const result = detailBody["result"] as Record<string, unknown>;
    expect(result["status"]).toBe("completed");
    expect(result["session_id"]).toBe("sess-1");
    const output = result["output"] as Array<Record<string, unknown>>;
    expect(output[0]?.["role"]).toBe("assistant");

    const again = await handleConsoleTaskRoute(
      req(
        "/api/console/chat/task",
        "POST",
        submitBody({ client_request_id: "req-9" }),
      ),
      deps,
      "/api/console/chat/task",
    );
    const againBody = (await again!.json()) as Record<string, unknown>;
    expect(againBody["task_id"]).toBe(taskId);
    expect(againBody["deduplicated"]).toBe(true);
  });

  test("validation: bad timeout, metadata, lineage errors", async () => {
    const deps = makeDeps();
    const badTimeout = await handleConsoleTaskRoute(
      req("/api/console/chat/task", "POST", submitBody({ timeout: "abc" })),
      deps,
      "/api/console/chat/task",
    );
    expect(badTimeout?.status).toBe(400);
    expect(await badTimeout!.json()).toEqual({
      detail: "'timeout' must be a positive number (seconds), got 'abc'",
    });

    const deepMeta: Record<string, unknown> = {
      a: { b: { c: { d: { e: 1 } } } },
    };
    const badMeta = await handleConsoleTaskRoute(
      req("/api/console/chat/task", "POST", submitBody({ metadata: deepMeta })),
      deps,
      "/api/console/chat/task",
    );
    expect(badMeta?.status).toBe(400);
    expect(await badMeta!.json()).toEqual({
      detail: "metadata depth exceeds 3",
    });

    const missingParent = await handleConsoleTaskRoute(
      req(
        "/api/console/chat/task",
        "POST",
        submitBody({ parent_task_id: "task-missing" }),
      ),
      deps,
      "/api/console/chat/task",
    );
    expect(missingParent?.status).toBe(404);
    expect(await missingParent!.json()).toEqual({
      detail: "Parent task not found: task-missing",
    });
  });

  test("gated run: list, wait timeout, cancel cascade to child", async () => {
    gateMode = true;
    const deps = makeDeps();
    const res = await handleConsoleTaskRoute(
      req("/api/console/chat/task", "POST", submitBody()),
      deps,
      "/api/console/chat/task",
    );
    const parentId = String(
      ((await res!.json()) as Record<string, unknown>)["task_id"],
    );
    const childRes = await handleConsoleTaskRoute(
      req(
        "/api/console/chat/task",
        "POST",
        submitBody({
          session_id: "sess-2",
          parent_task_id: parentId,
        }),
      ),
      deps,
      "/api/console/chat/task",
    );
    const childId = String(
      ((await childRes!.json()) as Record<string, unknown>)["task_id"],
    );
    await Bun.sleep(20);

    const listRes = await handleConsoleTaskRoute(
      req("/api/console/chat/tasks?caller_session_id=caller-1", "GET"),
      deps,
      "/api/console/chat/tasks",
    );
    const listBody = (await listRes!.json()) as Record<string, unknown>;
    expect(listBody["tasks"]).toHaveLength(2);

    const waitRes = await handleConsoleTaskRoute(
      req("/api/console/chat/tasks/wait", "POST", {
        caller_session_id: "caller-1",
        task_ids: [parentId],
        mode: "all",
        timeout: 0,
      }),
      deps,
      "/api/console/chat/tasks/wait",
    );
    const waitBody = (await waitRes!.json()) as Record<string, unknown>;
    expect(waitBody["satisfied"]).toBe(false);
    expect(waitBody["timed_out"]).toBe(true);

    const cancelRes = await handleConsoleTaskRoute(
      req(
        `/api/console/chat/task/${parentId}/cancel?caller_session_id=caller-1&cascade=request_cancel`,
        "POST",
      ),
      deps,
      `/api/console/chat/task/${parentId}/cancel`,
    );
    const cancelBody = (await cancelRes!.json()) as Record<string, unknown>;
    expect(cancelBody["cancelled"]).toBe(true);
    expect(cancelBody["state"]).toBe("cancelled");
    expect(cancelBody["descendants"]).toHaveLength(1);

    gateResolve();
    const childDetail = await pollDetail(deps, childId);
    expect(childDetail["state"]).toBe("cancelled");
    const parentDetail = await pollDetail(deps, parentId);
    expect(parentDetail["state"]).toBe("cancelled");
  });

  test("ownership: wrong caller gets 403 on detail", async () => {
    const deps = makeDeps();
    const res = await handleConsoleTaskRoute(
      req("/api/console/chat/task", "POST", submitBody()),
      deps,
      "/api/console/chat/task",
    );
    const taskId = String(
      ((await res!.json()) as Record<string, unknown>)["task_id"],
    );
    const wrong = await handleConsoleTaskRoute(
      req(`/api/console/chat/task/${taskId}?caller_session_id=other`, "GET"),
      deps,
      `/api/console/chat/task/${taskId}`,
    );
    expect(wrong?.status).toBe(403);
    await pollDetail(deps, taskId);
  });

  test("oversized result spills to artifact and downloads", async () => {
    bigText = "y".repeat(40000);
    const deps = makeDeps();
    const res = await handleConsoleTaskRoute(
      req("/api/console/chat/task", "POST", submitBody()),
      deps,
      "/api/console/chat/task",
    );
    const taskId = String(
      ((await res!.json()) as Record<string, unknown>)["task_id"],
    );
    const detailBody = await pollDetail(deps, taskId);
    const result = detailBody["result"] as Record<string, unknown>;
    expect(result["output"]).toBeUndefined();
    const artifacts = detailBody["artifacts"] as Array<Record<string, unknown>>;
    expect(artifacts[0]?.["name"]).toBe("result.json");

    const dl = await handleConsoleTaskRoute(
      req(
        `/api/console/chat/task/${taskId}/artifacts/result.json?caller_session_id=caller-1`,
        "GET",
      ),
      deps,
      `/api/console/chat/task/${taskId}/artifacts/result.json`,
    );
    expect(dl?.status).toBe(200);
    const payload = (await dl!.json()) as Record<string, unknown>;
    const output = payload["output"] as Array<Record<string, unknown>>;
    const content = output[0]?.["content"] as Array<Record<string, unknown>>;
    expect(String(content[0]?.["text"])).toHaveLength(40000);

    const badName = await handleConsoleTaskRoute(
      req(
        `/api/console/chat/task/${taskId}/artifacts/secret.txt?caller_session_id=caller-1`,
        "GET",
      ),
      deps,
      `/api/console/chat/task/${taskId}/artifacts/secret.txt`,
    );
    expect(badName?.status).toBe(404);
  });

  test("events stream emits state then end frames", async () => {
    const deps = makeDeps();
    const res = await handleConsoleTaskRoute(
      req("/api/console/chat/task", "POST", submitBody()),
      deps,
      "/api/console/chat/task",
    );
    const taskId = String(
      ((await res!.json()) as Record<string, unknown>)["task_id"],
    );
    const eventsRes = await handleConsoleTaskRoute(
      req(
        `/api/console/chat/task/${taskId}/events?caller_session_id=caller-1`,
        "GET",
      ),
      deps,
      `/api/console/chat/task/${taskId}/events`,
    );
    expect(eventsRes?.status).toBe(200);
    const text = await eventsRes!.text();
    expect(text).toContain("event: state");
    expect(text).toContain("event: end");
    expect(text).toContain('"state": "completed"');
  });
});

test("a failed upstream response settles the task instead of leaving it running", async () => {
  const deps = makeDeps();
  deps.streamQueryFor = () =>
    ({
      async *streamQuery() {
        yield {
          object: "response",
          status: "failed",
          error: { message: "fixture failure" },
        };
      },
    }) as unknown as WorkspaceStreamQuery;
  const path = "/api/console/chat/task";
  const response = await handleConsoleTaskRoute(
    req(path, "POST", submitBody()),
    deps,
    path,
  );
  const task = (await response!.json()) as Record<string, unknown>;
  const detail = await pollDetail(deps, String(task.task_id));
  expect(detail.state).toBe("failed");
  expect(detail.result).toMatchObject({
    error: { message: "fixture failure" },
  });
});
