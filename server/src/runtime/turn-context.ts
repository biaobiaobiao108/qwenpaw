// Port of runtime/turn_context.py. Python ContextVars become
// AsyncLocalStorage slots; detachedTurnContext returns a snapshot
// with the submitting turn's slots cleared.
import { AsyncLocalStorage } from "node:async_hooks";
import type { ProviderTurn } from "./provider-turn.ts";

export const currentProviderTurn = new AsyncLocalStorage<ProviderTurn | null>();
export const currentRunStreams = new AsyncLocalStorage<unknown>();
export const requestIdentity = new AsyncLocalStorage<unknown>();
export const currentAcpTurnTokenCounts = new AsyncLocalStorage<Record<
  string,
  number
> | null>();
// Port of app/agent_context.py get_current_session_id context var.
// Loop gates key per-session state by it; defaults to "default".
export const currentSessionId = new AsyncLocalStorage<string | null>();

export function getCurrentSessionId(): string {
  return currentSessionId.getStore() || "default";
}

export interface DetachedTurnContext {
  providerTurn: ProviderTurn | null;
  runStreams: unknown;
  acpTurnTokenCounts: Record<string, number> | null;
}

export function detachedTurnContext(): DetachedTurnContext {
  return {
    providerTurn: null,
    runStreams: undefined,
    acpTurnTokenCounts: null,
  };
}

export function runDetached<T>(ctx: DetachedTurnContext, fn: () => T): T {
  return currentProviderTurn.run(ctx.providerTurn, () =>
    currentRunStreams.run(ctx.runStreams, () =>
      currentAcpTurnTokenCounts.run(ctx.acpTurnTokenCounts, fn),
    ),
  );
}
