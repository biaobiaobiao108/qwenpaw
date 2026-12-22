// Port of app/approvals/service.py. asyncio Future becomes a
// deferred promise; mutation sections contain no awaits, matching
// the Python lock-held critical sections on a single event loop.
import { randomUUID } from "node:crypto";
import {
  formatChannelApprovalBody,
  formatFindingsSummary,
  type ApprovalDecision,
  type ApprovalScope,
} from "../../security/tool-guard/approval.ts";
import type { ToolGuardResult } from "../../security/tool-guard/models.ts";
import type { ApprovalRequestSummary } from "./models.ts";

const GC_MAX_COMPLETED = 500;
void GC_MAX_COMPLETED;
const GC_PENDING_MAX_AGE_SECONDS = 1800.0;
const GC_MAX_PENDING = 200;

export type ApprovalIdentityPolicy = "agent" | "exact_requester";

export interface ApprovalActor {
  sessionId: string;
  rootSessionId: string;
  userId: string;
  channel: string;
  agentId: string;
  isAdmin?: boolean;
}

export class ApprovalIdentityMismatchError extends Error {
  constructor(
    message = "approval caller does not match the original requester",
  ) {
    super(message);
    this.name = "ApprovalIdentityMismatchError";
  }
}

export interface ChannelApprovalInstance {
  sendApprovalNotification(args: {
    sessionId: string;
    userId: string;
    requestId: string;
    toolName: string;
    severity: string;
    resultSummary: string;
    channelMeta: unknown;
  }): Promise<unknown>;
}

export interface ChannelManagerLike {
  getChannel(channel: string): Promise<ChannelApprovalInstance | null>;
}

export function defaultApprovalTimeoutSeconds(): number {
  const raw = process.env["QWENPAW_TOOL_GUARD_APPROVAL_TIMEOUT_SECONDS"];
  if (raw === undefined) return 300;
  const parsed = Number.parseFloat(raw);
  if (Number.isNaN(parsed)) return 300;
  return Math.max(parsed, 1.0);
}

export class PendingApproval {
  readonly request_id: string;
  readonly session_id: string;
  readonly root_session_id: string;
  readonly owner_agent_id: string;
  readonly user_id: string;
  readonly channel: string;
  readonly agent_id: string;
  readonly tool_name: string;
  readonly created_at: number;
  readonly timeout_seconds: number;
  status = "pending";
  resolved_at: number | null = null;
  readonly result_summary: string;
  readonly findings_count: number;
  readonly severity: string;
  readonly extra: Record<string, unknown>;
  readonly identity_policy: ApprovalIdentityPolicy;
  scope: ApprovalScope | null = null;
  private decisionPromise: Promise<ApprovalDecision>;
  private resolveDecision!: (d: ApprovalDecision) => void;
  private decided = false;

  constructor(args: {
    requestId: string;
    sessionId: string;
    rootSessionId: string;
    ownerAgentId: string;
    userId: string;
    channel: string;
    agentId: string;
    toolName: string;
    timeoutSeconds: number;
    resultSummary: string;
    findingsCount: number;
    severity: string;
    extra: Record<string, unknown>;
    identityPolicy?: ApprovalIdentityPolicy | undefined;
  }) {
    this.request_id = args.requestId;
    this.session_id = args.sessionId;
    this.root_session_id = args.rootSessionId;
    this.owner_agent_id = args.ownerAgentId;
    this.user_id = args.userId;
    this.channel = args.channel;
    this.agent_id = args.agentId;
    this.tool_name = args.toolName;
    this.created_at = Date.now() / 1000;
    this.timeout_seconds = args.timeoutSeconds;
    this.result_summary = args.resultSummary;
    this.findings_count = args.findingsCount;
    this.severity = args.severity;
    this.extra = args.extra;
    this.identity_policy = args.identityPolicy ?? "agent";
    this.decisionPromise = new Promise<ApprovalDecision>((resolve) => {
      this.resolveDecision = resolve;
    });
  }

  get futureDone(): boolean {
    return this.decided;
  }

  setDecision(decision: ApprovalDecision): void {
    if (this.decided) return;
    this.decided = true;
    this.resolveDecision(decision);
  }

  waitDecision(): Promise<ApprovalDecision> {
    return this.decisionPromise;
  }
}

function isSpawnChildApproval(pending: PendingApproval): boolean {
  return Boolean(
    pending.extra["_spawn_subagent"] &&
    pending.agent_id === pending.owner_agent_id &&
    pending.session_id !== pending.root_session_id &&
    pending.root_session_id,
  );
}

export interface CreatePendingArgs {
  session_id: string;
  root_session_id: string;
  owner_agent_id: string;
  user_id: string;
  channel: string;
  agent_id: string;
  tool_name: string;
  result: ToolGuardResult;
  timeout_seconds?: number | undefined;
  extra?: Record<string, unknown>;
  identity_policy?: ApprovalIdentityPolicy | undefined;
}

export class ApprovalService {
  private pending = new Map<string, PendingApproval>();
  private channelManagers = new Map<string, ChannelManagerLike>();

  setChannelManager(manager: ChannelManagerLike, agentId = "default"): void {
    this.channelManagers.set(agentId, manager);
  }

  private async notifyChannel(
    pending: PendingApproval,
    channelBody: string,
  ): Promise<void> {
    if (!pending.channel || pending.channel === "console") return;
    const spawnChild = isSpawnChildApproval(pending);
    try {
      let instance = pending.extra["_channel_instance"] as
        ChannelApprovalInstance | null | undefined;
      if (spawnChild) {
        const manager = this.channelManagers.get(pending.agent_id);
        if (!manager) return;
        instance = await manager.getChannel(pending.channel);
      }
      if (!instance) return;
      await instance.sendApprovalNotification({
        sessionId: spawnChild ? pending.root_session_id : pending.session_id,
        userId: pending.user_id,
        requestId: pending.request_id,
        toolName: pending.tool_name,
        severity: pending.severity,
        resultSummary: channelBody,
        channelMeta: pending.extra["channel_meta"],
      });
    } catch (exc) {
      console.warn(
        `Failed to push approval notification: request_id=${pending.request_id.slice(0, 8)}: ${exc instanceof Error ? exc.message : String(exc)}`,
      );
    }
  }

  private gcPendingLocked(): void {
    const now = Date.now() / 1000;
    for (const [key, value] of [...this.pending.entries()]) {
      if (now - value.created_at > GC_PENDING_MAX_AGE_SECONDS) {
        this.pending.delete(key);
        value.setDecision("timeout");
        value.status = "timeout";
        value.resolved_at = now;
      }
    }
    const overflow = this.pending.size - GC_MAX_PENDING;
    if (overflow <= 0) return;
    const ordered = [...this.pending.entries()].sort(
      (a, b) => a[1].created_at - b[1].created_at,
    );
    for (const [key, value] of ordered.slice(0, overflow)) {
      this.pending.delete(key);
      value.setDecision("timeout");
      value.status = "timeout";
      value.resolved_at = now;
    }
  }

  /** Snapshot of currently pending approvals (push-messages route). */
  listPending(): PendingApproval[] {
    this.gcPendingLocked();
    return [...this.pending.values()];
  }

  async createPending(args: CreatePendingArgs): Promise<PendingApproval> {
    const pending = new PendingApproval({
      requestId: randomUUID(),
      sessionId: args.session_id,
      rootSessionId: args.root_session_id,
      ownerAgentId: args.owner_agent_id,
      userId: args.user_id,
      channel: args.channel,
      agentId: args.agent_id,
      toolName: args.tool_name,
      timeoutSeconds: args.timeout_seconds ?? defaultApprovalTimeoutSeconds(),
      resultSummary: formatFindingsSummary(args.result),
      findingsCount: args.result.findingsCount,
      severity: args.result.maxSeverity,
      extra: { ...(args.extra ?? {}) },
      identityPolicy: args.identity_policy,
    });
    this.pending.set(pending.request_id, pending);
    this.gcPendingLocked();
    console.info(
      `Approval pending created: request_id=${pending.request_id.slice(0, 8)} agent_id=${args.agent_id} tool=${args.tool_name} severity=${pending.severity} session=${args.session_id.slice(0, 8)} root=${args.root_session_id.slice(0, 8)}`,
    );
    const extra = args.extra ?? {};
    if (
      args.channel &&
      args.channel !== "console" &&
      (extra["_channel_instance"] || isSpawnChildApproval(pending))
    ) {
      void this.notifyChannel(pending, formatChannelApprovalBody(args.result));
    }
    return pending;
  }

  async createPendingSummary(args: {
    session_id: string;
    root_session_id: string;
    owner_agent_id: string;
    user_id: string;
    channel: string;
    agent_id: string;
    summary: ApprovalRequestSummary;
    timeout_seconds?: number | undefined;
    extra?: Record<string, unknown>;
    identity_policy?: ApprovalIdentityPolicy | undefined;
  }): Promise<PendingApproval> {
    const summary = args.summary;
    const mergedExtra: Record<string, unknown> = {
      source_type: summary.sourceType,
      ...(summary.payload ?? {}),
      ...(args.extra ?? {}),
    };
    const pending = new PendingApproval({
      requestId: randomUUID(),
      sessionId: args.session_id,
      rootSessionId: args.root_session_id,
      ownerAgentId: args.owner_agent_id,
      userId: args.user_id,
      channel: args.channel,
      agentId: args.agent_id,
      toolName: summary.name,
      timeoutSeconds: args.timeout_seconds ?? defaultApprovalTimeoutSeconds(),
      resultSummary: summary.resultSummary ?? "",
      findingsCount: summary.findingsCount ?? 1,
      severity: summary.severity ?? "medium",
      extra: mergedExtra,
      identityPolicy: args.identity_policy,
    });
    this.pending.set(pending.request_id, pending);
    this.gcPendingLocked();
    console.info(
      `Generic approval pending created: request_id=${pending.request_id.slice(0, 8)} agent_id=${args.agent_id} name=${summary.name} source=${summary.sourceType} session=${args.session_id.slice(0, 8)} root=${args.root_session_id.slice(0, 8)}`,
    );
    const extra = args.extra ?? {};
    if (
      args.channel &&
      args.channel !== "console" &&
      (extra["_channel_instance"] || isSpawnChildApproval(pending))
    ) {
      void this.notifyChannel(pending, pending.result_summary);
    }
    return pending;
  }

  resolveRequest(
    requestId: string,
    decision: ApprovalDecision,
    scope: ApprovalScope | null = null,
    opts: { actor?: ApprovalActor | null } = {},
  ): PendingApproval | null {
    const pending = this.pending.get(requestId);
    if (!pending) {
      console.warn(
        `Approval request ${requestId.slice(0, 8)} not found (already resolved?)`,
      );
      return null;
    }
    if (
      pending.identity_policy === "exact_requester" &&
      decision !== "timeout" &&
      !ApprovalService.actorCanResolve(pending, opts.actor ?? null)
    ) {
      throw new ApprovalIdentityMismatchError();
    }
    let finalDecision = decision;
    let finalScope: ApprovalScope | null = scope;
    const expired =
      Date.now() / 1000 >= pending.created_at + pending.timeout_seconds;
    if (expired) {
      finalDecision = "timeout";
      finalScope = null;
    }
    this.pending.delete(requestId);
    pending.status = finalDecision;
    pending.resolved_at = Date.now() / 1000;
    pending.scope = finalScope;
    pending.setDecision(finalDecision);
    console.info(
      `Approval request ${requestId.slice(0, 8)} resolved: decision=${finalDecision} scope=${finalScope ?? "exact(default)"} tool=${pending.tool_name}`,
    );
    return expired ? null : pending;
  }

  static actorCanResolve(
    pending: PendingApproval,
    actor: ApprovalActor | null,
  ): boolean {
    if (pending.identity_policy === "agent") {
      return actor === null || actor.agentId === pending.agent_id;
    }
    if (actor === null) return false;
    if (actor.isAdmin) return true;
    return (
      actor.agentId === pending.agent_id &&
      actor.userId === pending.user_id &&
      actor.channel === pending.channel &&
      actor.sessionId === pending.session_id &&
      actor.rootSessionId === pending.root_session_id
    );
  }

  getAllPending(): PendingApproval[] {
    return [...this.pending.values()];
  }

  async getRequest(requestId: string): Promise<PendingApproval | null> {
    return this.pending.get(requestId) ?? null;
  }

  async getPendingBySession(
    sessionId: string,
  ): Promise<PendingApproval | null> {
    for (const pending of this.pending.values()) {
      if (pending.session_id === sessionId && pending.status === "pending")
        return pending;
    }
    return null;
  }

  async getAllPendingBySession(sessionId: string): Promise<PendingApproval[]> {
    return [...this.pending.values()].filter(
      (p) => p.session_id === sessionId && p.status === "pending",
    );
  }

  async listPendingBySession(
    sessionId: string,
    _includeSubagents = true,
  ): Promise<PendingApproval[]> {
    void _includeSubagents;
    return [...this.pending.values()]
      .filter((p) => p.session_id === sessionId && p.status === "pending")
      .sort((a, b) => a.created_at - b.created_at);
  }

  async getPendingByRootSession(
    rootSessionId: string,
  ): Promise<PendingApproval[]> {
    return [...this.pending.values()]
      .filter(
        (p) => p.root_session_id === rootSessionId && p.status === "pending",
      )
      .sort((a, b) => a.created_at - b.created_at);
  }

  async getAllPendingByAgent(agentId: string): Promise<PendingApproval[]> {
    return [...this.pending.values()]
      .filter((p) => p.agent_id === agentId && p.status === "pending")
      .sort((a, b) => a.created_at - b.created_at);
  }

  async waitForApproval(
    pendingOrId: PendingApproval | string,
    timeoutSeconds: number,
  ): Promise<ApprovalDecision> {
    const pending =
      typeof pendingOrId === "string"
        ? this.pending.get(pendingOrId)
        : pendingOrId;
    if (!pending) throw new Error(`Approval request ${pendingOrId} not found`);
    const remaining =
      pending.created_at + pending.timeout_seconds - Date.now() / 1000;
    const budgetMs = Math.max(0, Math.min(timeoutSeconds, remaining)) * 1000;
    if (pending.futureDone) return pending.waitDecision();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<"__timeout__">((resolve) => {
      timer = setTimeout(() => resolve("__timeout__"), budgetMs);
    });
    const raced = await Promise.race([pending.waitDecision(), timedOut]);
    if (timer !== undefined) clearTimeout(timer);
    if (raced === "__timeout__") {
      this.resolveRequest(pending.request_id, "timeout");
      return pending.waitDecision();
    }
    return raced;
  }

  async cancelStalePendingForToolCall(
    sessionId: string,
    toolCallId: string,
  ): Promise<number> {
    const now = Date.now() / 1000;
    let cancelled = 0;
    for (const [key, p] of [...this.pending.entries()]) {
      const toolCall = p.extra["tool_call"];
      if (
        p.session_id === sessionId &&
        p.status === "pending" &&
        toolCall !== null &&
        typeof toolCall === "object" &&
        (toolCall as Record<string, unknown>)["id"] === toolCallId
      ) {
        this.pending.delete(key);
        p.setDecision("timeout");
        p.status = "superseded";
        p.resolved_at = now;
        cancelled += 1;
      }
    }
    if (cancelled)
      console.info(
        `Tool guard: cancelled ${cancelled} stale pending approval(s) for tool_call ${toolCallId} (session ${sessionId.slice(0, 8)})`,
      );
    return cancelled;
  }

  cancelRequest(requestId: string, actor: ApprovalActor): boolean {
    const pending = this.pending.get(requestId);
    if (!pending || pending.status !== "pending") return false;
    if (!ApprovalService.actorCanResolve(pending, actor)) {
      throw new ApprovalIdentityMismatchError();
    }
    this.pending.delete(requestId);
    pending.setDecision("denied");
    pending.status = "cancelled";
    pending.resolved_at = Date.now() / 1000;
    return true;
  }

  async cancelAllPendingByRootSession(rootSessionId: string): Promise<number> {
    const now = Date.now() / 1000;
    let cancelled = 0;
    for (const [key, p] of [...this.pending.entries()]) {
      if (p.root_session_id === rootSessionId && p.status === "pending") {
        this.pending.delete(key);
        p.setDecision("denied");
        p.status = "cancelled";
        p.resolved_at = now;
        cancelled += 1;
      }
    }
    if (cancelled)
      console.info(
        `Cancelled ${cancelled} pending approval(s) for root session ${rootSessionId.slice(0, 8)}`,
      );
    return cancelled;
  }
}

let approvalServiceInstance: ApprovalService | null = null;

export function getApprovalService(): ApprovalService {
  if (approvalServiceInstance === null)
    approvalServiceInstance = new ApprovalService();
  return approvalServiceInstance;
}

export function setApprovalServiceForTest(svc: ApprovalService | null): void {
  approvalServiceInstance = svc;
}
