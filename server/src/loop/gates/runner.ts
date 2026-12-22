// Port of loop/gates/runner.py. Differences: the browser handoff
// signal (browser.handoff_signal) is not ported yet, so
// checkPendingGates accepts it through an optional seam and skips
// it when absent; pending gate state lives on the agent-like object
// fields gatePendingStop / gatePendingContinue.
import { textMsg, type Msg } from "../../agentscope/message.ts";
import { QWENPAW_MESSAGE_TAG_KEY } from "../../agents/context/scroll/manager.ts";
import { getCurrentSessionId } from "../../runtime/turn-context.ts";
import {
  StopAction,
  StopHandler,
  type StopGateContext,
  type StopHandlerLike,
  type StopHandlerRegistration,
  type StopHandlerResult,
} from "./base.ts";
import { LoopGate } from "./loop-gate.ts";

export const LOOP_CONTINUATION_MESSAGE_TAG = "loop_continuation";

export interface GatePendingAgentLike {
  state?: { context: Msg[] };
  gatePendingStop?: StopHandlerResult | null;
  gatePendingContinue?: StopHandlerResult | null;
}

function registrationIsActive(reg: StopHandlerRegistration): boolean {
  if (typeof reg.isActive === "function") {
    try {
      return Boolean(reg.isActive());
    } catch (err) {
      console.warn(`Stop handler '${reg.name}' active check raised`, err);
      return false;
    }
  }
  const handler = reg.handler;
  if (handler instanceof StopHandler) {
    return handler.gates.some(
      (gate) => gate instanceof LoopGate && gate.hasState(),
    );
  }
  return false;
}

function filterByScope(
  handlers: StopHandlerRegistration[],
): StopHandlerRegistration[] {
  let activeScope = "";
  for (const reg of handlers) {
    const scope = reg.scope ?? "";
    if (scope && scope !== "default" && registrationIsActive(reg)) {
      activeScope = scope;
      break;
    }
  }
  const result: StopHandlerRegistration[] = [];
  for (const reg of handlers) {
    const scope = reg.scope ?? "";
    if (!scope) {
      result.push(reg);
    } else if (activeScope && scope === activeScope) {
      result.push(reg);
    } else if (!activeScope && scope === "default") {
      result.push(reg);
    }
  }
  return result;
}

async function invokeHandler(
  handler: StopHandlerLike,
  ctx: StopGateContext,
): Promise<StopHandlerResult | Record<string, unknown> | null> {
  if (handler instanceof StopHandler) {
    return handler.call(ctx);
  }
  return handler(ctx);
}

export async function runStopHandlers(
  handlers: StopHandlerRegistration[],
  args: {
    agent: unknown;
    finalMsg?: Msg | null;
    iteration?: number;
    usage?: StopGateContext["usage"];
  },
): Promise<StopHandlerResult> {
  if (handlers.length === 0) {
    return { action: StopAction.Terminate };
  }
  const sorted = filterByScope(handlers).sort(
    (a, b) => (a.priority ?? 100) - (b.priority ?? 100),
  );
  const finalMsg = args.finalMsg ?? null;
  const ctx: StopGateContext = {
    final_msg: finalMsg,
    agent: args.agent,
    iteration: args.iteration ?? 0,
    has_tool_calls: finalMsg === null,
    ...(args.usage !== undefined ? { usage: args.usage } : {}),
  };
  for (const reg of sorted) {
    let result: StopHandlerResult | Record<string, unknown> | null;
    try {
      result = await invokeHandler(reg.handler, ctx);
    } catch (err) {
      console.warn(`Stop handler '${reg.name}' raised: ${String(err)}`);
      continue;
    }
    if (result === null) continue;
    if ("action" in result && typeof result.action === "string") {
      const action = result.action as string;
      if (
        action === StopAction.Terminate ||
        action === StopAction.InterruptAndContinue
      ) {
        return result as StopHandlerResult;
      }
      continue;
    }
    // Dict-shaped results from plain callables (Python parity).
    const dict = result as Record<string, unknown>;
    const action = String(dict["action"] ?? "stop");
    if (action === "stop") {
      return {
        action: StopAction.Terminate,
        reason: String(dict["reason"] ?? ""),
      };
    }
    if (action === "continue" || action === "block") {
      return {
        action: StopAction.InterruptAndContinue,
        continuationMessage: String(dict["message"] ?? ""),
        reason: String(dict["reason"] ?? ""),
      };
    }
  }
  return { action: StopAction.Terminate };
}

export function applyStopResult(
  agent: GatePendingAgentLike,
  stopResult: StopHandlerResult,
  args: { isToolCall: boolean },
): void {
  // Called after runStopHandlers in a tool-call iteration.
  // Defer stops and strategy warnings until tool results are processed.
  // Ordinary keep-working prompts are unnecessary on tool-call iterations.
  if (!args.isToolCall) return;
  if (stopResult.action === StopAction.Terminate && stopResult.reason) {
    agent.gatePendingStop = stopResult;
  } else if (
    stopResult.action === StopAction.InterruptAndContinue &&
    stopResult.injectOnToolCall &&
    stopResult.continuationMessage
  ) {
    agent.gatePendingContinue = stopResult;
  }
}

export function checkPendingGates(
  agent: GatePendingAgentLike,
  opts: {
    takeBrowserHandoff?: (sessionId: string) => { reason?: string } | null;
  } = {},
): StopHandlerResult | null {
  const continuation = agent.gatePendingContinue ?? null;
  agent.gatePendingContinue = null;

  const handoff = opts.takeBrowserHandoff?.(getCurrentSessionId());
  if (handoff) {
    return {
      action: StopAction.Terminate,
      reason: `Browser handoff: ${handoff.reason ?? ""}`,
    };
  }

  const pending = agent.gatePendingStop ?? null;
  if (pending !== null) {
    agent.gatePendingStop = null;
    return pending;
  }

  if (continuation !== null && agent.state) {
    const msg = textMsg("user", continuation.continuationMessage ?? "");
    msg.metadata = continuation.continuationMetadata ?? {
      [QWENPAW_MESSAGE_TAG_KEY]: LOOP_CONTINUATION_MESSAGE_TAG,
    };
    agent.state.context.push(msg);
  }
  return null;
}

export function clearPendingGateState(
  agent: GatePendingAgentLike | null | undefined,
): void {
  if (!agent) return;
  agent.gatePendingStop = null;
  agent.gatePendingContinue = null;
}
