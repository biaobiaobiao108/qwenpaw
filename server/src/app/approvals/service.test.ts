// Ported subsets of tests/unit/app/approvals/test_service.py and
// the decision-model preflight/interpret cases.
import { describe, expect, test } from "bun:test";
import {
  GuardFinding,
  ToolGuardResult,
} from "../../security/tool-guard/models.ts";
import {
  ApprovalIdentityMismatchError,
  ApprovalService,
  getApprovalService,
  setApprovalServiceForTest,
} from "./service.ts";
import {
  assessToolCall,
  codePreflight,
  interpretDecisionResponse,
  isReadOnlyShellListing,
  type ClassifierResponseLike,
} from "../../security/decision-model.ts";

function makeResult(
  toolName = "Bash",
  severity: GuardFinding["severity"] = "HIGH",
): ToolGuardResult {
  const result = new ToolGuardResult({
    tool_name: toolName,
    params: { command: "ls" },
    findings: [
      new GuardFinding({
        id: "GUARD-1",
        rule_id: "TEST",
        category: "command_injection",
        severity,
        title: "t",
        description: "d",
        tool_name: toolName,
      }),
    ],
  });
  return result;
}

const base = {
  session_id: "s1",
  root_session_id: "root-1",
  owner_agent_id: "agent-A",
  user_id: "u1",
  channel: "console",
  agent_id: "agent-A",
};

describe("ApprovalService", () => {
  test("create_pending stores record and severity from result", async () => {
    const svc = new ApprovalService();
    const pending = await svc.createPending({
      ...base,
      tool_name: "Bash",
      result: makeResult("Bash", "HIGH"),
    });
    expect(pending.request_id).toBeTruthy();
    expect(pending.severity).toBe("HIGH");
    expect(pending.findings_count).toBe(1);
    expect(pending.status).toBe("pending");
    expect(pending.scope).toBe(null);
    expect(await svc.getRequest(pending.request_id)).toBe(pending);
  });

  test("resolve pops record, sets status and scope", async () => {
    const svc = new ApprovalService();
    const pending = await svc.createPending({
      ...base,
      tool_name: "Bash",
      result: makeResult(),
    });
    const resolved = svc.resolveRequest(
      pending.request_id,
      "approved",
      "similar",
    );
    expect(resolved).toBe(pending);
    expect(pending.status).toBe("approved");
    expect(pending.scope).toBe("similar");
    expect(await svc.getRequest(pending.request_id)).toBe(null);
    expect(await pending.waitDecision()).toBe("approved");
  });

  test("resolve unknown id returns null", () => {
    const svc = new ApprovalService();
    expect(svc.resolveRequest("missing-id", "approved")).toBe(null);
  });

  test("exact requester rejects mismatch, accepts admin and match", async () => {
    const svc = new ApprovalService();
    const mk = () =>
      svc.createPending({
        ...base,
        tool_name: "Bash",
        result: makeResult(),
        identity_policy: "exact_requester",
      });
    const actor = {
      sessionId: "s1",
      rootSessionId: "root-1",
      userId: "u1",
      channel: "console",
      agentId: "agent-A",
    };
    const p1 = await mk();
    expect(() =>
      svc.resolveRequest(p1.request_id, "approved", null, {
        actor: { ...actor, userId: "other" },
      }),
    ).toThrow(ApprovalIdentityMismatchError);
    expect(svc.resolveRequest(p1.request_id, "approved", null, { actor })).toBe(
      p1,
    );

    const p2 = await mk();
    expect(
      svc.resolveRequest(p2.request_id, "approved", null, {
        actor: { ...actor, userId: "other", isAdmin: true },
      }),
    ).toBe(p2);

    const p3 = await mk();
    expect(() => svc.resolveRequest(p3.request_id, "denied")).toThrow(
      ApprovalIdentityMismatchError,
    );
    // Timeout resolution is the actor-free exception.
    expect(svc.resolveRequest(p3.request_id, "timeout")).toBe(p3);
  });

  test("pending by session is FIFO and excludes resolved/other", async () => {
    const svc = new ApprovalService();
    const a = await svc.createPending({
      ...base,
      tool_name: "A",
      result: makeResult(),
    });
    const b = await svc.createPending({
      ...base,
      tool_name: "B",
      result: makeResult(),
    });
    await svc.createPending({
      ...base,
      session_id: "s2",
      tool_name: "C",
      result: makeResult(),
    });
    expect(await svc.getPendingBySession("s1")).toBe(a);
    svc.resolveRequest(a.request_id, "denied");
    expect(await svc.getPendingBySession("s1")).toBe(b);
    expect(
      (await svc.getAllPendingBySession("s1")).map((p) => p.tool_name),
    ).toEqual(["B"]);
    expect((await svc.listPendingBySession("s1")).length).toBe(1);
  });

  test("pending by root session includes children; by agent no leak", async () => {
    const svc = new ApprovalService();
    await svc.createPending({
      ...base,
      session_id: "child",
      tool_name: "A",
      result: makeResult(),
    });
    await svc.createPending({
      ...base,
      root_session_id: "other-root",
      agent_id: "agent-B",
      tool_name: "B",
      result: makeResult(),
    });
    expect((await svc.getPendingByRootSession("root-1")).length).toBe(1);
    expect((await svc.getAllPendingByAgent("agent-A")).length).toBe(1);
    expect((await svc.getAllPendingByAgent("agent-B")).length).toBe(1);
  });

  test("waitForApproval resolves, times out, unknown throws", async () => {
    const svc = new ApprovalService();
    await expect(svc.waitForApproval("nope", 1)).rejects.toThrow("not found");
    const p1 = await svc.createPending({
      ...base,
      tool_name: "A",
      result: makeResult(),
      timeout_seconds: 30,
    });
    const waiting = svc.waitForApproval(p1, 30);
    svc.resolveRequest(p1.request_id, "approved");
    expect(await waiting).toBe("approved");

    const p2 = await svc.createPending({
      ...base,
      tool_name: "B",
      result: makeResult(),
      timeout_seconds: 0.05,
    });
    expect(await svc.waitForApproval(p2, 5)).toBe("timeout");
    expect(p2.status).toBe("timeout");
  });

  test("cancel stale matches only same tool_call id", async () => {
    const svc = new ApprovalService();
    const mk = (id: string) =>
      svc.createPending({
        ...base,
        tool_name: "A",
        result: makeResult(),
        extra: { tool_call: { id, name: "A", input: {} } },
      });
    const p1 = await mk("tc-1");
    const p2 = await mk("tc-2");
    expect(await svc.cancelStalePendingForToolCall("s1", "tc-1")).toBe(1);
    expect(p1.status).toBe("superseded");
    expect(await p1.waitDecision()).toBe("timeout");
    expect(p2.status).toBe("pending");
    expect(await svc.cancelStalePendingForToolCall("s1", "tc-x")).toBe(0);
  });

  test("cancel all by root session denies and clears", async () => {
    const svc = new ApprovalService();
    await svc.createPending({ ...base, tool_name: "A", result: makeResult() });
    await svc.createPending({
      ...base,
      session_id: "child",
      tool_name: "B",
      result: makeResult(),
    });
    await svc.createPending({
      ...base,
      root_session_id: "keep",
      tool_name: "C",
      result: makeResult(),
    });
    expect(await svc.cancelAllPendingByRootSession("root-1")).toBe(2);
    expect((await svc.getPendingByRootSession("root-1")).length).toBe(0);
    expect((await svc.getPendingByRootSession("keep")).length).toBe(1);
  });

  test("createPendingSummary propagates and extra overrides payload", async () => {
    const svc = new ApprovalService();
    const pending = await svc.createPendingSummary({
      ...base,
      summary: {
        sourceType: "driver_policy",
        name: "driver:x:y",
        severity: "medium",
        findingsCount: 1,
        resultSummary: "summary text",
        payload: { k: "payload", keep: 1 },
      },
      extra: { k: "extra" },
    });
    expect(pending.tool_name).toBe("driver:x:y");
    expect(pending.result_summary).toBe("summary text");
    expect(pending.extra["k"]).toBe("extra");
    expect(pending.extra["keep"]).toBe(1);
    expect(pending.extra["source_type"]).toBe("driver_policy");
  });

  test("channel notification fired for non-console with instance", async () => {
    const svc = new ApprovalService();
    const calls: Array<Record<string, unknown>> = [];
    const instance = {
      sendApprovalNotification: async (args: Record<string, unknown>) => {
        calls.push(args);
      },
    };
    await svc.createPending({
      ...base,
      channel: "telegram",
      tool_name: "Bash",
      result: makeResult(),
      extra: { _channel_instance: instance, channel_meta: { chat: 1 } },
    });
    await Bun.sleep(10);
    expect(calls.length).toBe(1);
    expect(calls[0]?.["sessionId"]).toBe("s1");
    expect(calls[0]?.["toolName"]).toBe("Bash");
  });

  test("singleton", () => {
    setApprovalServiceForTest(null);
    expect(getApprovalService()).toBe(getApprovalService());
    setApprovalServiceForTest(null);
  });
});

function response(
  over: Partial<Record<string, unknown>> = {},
): ClassifierResponseLike {
  return {
    content: {
      impact: {
        choice: "routine",
        probabilities: {
          read_only: 0.05,
          routine: 0.9,
          risky: 0.03,
          unclear: 0.02,
        },
        confidence: 0.9,
      },
      destructive: { probability: 0.01 },
      secret_exposure: { probability: 0.01 },
      privilege_change: { probability: 0.01 },
      ...over,
    },
  };
}

describe("decision model", () => {
  test("interpret allows low risk, blocks risky/high-probability-risk", () => {
    expect(interpretDecisionResponse(response()).needsApproval).toBe(false);
    expect(
      interpretDecisionResponse(response({ destructive: { probability: 0.5 } }))
        .needsApproval,
    ).toBe(true);
    expect(
      interpretDecisionResponse(
        response({
          impact: {
            choice: "risky",
            probabilities: {
              read_only: 0.05,
              routine: 0.1,
              risky: 0.8,
              unclear: 0.05,
            },
            confidence: 0.9,
          },
        }),
      ).needsApproval,
    ).toBe(true);
    // baseline_ask raises the confidence bar and lowers risk tolerance
    expect(interpretDecisionResponse(response(), true).needsApproval).toBe(
      true,
    );
    expect(() => interpretDecisionResponse({ content: {} })).toThrow();
  });

  test("code preflight rejects credentials and sensitive literals", () => {
    expect(codePreflight("x = 1 + 2\nprint(x)")).toBe(null);
    expect(codePreflight("api_key = 'abc'")).toContain("credential");
    expect(codePreflight("token_count = 3")).toBe(null);
    expect(codePreflight("path = '/home/u/.env'")).not.toBe(null);
    expect(codePreflight("print('unterminated)")).not.toBe(null);
    expect(codePreflight("x = " + "1".repeat(17_000))).toContain("exceeds");
  });

  test("read-only shell listing narrow recognition", () => {
    expect(isReadOnlyShellListing("Bash", "ls -la /tmp")).toBe(true);
    expect(isReadOnlyShellListing("Bash", "ls | grep foo")).toBe(true);
    expect(isReadOnlyShellListing("Bash", "ls -la; rm x")).toBe(false);
    expect(isReadOnlyShellListing("Bash", "ls ~/.ssh")).toBe(false);
    expect(isReadOnlyShellListing("read_file", "ls")).toBe(false);
  });

  test("assess short-circuits read-only and broad/sensitive targets", async () => {
    let calls = 0;
    const deps = {
      evaluate: async () => {
        calls++;
        return response();
      },
    };
    const ro = await assessToolCall(
      { toolName: "read_file", target: "/etc/passwd" },
      deps,
    );
    expect(ro.needsApproval).toBe(false);
    expect(calls).toBe(0);
    const broad = await assessToolCall({ toolName: "Bash", target: "*" }, deps);
    expect(broad.needsApproval).toBe(true);
    expect(broad.reason).toContain("too broad");
    const sens = await assessToolCall(
      { toolName: "Bash", target: "cat ~/.env" },
      deps,
    );
    expect(sens.needsApproval).toBe(true);
    expect(sens.reason).toContain("cannot be safely shared");
    const paramName = await assessToolCall(
      { toolName: "Bash", target: "ls /tmp", params: { api_key: "x" } },
      deps,
    );
    expect(paramName.needsApproval).toBe(true);
    expect(paramName.reason).toContain("sensitive parameter name");
    expect(calls).toBe(0);
  });

  test("assess calls evaluator and fails closed on errors", async () => {
    const ok = await assessToolCall(
      { toolName: "Bash", target: "touch /tmp/x" },
      { evaluate: async () => response() },
    );
    expect(ok.needsApproval).toBe(false);
    const bad = await assessToolCall(
      { toolName: "Bash", target: "touch /tmp/x" },
      {
        evaluate: async () => {
          throw new Error("boom");
        },
      },
    );
    expect(bad.needsApproval).toBe(true);
    expect(bad.errorType).toBe("invalid_response");
  });

  test("assess code mode sends python_script state", async () => {
    let seen: Record<string, unknown> | null = null;
    const result = await assessToolCall(
      { toolName: "RunCode", target: "print(1)" },
      {
        evaluate: async (state) => {
          seen = state;
          return response();
        },
      },
    );
    expect(result.needsApproval).toBe(false);
    expect((seen as Record<string, unknown> | null)?.["input_kind"]).toBe(
      "python_script",
    );
    expect((seen as Record<string, unknown> | null)?.["code"]).toBe("print(1)");
    expect((seen as Record<string, unknown> | null)?.["target"]).toBe(
      undefined,
    );
  });
});
