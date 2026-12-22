// Port of app/routers/approval.py: authenticated Console endpoints
// for shared approval requests.
import {
  ApprovalIdentityMismatchError,
  getApprovalService,
  type ApprovalActor,
  type ApprovalService,
  type PendingApproval,
} from "./approvals/service.ts";
import { approvalDisplayFields } from "./approvals/display.ts";
import { jsonResponse as json, readJsonBody } from "./feature-routes.ts";
import type { ApprovalScope } from "../security/tool-guard/approval.ts";

export interface ApprovalRouteDeps {
  approvalService?: ApprovalService;
  usernameFor?: (req: Request) => string | null;
}

function detail(message: string, status: number): Response {
  return json({ detail: message }, status);
}

function consoleAdminActor(
  req: Request,
  pending: PendingApproval,
  deps: ApprovalRouteDeps,
): ApprovalActor {
  const username = deps.usernameFor?.(req) ?? "console";
  return {
    sessionId: pending.session_id,
    rootSessionId: pending.root_session_id,
    userId: username || "console",
    channel: "console",
    agentId: pending.agent_id,
    isAdmin: true,
  };
}

function parseScope(raw: unknown): ApprovalScope | null {
  if (typeof raw !== "string" || !raw) return null;
  const value = raw.trim().toLowerCase();
  if (value === "exact" || value === "similar" || value === "once")
    return value;
  console.info(
    `Approval approve: unknown scope ${JSON.stringify(raw)}, defaulting to exact`,
  );
  return null;
}

interface ActionBody {
  requestId: string;
  sessionId: string;
  reason: string | null;
  scopeRaw: unknown;
}

function parseActionBody(body: Record<string, unknown>): ActionBody | Response {
  const requestId = body["request_id"];
  if (typeof requestId !== "string" || !requestId) {
    return detail("request_id is required", 422);
  }
  const sessionId = body["session_id"];
  if (typeof sessionId !== "string" || !sessionId) {
    return detail("session_id is required", 422);
  }
  return {
    requestId,
    sessionId,
    reason: typeof body["reason"] === "string" ? body["reason"] : null,
    scopeRaw: body["scope"],
  };
}

export async function handleApprovalRoute(
  req: Request,
  deps: ApprovalRouteDeps,
  pathname: string,
): Promise<Response | null> {
  const prefix = "/api/approval";
  if (pathname !== prefix && !pathname.startsWith(prefix + "/")) return null;
  const rest = pathname.slice(prefix.length);
  const svc = deps.approvalService ?? getApprovalService();
  const method = req.method;

  if (rest === "/approve" && method === "POST") {
    const body = parseActionBody(await readJsonBody(req));
    if (body instanceof Response) return body;
    console.info(
      `Approval approve request: request_id=${body.requestId.slice(0, 16)} session_id=${body.sessionId}`,
    );
    const pending = await svc.getRequest(body.requestId);
    if (!pending) {
      return detail(
        `Approval request not found: ${body.requestId.slice(0, 16)}`,
        404,
      );
    }
    if (pending.root_session_id !== body.sessionId) {
      return detail(
        "Root session mismatch: cannot approve other session trees",
        403,
      );
    }
    let resolved: PendingApproval | null;
    try {
      resolved = svc.resolveRequest(
        body.requestId,
        "approved",
        parseScope(body.scopeRaw),
        {
          actor: consoleAdminActor(req, pending, deps),
        },
      );
    } catch (exc) {
      if (exc instanceof ApprovalIdentityMismatchError) {
        return detail("Approval identity mismatch", 403);
      }
      throw exc;
    }
    if (!resolved) {
      return detail("Approval request already resolved or expired", 409);
    }
    return json({
      success: true,
      message: `Tool '${resolved.tool_name}' approved, executing...`,
      tool_name: resolved.tool_name,
      request_id: body.requestId,
    });
  }

  if (rest === "/deny" && method === "POST") {
    const body = parseActionBody(await readJsonBody(req));
    if (body instanceof Response) return body;
    const reason = body.reason || "User denied";
    console.info(
      `Approval deny request: request_id=${body.requestId.slice(0, 16)} session_id=${body.sessionId} reason=${reason}`,
    );
    const pending = await svc.getRequest(body.requestId);
    if (!pending) {
      return detail(
        `Approval request not found: ${body.requestId.slice(0, 16)}`,
        404,
      );
    }
    if (pending.root_session_id !== body.sessionId) {
      return detail(
        "Root session mismatch: cannot approve other session trees",
        403,
      );
    }
    let resolved: PendingApproval | null;
    try {
      resolved = svc.resolveRequest(body.requestId, "denied", null, {
        actor: consoleAdminActor(req, pending, deps),
      });
    } catch (exc) {
      if (exc instanceof ApprovalIdentityMismatchError) {
        return detail("Approval identity mismatch", 403);
      }
      throw exc;
    }
    if (!resolved) {
      return detail("Approval request already resolved or expired", 409);
    }
    return json({
      success: true,
      message: `Tool '${resolved.tool_name}' denied: ${reason}`,
      tool_name: resolved.tool_name,
      request_id: body.requestId,
    });
  }

  if (rest === "/list" && method === "GET") {
    const sessionId =
      new URL(req.url).searchParams.get("session_id") ?? undefined;
    const pendingList = sessionId
      ? await svc.getPendingByRootSession(sessionId)
      : svc.getAllPending();
    const result = pendingList.map((pending) => ({
      request_id: pending.request_id,
      session_id: pending.session_id,
      root_session_id: pending.root_session_id,
      owner_agent_id: pending.owner_agent_id,
      agent_id: pending.agent_id,
      tool_name: pending.tool_name,
      ...approvalDisplayFields(pending),
      severity: pending.severity,
      findings_count: pending.findings_count,
      created_at: pending.created_at,
      timeout_seconds: pending.timeout_seconds,
      result_summary: pending.result_summary,
      reasoning: pending.extra["reasoning"] ?? "",
    }));
    console.info(`Listed ${result.length} pending approvals`);
    return json({ pending_approvals: result, count: result.length });
  }

  return null;
}
