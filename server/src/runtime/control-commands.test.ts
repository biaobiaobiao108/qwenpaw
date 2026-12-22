// Ported subsets of the Python control-command tests.
import { describe, expect, test } from "bun:test";
import { ApprovalService } from "../app/approvals/service.ts";
import {
  GuardFinding,
  ToolGuardResult,
} from "../security/tool-guard/models.ts";
import { HookContext } from "./hooks.ts";
import { SlashCommandRegistry } from "./slash-command-registry.ts";
import { collectControlCommandSpecs } from "./builtin-commands.ts";
import {
  ApprovalCommandHandler,
  ApproveCommandHandler,
  DenyCommandHandler,
} from "./commands/control/approval-handler.ts";
import {
  BaseControlCommandHandler,
  type ControlContext,
} from "./commands/control/base.ts";
import { ControlCommandRegistry } from "./commands/control/registry.ts";
import { ShellLocalCommandHandler } from "./commands/control/shell-handler.ts";
import { StopCommandHandler } from "./commands/control/stop-handler.ts";
import { ControlCommandState } from "./control-state.ts";
import { CheckpointError } from "../checkpoints/models.ts";
import { msgText } from "../agentscope/message.ts";

class EchoHandler extends BaseControlCommandHandler {
  readonly commandName = "/echo";
  override readonly description = "echo args";
  override async handle(context: ControlContext): Promise<string> {
    return `args=${JSON.stringify(context.args)}`;
  }
}

function workspaceFake(over: Record<string, unknown> = {}) {
  return {
    chatManager: {
      getChatIdBySession: async () => "chat-1",
      setShellBackend: async () => true,
    },
    taskTracker: { requestStop: async () => true },
    channelManager: { clearQueue: async () => 2 },
    ...over,
  };
}

function ctrlCtx(over: Partial<ControlContext> = {}): ControlContext {
  return {
    workspace: workspaceFake(),
    payload: { channel: "console", user_id: "u1" },
    channel: { channel: "console" },
    sessionId: "s1",
    userId: "u1",
    agentId: "agent-A",
    args: {},
    ...over,
  };
}

async function makePending(
  svc: ApprovalService,
  over: Record<string, unknown> = {},
) {
  const result = new ToolGuardResult({
    tool_name: "Bash",
    params: {},
    findings: [
      new GuardFinding({
        id: "1",
        rule_id: "R",
        category: "command_injection",
        severity: "HIGH",
        title: "t",
        description: "d",
        tool_name: "Bash",
      }),
    ],
  });
  return svc.createPending({
    session_id: "s1",
    root_session_id: "s1",
    owner_agent_id: "agent-A",
    user_id: "u1",
    channel: "console",
    agent_id: "agent-A",
    tool_name: "Bash",
    result,
    ...over,
  } as Parameters<ApprovalService["createPending"]>[0]);
}

describe("ControlCommandRegistry", () => {
  test("register/owner/unregister with occupancy", () => {
    const reg = new ControlCommandRegistry();
    const h = new EchoHandler();
    reg.registerCommand(h, "core");
    expect(reg.commandOwner("echo")).toBe("core");
    expect(reg.commandOwner("/ECHO")).toBe("core");
    expect(reg.isControlCommand("/echo hello")).toBe(true);
    expect(reg.isControlCommand("hello")).toBe(false);
    expect(() => reg.registerCommand(new EchoHandler(), "plugin-9")).toThrow(
      /core/,
    );
    expect(reg.unregisterCommand("echo", { owner: "plugin-9" })).toBe(false);
    expect(reg.unregisterCommand("/echo", { expected: h })).toBe(true);
    expect(reg.isControlCommand("/echo")).toBe(false);
  });

  test("parse_args approval and key=value forms", () => {
    const reg = new ControlCommandRegistry();
    expect(
      reg.parseArgs("/approval approve abc --pattern", "/approval"),
    ).toEqual({
      _raw_args: "approve abc --pattern",
      action: "approve",
      pattern: true,
      request_id: "abc",
    });
    expect(reg.parseArgs("/approval list --all", "/approval")["all"]).toBe(
      true,
    );
    expect(
      reg.parseArgs("/approval deny abc because reasons", "/approval"),
    ).toEqual({
      _raw_args: "deny abc because reasons",
      action: "deny",
      request_id: "abc",
      reason: "because reasons",
    });
    expect(reg.parseArgs("/stop session=xyz other=1 bare", "/stop")).toEqual({
      _raw_args: "session=xyz other=1 bare",
      session: "xyz",
      other: "1",
    });
  });

  test("dispatch sets args; checkpoint error and handler error mapped", async () => {
    const reg = new ControlCommandRegistry();
    reg.registerCommand(new EchoHandler());
    const ctx = ctrlCtx();
    expect(await reg.handleControlCommand("/echo a=1", ctx)).toContain(
      '"a":"1"',
    );
    await expect(reg.handleControlCommand("/nope", ctrlCtx())).rejects.toThrow(
      /Unknown control command/,
    );

    class CpBoom extends BaseControlCommandHandler {
      readonly commandName = "/cp";
      override async handle(_c: ControlContext): Promise<string> {
        void _c;
        throw new CheckpointError("bad checkpoint");
      }
    }
    class Boom extends BaseControlCommandHandler {
      readonly commandName = "/boom";
      override async handle(_c: ControlContext): Promise<string> {
        void _c;
        throw new Error("kaput");
      }
    }
    reg.registerCommand(new CpBoom());
    reg.registerCommand(new Boom());
    expect(await reg.handleControlCommand("/cp", ctrlCtx())).toBe(
      "**Checkpoint error**\n\nbad checkpoint",
    );
    expect(await reg.handleControlCommand("/boom", ctrlCtx())).toBe(
      "**Command Failed**\n\nkaput",
    );
  });
});

describe("stop and shell-local handlers", () => {
  test("stop reports stopped + cleared", async () => {
    const h = new StopCommandHandler();
    const out = await h.handle(ctrlCtx({ args: {} }));
    expect(out).toContain("Task Stopped");
    expect(out).toContain(
      "running task stopped and 2 queued message(s) cleared",
    );
  });
  test("stop with no chat", async () => {
    const h = new StopCommandHandler();
    const ctx = ctrlCtx({
      workspace: workspaceFake({
        chatManager: {
          getChatIdBySession: async () => null,
          setShellBackend: async () => true,
        },
      }),
    });
    expect(await h.handle(ctx)).toContain("No Active Task");
  });
  test("shell-local requires identified conversation", async () => {
    const h = new ShellLocalCommandHandler();
    expect(await h.handle(ctrlCtx({ payload: {} }))).toContain(
      "requires an identified conversation",
    );
    expect(await h.handle(ctrlCtx())).toContain("now uses the local shell");
  });
});

describe("approval handler", () => {
  test("approve queue head, resolution recorded, shorthands", async () => {
    const svc = new ApprovalService();
    const h = new ApprovalCommandHandler(svc);
    const pending = await makePending(svc);
    const ctx = ctrlCtx({ args: { action: "approve" } });
    const out = await h.handle(ctx);
    expect(out).toContain("工具已批准");
    expect(ctx.approvalResolution?.outcome).toBe("approved");
    expect(ctx.approvalResolution?.toolName).toBe("Bash");
    expect(await pending.waitDecision()).toBe("approved");

    const p2 = await makePending(svc);
    const deny = new DenyCommandHandler(svc);
    const ctx2 = ctrlCtx({
      args: { _raw_args: `${p2.request_id} not convinced` },
    });
    expect(await deny.handle(ctx2)).toContain("工具已拒绝");
    expect(await p2.waitDecision()).toBe("denied");

    const p3 = await makePending(svc);
    const approve = new ApproveCommandHandler(svc);
    const ctx3 = ctrlCtx({ args: { _raw_args: `--pattern ${p3.request_id}` } });
    expect(await approve.handle(ctx3)).toContain("工具已批准");
    expect(p3.scope).toBe("similar");
  });

  test("unknown request, foreign agent, list visibility", async () => {
    const svc = new ApprovalService();
    const h = new ApprovalCommandHandler(svc);
    const ctx = ctrlCtx({ args: { action: "approve", request_id: "missing" } });
    expect(await h.handle(ctx)).toContain("审批请求不存在");
    expect(ctx.approvalResolution?.outcome).toBe("unavailable");

    await makePending(svc);
    const foreign = ctrlCtx({
      agentId: "agent-B",
      args: { action: "approve" },
    });
    // queue head for agent-B finds nothing visible (agent policy)
    expect(await h.handle(foreign)).toContain("无待审批工具");

    const listCtx = ctrlCtx({ args: { action: "list" } });
    const listed = await h.handle(listCtx);
    expect(listed).toContain("待审批工具列表");
    expect(listed).toContain("Bash");
    const cancelCtx = ctrlCtx({ args: { action: "cancel" } });
    expect(await h.handle(cancelCtx)).toContain("缺少参数");
  });

  test("control adapter binds resolution into channel state", async () => {
    const svc = new ApprovalService();
    const reg = new ControlCommandRegistry();
    reg.registerCommand(new ApprovalCommandHandler(svc));
    const specs = collectControlCommandSpecs(reg);
    const slash = new SlashCommandRegistry();
    for (const s of specs) slash.register(s);
    const pending = await makePending(svc);
    const state = new ControlCommandState({
      commandRequestId: "cmd-1",
      channelKey: "console",
      instanceId: "i1",
      generation: 1,
      responseHandle: "h1",
      sessionId: "s1",
      rootSessionId: "s1",
      userId: "u1",
      agentId: "agent-A",
      sourceRequestId: "",
    });
    const hookCtx = new HookContext({
      request: {
        channel: "console",
        user_id: "u1",
        _channel_control_state: state,
      } as never,
      sessionId: "s1",
      agentId: "agent-A",
      rootSessionId: "s1",
      rootAgentId: "agent-A",
    });
    (hookCtx as unknown as Record<string, unknown>)["workspace"] =
      workspaceFake({
        channelManager: {
          clearQueue: async () => 0,
          getChannel: async () => ({ channel: "console" }),
        },
      });
    const msg = await slash.dispatch(
      `/approval approve ${pending.request_id}`,
      hookCtx,
    );
    expect(msg && msgText(msg)).toContain("工具已批准");
    expect(state.resolution?.outcome).toBe("approved");
  });
});
