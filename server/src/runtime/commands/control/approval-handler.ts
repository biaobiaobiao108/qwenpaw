// Port of runtime/commands/control/approval_handler.py. The
// approval-resolution display params are bounded the same way
// channel_protocol.models bounds them (256/512/1024 utf8 bytes).
import {
  ApprovalIdentityMismatchError,
  getApprovalService,
  type ApprovalActor,
  ApprovalService,
  type PendingApproval,
} from "../../../app/approvals/service.ts";
import type { ApprovalScope } from "../../../security/tool-guard/approval.ts";
import {
  BaseControlCommandHandler,
  type ApprovalResolutionOutcome,
  type ControlContext,
} from "./base.ts";

const OUTCOMES = new Set<string>([
  "approved",
  "denied",
  "forbidden",
  "unavailable",
]);

function byteLen(s: string): number {
  return Buffer.byteLength(s, "utf8");
}

export class ApprovalCommandHandler extends BaseControlCommandHandler {
  readonly commandName = "/approval";
  private readonly svc: ApprovalService;
  constructor(svc?: ApprovalService) {
    super();
    this.svc = svc ?? getApprovalService();
  }

  private setResolution(
    context: ControlContext,
    requestId: string | null | undefined,
    outcome: string,
    resolved?: PendingApproval | null,
  ): void {
    if (!requestId) return;
    try {
      if (!OUTCOMES.has(outcome))
        throw new Error("unsupported approval outcome");
      const actorUserId = ApprovalCommandHandler.actorOf(context).userId;
      const toolName = resolved ? resolved.tool_name : null;
      if (byteLen(requestId) > 256)
        throw new Error("approval result field too large");
      if (byteLen(actorUserId) > 512)
        throw new Error("approval result field too large");
      if (toolName !== null && byteLen(toolName) > 1024)
        throw new Error("approval result field too large");
      context.approvalResolution = {
        requestId,
        outcome: outcome as ApprovalResolutionOutcome,
        actorUserId,
        toolName,
      };
    } catch {
      console.warn("Approval result exceeds display contract");
    }
  }

  static actorOf(context: ControlContext): ApprovalActor {
    const payload = context.payload;
    let channel = "";
    let rootSessionId = "";
    if (
      payload !== null &&
      typeof payload === "object" &&
      !Array.isArray(payload)
    ) {
      const rec = payload as Record<string, unknown>;
      channel = String(rec["channel"] ?? "");
      rootSessionId = String(rec["root_session_id"] ?? "");
    } else if (payload !== null && typeof payload === "object") {
      const rec = payload as unknown as Record<string, unknown>;
      channel = String(rec["channel"] ?? "");
      rootSessionId = String(rec["root_session_id"] ?? "");
    }
    if (!channel) channel = context.channel?.channel ?? "console";
    return {
      sessionId: context.sessionId,
      rootSessionId: rootSessionId || context.sessionId,
      userId: context.userId || context.sessionId,
      channel,
      agentId: context.agentId,
    };
  }

  private static identityDenied(): string {
    return "\u274c **\u6743\u9650\u4e0d\u8db3**\n\n\u6b64\u5ba1\u6279\u53ea\u80fd\u7531\u53d1\u8d77\u8bf7\u6c42\u7684\u540c\u4e00\u7528\u6237\u3001\u9891\u9053\u548c\u4f1a\u8bdd\u5904\u7406\u3002";
  }

  private async getSpawnChildQueueHead(
    context: ControlContext,
  ): Promise<PendingApproval | null> {
    const pendingList = await this.svc.getPendingByRootSession(
      context.sessionId,
    );
    for (const pending of pendingList) {
      if (
        pending.session_id !== context.sessionId &&
        pending.agent_id === context.agentId &&
        pending.owner_agent_id === context.agentId &&
        pending.extra["_spawn_subagent"]
      )
        return pending;
    }
    return null;
  }

  private async getDirectQueueHead(
    context: ControlContext,
  ): Promise<PendingApproval | null> {
    const actor = ApprovalCommandHandler.actorOf(context);
    for (const pending of await this.svc.getAllPendingBySession(
      context.sessionId,
    )) {
      if (ApprovalService.actorCanResolve(pending, actor)) return pending;
    }
    return null;
  }

  private async queueHead(
    context: ControlContext,
  ): Promise<PendingApproval | null> {
    return (
      (await this.getDirectQueueHead(context)) ??
      (await this.getSpawnChildQueueHead(context))
    );
  }

  override async handle(context: ControlContext): Promise<string> {
    const action = String(context.args["action"] ?? "approve");
    if (action === "approve") return this.handleApprove(context);
    if (action === "deny") return this.handleDeny(context);
    if (action === "list") return this.handleList(context);
    if (action === "cancel") return this.handleCancel(context);
    return ApprovalCommandHandler.usageHint();
  }

  async handleApprove(context: ControlContext): Promise<string> {
    const svc = this.svc;
    let requestId = context.args["request_id"] as string | undefined;
    let scope: ApprovalScope | null = null;
    if (context.args["pattern"]) scope = "similar";
    else if (context.args["exact"]) scope = "exact";

    if (!requestId) {
      const pending = await this.queueHead(context);
      if (!pending)
        return "\u274c **\u65e0\u5f85\u5ba1\u6279\u5de5\u5177**\n\n\u5f53\u524d\u4f1a\u8bdd\u6ca1\u6709\u9700\u8981\u5ba1\u6279\u7684\u5de5\u5177\u8c03\u7528\u3002";
      requestId = pending.request_id;
    }
    const pending = await svc.getRequest(requestId);
    if (!pending) {
      this.setResolution(context, requestId, "unavailable");
      return (
        `\u274c **\u5ba1\u6279\u8bf7\u6c42\u4e0d\u5b58\u5728**\n\n` +
        `\u8bf7\u6c42 ID: \`${requestId.slice(0, 16)}\`\n\n\u53ef\u80fd\u5df2\u88ab\u5904\u7406\u6216\u5df2\u8d85\u65f6\u3002`
      );
    }
    if (pending.agent_id !== context.agentId) {
      this.setResolution(context, requestId, "forbidden");
      return (
        `\u274c **\u6743\u9650\u4e0d\u8db3**\n\n` +
        `\u65e0\u6cd5\u5ba1\u6279\u5176\u4ed6Agent\u7684\u5de5\u5177\u8bf7\u6c42\u3002\n` +
        `- \u8bf7\u6c42\u6240\u5c5eAgent: \`${pending.agent_id}\`\n- \u5f53\u524dAgent: \`${context.agentId}\``
      );
    }
    let resolved: PendingApproval | null;
    try {
      resolved = svc.resolveRequest(requestId, "approved", scope, {
        actor: ApprovalCommandHandler.actorOf(context),
      });
    } catch (exc) {
      if (exc instanceof ApprovalIdentityMismatchError) {
        this.setResolution(context, requestId, "forbidden");
        return ApprovalCommandHandler.identityDenied();
      }
      throw exc;
    }
    if (resolved === null) {
      this.setResolution(context, requestId, "unavailable");
      return `\u5ba1\u6279\u8bf7\u6c42\u5df2\u5904\u7406\u6216\u5df2\u8d85\u65f6\u3002\n\n\u8bf7\u6c42 ID: \`${requestId.slice(0, 16)}\``;
    }
    this.setResolution(context, requestId, "approved", resolved);
    let crossSessionHint = "";
    if (pending.session_id !== context.sessionId) {
      if (pending.root_session_id === pending.session_id) {
        crossSessionHint =
          `\n\n\ud83d\udd17 **\u8de8Session\u64cd\u4f5c**\n` +
          `\u5ba1\u6279\u4e86\u5176\u4ed6\u4f1a\u8bdd\u7684\u5de5\u5177: \`${pending.session_id.slice(0, 8)}\``;
      } else {
        crossSessionHint =
          `\n\n\ud83d\udd17 **\u8de8Session\u64cd\u4f5c**\n` +
          `\u5ba1\u6279\u4e86\u5b50Agent\u7684\u5de5\u5177 (Session: \`${pending.session_id.slice(0, 8)}\`)`;
      }
    }
    return (
      `\u2705 **\u5de5\u5177\u5df2\u6279\u51c6**\n\n` +
      `- \u5de5\u5177: \`${resolved.tool_name}\`\n` +
      `- \u8bf7\u6c42 ID: \`${requestId.slice(0, 16)}\`\n` +
      `- \u72b6\u6001: \u6b63\u5728\u6267\u884c...${crossSessionHint}`
    );
  }

  async handleDeny(context: ControlContext): Promise<string> {
    const svc = this.svc;
    let requestId = context.args["request_id"] as string | undefined;
    const reason = String(context.args["reason"] ?? "\u7528\u6237\u62d2\u7edd");
    if (!requestId) {
      const pending = await this.queueHead(context);
      if (!pending)
        return "\u274c **\u65e0\u5f85\u5ba1\u6279\u5de5\u5177**\n\n\u5f53\u524d\u4f1a\u8bdd\u6ca1\u6709\u9700\u8981\u5ba1\u6279\u7684\u5de5\u5177\u8c03\u7528\u3002";
      requestId = pending.request_id;
    }
    const pending = await svc.getRequest(requestId);
    if (!pending) {
      this.setResolution(context, requestId, "unavailable");
      return (
        `\u274c **\u5ba1\u6279\u8bf7\u6c42\u4e0d\u5b58\u5728**\n\n` +
        `\u8bf7\u6c42 ID: \`${requestId.slice(0, 16)}\`\n\n\u53ef\u80fd\u5df2\u88ab\u5904\u7406\u6216\u5df2\u8d85\u65f6\u3002`
      );
    }
    if (pending.agent_id !== context.agentId) {
      this.setResolution(context, requestId, "forbidden");
      return (
        `\u274c **\u6743\u9650\u4e0d\u8db3**\n\n` +
        `\u65e0\u6cd5\u62d2\u7edd\u5176\u4ed6Agent\u7684\u5de5\u5177\u8bf7\u6c42\u3002\n` +
        `- \u8bf7\u6c42\u6240\u5c5eAgent: \`${pending.agent_id}\`\n- \u5f53\u524dAgent: \`${context.agentId}\``
      );
    }
    let resolved: PendingApproval | null;
    try {
      resolved = svc.resolveRequest(requestId, "denied", null, {
        actor: ApprovalCommandHandler.actorOf(context),
      });
    } catch (exc) {
      if (exc instanceof ApprovalIdentityMismatchError) {
        this.setResolution(context, requestId, "forbidden");
        return ApprovalCommandHandler.identityDenied();
      }
      throw exc;
    }
    if (resolved === null) {
      this.setResolution(context, requestId, "unavailable");
      return `\u5ba1\u6279\u8bf7\u6c42\u5df2\u5904\u7406\u6216\u5df2\u8d85\u65f6\u3002\n\n\u8bf7\u6c42 ID: \`${requestId.slice(0, 16)}\``;
    }
    this.setResolution(context, requestId, "denied", resolved);
    let crossSessionHint = "";
    if (pending.session_id !== context.sessionId) {
      if (pending.root_session_id === pending.session_id) {
        crossSessionHint =
          `\n\n\ud83d\udd17 **\u8de8Session\u64cd\u4f5c**\n` +
          `\u62d2\u7edd\u4e86\u5176\u4ed6\u4f1a\u8bdd\u7684\u5de5\u5177: \`${pending.session_id.slice(0, 8)}\``;
      } else {
        crossSessionHint =
          `\n\n\ud83d\udd17 **\u8de8Session\u64cd\u4f5c**\n` +
          `\u62d2\u7edd\u4e86\u5b50Agent\u7684\u5de5\u5177 (Session: \`${pending.session_id.slice(0, 8)}\`)`;
      }
    }
    return (
      `\ud83d\udeab **\u5de5\u5177\u5df2\u62d2\u7edd**\n\n` +
      `- \u5de5\u5177: \`${resolved.tool_name}\`\n` +
      `- \u8bf7\u6c42 ID: \`${requestId.slice(0, 16)}\`\n` +
      `- \u539f\u56e0: ${reason}${crossSessionHint}`
    );
  }

  async handleList(context: ControlContext): Promise<string> {
    const svc = this.svc;
    const showAll = Boolean(context.args["all"] ?? false);
    let pendingList: PendingApproval[];
    let header: string;
    if (showAll) {
      pendingList = await svc.getAllPendingByAgent(context.agentId);
      header =
        "\ud83d\udccb **\u5168\u5c40\u5f85\u5ba1\u6279\u5de5\u5177\u5217\u8868** (\u5f53\u524d\u8c03\u7528\u8005\u53ef\u89c1)\n";
    } else {
      pendingList = await svc.getPendingByRootSession(context.sessionId);
      header =
        "\ud83d\udccb **\u5f85\u5ba1\u6279\u5de5\u5177\u5217\u8868** (\u5f53\u524d\u4f1a\u8bdd)\n";
    }
    const actor = ApprovalCommandHandler.actorOf(context);
    pendingList = pendingList.filter((p) =>
      ApprovalService.actorCanResolve(p, actor),
    );
    if (!pendingList.length)
      return "\u2705 **\u65e0\u5f85\u5ba1\u6279\u5de5\u5177**\n\n\u5f53\u524d\u65e0\u9700\u8981\u5ba1\u6279\u7684\u5de5\u5177\u8c03\u7528\u3002";
    const lines = [header];
    pendingList.forEach((pending, idx) => {
      const elapsed = Math.floor(Date.now() / 1000 - pending.created_at);
      const emoji = ApprovalCommandHandler.severityEmoji(pending.severity);
      let sessionInfo = "";
      if (showAll || pending.session_id !== context.sessionId) {
        const isSub = pending.root_session_id !== pending.session_id;
        sessionInfo = isSub
          ? ` [\u5b50Session: \`${pending.session_id.slice(0, 8)}\`]`
          : ` [Session: \`${pending.session_id.slice(0, 8)}\`]`;
      }
      lines.push(
        `${idx + 1}. \`${pending.tool_name}\` ${emoji} \`${pending.severity.toUpperCase()}\` - ${elapsed}s \u524d${sessionInfo}\n` +
          `   \u8bf7\u6c42 ID: \`${pending.request_id.slice(0, 16)}\`\n` +
          `   \u53d1\u73b0\u95ee\u9898: ${pending.findings_count} \u4e2a\n`,
      );
    });
    lines.push(
      "\n\ud83d\udca1 **\u64cd\u4f5c\u63d0\u793a**\n" +
        "- \u6279\u51c6: `/approval approve <request_id>` (\u652f\u6301\u8de8session\u5ba1\u6279)\n" +
        "- \u62d2\u7edd: `/approval deny <request_id>`\n" +
        "- \u5168\u5c40\u67e5\u770b: `/approval list --all` \u6216 `/approval list -a`",
    );
    return lines.join("\n");
  }

  async handleCancel(context: ControlContext): Promise<string> {
    const requestId = context.args["request_id"] as string | undefined;
    if (!requestId) {
      return (
        "\u274c **\u7f3a\u5c11\u53c2\u6570**\n\n" +
        "\u7528\u6cd5: `/approval cancel <request_id>`\n\n" +
        "\u4f7f\u7528 `/approval list` \u67e5\u770b\u5f85\u5ba1\u6279\u5217\u8868\u53ca\u5176 ID\u3002"
      );
    }
    let resolved: PendingApproval | null;
    try {
      resolved = this.svc.resolveRequest(requestId, "denied", null, {
        actor: ApprovalCommandHandler.actorOf(context),
      });
    } catch (exc) {
      if (exc instanceof ApprovalIdentityMismatchError) {
        this.setResolution(context, requestId, "forbidden");
        return ApprovalCommandHandler.identityDenied();
      }
      throw exc;
    }
    if (resolved === null) {
      this.setResolution(context, requestId, "unavailable");
      return `\u274c **\u5ba1\u6279\u8bf7\u6c42\u4e0d\u5b58\u5728**\n\n\u8bf7\u6c42 ID: \`${requestId.slice(0, 16)}\``;
    }
    this.setResolution(context, requestId, "denied", resolved);
    return (
      `\u2705 **\u5ba1\u6279\u8bf7\u6c42\u5df2\u53d6\u6d88**\n\n` +
      `- \u5de5\u5177: \`${resolved.tool_name}\`\n- \u8bf7\u6c42 ID: \`${requestId.slice(0, 16)}\``
    );
  }

  static severityEmoji(severity: string): string {
    const lower = severity.toLowerCase();
    if (lower === "critical" || lower === "high") return "\ud83d\udd34";
    if (lower === "medium") return "\ud83d\udfe1";
    return "\ud83d\udfe2";
  }

  static usageHint(): string {
    return (
      "**\u4f7f\u7528\u8bf4\u660e: /approval**\n\n" +
      "\u7ba1\u7406\u5de5\u5177\u5ba1\u6279\u8bf7\u6c42\n\n" +
      "**\u5b50\u547d\u4ee4**:\n" +
      "- `approve [request_id] [--exact|--pattern]` - \u6279\u51c6\u5de5\u5177\u6267\u884c\n" +
      "  (`--pattern` \u8bb0\u5f55\u6cdb\u5316\u89c4\u5219; \u9ed8\u8ba4/`--exact` \u4ec5\u8bb0\u5f55\u539f\u6587)\n" +
      "- `deny [request_id] [reason]` - \u62d2\u7edd\u5de5\u5177\u6267\u884c\n" +
      "- `list` - \u5217\u51fa\u6240\u6709\u5f85\u5ba1\u6279\u5de5\u5177\n" +
      "- `cancel <request_id>` - \u53d6\u6d88\u6307\u5b9a\u5ba1\u6279\n\n" +
      "**\u793a\u4f8b**:\n" +
      "```\n" +
      "/approval approve          # \u6279\u51c6\u961f\u9996\u5de5\u5177\n" +
      "/approval deny             # \u62d2\u7edd\u961f\u9996\u5de5\u5177\n" +
      "/approval list             # \u67e5\u770b\u5f85\u5ba1\u6279\u5217\u8868\n" +
      "/approval approve abc123   # \u6279\u51c6\u6307\u5b9a\u5de5\u5177\n" +
      "```"
    );
  }
}

export class ApproveCommandHandler extends BaseControlCommandHandler {
  readonly commandName = "/approve";
  private readonly approvalHandler: ApprovalCommandHandler;
  constructor(svc?: ApprovalService) {
    super();
    this.approvalHandler = new ApprovalCommandHandler(svc);
  }
  override async handle(context: ControlContext): Promise<string> {
    const rawArgs = String(context.args["_raw_args"] ?? "").trim();
    const parts = rawArgs.split(/\s+/).filter((s) => s !== "");
    const newArgs: Record<string, unknown> = { action: "approve" };
    for (const part of parts) {
      if (part === "--exact") newArgs["exact"] = true;
      else if (part === "--pattern") newArgs["pattern"] = true;
      else if (!("request_id" in newArgs)) newArgs["request_id"] = part;
    }
    context.args = newArgs;
    return this.approvalHandler.handleApprove(context);
  }
}

export class DenyCommandHandler extends BaseControlCommandHandler {
  readonly commandName = "/deny";
  private readonly approvalHandler: ApprovalCommandHandler;
  constructor(svc?: ApprovalService) {
    super();
    this.approvalHandler = new ApprovalCommandHandler(svc);
  }
  override async handle(context: ControlContext): Promise<string> {
    const rawArgs = String(context.args["_raw_args"] ?? "").trim();
    const parts = rawArgs.split(/\s+/, 2);
    const newArgs: Record<string, unknown> = { action: "deny" };
    if (parts.length && parts[0] !== "") newArgs["request_id"] = parts[0];
    if (parts.length > 1) newArgs["reason"] = parts[1];
    context.args = newArgs;
    return this.approvalHandler.handleDeny(context);
  }
}
