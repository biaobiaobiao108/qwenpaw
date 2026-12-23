import type { ToolCoordinator } from "./coordinator.ts";
import type { ToolCallContext } from "./context.ts";
import {
  ToolResultError,
  type Tool,
  type ToolContext,
  type ToolOutput,
} from "../agentscope/toolkit.ts";
import { toolResultText } from "../agentscope/message.ts";

// Batch steps use the registered tool (including its policy wrapper) and the
// same coordinator as direct calls. A step needs its result before advancing.
export async function executeCoordinatedTool(
  coordinator: ToolCoordinator,
  parent: ToolCallContext,
  tool: Tool,
  input: Record<string, unknown>,
  context: ToolContext,
  turnSignal?: AbortSignal,
): Promise<ToolOutput> {
  const signal = turnSignal
    ? AbortSignal.any([turnSignal, parent.cancelEvent.signal])
    : parent.cancelEvent.signal;
  signal.throwIfAborted();
  return tool.execute(input, {
    ...context,
    toolCallId: parent.toolCallId,
    executionId: parent.executionId,
    signal,
    executeChild: async (child, args, scope) => {
      const active = scope ? AbortSignal.any([scope, signal]) : signal;
      active.throwIfAborted();
      const response = await coordinator.execute({
        toolCallId: crypto.randomUUID(),
        toolName: child.name,
        input: args,
        sessionId: parent.sessionId,
        agentId: parent.agentId,
        rootAgentId: parent.rootAgentId,
        rootSessionId: parent.rootSessionId,
        allowOffload: false,
        run: (values, ctx) =>
          executeCoordinatedTool(
            coordinator,
            ctx,
            child,
            values,
            context,
            active,
          ),
      });
      active.throwIfAborted();
      if (response.state !== "success")
        throw new ToolResultError(toolResultText(response.content));
      return response.content;
    },
  });
}
