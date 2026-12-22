import { describe, expect, test } from "bun:test";
import {
  ToolGuardEngine,
  type BaseToolGuardian,
} from "../security/tool-guard/engine.ts";
import {
  GuardFinding,
  ToolGuardResult,
  type GuardSeverity,
} from "../security/tool-guard/models.ts";
import {
  GuardedFunctionTool,
  strictInfoGuardResult,
  withNoRetryInstruction,
  type ApprovalServiceLike,
} from "./tool-guard.ts";

function finding(severity: GuardSeverity, ruleId = "R1"): GuardFinding {
  return new GuardFinding({
    id: "f1",
    rule_id: ruleId,
    category: "resource_abuse",
    severity,
    title: "t",
    description: "risky thing",
    tool_name: "shell",
  });
}

function guardian(
  name: string,
  findings: GuardFinding[],
  alwaysRun = false,
): BaseToolGuardian {
  return {
    name,
    alwaysRun,
    guard: () => findings,
  };
}

function fakeApprovalService(decision: "approved" | "denied" | "timeout") {
  const calls: Array<Record<string, unknown>> = [];
  const svc: ApprovalServiceLike = {
    async cancelStalePendingForToolCall() {
      calls.push({ op: "cancelStale" });
    },
    async createPending(args) {
      calls.push({ op: "create", tool_name: args.tool_name });
      return {
        request_id: "req-123456789",
        severity: args.result.maxSeverity,
      };
    },
    async waitForApproval() {
      return decision;
    },
  };
  return { svc, calls };
}

describe("GuardedFunctionTool", () => {
  test("bypass when no agent bound", async () => {
    const tool = new GuardedFunctionTool({ name: "shell" });
    const decision = await tool.checkPermissions({});
    expect(decision.behavior).toBe("allow");
    expect(decision.message).toContain("BYPASS");
  });

  test("session approval_level override to off allows without engine", async () => {
    const engine = new ToolGuardEngine({
      enabled: true,
      guardians: [guardian("g", [finding("CRITICAL")])],
    });
    const tool = new GuardedFunctionTool({
      name: "shell",
      agentId: "a1",
      requestContext: { approval_level: "off" },
      engine,
    });
    const decision = await tool.checkPermissions({});
    expect(decision.behavior).toBe("allow");
    expect(decision.message).toContain("OFF");
  });

  test("denied list denies with no-retry instruction", async () => {
    const prior = process.env["QWENPAW_TOOL_GUARD_DENIED_TOOLS"];
    process.env["QWENPAW_TOOL_GUARD_DENIED_TOOLS"] = "shell";
    try {
      const engine = new ToolGuardEngine({ enabled: true, guardians: [] });
      const tool = new GuardedFunctionTool({
        name: "shell",
        agentId: "a1",
        engine,
      });
      const decision = await tool.checkPermissions({});
      expect(decision.behavior).toBe("deny");
      expect(decision.message).toContain("permanently blocked");
      expect(decision.message).toContain("Do not retry");
    } finally {
      if (prior === undefined)
        delete process.env["QWENPAW_TOOL_GUARD_DENIED_TOOLS"];
      else process.env["QWENPAW_TOOL_GUARD_DENIED_TOOLS"] = prior;
    }
  });

  test("auto level with no findings allows; unguarded tool runs only always-run guardians", async () => {
    const engine = new ToolGuardEngine({
      enabled: true,
      guardians: [guardian("g", [finding("HIGH")])],
    });
    const tool = new GuardedFunctionTool({
      name: "unknown_tool",
      agentId: "a1",
      engine,
      approvalLevelForAgent: () => "auto",
    });
    const decision = await tool.checkPermissions({});
    expect(decision.message).toBe("Tool guard: no findings.");
    expect(decision.behavior).toBe("allow");

    const alwaysEngine = new ToolGuardEngine({
      enabled: true,
      guardians: [guardian("always", [finding("HIGH")], true)],
    });
    const { svc } = fakeApprovalService("approved");
    const tool2 = new GuardedFunctionTool({
      name: "unknown_tool",
      agentId: "a1",
      engine: alwaysEngine,
      approvalService: svc,
      approvalLevelForAgent: () => "auto",
    });
    const decision2 = await tool2.checkPermissions({});
    expect(decision2.behavior).toBe("allow");
    expect(decision2.message).toContain("Approved by user");
  });

  test("strict synthesizes INFO finding and asks; denied by user maps to DENY", async () => {
    const { svc } = fakeApprovalService("denied");
    const tool = new GuardedFunctionTool({
      name: "shell",
      agentId: "a1",
      engine: new ToolGuardEngine({ enabled: true, guardians: [] }),
      approvalService: svc,
      requestContext: { approval_level: "strict" },
    });
    const decision = await tool.checkPermissions({ command: "ls" });
    expect(decision.behavior).toBe("deny");
    expect(decision.message).toContain("User denied");
    expect(decision.message).toContain("STRICT");
  });

  test("smart auto-allows LOW, asks on HIGH", async () => {
    const lowEngine = new ToolGuardEngine({
      enabled: true,
      guardians: [guardian("g", [finding("LOW")])],
    });
    const lowTool = new GuardedFunctionTool({
      name: "execute_shell_command",
      agentId: "a1",
      engine: lowEngine,
      requestContext: { approval_level: "smart" },
    });
    const low = await lowTool.checkPermissions({});
    expect(low.behavior).toBe("allow");
    expect(low.message).toContain("SMART");

    const { svc } = fakeApprovalService("timeout");
    const highTool = new GuardedFunctionTool({
      name: "execute_shell_command",
      agentId: "a1",
      engine: new ToolGuardEngine({
        enabled: true,
        guardians: [guardian("g", [finding("HIGH")])],
      }),
      approvalService: svc,
      requestContext: { approval_level: "smart" },
    });
    const high = await highTool.checkPermissions({});
    expect(high.behavior).toBe("deny");
    expect(high.message).toContain("timed out");
  });

  test("auto-denied rule denies without approval", async () => {
    const engine = new ToolGuardEngine({
      enabled: true,
      guardians: [
        guardian("g", [
          finding("CRITICAL", "SAFETY_CHECKS_DESTRUCTIVE_COMMAND"),
        ]),
      ],
    });
    const tool = new GuardedFunctionTool({
      name: "execute_shell_command",
      agentId: "a1",
      engine,
      requestContext: { approval_level: "auto" },
    });
    const decision = await tool.checkPermissions({});
    expect(decision.behavior).toBe("deny");
    expect(decision.message).toContain("flagged");
  });

  test("JEV with assessor: needs_approval=false allows, true asks", async () => {
    const engine = new ToolGuardEngine({ enabled: true, guardians: [] });
    const allowTool = new GuardedFunctionTool({
      name: "read_file",
      agentId: "a1",
      engine,
      requestContext: { approval_level: "jev" },
      assessToolCall: async () => ({
        needsApproval: false,
        reason: "read-only",
      }),
    });
    const allowed = await allowTool.checkPermissions({ path: "/tmp/x" });
    expect(allowed.behavior).toBe("allow");
    expect(allowed.message).toBe("read-only");

    const { svc } = fakeApprovalService("approved");
    const askTool = new GuardedFunctionTool({
      name: "read_file",
      agentId: "a1",
      engine,
      approvalService: svc,
      requestContext: { approval_level: "jev" },
      assessToolCall: async () => ({
        needsApproval: true,
        reason: "sensitive",
      }),
    });
    const asked = await askTool.checkPermissions({ path: "/etc/passwd" });
    expect(asked.behavior).toBe("allow");
    expect(asked.message).toContain("Approved by user");
  });

  test("strict info result shape and no-retry suffix", () => {
    const result = strictInfoGuardResult("shell", { command: "ls" });
    expect(result.maxSeverity).toBe("INFO");
    expect(result.findings[0]?.rule_id).toBe("strict_mode");
    expect(withNoRetryInstruction("body")).toContain("body\n\n");
    const empty = new ToolGuardResult({ tool_name: "x", params: {} });
    expect(empty.maxSeverity).toBe("SAFE");
    expect(empty.isSafe).toBe(true);
  });
});
