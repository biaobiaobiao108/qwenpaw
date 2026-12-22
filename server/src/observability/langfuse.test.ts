import { describe, expect, test } from "bun:test";
import {
  LangfuseClient,
  clearCurrentTrace,
  currentGenerationKwargs,
  getCurrentTrace,
  isLangfuseEnabled,
  openAgentTraceScope,
  recordGeneration,
  runWithToolSpan,
  truncateForLangfuse,
  wrapToolWithLangfuseSpan,
} from "./langfuse.ts";

interface Captured {
  url: string;
  auth: string | null;
  batch: Array<{ type: string; body: Record<string, unknown> }>;
}

function fakeClient(captured: Captured[]): LangfuseClient {
  return new LangfuseClient({
    publicKey: "pk-test",
    secretKey: "sk-test",
    host: "https://langfuse.example.test",
    version: "2.3.2b1",
    fetchFn: (async (
      url: unknown,
      init?: { headers?: Record<string, string>; body?: string },
    ) => {
      const body = JSON.parse(init?.body ?? "{}") as {
        batch: Captured["batch"];
      };
      captured.push({
        url: String(url),
        auth: init?.headers?.["authorization"] ?? null,
        batch: body.batch,
      });
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch,
  });
}

describe("langfuse observability", () => {
  test("disabled without secret key", () => {
    expect(isLangfuseEnabled({})).toBe(false);
    expect(isLangfuseEnabled({ LANGFUSE_SECRET_KEY: "sk" })).toBe(true);
  });

  test("openAgentTraceScope emits trace+span, sets current trace, restores after", async () => {
    clearCurrentTrace();
    const captured: Captured[] = [];
    const client = fakeClient(captured);
    const scope = await openAgentTraceScope({
      traceId: "t1",
      name: "qwenpaw.agent.react_loop",
      metadata: { session_id: "s1", user_id: "u1", channel: "console" },
      input: { query: "hi", messages_count: 1 },
      clientFactory: () => client,
    });
    const current = getCurrentTrace();
    expect(current?.traceId).toBe("t1");
    expect(current?.parentObservationId).toBeTruthy();
    expect(currentGenerationKwargs("gpt-4o")).toEqual({
      trace_id: "t1",
      name: "llm.gpt-4o",
      metadata: {
        session_id: "s1",
        user_id: "u1",
        channel: "console",
        langfuse_observation_kind: "llm",
      },
      parent_observation_id: current?.parentObservationId,
    });
    await scope.close(null);
    expect(getCurrentTrace()).toBeNull();
    expect(captured).toHaveLength(1);
    expect(captured[0]?.url).toBe(
      "https://langfuse.example.test/api/public/ingestion",
    );
    expect(captured[0]?.auth).toBe(`Basic ${btoa("pk-test:sk-test")}`);
    const types = (captured[0]?.batch ?? []).map((e) => e.type);
    expect(types).toEqual(["trace-create", "span-create", "span-update"]);
    const spanUpdate = captured[0]?.batch[2]?.body;
    expect(spanUpdate?.["output"]).toEqual({ status: "success" });
  });

  test("error close marks span ERROR with status message", async () => {
    clearCurrentTrace();
    const captured: Captured[] = [];
    const client = fakeClient(captured);
    const scope = await openAgentTraceScope({
      traceId: "t2",
      name: "qwenpaw.agent.react_loop",
      metadata: {},
      clientFactory: () => client,
    });
    await scope.close(new Error("boom"));
    const update = captured[0]?.batch[2]?.body;
    expect(update?.["level"]).toBe("ERROR");
    expect(update?.["statusMessage"]).toBe("boom");
    expect(update?.["output"]).toEqual({ status: "error" });
  });

  test("tool span records output texts and truncates long text", async () => {
    clearCurrentTrace();
    const captured: Captured[] = [];
    const client = fakeClient(captured);
    const scope = await openAgentTraceScope({
      traceId: "t3",
      name: "qwenpaw.agent.react_loop",
      metadata: { session_id: "s1" },
      clientFactory: () => client,
    });
    const long = "x".repeat(9000);
    const out = await runWithToolSpan(
      "shell",
      { command: "ls" },
      { tool_call_id: null },
      async () => long,
      () => client,
    );
    expect(out).toBe(long);
    await scope.close(null);
    const types = (captured[0]?.batch ?? []).map((e) => e.type);
    expect(types).toContain("tool-create");
    expect(types).toContain("tool-update");
    const update = (captured[0]?.batch ?? []).find(
      (e) => e.type === "tool-update",
    )?.body;
    const content = (update?.["output"] as { content: string[] }).content;
    expect(content[0]).toContain("[truncated 808 chars]");
    expect(truncateForLangfuse("short")).toBe("short");
  });

  test("tool span error rethrows after recording ERROR", async () => {
    clearCurrentTrace();
    const captured: Captured[] = [];
    const client = fakeClient(captured);
    const scope = await openAgentTraceScope({
      traceId: "t4",
      name: "qwenpaw.agent.react_loop",
      metadata: {},
      clientFactory: () => client,
    });
    await expect(
      runWithToolSpan(
        "shell",
        {},
        null,
        async () => {
          throw new Error("tool failed");
        },
        () => client,
      ),
    ).rejects.toThrow("tool failed");
    await scope.close(null);
    const update = (captured[0]?.batch ?? []).find(
      (e) => e.type === "tool-update",
    )?.body;
    expect(update?.["level"]).toBe("ERROR");
    expect(update?.["statusMessage"]).toBe("tool failed");
  });

  test("wrapToolWithLangfuseSpan passes through outside a trace", async () => {
    clearCurrentTrace();
    const wrapped = wrapToolWithLangfuseSpan({
      name: "echo",
      description: "echo",
      parameters: {},
      execute: async (input) => `got:${String(input["v"])}`,
    });
    expect(await wrapped.execute({ v: 1 }, {})).toBe("got:1");
  });

  test("recordGeneration emits generation-create under current trace", async () => {
    clearCurrentTrace();
    const captured: Captured[] = [];
    const client = fakeClient(captured);
    const scope = await openAgentTraceScope({
      traceId: "t5",
      name: "qwenpaw.agent.react_loop",
      metadata: {},
      clientFactory: () => client,
    });
    recordGeneration({
      model: "gpt-4o",
      input: [{ role: "user", content: "hi" }],
      output: "hello",
      usage: { inputTokens: 3, outputTokens: 2 },
      startTime: new Date(),
      clientFactory: () => client,
    });
    await scope.close(null);
    const gen = (captured[0]?.batch ?? []).find(
      (e) => e.type === "generation-create",
    )?.body;
    expect(gen?.["name"]).toBe("llm.gpt-4o");
    expect(gen?.["model"]).toBe("gpt-4o");
    expect(gen?.["usageDetails"]).toEqual({ input: 3, output: 2 });
    expect(gen?.["traceId"]).toBe("t5");
  });

  test("no client factory and disabled env yields noop scope without trace", async () => {
    clearCurrentTrace();
    const saved = process.env["LANGFUSE_SECRET_KEY"];
    delete process.env["LANGFUSE_SECRET_KEY"];
    try {
      const scope = await openAgentTraceScope({
        traceId: "t6",
        name: "x",
        metadata: {},
      });
      expect(getCurrentTrace()).toBeNull();
      await scope.close(null);
    } finally {
      if (saved !== undefined) process.env["LANGFUSE_SECRET_KEY"] = saved;
    }
  });
});
