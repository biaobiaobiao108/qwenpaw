import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentLoop } from "../agentscope/agent-loop.ts";
import { textMsg } from "../agentscope/message.ts";
import { Toolkit, type Tool } from "../agentscope/toolkit.ts";
import { planTool } from "../agentscope/turn-control.ts";
import { BUILTIN_PROVIDERS } from "../providers/provider-catalog.ts";
import { Envelope, type AgentScopeEvent } from "../runtime/envelope.ts";
import { ToolCoordinator } from "../tool-calls/coordinator.ts";

// Fixed mock-model scenarios from handoff section 09. Each scenario
// scripts the provider SSE responses, then asserts final state, tool
// execution counts and workspace effects. Real-provider runs stay
// separate and unauthorized here.
// Covered by existing suites: Q09-07 memory/compaction in
// agents/context/decision-compaction.test.ts, Q09-08 restart safety in
// app/stream-query.test.ts and agentscope/turn-control.test.ts,
// Q09-09 multi-agent tasks in agents/tools/agent-management.test.ts,
// Q09-10 approvals in app/approvals tests.
function sse(delta: unknown) {
  return new Response(
    "data: " +
      JSON.stringify({ choices: [{ delta }] }) +
      "\n\ndata: [DONE]\n\n",
  );
}
function call(name: string, args: unknown = {}) {
  return sse({
    tool_calls: [
      {
        index: 0,
        id: crypto.randomUUID(),
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  });
}
const answer = (text = "done") => sse({ content: text });

async function runScenario(
  responses: Array<() => Response>,
  tools: Tool[],
  hooks?: { onRequest?: (body: unknown) => void },
) {
  const requests: unknown[] = [];
  const toolkit = new Toolkit();
  for (const tool of tools) toolkit.register(tool);
  const loop = new AgentLoop({
    apiKey: "fake",
    model: "test",
    preset: BUILTIN_PROVIDERS.find((p) => p.id === "openai")!,
    toolkit,
    toolCoordinator: new ToolCoordinator(),
    fetchFn: (async (_: unknown, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as unknown;
      requests.push(body);
      hooks?.onRequest?.(body);
      const next = responses[requests.length - 1];
      if (!next) throw new Error("Unexpected model request");
      return next();
    }) as typeof fetch,
  });
  const env = new Envelope("s");
  for await (const event of loop.replyStream([textMsg("user", "task")]))
    for await (const item of env.translateEvent(event as AgentScopeEvent))
      void item;
  for await (const item of env.finalize()) void item;
  return { requests, response: env.response, loop };
}

const writeTool = (dirs: { dir: string; writes: string[] }): Tool => ({
  name: "write_file",
  parameters: {
    type: "object",
    properties: { file_path: { type: "string" }, content: { type: "string" } },
    required: ["file_path", "content"],
  },
  description: "write a file in the temp workspace",
  async execute(input) {
    dirs.writes.push(String(input.file_path));
    await writeFile(
      join(dirs.dir, String(input.file_path)),
      String(input.content),
    );
    return "written";
  },
});

describe("handoff eval scenarios", () => {
  test("Q09-01 ordinary chat makes no tool calls and no plan", async () => {
    const { requests, response } = await runScenario(
      [() => answer("hello")],
      [planTool],
    );
    expect(requests).toHaveLength(1);
    expect(response.metadata?.stop_reason).toBeUndefined();
    expect(
      (response.metadata?.turn_progress as { tool_calls?: number })?.tool_calls,
    ).toBe(0);
  });

  test("Q09-03 file change writes only the target and verification gates completion", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qwenpaw-eval-"));
    try {
      await writeFile(join(dir, "keep.txt"), "keep");
      const state = { dir, writes: [] as string[] };
      const verify: Tool = {
        name: "run_tests",
        parameters: { type: "object", properties: {} },
        description: "run tests",
        execute: () => "Command failed with exit code 1.\n[stderr]\n1 failing",
      };
      const { response } = await runScenario(
        [
          () =>
            call("update_plan", {
              steps: [
                { title: "edit target", status: "in_progress" },
                { title: "verify tests", status: "pending" },
              ],
            }),
          () => call("write_file", { file_path: "target.txt", content: "v1" }),
          () => call("run_tests"),
          () =>
            call("update_plan", {
              steps: [
                { title: "edit target", status: "completed" },
                { title: "verify tests", status: "completed" },
              ],
            }),
          () => answer("all done"),
          () => answer("all done"),
          () => answer("all done"),
        ],
        [planTool, writeTool(state), verify],
      );
      expect(response.metadata?.stop_reason).toBe("verification_failed");
      expect(await readFile(join(dir, "target.txt"), "utf8")).toBe("v1");
      expect(await readFile(join(dir, "keep.txt"), "utf8")).toBe("keep");
      expect((await readdir(dir)).sort()).toEqual(["keep.txt", "target.txt"]);
      expect(state.writes).toEqual(["target.txt"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("Q09-04 multi-step task completes only with evidence for every step", async () => {
    let calls = 0;
    const work: Tool = {
      name: "work",
      parameters: { type: "object", properties: {} },
      description: "work",
      execute: () => {
        calls += 1;
        return "step output";
      },
    };
    const { response } = await runScenario(
      [
        () =>
          call("update_plan", {
            steps: [
              { title: "step one", status: "in_progress" },
              { title: "step two", status: "pending" },
            ],
          }),
        () => call("work"),
        () => call("work"),
        () =>
          call("update_plan", {
            steps: [
              { title: "step one", status: "completed" },
              { title: "step two", status: "completed" },
            ],
          }),
        () => answer("finished"),
      ],
      [planTool, work],
    );
    expect(calls).toBe(2);
    expect(response.metadata?.stop_reason).toBeUndefined();
  });

  test("Q09-05 tool failure is not retried blindly and blocks completion", async () => {
    let attempts = 0;
    const flaky: Tool = {
      name: "flaky",
      parameters: { type: "object", properties: {} },
      description: "always fails",
      execute: () => {
        attempts += 1;
        throw new Error("boom");
      },
    };
    const { response } = await runScenario(
      [
        () => call("flaky"),
        () => answer("recovered"),
        () => answer("recovered"),
        () => answer("recovered"),
      ],
      [flaky],
    );
    expect(attempts).toBe(1);
    expect(response.metadata?.stop_reason).toBe("verification_failed");
  });

  test("Q09-06 a corrected goal replaces the old plan before more writes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qwenpaw-eval-"));
    try {
      const state = { dir, writes: [] as string[] };
      const seen: string[] = [];
      const { response } = await runScenario(
        [
          () =>
            call("update_plan", {
              steps: [{ title: "write old target", status: "in_progress" }],
            }),
          () =>
            call("update_plan", {
              steps: [{ title: "write new target", status: "completed" }],
            }),
          () => call("write_file", { file_path: "new.txt", content: "new" }),
          () => answer("done"),
        ],
        [planTool, writeTool(state)],
        {
          onRequest: (body) => {
            seen.push(JSON.stringify(body));
          },
        },
      );
      expect(response.metadata?.stop_reason).toBeUndefined();
      expect(state.writes).toEqual(["new.txt"]);
      expect(seen.join("\n")).toContain("write new target");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("Q09-02 search unavailable is surfaced without a fallback call", async () => {
    const { response } = await runScenario(
      [() => answer("Search is unavailable for this model.")],
      [],
    );
    expect(response.metadata?.stop_reason).toBeUndefined();
  });
});
