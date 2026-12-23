// TS-native port of runtime/tool_guard.py's GuardedFunctionTool
// decision flow. AgentScope's FunctionTool subclassing becomes a
// duck-typed wrapper: checkPermissions(input) returns the same
// PermissionDecision shape. The approval service and the JEV
// decision-model assessor are injected; without an assessor JEV
// fails closed to approval (Python always has one).
import {
  ToolGuardEngine,
  getGuardEngine,
  type BaseToolGuardian,
} from "../security/tool-guard/engine.ts";
import {
  levelIsDisabled,
  levelIsSmartMode,
  levelRequiresApprovalForAllTools,
  toolExecutionLevelFromConfig,
  type ToolExecutionLevel,
} from "../security/tool-guard/execution-level.ts";
import {
  GuardFinding,
  ToolGuardResult,
} from "../security/tool-guard/models.ts";
import {
  formatFindingsSummary,
  type ApprovalDecision,
} from "../security/tool-guard/approval.ts";
import { logFindings } from "../security/tool-guard/utils.ts";
import { createHash } from "node:crypto";
import { stableStringify } from "../backup/models.ts";

export type PermissionBehavior = "allow" | "deny" | "ask" | "passthrough";

export interface PermissionDecision {
  behavior: PermissionBehavior;
  message: string;
  decisionReason?: string | null;
  updatedInput?: unknown;
  suggestedRules?: unknown;
  bypassImmune?: boolean;
}

export interface PendingApprovalLike {
  request_id: string;
  severity: string;
}

export interface ApprovalServiceLike {
  cancelStalePendingForToolCall(
    sessionId: string,
    toolCallId: string,
  ): Promise<void>;
  createPending(args: {
    session_id: string;
    root_session_id: string;
    owner_agent_id: string;
    user_id: string;
    channel: string;
    agent_id: string;
    tool_name: string;
    result: ToolGuardResult;
    timeout_seconds: number;
    extra: Record<string, unknown>;
  }): Promise<PendingApprovalLike>;
  waitForApproval(
    pending: PendingApprovalLike,
    timeoutSeconds: number,
  ): Promise<ApprovalDecision>;
}

export interface DecisionAssessment {
  needsApproval: boolean;
  reason: string;
}

export type DecisionAssessor = (args: {
  toolName: string;
  target: string;
  params: Record<string, unknown>;
  agentId: string;
}) => Promise<DecisionAssessment>;

export function approvalTimeoutSeconds(): number {
  const raw = process.env["QWENPAW_TOOL_GUARD_APPROVAL_TIMEOUT_SECONDS"];
  if (raw === undefined) return 300;
  const parsed = Number.parseFloat(raw);
  if (Number.isNaN(parsed)) return 300;
  return Math.max(parsed, 1.0);
}

const NO_RETRY_INSTRUCTION =
  "\n\n⚠️ **System instruction**: this denial is final for the current " +
  "request. Do not retry this tool with similar parameters. Reply to " +
  "the user explaining why the action could not be completed and, if " +
  "appropriate, ask them how they want to proceed.";

export function withNoRetryInstruction(body: string): string {
  return body + NO_RETRY_INSTRUCTION;
}

export function strictInfoGuardResult(
  toolName: string,
  params: Record<string, unknown>,
): ToolGuardResult {
  const finding = new GuardFinding({
    id: crypto.randomUUID().replace(/-/g, "").slice(0, 8),
    rule_id: "strict_mode",
    category: "resource_abuse",
    severity: "INFO",
    title: "STRICT Mode Approval",
    description: `Tool '${toolName}' requires approval in STRICT mode`,
    tool_name: toolName,
    remediation: "Approve or deny this tool call",
    guardian: "strict_mode",
    metadata: { reason: "strict_mode_enabled" },
  });
  const result = new ToolGuardResult({
    tool_name: toolName,
    params,
    findings: [finding],
  });
  result.guardians_used.push("strict_mode");
  return result;
}

export function formatGuardMessage(
  toolName: string,
  result: ToolGuardResult,
): string {
  return (
    `Tool '${toolName}' flagged ` +
    `(severity=${result.maxSeverity}, findings=${result.findingsCount}):\n` +
    formatFindingsSummary(result)
  );
}

export interface GuardedToolOptions {
  name: string;
  agentId?: string | null;
  requestContext?: Record<string, string | unknown>;
  engine?: ToolGuardEngine;
  approvalService?: ApprovalServiceLike | null;
  assessToolCall?: DecisionAssessor | null;
  resolveExecutionLevel?: (tool: GuardedFunctionTool) => ToolExecutionLevel;
  isF1ActiveForSession?: (sessionId: string) => boolean;
  approvalLevelForAgent?: (agentId: string) => string | null | undefined;
}

export class GuardedFunctionTool {
  readonly name: string;
  readonly agentId: string | null;
  readonly requestContext: Record<string, unknown>;
  private readonly engine: ToolGuardEngine;
  private readonly approvalService: ApprovalServiceLike | null;
  private readonly assessor: DecisionAssessor | null;
  private readonly resolveLevelOverride:
    ((tool: GuardedFunctionTool) => ToolExecutionLevel) | null;
  private readonly isF1Active: (sessionId: string) => boolean;
  private readonly approvalLevelForAgent:
    ((agentId: string) => string | null | undefined) | null;

  constructor(opts: GuardedToolOptions) {
    this.name = opts.name;
    this.agentId = opts.agentId ?? null;
    this.requestContext = opts.requestContext ?? {};
    this.engine = opts.engine ?? getGuardEngine();
    this.approvalService = opts.approvalService ?? null;
    this.assessor = opts.assessToolCall ?? null;
    this.resolveLevelOverride = opts.resolveExecutionLevel ?? null;
    this.isF1Active = opts.isF1ActiveForSession ?? (() => false);
    this.approvalLevelForAgent = opts.approvalLevelForAgent ?? null;
  }

  resolveExecutionLevel(): ToolExecutionLevel | "bypass" {
    if (this.resolveLevelOverride) return this.resolveLevelOverride(this);
    const sessionId = String(this.requestContext["session_id"] ?? "");
    if (this.isF1Active(sessionId)) return "strict";
    const sessionRaw = this.requestContext["approval_level"];
    if (typeof sessionRaw === "string" && sessionRaw) {
      return toolExecutionLevelFromConfig(sessionRaw);
    }
    if (!this.agentId) return "bypass";
    try {
      const raw = this.approvalLevelForAgent?.(this.agentId);
      return toolExecutionLevelFromConfig(raw ?? null);
    } catch (exc) {
      console.warn(
        `GuardedFunctionTool: failed to resolve approval_level for agent=${this.agentId} (${exc instanceof Error ? exc.message : String(exc)}); falling back to BYPASS`,
      );
      return "bypass";
    }
  }

  async checkPermissions(
    inputData: Record<string, unknown> | null = null,
  ): Promise<PermissionDecision> {
    const level = this.resolveExecutionLevel();
    if (level === "bypass") {
      return {
        behavior: "allow",
        message: "Tool guard BYPASS — no agent_id bound.",
      };
    }
    const toolName = this.name;
    const input = inputData ?? {};
    const engine = this.engine;

    if (level === "jev" && !engine.enabled) {
      return this.askUserApproval({
        toolName,
        inputData: input,
        guardResult: strictInfoGuardResult(toolName, input),
      });
    }
    if (levelIsDisabled(level) || !engine.enabled) {
      return {
        behavior: "allow",
        message: `Tool guard ${level.toUpperCase()} — allowed.`,
      };
    }
    if (engine.isDenied(toolName)) {
      const deniedResult = engine.guard(toolName, input);
      const body =
        deniedResult === null || deniedResult.findings.length === 0
          ? `Tool '${toolName}' is permanently blocked by the denied-list.`
          : formatGuardMessage(toolName, deniedResult);
      return {
        behavior: "deny",
        message: withNoRetryInstruction(body),
      };
    }
    let guardResult: ToolGuardResult | null;
    if (levelRequiresApprovalForAllTools(level)) {
      guardResult = engine.guard(toolName, input, {
        onlyAlwaysRun: false,
      });
      if (guardResult === null || guardResult.findings.length === 0) {
        guardResult = strictInfoGuardResult(toolName, input);
      }
    } else {
      const guarded = engine.isGuarded(toolName);
      guardResult = engine.guard(toolName, input, {
        onlyAlwaysRun: !guarded,
      });
    }
    if (guardResult === null || guardResult.findings.length === 0) {
      if (level === "jev") {
        return this.decisionModelDecision(toolName, input);
      }
      return { behavior: "allow", message: "Tool guard: no findings." };
    }
    logFindings(toolName, guardResult);
    if (engine.shouldAutoDenyResult(guardResult)) {
      return {
        behavior: "deny",
        message: formatGuardMessage(toolName, guardResult),
      };
    }
    if (levelIsSmartMode(level)) {
      const maxSev = guardResult.maxSeverity;
      if (maxSev === "INFO" || maxSev === "LOW") {
        if (level === "jev") {
          return this.decisionModelDecision(toolName, input);
        }
        return {
          behavior: "allow",
          message: `Tool guard SMART: auto-allowed low-risk (${maxSev}).`,
        };
      }
    }
    return this.askUserApproval({ toolName, inputData: input, guardResult });
  }

  private async decisionModelDecision(
    toolName: string,
    input: Record<string, unknown>,
  ): Promise<PermissionDecision> {
    const target =
      (["command", "path", "target", "url"] as const)
        .map((key) => input[key])
        .find((v): v is string => typeof v === "string") ?? "";
    let assessment: DecisionAssessment;
    if (this.assessor) {
      assessment = await this.assessor({
        toolName,
        target,
        params: input,
        agentId: this.agentId ?? "",
      });
    } else {
      assessment = {
        needsApproval: true,
        reason: "decision model not configured",
      };
    }
    if (!assessment.needsApproval) {
      return { behavior: "allow", message: assessment.reason };
    }
    const result = strictInfoGuardResult(toolName, input);
    const first = result.findings[0] as GuardFinding;
    first.title = "Decision model assessment requires approval";
    first.description = assessment.reason;
    return this.askUserApproval({
      toolName,
      inputData: input,
      guardResult: result,
    });
  }

  private async askUserApproval(args: {
    toolName: string;
    inputData: Record<string, unknown>;
    guardResult: ToolGuardResult;
  }): Promise<PermissionDecision> {
    const svc = this.approvalService;
    if (!svc) {
      return {
        behavior: "deny",
        message: withNoRetryInstruction(
          `Approval for '${args.toolName}' is unavailable (no approval service).\n${formatFindingsSummary(args.guardResult)}`,
        ),
      };
    }
    const ctx = this.requestContext;
    const sessionId = String(ctx["session_id"] ?? "");
    const userId = String(ctx["user_id"] ?? "");
    const channel = String(ctx["channel"] ?? "");
    const rootSessionId = String(ctx["root_session_id"] ?? sessionId);
    const ownerAgentId = String(
      ctx["root_agent_id"] ?? this.agentId ?? "unknown",
    );
    const toolCallId = String(ctx["tool_call_id"] ?? "");
    if (sessionId && toolCallId) {
      await svc.cancelStalePendingForToolCall(sessionId, toolCallId);
    }
    const timeout = approvalTimeoutSeconds();
    const pending = await svc.createPending({
      session_id: sessionId,
      root_session_id: rootSessionId,
      owner_agent_id: ownerAgentId,
      user_id: userId,
      channel,
      agent_id: this.agentId ?? "unknown",
      tool_name: args.toolName,
      result: args.guardResult,
      timeout_seconds: timeout,
      extra: {
        tool_call: {
          id: toolCallId,
          name: args.toolName,
          input: { ...args.inputData },
          execution_id:
            typeof ctx["execution_id"] === "string"
              ? ctx["execution_id"]
              : undefined,
          args_digest: createHash("sha256")
            .update(stableStringify(args.inputData))
            .digest("hex"),
        },
        channel_meta: ctx["channel_meta"],
        _channel_instance: ctx["_channel_instance"],
        ...(ctx["_spawn_subagent"] ? { _spawn_subagent: true } : {}),
      },
    });
    console.info(
      `GuardedFunctionTool: awaiting approval for tool=${args.toolName} session=${sessionId.slice(0, 8)} request_id=${pending.request_id.slice(0, 8)} severity=${pending.severity}`,
    );
    let decision: ApprovalDecision;
    try {
      decision = await svc.waitForApproval(pending, timeout);
    } catch (exc) {
      console.error(
        `GuardedFunctionTool: wait_for_approval crashed (${exc instanceof Error ? exc.message : String(exc)}); denying`,
        exc,
      );
      decision = "denied";
    }
    const summary = formatFindingsSummary(args.guardResult);
    if (decision === "approved") {
      return {
        behavior: "allow",
        message: `Approved by user.\n${summary}`,
      };
    }
    if (decision === "denied") {
      return {
        behavior: "deny",
        message: withNoRetryInstruction(
          `User denied the request to run '${args.toolName}'.\n${summary}`,
        ),
      };
    }
    return {
      behavior: "deny",
      message: withNoRetryInstruction(
        `Approval for '${args.toolName}' timed out after ${Math.floor(timeout)}s.\n${summary}`,
      ),
    };
  }
}

export type { BaseToolGuardian };
