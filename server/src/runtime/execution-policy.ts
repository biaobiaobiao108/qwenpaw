import { getApprovalService } from "../app/approvals/service.ts";
import { ToolResultError, type Tool } from "../agentscope/toolkit.ts";
import { ToolGuardEngine } from "../security/tool-guard/engine.ts";
import { toolExecutionLevelFromConfig } from "../security/tool-guard/execution-level.ts";
import { GuardedFunctionTool } from "./tool-guard.ts";

type Dict = Record<string, unknown>;
export function executionPolicy(opts: {
  agentId: string;
  workspace: string;
  projectDirs: string[];
  route: Dict;
  level: unknown;
  sandboxRequired?: boolean;
  interactive?: boolean;
  toolGuard: Dict;
  fileGuard: Dict;
}) {
  const engine = new ToolGuardEngine({
    config: opts.toolGuard,
    guardianContext: {
      workspaceRoot: opts.workspace,
      projectDirs: opts.projectDirs,
      config: { toolGuard: opts.toolGuard, fileGuard: opts.fileGuard },
    },
  });
  const level = toolExecutionLevelFromConfig(
    typeof opts.level === "string" ? opts.level : null,
  );
  // Provider-side calls cannot be paused for an individual local approval.
  const allowHostedSearch =
    !engine.isDenied("web_search") &&
    level !== "strict" &&
    level !== "jev" &&
    !engine.isGuarded("web_search");
  function wrap(tool: Tool): Tool {
    return {
      ...tool,
      async execute(input, ctx) {
        ctx.signal?.throwIfAborted();
        if (engine.isDenied(tool.name))
          throw new ToolResultError(
            "Tool denied by policy: " + tool.name + ". Do not retry.",
          );
        // The browser executes model-written code; it requires the
        // OS sandbox unconditionally, even when the operator has
        // disabled sandboxing for shell/web_fetch. The cell runner
        // inside the worker is confined by bwrap, but that layering
        // only counts when the worker itself is sandboxed.
        const needsSandbox =
          tool.name === "browser" ||
          (opts.sandboxRequired &&
            (tool.name === "execute_shell_command" ||
              tool.name === "web_fetch" ||
              tool.name === "web_map" ||
              tool.name === "web_crawl"));
        if (needsSandbox && !ctx.sandboxConfig)
          throw new ToolResultError(
            "Sandbox required but unavailable. Execution blocked.",
          );
        const service = getApprovalService();
        const guard = new GuardedFunctionTool({
          name: tool.name,
          engine,
          agentId: opts.agentId,
          requestContext: {
            ...opts.route,
            tool_call_id: ctx.toolCallId ?? crypto.randomUUID(),
            execution_id: ctx.executionId ?? crypto.randomUUID(),
          },
          resolveExecutionLevel: () => level,
          approvalService:
            opts.interactive === false
              ? null
              : {
                  async cancelStalePendingForToolCall(session, id) {
                    await service.cancelStalePendingForToolCall(session, id);
                  },
                  createPending: (args) => service.createPending(args),
                  async waitForApproval(pending, timeout) {
                    const cancel = () =>
                      service.resolveRequest(pending.request_id, "denied");
                    if (ctx.signal?.aborted) cancel();
                    ctx.signal?.addEventListener("abort", cancel, {
                      once: true,
                    });
                    try {
                      return await service.waitForApproval(
                        pending.request_id,
                        timeout,
                      );
                    } finally {
                      ctx.signal?.removeEventListener("abort", cancel);
                    }
                  },
                },
        });
        const decision = await guard.checkPermissions(input);
        ctx.signal?.throwIfAborted();
        if (decision.behavior !== "allow")
          throw new ToolResultError(decision.message);
        return tool.execute(input, ctx);
      },
    };
  }
  return {
    wrap,
    allowHostedSearch,
    isDenied: (name: string) => engine.isDenied(name),
  };
}
