// Ported subsets of the Python approval router tests.
import { describe, expect, test } from "bun:test";
import { ApprovalService } from "./approvals/service.ts";
import { handleApprovalRoute } from "./approval-routes.ts";
import {
  GuardFinding,
  ToolGuardResult,
} from "../security/tool-guard/models.ts";

function makeResult(): ToolGuardResult {
  return new ToolGuardResult({
    tool_name: "Bash",
    params: { command: "ls" },
    findings: [
      new GuardFinding({
        id: "1",
        rule_id: "R",
        category: "command_injection",
        severity: "HIGH",
        title: "t",
        description: "risky",
        tool_name: "Bash",
      }),
    ],
  });
}

async function setup() {
  const svc = new ApprovalService();
  const pending = await svc.createPending({
    session_id: "child-1",
    root_session_id: "root-1",
    owner_agent_id: "agent-A",
    user_id: "u1",
    channel: "console",
    agent_id: "agent-A",
    tool_name: "Bash",
    result: makeResult(),
    extra: {
      reasoning: "because",
      display: {
        tool_name: "Shell",
        tool_source: "rule:R",
        exact_target: "ls -la",
        similar_target: "ls *",
        is_generalized: true,
        approval_behavior: "once",
      },
    },
  });
  return { svc, pending };
}

function post(path: string, body: unknown): Request {
  return new Request(`http://x${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("approval routes", () => {
  test("approve resolves, scope pattern recorded, response shape", async () => {
    const { svc, pending } = await setup();
    const res = await handleApprovalRoute(
      post("/api/approval/approve", {
        request_id: pending.request_id,
        session_id: "root-1",
        scope: "similar",
      }),
      { approvalService: svc },
      "/api/approval/approve",
    );
    expect(res?.status).toBe(200);
    const body = (await res?.json()) as Record<string, unknown>;
    expect(body["success"]).toBe(true);
    expect(body["tool_name"]).toBe("Bash");
    expect(body["message"]).toContain("approved, executing");
    expect(pending.scope).toBe("similar");
    expect(await pending.waitDecision()).toBe("approved");
  });

  test("deny with reason; unknown scope falls back to exact", async () => {
    const { svc, pending } = await setup();
    const res = await handleApprovalRoute(
      post("/api/approval/deny", {
        request_id: pending.request_id,
        session_id: "root-1",
        reason: "too risky",
      }),
      { approvalService: svc },
      "/api/approval/deny",
    );
    expect(res?.status).toBe(200);
    expect(
      ((await res?.json()) as Record<string, unknown>)["message"],
    ).toContain("denied: too risky");
    expect(await pending.waitDecision()).toBe("denied");

    const second = await setup();
    const res2 = await handleApprovalRoute(
      post("/api/approval/approve", {
        request_id: second.pending.request_id,
        session_id: "root-1",
        scope: "bogus",
      }),
      { approvalService: second.svc },
      "/api/approval/approve",
    );
    expect(res2?.status).toBe(200);
    expect(second.pending.scope).toBe(null);
  });

  test("404 unknown, 403 root mismatch, 409 already resolved, 422 missing fields", async () => {
    const { svc, pending } = await setup();
    const missing = await handleApprovalRoute(
      post("/api/approval/approve", {
        request_id: "nope",
        session_id: "root-1",
      }),
      { approvalService: svc },
      "/api/approval/approve",
    );
    expect(missing?.status).toBe(404);
    const mismatch = await handleApprovalRoute(
      post("/api/approval/approve", {
        request_id: pending.request_id,
        session_id: "other-root",
      }),
      { approvalService: svc },
      "/api/approval/approve",
    );
    expect(mismatch?.status).toBe(403);
    const badBody = await handleApprovalRoute(
      post("/api/approval/approve", { session_id: "root-1" }),
      { approvalService: svc },
      "/api/approval/approve",
    );
    expect(badBody?.status).toBe(422);

    svc.resolveRequest(pending.request_id, "approved");
    const again = await handleApprovalRoute(
      post("/api/approval/approve", {
        request_id: pending.request_id,
        session_id: "root-1",
      }),
      { approvalService: svc },
      "/api/approval/approve",
    );
    expect(again?.status).toBe(404);
    // Python checks pending existence before resolve, so a resolved
    // request is 404 (not 409) through this router.
  });

  test("list filters by root session and includes display fields", async () => {
    const { svc, pending } = await setup();
    const byRoot = await handleApprovalRoute(
      new Request("http://x/api/approval/list?session_id=root-1"),
      { approvalService: svc },
      "/api/approval/list",
    );
    const body = (await byRoot?.json()) as {
      pending_approvals: Array<Record<string, unknown>>;
      count: number;
    };
    expect(body.count).toBe(1);
    expect(body.pending_approvals[0]?.["request_id"]).toBe(pending.request_id);
    expect(body.pending_approvals[0]?.["tool_display_name"]).toBe("Shell");
    expect(body.pending_approvals[0]?.["is_generalized"]).toBe(true);
    expect(body.pending_approvals[0]?.["reasoning"]).toBe("because");
    expect(body.pending_approvals[0]?.["severity"]).toBe("HIGH");

    const other = await handleApprovalRoute(
      new Request("http://x/api/approval/list?session_id=nope"),
      { approvalService: svc },
      "/api/approval/list",
    );
    expect(((await other?.json()) as { count: number }).count).toBe(0);

    const all = await handleApprovalRoute(
      new Request("http://x/api/approval/list"),
      { approvalService: svc },
      "/api/approval/list",
    );
    expect(((await all?.json()) as { count: number }).count).toBe(1);
  });

  test("unmatched path returns null", async () => {
    const svc = new ApprovalService();
    expect(
      await handleApprovalRoute(
        new Request("http://x/api/other"),
        { approvalService: svc },
        "/api/other",
      ),
    ).toBe(null);
  });
});
