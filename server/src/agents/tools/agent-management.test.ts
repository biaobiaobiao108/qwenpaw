import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolContext } from "../../agentscope/toolkit.ts";
import {
  buildAgentChatRequest,
  coerceBool,
  formatBackgroundStatusText,
  formatBackgroundSubmissionText,
  formatCancelText,
  formatTaskListText,
  formatWaitText,
  normalizeBasePath,
  normalizeId,
  normalizeStrList,
  parsePositiveTimeoutSeconds,
  resolveAgentApiEndpoint,
} from "./agent-api.ts";
import {
  cancelAgentTaskTool,
  chatWithAgentTool,
  checkAgentTaskTool,
  listAgentsTool,
  listAgentTasksTool,
  spawnSubagentTool,
  submitToAgentTool,
  waitAgentTasksTool,
} from "./agent-management.ts";
import { BUILTIN_TOOL_DEF_MAP, buildBuiltinToolRegistry } from "./index.ts";

function ctxWith(
  fetchFn: typeof fetch,
  extra: Partial<ToolContext> = {},
): ToolContext {
  return {
    agentId: "default",
    sessionId: "sess-1",
    workingDir: "/tmp/qp-no-working",
    fetchFn,
    agentContext: {
      agentId: "default",
      sessionId: "sess-1",
      rootSessionId: "sess-1",
      channel: "console",
      userId: "u1",
    },
    ...extra,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const AGENTS_PAYLOAD = {
  agents: [
    { id: "default", name: "Default" },
    { id: "agent-b", name: "B" },
  ],
};

describe("pure helpers (agent_management.py)", () => {
  test("normalize_id trims whitespace and quotes", () => {
    expect(normalizeId("  'abc'  ")).toBe("abc");
    expect(normalizeId(null)).toBeNull();
    expect(normalizeId(undefined)).toBeNull();
  });

  test("parse_positive_timeout_seconds messages match Python", () => {
    expect(parsePositiveTimeoutSeconds("1800")).toBe(1800);
    expect(parsePositiveTimeoutSeconds(30.9)).toBe(30);
    const grab = (v: unknown) => {
      try {
        parsePositiveTimeoutSeconds(v, { fieldName: "task_timeout" });
        return "";
      } catch (exc) {
        return (exc as Error).message;
      }
    };
    expect(grab(true)).toBe(
      "'task_timeout' must be a positive number (seconds), got True",
    );
    expect(grab("abc")).toBe(
      "'task_timeout' must be a positive number (seconds), got 'abc'",
    );
    expect(grab(0)).toBe(
      "'task_timeout' must be a positive number (seconds), got 0",
    );
    expect(grab(null)).toBe(
      "'task_timeout' must be a positive number (seconds), got None",
    );
  });

  test("coerce_bool and normalize_str_list reject ambiguous values", () => {
    expect(coerceBool("false", false, "fork")).toBe(false);
    expect(coerceBool("yes", false, "fork")).toBe(true);
    expect(() => coerceBool("maybe", false, "fork")).toThrow(
      "'fork' must be a boolean (or 0/1 / true/false / yes/no / on/off)",
    );
    expect(normalizeStrList('["a", "b"]', "task_ids")).toEqual(["a", "b"]);
    expect(() => normalizeStrList("abc", "task_ids")).toThrow(
      "'task_ids' must be a list or a JSON array string",
    );
    expect(() => normalizeStrList([1], "task_ids")).toThrow(
      "'task_ids' must be a list of strings or null",
    );
  });

  test("normalize_base_path validation messages", () => {
    expect(normalizeBasePath("/qp/")).toBe("/qp");
    expect(normalizeBasePath("/")).toBe("");
    expect(() => normalizeBasePath("qp")).toThrow(
      "QWENPAW_BASE_PATH must start with '/'",
    );
    expect(() => normalizeBasePath("/a/../b")).toThrow(
      "QWENPAW_BASE_PATH contains an invalid path segment",
    );
    expect(() => normalizeBasePath("/a%20b")).toThrow(
      "QWENPAW_BASE_PATH must use decoded path segments, not percent encoding",
    );
  });

  test("build_agent_chat_request prefixes identity once and reuses session", () => {
    const built = buildAgentChatRequest({
      toAgent: "agent-b",
      text: "hello",
      callerAgentId: "default",
      sessionId: "s-9",
      rootSessionId: "root-1",
    });
    expect(built.sessionId).toBe("s-9");
    expect(built.payload["user_id"]).toBe("default");
    expect(built.payload["root_session_id"]).toBe("root-1");
    const input = built.payload["input"] as Array<Record<string, unknown>>;
    const content = input[0]?.["content"] as Array<Record<string, unknown>>;
    expect(content[0]?.["text"]).toBe("[Agent default requesting] hello");
    const again = buildAgentChatRequest({
      toAgent: "agent-b",
      text: "[Agent default requesting] hello",
      callerAgentId: "default",
      sessionId: "s-9",
    });
    expect(again.prefixed).toBe(false);
  });

  test("endpoint resolution: explicit override, fallback default", async () => {
    expect(
      await resolveAgentApiEndpoint("/tmp/qp-no-working", "http://h:9"),
    ).toBe("http://h:9/api");
    expect(
      await resolveAgentApiEndpoint("/tmp/qp-no-working", "http://h:9/api/"),
    ).toBe("http://h:9/api");
    expect(await resolveAgentApiEndpoint("/tmp/qp-no-working")).toBe(
      "http://127.0.0.1:8088/api",
    );
  });

  test("formatters match Python shapes", () => {
    expect(formatBackgroundSubmissionText({ error: "boom" }, "s1")).toBe(
      "ERROR: boom",
    );
    const submitted = formatBackgroundSubmissionText(
      { task_id: "t1", timeout: 3600 },
      "s1",
    );
    expect(submitted).toContain("[TASK_ID: t1]");
    expect(submitted).toContain("[TIMEOUT: 3600s]");
    expect(submitted).toContain("check_agent_task(task_id='t1')");
    const finished = formatBackgroundStatusText("t1", {
      status: "finished",
      metadata: { b: 1, a: 2 },
      result: {
        status: "completed",
        session_id: "s1",
        output: [
          {
            content: [{ type: "text", text: "done text" }],
          },
        ],
      },
    });
    expect(finished).toContain('[METADATA: {"a":2,"b":1}]');
    expect(finished).toContain("[SESSION: s1]");
    expect(finished).toContain("done text");
    expect(
      formatTaskListText({
        tasks: [{ task_id: "t1", state: "running", title: "Job" }],
        next_cursor: "c2",
      }),
    ).toContain("[NEXT_CURSOR: c2]");
    expect(formatTaskListText({ tasks: [] })).toBe(
      "[TASK_COUNT: 0]\nNo background tasks.",
    );
    expect(formatWaitText({ satisfied: true, mode: "any", tasks: [] })).toBe(
      "[SATISFIED: yes]\n[WAIT_TIMED_OUT: no]\n[MODE: any]",
    );
    expect(
      formatCancelText({ task_id: "t1", state: "cancelled", cancelled: true }),
    ).toContain("[CANCELLED: yes]");
  });
});

describe("tools over fake fetch", () => {
  test("list_agents returns indent-2 JSON", async () => {
    const calls: string[] = [];
    const fetchFn = (async (url: unknown) => {
      calls.push(String(url));
      return jsonResponse(AGENTS_PAYLOAD);
    }) as unknown as typeof fetch;
    const out = await listAgentsTool({}, ctxWith(fetchFn));
    expect(JSON.parse(out)).toEqual(AGENTS_PAYLOAD);
    expect(out.startsWith('{\n  "agents":')).toBe(true);
    expect(calls[0]).toContain("/api/agents");
  });

  test("chat_with_agent collects SSE final response with session header and X-Agent-Id", async () => {
    const seen: Array<{
      url: string;
      agentHeader: string | null;
      body: unknown;
    }> = [];
    const sse = [
      'data: {"object":"response","status":"in_progress"}',
      'data: {"type":"turn_usage","usage":{}}',
      'data: {"object":"response","status":"completed","output":[{"role":"assistant","content":[{"type":"text","text":"answer text"}]}]}',
      "",
    ].join("\n");
    const fetchFn = (async (
      url: unknown,
      init?: { headers?: Record<string, string>; body?: string },
    ) => {
      const textUrl = String(url);
      seen.push({
        url: textUrl,
        agentHeader: init?.headers?.["X-Agent-Id"] ?? null,
        body: init?.body ? JSON.parse(init.body) : null,
      });
      if (textUrl.endsWith("/api/agents")) return jsonResponse(AGENTS_PAYLOAD);
      return new Response(sse, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as unknown as typeof fetch;
    const out = await chatWithAgentTool(
      { to_agent: "agent-b", text: "ping" },
      ctxWith(fetchFn),
    );
    expect(out).toContain("[SESSION: ");
    expect(out).toContain("answer text");
    const chatCall = seen.find((c) => c.url.endsWith("/api/console/chat"));
    expect(chatCall?.agentHeader).toBe("agent-b");
    const body = chatCall?.body as Record<string, unknown>;
    expect(body["user_id"]).toBe("default");
    expect(body["root_session_id"]).toBe("sess-1");
  });

  test("chat_with_agent validation and unknown agent texts", async () => {
    const fetchFn = (async (url: unknown) => {
      if (String(url).endsWith("/api/agents"))
        return jsonResponse(AGENTS_PAYLOAD);
      return jsonResponse({});
    }) as unknown as typeof fetch;
    const ctx = ctxWith(fetchFn);
    expect(await chatWithAgentTool({ text: "x" }, ctx)).toBe(
      "ERROR: 'to_agent' is required for chat",
    );
    expect(await chatWithAgentTool({ to_agent: "agent-b" }, ctx)).toBe(
      "ERROR: 'text' is required for chat",
    );
    expect(await chatWithAgentTool({ to_agent: "ghost", text: "x" }, ctx)).toBe(
      "Agent [ghost] not exists",
    );
  });

  test("submit/check/list/wait/cancel tools format server payloads", async () => {
    const fetchFn = (async (url: unknown) => {
      const u = String(url);
      if (u.endsWith("/api/agents")) return jsonResponse(AGENTS_PAYLOAD);
      if (u.endsWith("/api/console/chat/task"))
        return jsonResponse({ task_id: "task-1", timeout: 3600 });
      if (u.includes("/api/console/chat/tasks/wait"))
        return jsonResponse({
          satisfied: true,
          timed_out: false,
          mode: "all",
          tasks: [],
        });
      if (u.includes("/api/console/chat/tasks"))
        return jsonResponse({ tasks: [] });
      if (u.includes("/cancel"))
        return jsonResponse({
          task_id: "task-1",
          state: "cancelled",
          cancelled: true,
        });
      if (u.includes("/api/console/chat/task/task-1"))
        return jsonResponse({
          status: "running",
          started_at: "2026-01-01T00:00:00Z",
        });
      return jsonResponse({});
    }) as unknown as typeof fetch;
    const ctx = ctxWith(fetchFn);
    const submitted = await submitToAgentTool(
      { to_agent: "agent-b", text: "do it" },
      ctx,
    );
    expect(submitted).toContain("[TASK_ID: task-1]");
    const checked = await checkAgentTaskTool({ task_id: "task-1" }, ctx);
    expect(checked).toContain("[STATUS: running]");
    expect(await listAgentTasksTool({}, ctx)).toContain("[TASK_COUNT: 0]");
    expect(await waitAgentTasksTool({ task_ids: '["task-1"]' }, ctx)).toContain(
      "[SATISFIED: yes]",
    );
    expect(await cancelAgentTaskTool({ task_id: "task-1" }, ctx)).toContain(
      "[CANCELLED: yes]",
    );
    // Validation errors mirror Python texts.
    expect(await waitAgentTasksTool({ task_ids: "[]" }, ctx)).toBe(
      "ERROR: 'task_ids' must contain at least one task ID",
    );
    expect(await listAgentTasksTool({ limit: 999 }, ctx)).toBe(
      "ERROR: 'limit' must be between 1 and 200",
    );
  });

  test("spawn_subagent validation, fork dispatch, foreground flow", async () => {
    const sse = [
      'data: {"object":"response","status":"completed","output":[{"role":"assistant","content":[{"type":"text","text":"spawn result"}]}]}',
      "",
    ].join("\n");
    const fetchFn = (async (url: unknown) => {
      if (String(url).endsWith("/api/console/chat")) {
        return new Response(sse, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return jsonResponse({});
    }) as unknown as typeof fetch;
    const ctx = ctxWith(fetchFn);
    expect(await spawnSubagentTool({}, ctx)).toBe(
      "ERROR: 'task' is required for spawn_subagent (use task='' only with batch=...)",
    );
    const forkOut = await spawnSubagentTool({ task: "x", fork: true }, ctx);
    expect(forkOut).toContain("spawn result");
    expect(await spawnSubagentTool({ task: "x", fork: "maybe" }, ctx)).toBe(
      "ERROR: 'fork' must be a boolean (or 0/1 / true/false / yes/no / on/off)",
    );
    const out = await spawnSubagentTool({ task: "do work" }, ctx);
    expect(out).toContain("spawn result");
    expect(out).toContain("[SESSION: sub-");
  });

  test("registered in catalog with internal descriptors", () => {
    for (const name of [
      "list_agents",
      "chat_with_agent",
      "submit_to_agent",
      "check_agent_task",
      "list_agent_tasks",
      "wait_agent_tasks",
      "cancel_agent_task",
      "spawn_subagent",
    ]) {
      expect(BUILTIN_TOOL_DEF_MAP.get(name)).toBeDefined();
    }
    const registry = buildBuiltinToolRegistry();
    expect(registry.get("chat_with_agent")?.governance.policy_name).toBe(
      "ChatWithAgent",
    );
    expect(registry.get("spawn_subagent")?.governance.policy_name).toBe(
      "SpawnSubagent",
    );
  });

  test("endpoint resolution reads last_api from root config", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-lastapi-"));
    try {
      writeFileSync(
        join(dir, "config.json"),
        JSON.stringify({
          last_api: { host: "127.0.0.1", port: 9999, base_path: "/qp" },
        }),
      );
      expect(await resolveAgentApiEndpoint(dir)).toBe(
        "http://127.0.0.1:9999/qp/api",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("spawn_subagent fork=true registers worktree and finalizes clean tree", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-forkspawn-"));
    try {
      const proj = join(dir, "proj");
      const ws = join(dir, "ws");
      mkdirSync(proj, { recursive: true });
      mkdirSync(ws, { recursive: true });
      const gitEnv = {
        ...process.env,
        GIT_AUTHOR_DATE: "2024-01-01T00:00:00Z",
        GIT_COMMITTER_DATE: "2024-01-01T00:00:00Z",
      };
      const git = (...args: string[]) => {
        const r = spawnSync("git", args, {
          cwd: proj,
          encoding: "utf8",
          env: gitEnv,
        });
        if (r.status !== 0)
          throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
      };
      git("init", "-q", "-b", "main");
      git("config", "user.email", "t@t.t");
      git("config", "user.name", "T");
      writeFileSync(join(proj, "file.txt"), "base\n");
      git("add", "-A");
      git("commit", "-qm", "base");
      const wt = join(proj, ".qwenpaw", "worktrees", "id1");
      git("worktree", "add", wt, "-b", "fork/id1");

      const chatBodies: Array<Record<string, unknown>> = [];
      const sse = [
        'data: {"object":"response","status":"completed","output":[{"role":"assistant","content":[{"type":"text","text":"fork result"}]}]}',
        "",
      ].join("\n");
      const fetchFn = (async (url: unknown, init?: { body?: string }) => {
        const u = String(url);
        if (u.endsWith("/api/fork/agent")) {
          return jsonResponse({
            fork_session_id: "sub-fork1",
            worktree_path: wt,
            worktree_branch: "fork/id1",
          });
        }
        if (u.endsWith("/api/console/chat")) {
          chatBodies.push(
            JSON.parse(init?.body ?? "{}") as Record<string, unknown>,
          );
          return new Response(sse, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        return jsonResponse({});
      }) as unknown as typeof fetch;
      const ctx = ctxWith(fetchFn, { workspaceDir: ws, workingDir: dir });
      const out = await spawnSubagentTool(
        { task: "do fork work", fork: true },
        ctx,
      );
      expect(out).toContain("fork result");
      expect(out).toContain("[FORK_BRANCH: fork/id1]");
      expect(chatBodies).toHaveLength(1);
      const rc = chatBodies[0]?.["request_context"] as Record<string, unknown>;
      expect(rc["fork_project_dir"]).toBe(wt);
      expect(rc["qwenpaw.project_dir"]).toBe(wt);
      const input = chatBodies[0]?.["input"] as Array<{
        content: Array<{ text: string }>;
      }>;
      expect(input[0]?.content[0]?.text).toContain(
        "Fork worktree commit protocol",
      );
      expect(input[0]?.content[0]?.text).toContain("do fork work");
      const registry = JSON.parse(
        readFileSync(join(proj, ".qwenpaw", "fork_registry.json"), "utf8"),
      ) as { forks: Record<string, Record<string, unknown>> };
      expect(registry.forks["fork/id1"]?.["status"]).toBe("finalized");
      expect(registry.forks["fork/id1"]?.["no_changes"]).toBe(true);
      expect(existsSync(wt)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
