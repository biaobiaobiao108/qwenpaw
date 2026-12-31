import { expect, test } from "bun:test";
import { getApprovalService } from "../app/approvals/service.ts";
import { executionPolicy } from "./execution-policy.ts";
test.each(["approved", "denied", "cancelled"] as const)(
  "strict tools wait for an explicit decision (%s)",
  async (decision) => {
    const session = crypto.randomUUID();
    const service = getApprovalService();
    const policy = executionPolicy({
      agentId: "default",
      workspace: "/tmp",
      projectDirs: [],
      route: {
        session_id: session,
        root_session_id: session,
        user_id: "test",
        channel: "console",
      },
      level: "STRICT",
      toolGuard: {},
      fileGuard: {},
    });
    expect(policy.allowHostedSearch).toBe(false);
    let calls = 0;
    const tool = policy.wrap({
      name: "sample",
      description: "sample",
      parameters: {},
      execute() {
        calls++;
        return "ok";
      },
    });
    const controller = new AbortController();
    const response = Promise.resolve(
      tool.execute({}, { signal: controller.signal }),
    );
    await Bun.sleep(5);
    const [pending] = await service.getAllPendingBySession(session);
    expect(pending).toBeDefined();
    expect(calls).toBe(0);
    if (decision === "cancelled") controller.abort();
    else service.resolveRequest(pending!.request_id, decision);
    if (decision === "approved") expect(await response).toBe("ok");
    else await expect(response).rejects.toThrow();
    expect(calls).toBe(decision === "approved" ? 1 : 0);
    expect(await service.getAllPendingBySession(session)).toHaveLength(0);
  },
);

test("required sandbox and denied tools remain enforced even with approval prompts off", async () => {
  const policy = executionPolicy({
    agentId: "default",
    workspace: "/tmp",
    projectDirs: [],
    route: {},
    level: "off",
    toolGuard: { denied_tools: ["sample", "web_search"] },
    fileGuard: {},
    sandboxRequired: true,
  });
  expect(policy.allowHostedSearch).toBe(false);
  for (const name of [
    "sample",
    "execute_shell_command",
    "browser",
    "web_fetch",
    "web_map",
    "web_crawl",
  ]) {
    const tool = policy.wrap({
      name,
      description: "test",
      parameters: {},
      execute: () => "unexpected execution",
    });
    await expect(Promise.resolve(tool.execute({}, {}))).rejects.toThrow();
  }
});

test("browser requires a sandbox config even when sandboxing is not required", async () => {
  const policy = executionPolicy({
    agentId: "default",
    workspace: "/tmp",
    projectDirs: [],
    route: {},
    level: "off",
    toolGuard: {},
    fileGuard: {},
    sandboxRequired: false,
  });
  const browser = policy.wrap({
    name: "browser",
    description: "test",
    parameters: {},
    execute: () => "unexpected execution",
  });
  await expect(Promise.resolve(browser.execute({}, {}))).rejects.toThrow(
    "Sandbox required but unavailable",
  );
  for (const name of [
    "execute_shell_command",
    "web_fetch",
    "web_map",
    "web_crawl",
  ]) {
    const tool = policy.wrap({
      name,
      description: "test",
      parameters: {},
      execute: () => "ran",
    });
    expect(await tool.execute({}, {})).toBe("ran");
  }
});

test("unattended tasks cannot auto-approve a strict action", async () => {
  const policy = executionPolicy({
    agentId: "default",
    workspace: "/tmp",
    projectDirs: [],
    interactive: false,
    route: {},
    level: "strict",
    toolGuard: {},
    fileGuard: {},
  });
  const tool = policy.wrap({
    name: "sample",
    description: "test",
    parameters: {},
    execute: () => "unexpected execution",
  });
  await expect(Promise.resolve(tool.execute({}, {}))).rejects.toThrow(
    "unavailable",
  );
});
