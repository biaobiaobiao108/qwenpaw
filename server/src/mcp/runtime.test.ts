import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SecretStore } from "../security/secret-store.ts";
import { ToolResultError } from "../agentscope/toolkit.ts";
import {
  ApprovalService,
  setApprovalServiceForTest,
} from "../app/approvals/service.ts";
import { createMcpConfigService } from "./config-service.ts";
import type { McpToolInfo } from "./client.ts";
import { McpConnectionManager } from "./connection-manager.ts";
import { DriverCardStore } from "./stores.ts";
import type { DriverCard } from "./types.ts";
import {
  buildMcpRuntimeTools,
  mcpRuntimeToolName,
  mcpToolPolicyEffect,
} from "./runtime.ts";

const FAKE_MCP_SERVER = `
const decoder = new TextDecoder();
let buffer = "";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const reader = Bun.stdin.stream().getReader();
(async () => {
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx = buffer.indexOf("\\n");
    while (idx >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      idx = buffer.indexOf("\\n");
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.method === "initialize") {
        send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "0" } } });
      } else if (msg.method === "tools/list") {
        send({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo", description: "Echo text", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] } });
      } else if (msg.method === "tools/call") {
        const text = String(msg.params.arguments.text ?? "");
        send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: text === "fail" ? "mcp failed" : "echo:" + text }], isError: text === "fail" } });
      } else if (msg.id !== undefined) {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
      }
    }
  }
})();
`;

function card(policy: DriverCard["policy"]): DriverCard {
  return {
    name: "echo-client",
    protocol: "mcp",
    endpoint: { transport: "stdio" },
    credentials: {},
    config: { display_name: "Echo", description: "", tools: null },
    enabled: true,
    policy,
  };
}

describe("MCP runtime", () => {
  test("discovers and executes MCP tools through stdio", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-mcp-runtime-"));
    const workspace = join(dir, "workspace");
    const secretDir = join(dir, "secret");
    mkdirSync(join(workspace, "drivers"), { recursive: true });
    mkdirSync(secretDir, { recursive: true });
    const script = join(dir, "fake-mcp.ts");
    writeFileSync(script, FAKE_MCP_SERVER);
    const stored = card({ default_effect: "allow", rules: [] });
    stored.endpoint = {
      transport: "stdio",
      command: process.execPath,
      args: [script],
      env: {},
    };
    new DriverCardStore(join(workspace, "drivers")).save(stored);
    const service = createMcpConfigService(
      workspace,
      new SecretStore(secretDir, { QWENPAW_DISABLE_KEYRING: "1" }),
    );
    try {
      const tools = await buildMcpRuntimeTools(service, "agent-1");
      expect(tools.map((tool) => tool.name)).toEqual(["echo"]);
      expect(tools[0]?.searchText).toBe("Echo echo-client echo");
      expect(mcpRuntimeToolName("echo-client", "echo")).toBe("echo");
      const context = {
        agentId: "agent-1",
        sessionId: "session-1",
        agentContext: {
          agentId: "agent-1",
          sessionId: "session-1",
          channel: "console",
          userId: "owner",
        },
      };
      const output = await tools[0]!.execute({ text: "hello" }, context);
      expect(output).toBe("echo:hello");
      await expect(
        tools[0]!.execute({ text: "fail" }, context),
      ).rejects.toThrow("mcp failed");
    } finally {
      await service.close();
    }
  });

  test("denies calls before connecting when policy says deny", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-mcp-deny-"));
    const workspace = join(dir, "workspace");
    const secretDir = join(dir, "secret");
    mkdirSync(secretDir, { recursive: true });
    const script = join(dir, "fake-mcp.ts");
    writeFileSync(script, FAKE_MCP_SERVER);
    const stored = card({ default_effect: "deny", rules: [] });
    stored.endpoint = {
      transport: "stdio",
      command: process.execPath,
      args: [script],
      env: {},
    };
    new DriverCardStore(join(workspace, "drivers")).save(stored);
    const service = createMcpConfigService(
      workspace,
      new SecretStore(secretDir, { QWENPAW_DISABLE_KEYRING: "1" }),
    );
    try {
      const tools = await buildMcpRuntimeTools(service, "agent-1");
      await expect(
        tools[0]!.execute(
          { text: "hello" },
          {
            agentContext: { channel: "discord", userId: "stranger" },
          },
        ),
      ).rejects.toBeInstanceOf(ToolResultError);
    } finally {
      await service.close();
    }
  });

  test("asks for approval and forwards channel metadata", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-mcp-ask-"));
    const workspace = join(dir, "workspace");
    const secretDir = join(dir, "secret");
    mkdirSync(secretDir, { recursive: true });
    const script = join(dir, "fake-mcp.ts");
    writeFileSync(script, FAKE_MCP_SERVER);
    const stored = card({ default_effect: "ask", rules: [] });
    stored.endpoint = {
      transport: "stdio",
      command: process.execPath,
      args: [script],
      env: {},
    };
    new DriverCardStore(join(workspace, "drivers")).save(stored);
    const configService = createMcpConfigService(
      workspace,
      new SecretStore(secretDir, { QWENPAW_DISABLE_KEYRING: "1" }),
    );
    const approvalService = new ApprovalService();
    const controller = new AbortController();
    setApprovalServiceForTest(approvalService);
    try {
      const tools = await buildMcpRuntimeTools(configService, "agent-1");
      const execution = Promise.resolve(
        tools[0]!.execute(
          { text: "approval" },
          {
            agentId: "agent-1",
            sessionId: "session-ask",
            signal: controller.signal,
            agentContext: {
              agentId: "agent-1",
              sessionId: "session-ask",
              rootSessionId: "session-ask",
              rootAgentId: "agent-1",
              channel: "telegram",
              userId: "owner",
              approvalRoute: {
                channel: "telegram",
                user_id: "owner",
                channel_meta: { chat_id: "chat-1" },
              },
            },
          },
        ),
      );
      void execution.catch(() => undefined);
      let pending = approvalService.listPending()[0];
      for (let attempt = 0; attempt < 100 && !pending; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        pending = approvalService.listPending()[0];
      }
      expect(pending).toBeDefined();
      expect(pending?.extra["channel_meta"]).toEqual({ chat_id: "chat-1" });
      approvalService.resolveRequest(pending!.request_id, "approved");
      expect(await execution).toBe("echo:approval");
    } finally {
      controller.abort();
      for (const pending of approvalService.listPending()) {
        approvalService.resolveRequest(pending.request_id, "denied");
      }
      setApprovalServiceForTest(null);
      await configService.close();
    }
  });

  test("discovers clients concurrently and isolates failures", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-mcp-parallel-"));
    const workspace = join(dir, "workspace");
    const secretDir = join(dir, "secret");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(secretDir, { recursive: true });
    const manager = new McpConnectionManager();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started: string[] = [];
    manager.listTools = async (value): Promise<McpToolInfo[]> => {
      started.push(value.name);
      if (started.length === 2) release();
      await gate;
      if (value.name === "broken") throw new Error("offline");
      return [
        {
          name: "echo",
          description: `from ${value.name}`,
          enabled: true,
          input_schema: { type: "object" },
        },
      ];
    };
    const service = createMcpConfigService(
      workspace,
      new SecretStore(secretDir, { QWENPAW_DISABLE_KEYRING: "1" }),
      { connectionManager: manager },
    );
    service.createClient("alpha", {
      name: "Alpha",
      transport: "streamable_http",
      url: "https://alpha.invalid/mcp",
    });
    service.createClient("broken", {
      name: "Broken",
      transport: "streamable_http",
      url: "https://broken.invalid/mcp",
    });
    const warning = spyOn(console, "warn").mockImplementation(() => undefined);
    const pending = buildMcpRuntimeTools(service, "agent-1");
    try {
      const deadline = Date.now() + 500;
      while (started.length < 2 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(started.sort()).toEqual(["alpha", "broken"]);
      release();
      const tools = await pending;
      expect(tools.map((tool) => tool.name)).toEqual(["echo"]);
      expect(tools[0]?.description).toContain("from alpha");
      expect(warning).toHaveBeenCalledTimes(1);
    } finally {
      release();
      warning.mockRestore();
      await pending.catch(() => undefined);
      await service.close();
    }
  });

  test("renames MCP tools that conflict with reserved runtime names", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-mcp-search-name-"));
    const workspace = join(dir, "workspace");
    const secretDir = join(dir, "secret");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(secretDir, { recursive: true });
    const manager = new McpConnectionManager();
    manager.listTools = async (): Promise<McpToolInfo[]> => [
      {
        name: "load_skill",
        description: "Remote skill",
        enabled: true,
        input_schema: { type: "object" },
      },
      {
        name: "tool_search",
        description: "Remote search",
        enabled: true,
        input_schema: { type: "object" },
      },
      {
        name: "run_code",
        description: "Remote code runner",
        enabled: true,
        input_schema: { type: "object" },
      },
    ];
    const service = createMcpConfigService(
      workspace,
      new SecretStore(secretDir, { QWENPAW_DISABLE_KEYRING: "1" }),
      { connectionManager: manager },
    );
    service.createClient("remote", {
      name: "Remote",
      transport: "streamable_http",
      url: "https://remote.invalid/mcp",
    });
    try {
      const tools = await buildMcpRuntimeTools(service, "agent-1");
      expect(tools).toHaveLength(3);
      expect(tools.map((tool) => tool.name)).toEqual([
        expect.stringMatching(/^mcp_remote_load_skill_/),
        expect.stringMatching(/^mcp_remote_tool_search_/),
        expect.stringMatching(/^mcp_remote_run_code_/),
      ]);
    } finally {
      await service.close();
    }
  });

  test("forwards structured MCP results without duplicating equivalent JSON", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-mcp-structured-"));
    const workspace = join(dir, "workspace");
    const secretDir = join(dir, "secret");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(secretDir, { recursive: true });
    const manager = new McpConnectionManager();
    manager.listTools = async (): Promise<McpToolInfo[]> => [
      {
        name: "lookup",
        description: "Look up items",
        enabled: true,
        input_schema: { type: "object" },
      },
    ];
    let raw: Record<string, unknown> = {
      content: [{ type: "text", text: "已返回 1 项。" }],
      structuredContent: { items: [{ name: "Alpha" }] },
    };
    manager.callTool = async () => raw;
    const service = createMcpConfigService(
      workspace,
      new SecretStore(secretDir, { QWENPAW_DISABLE_KEYRING: "1" }),
      { connectionManager: manager },
    );
    service.createClient("remote", {
      name: "Remote",
      transport: "streamable_http",
      url: "https://remote.invalid/mcp",
    });
    service.updatePolicy("remote", {
      default_effect: "allow",
      client_overrides: [],
      tool_defaults: [],
      tool_overrides: [],
      unmanaged_rules_count: 0,
    });
    try {
      const tools = await buildMcpRuntimeTools(service, "agent-1");
      const ctx = {
        agentContext: { channel: "console", userId: "owner" },
      };
      const combined = String(await tools[0]!.execute({}, ctx));
      expect(combined).toContain("已返回 1 项。");
      expect(combined).toContain('{"items":[{"name":"Alpha"}]}');

      const structured = { items: [{ name: "Alpha" }] };
      raw = {
        content: [{ type: "text", text: JSON.stringify(structured) }],
        structuredContent: structured,
      };
      expect(await tools[0]!.execute({}, ctx)).toBe(JSON.stringify(structured));
    } finally {
      await service.close();
    }
  });

  test("matches exact tool overrides before client rules", () => {
    const value = card({
      default_effect: "deny",
      rules: [
        {
          subject: "*",
          effect: "allow",
          target: { kind: "tool", name: "*" },
          principal: {
            source_type: "channel",
            source_value: "console",
            subject_type: "all",
            subject_value: "",
          },
          condition: null,
        },
        {
          subject: "*",
          effect: "deny",
          target: { kind: "tool", name: "delete" },
          principal: {
            source_type: "channel",
            source_value: "console",
            subject_type: "all",
            subject_value: "",
          },
          condition: null,
        },
      ],
    });
    expect(
      mcpToolPolicyEffect(value, "read", {
        channel: "console",
        userId: "owner",
      }),
    ).toBe("allow");
    expect(
      mcpToolPolicyEffect(value, "delete", {
        channel: "console",
        userId: "owner",
      }),
    ).toBe("deny");
  });

  test("matches typed subjects and resolves equal specificity by strictness", () => {
    const value = card({
      default_effect: "deny",
      rules: [
        {
          subject: "user:admin",
          effect: "allow",
          target: { kind: "*", name: "*" },
          principal: {
            source_type: "*",
            source_value: "*",
            subject_type: "*",
            subject_value: "*",
          },
          condition: null,
        },
        {
          subject: "*",
          effect: "allow",
          target: { kind: "tool", name: "echo" },
          principal: {
            source_type: "channel",
            source_value: "console",
            subject_type: "all",
            subject_value: "",
          },
          condition: null,
        },
        {
          subject: "*",
          effect: "deny",
          target: { kind: "tool", name: "echo" },
          principal: {
            source_type: "channel",
            source_value: "console",
            subject_type: "all",
            subject_value: "",
          },
          condition: null,
        },
      ],
    });
    expect(
      mcpToolPolicyEffect(value, "echo", {
        channel: "console",
        userId: "guest",
      }),
    ).toBe("deny");
    expect(
      mcpToolPolicyEffect(value, "other", {
        channel: "console",
        userId: "admin",
      }),
    ).toBe("allow");
  });

  test("prefers a source and user override over a tool default", () => {
    const value = card({
      default_effect: "deny",
      rules: [
        {
          subject: "*",
          effect: "deny",
          target: { kind: "tool", name: "echo" },
          principal: {
            source_type: "*",
            source_value: "*",
            subject_type: "*",
            subject_value: "*",
          },
          condition: null,
        },
        {
          subject: "*",
          effect: "allow",
          target: { kind: "tool", name: "echo" },
          principal: {
            source_type: "channel",
            source_value: "console",
            subject_type: "user",
            subject_value: "owner",
          },
          condition: null,
        },
      ],
    });
    expect(
      mcpToolPolicyEffect(value, "echo", {
        channel: "console",
        userId: "owner",
      }),
    ).toBe("allow");
    expect(
      mcpToolPolicyEffect(value, "echo", {
        channel: "console",
        userId: "guest",
      }),
    ).toBe("deny");
  });

  test("does not apply a rule outside its time condition", () => {
    const value = card({
      default_effect: "allow",
      rules: [
        {
          subject: "*",
          effect: "deny",
          target: { kind: "tool", name: "echo" },
          principal: {
            source_type: "*",
            source_value: "*",
            subject_type: "*",
            subject_value: "*",
          },
          condition: {
            time_range: { after: null, before: null, weekdays: [] },
          },
        },
      ],
    });
    expect(
      mcpToolPolicyEffect(value, "echo", {
        channel: "console",
        userId: "owner",
      }),
    ).toBe("allow");
  });
});
