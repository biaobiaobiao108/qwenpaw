import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILTIN_PROVIDERS } from "../../providers/provider-catalog.ts";
import { textMsg } from "../../agentscope/message.ts";
import { Toolkit } from "../../agentscope/toolkit.ts";
import { AgentLoop } from "../../agentscope/agent-loop.ts";
import type { AgentScopeEvent } from "../../runtime/envelope.ts";
import {
  CORE_DIRECT_TOOLS,
  DEFERRABLE_BUILTIN_TOOLS,
} from "../../agentscope/tool-search.ts";
import {
  buildBuiltinToolRegistry,
  buildToolkit,
  listWorkspaceTools,
  resolveConfigGates,
} from "./index.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-toolkit-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("builtin tool catalog", () => {
  test("registry contains every ported descriptor", () => {
    const registry = buildBuiltinToolRegistry();
    for (const name of [
      "read_file",
      "write_file",
      "edit_file",
      "append_file",
      "grep_search",
      "glob_search",
      "get_current_time",
      "set_user_timezone",
      "get_token_usage",
    ]) {
      expect(registry.has(name)).toBe(true);
    }
    expect(registry.get("append_file")?.enabled_by_default).toBe(false);
    expect(registry.get("read_file")?.governance.policy_name).toBe("Read");
    expect(
      registry.get("grep_search")?.metadata.decision_model_local_read,
    ).toBe(true);
  });

  test("default toolkit excludes append_file, sorted by name", () => {
    const toolkit = buildToolkit({ registry: buildBuiltinToolRegistry() });
    const names = toolkit.list().map((t) => t.name);
    expect(names).not.toContain("append_file");
    expect(names).toEqual([...names].sort());
    expect(toolkit.get("read_file")).toBeDefined();
  });

  test("config gates: deny disables, explicit enable opts in", () => {
    const registry = buildBuiltinToolRegistry();
    const denied = resolveConfigGates(registry, {
      read_file: { enabled: false },
    });
    expect(denied.denied.has("read_file")).toBe(true);
    expect(denied.allowed).toBeNull();

    const opted = resolveConfigGates(registry, {
      append_file: { enabled: true },
    });
    expect(opted.allowed?.has("append_file")).toBe(true);
    expect(opted.allowed?.has("read_file")).toBe(true);

    const tools = listWorkspaceTools({
      registry,
      hasAgentConfig: true,
      builtinToolsConfig: { read_file: { enabled: false } },
    });
    expect(tools.map((t) => t.name)).not.toContain("read_file");
  });

  test("subagent whitelist: empty denies all, list restricts", () => {
    const registry = buildBuiltinToolRegistry();
    expect(listWorkspaceTools({ registry, subagentAllowedTools: [] })).toEqual(
      [],
    );
    const tools = listWorkspaceTools({
      registry,
      subagentAllowedTools: ["read_file", "grep_search"],
    });
    expect(tools.map((t) => t.name).sort()).toEqual([
      "grep_search",
      "read_file",
    ]);
  });

  test("built toolkit tools execute against ctx workspace", async () => {
    const toolkit = buildToolkit({ registry: buildBuiltinToolRegistry() });
    const write = toolkit.get("write_file")!;
    const read = toolkit.get("read_file")!;
    const ctx = { workspaceDir: dir };
    expect(
      await write.execute({ file_path: "a.txt", content: "hello" }, ctx),
    ).toContain("Wrote 5 bytes");
    expect(await read.execute({ file_path: "a.txt" }, ctx)).toBe("hello");
  });
});

describe("AgentLoop tool context", () => {
  test("tools receive the loop toolkit via ctx.toolkit", async () => {
    const openai = BUILTIN_PROVIDERS.find((p) => p.id === "openai")!;
    let seenToolkitName: string | undefined;
    const toolkit = new Toolkit().register({
      name: "probe",
      description: "probe ctx",
      parameters: { type: "object", properties: {} },
      execute: (_input, ctx) => {
        seenToolkitName = ctx.toolkit?.get("probe")?.name;
        return "ok";
      },
    });
    const sse = [
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"probe","arguments":"{}"}}]}}]}',
      "data: [DONE]",
      "",
      'data: {"choices":[{"delta":{"content":"done"}}]}',
      "data: [DONE]",
      "",
    ].join("\n\n");
    let call = 0;
    const fetchFn = (async () => {
      call += 1;
      const body =
        call === 1
          ? sse.split("data: [DONE]")[0] + "data: [DONE]\n\n"
          : 'data: {"choices":[{"delta":{"content":"done"}}]}\n\ndata: [DONE]\n\n';
      return new Response(body, {
        headers: { "content-type": "text/event-stream" },
      });
    }) as unknown as typeof fetch;
    const loop = new AgentLoop({
      preset: openai,
      apiKey: "sk-test",
      model: "gpt-5",
      toolkit,
      fetchFn,
    });
    const events: AgentScopeEvent[] = [];
    for await (const ev of loop.replyStream([textMsg("user", "hi")])) {
      events.push(ev as AgentScopeEvent);
    }
    expect(seenToolkitName).toBe("probe");
    expect(events.some((e) => e.type === "REPLY_END")).toBe(true);
  });
});

import { activateF1ExplorationTool } from "./mail-f1.ts";
import { migrationCompatTools } from "./migration-compatibility.ts";
import { BUILTIN_TOOL_DEF_MAP as DEF_MAP } from "./index.ts";

describe("migration compat stubs", () => {
  test("all return the removed-context JSON error", async () => {
    for (const tool of migrationCompatTools) {
      const out = await tool.execute({}, {});
      expect(typeof out).toBe("string");
      expect(JSON.parse(out as string)).toEqual({
        ok: false,
        error: "RuntimeError: portability adaptation was removed",
      });
    }
  });

  test("registered disabled by default with self-authorizing metadata", () => {
    const registry = buildBuiltinToolRegistry();
    const desc = registry.get("migration_compat_inspect");
    expect(desc?.enabled_by_default).toBe(false);
    expect(desc?.metadata.self_authorizing_request_opt_in).toBe(true);
    expect(desc?.ui.display_to_user).toBe(false);
    expect(DEF_MAP.get("migration_compat_inspect")).toBeDefined();
  });
});

describe("activate_f1_exploration_mode", () => {
  test("no session returns the failure text", async () => {
    const out = await activateF1ExplorationTool({}, {});
    expect(out.startsWith("Failed to activate F1 Exploration Mode:")).toBe(
      true,
    );
  });

  test("session without seam does not pretend activation", async () => {
    const out = await activateF1ExplorationTool({}, { sessionId: "s1" });
    expect(out.startsWith("Failed to activate F1 Exploration Mode:")).toBe(
      true,
    );
  });

  test("session with seam activates and returns guidance", async () => {
    const seen: string[] = [];
    const out = await activateF1ExplorationTool(
      {},
      {
        sessionId: "sess-9",
        activateF1Exploration: (id) => {
          seen.push(id);
        },
      },
    );
    expect(seen).toEqual(["sess-9"]);
    expect(out.startsWith("F1 Exploration Mode is active.")).toBe(true);
    expect(out).toContain("Analyze first");
  });
});

describe("builtin tool classification", () => {
  test("every builtin tool is direct or explicitly deferrable", () => {
    for (const name of DEF_MAP.keys()) {
      const direct = CORE_DIRECT_TOOLS.has(name);
      const deferrable = DEFERRABLE_BUILTIN_TOOLS.has(name);
      expect([direct, deferrable]).toEqual(
        direct ? [true, false] : [false, true],
      );
    }
    for (const name of DEFERRABLE_BUILTIN_TOOLS) {
      expect(DEF_MAP.has(name)).toBe(true);
    }
  });
});
