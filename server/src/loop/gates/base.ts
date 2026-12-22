// Port of loop/gates/base.py: StopGate ABC, StopAction,
// StopHandlerResult, StopHandlerRegistration. Python mutable
// dataclass fields become optional interface fields.
import type { Msg } from "../../agentscope/message.ts";

export const StopAction = {
  Bypass: "bypass",
  InterruptAndContinue: "interrupt_and_continue",
  Terminate: "terminate",
} as const;
export type StopAction = (typeof StopAction)[keyof typeof StopAction];

export interface StopGateContext {
  final_msg?: Msg | null;
  agent?: unknown;
  iteration?: number;
  has_tool_calls?: boolean;
  // Cumulative usage for the current user turn (prompt/completion
  // tokens). Python reads it from TokenRecordingModelWrapper; the TS
  // agent loop accumulates it per turn and passes it here.
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

export interface StopHandlerResult {
  action: StopAction;
  continuationMessage?: string;
  reason?: string;
  resetPeers?: boolean;
  continuationMetadata?: Record<string, unknown> | null;
  finalMessage?: Msg | null;
  injectOnToolCall?: boolean;
  // For prompts that require I/O, invoked only if this gate is selected.
  prepareContinuation?: (ctx: StopGateContext) => Promise<string>;
}

export function bypassResult(): StopHandlerResult {
  return { action: StopAction.Bypass };
}

export function terminateResult(reason = ""): StopHandlerResult {
  return reason
    ? { action: StopAction.Terminate, reason }
    : { action: StopAction.Terminate };
}

export abstract class StopGate {
  abstract readonly name: string;
  readonly priority: number = 100;
  abstract check(ctx: StopGateContext): Promise<StopHandlerResult | null>;
  buildContinuation(): string {
    return "";
  }
  resetTurn(): void {}
  resetSession(): void {}
}

export interface StopHandlerRegistration {
  pluginId: string;
  handler: StopHandlerLike;
  priority?: number;
  name: string;
  scope?: string;
  isActive?: (() => boolean) | null;
  ownerPluginId?: string;
}

// A registered handler is normally a StopHandler; the runner also
// tolerates plain callables returning dict results (Python parity).
export type StopHandlerLike =
  | StopHandler
  | ((
      ctx: StopGateContext,
    ) => Promise<StopHandlerResult | Record<string, unknown> | null>);

export class StopHandler {
  private gateList: StopGate[] = [];

  register(gate: StopGate): void {
    this.gateList.push(gate);
    this.gateList.sort((a, b) => a.priority - b.priority);
  }

  unregister(name: string): void {
    this.gateList = this.gateList.filter((g) => g.name !== name);
  }

  replace(gates: Iterable<StopGate>): void {
    this.gateList = [...gates].sort((a, b) => a.priority - b.priority);
  }

  get gates(): StopGate[] {
    return [...this.gateList];
  }

  resetTurn(): void {
    this.resetGates("resetTurn");
  }

  resetSession(): void {
    this.resetGates("resetSession");
  }

  private resetGates(method: "resetTurn" | "resetSession"): void {
    for (const gate of this.gateList) {
      try {
        gate[method]();
      } catch (err) {
        console.warn(`StopGate '${gate.name}' ${method} raised`, err);
      }
    }
  }

  // Python StopHandler.__call__: gates in priority order; first
  // TERMINATE wins immediately; the first INTERRUPT_AND_CONTINUE is
  // selected but later terminating gates still take precedence.
  async call(ctx: StopGateContext): Promise<StopHandlerResult> {
    if (this.gateList.length === 0) {
      return { action: StopAction.Terminate };
    }
    let continueResult: StopHandlerResult | null = null;
    let continueGate: StopGate | null = null;
    for (const gate of this.gateList) {
      let result: StopHandlerResult | null;
      try {
        result = await gate.check(ctx);
      } catch (err) {
        console.warn(`StopGate '${gate.name}' raised, skipping`, err);
        continue;
      }
      if (result === null || result.action === StopAction.Bypass) {
        continue;
      }
      if (result.action === StopAction.Terminate) {
        return result;
      }
      if (continueResult === null) {
        continueResult = result;
        continueGate = gate;
      }
    }
    if (continueResult === null || continueGate === null) {
      return { action: StopAction.Terminate };
    }
    // Finish any I/O before resetting peer budgets for the next sub-turn.
    let msg: string | null = null;
    if (continueResult.prepareContinuation) {
      msg = await continueResult.prepareContinuation(ctx);
    }
    this.maybeResetPeers(continueResult, continueGate);
    if (msg === null) {
      msg = continueGate.buildContinuation();
    }
    return {
      action: StopAction.InterruptAndContinue,
      continuationMessage: msg,
      ...(continueResult.injectOnToolCall !== undefined
        ? { injectOnToolCall: continueResult.injectOnToolCall }
        : {}),
      ...(continueResult.reason !== undefined
        ? { reason: continueResult.reason }
        : {}),
      ...(continueResult.continuationMetadata !== undefined
        ? { continuationMetadata: continueResult.continuationMetadata }
        : {}),
      ...(continueResult.finalMessage !== undefined
        ? { finalMessage: continueResult.finalMessage }
        : {}),
    };
  }

  private maybeResetPeers(result: StopHandlerResult, selected: StopGate): void {
    if (!result.resetPeers) return;
    for (const gate of this.gateList) {
      if (gate !== selected) gate.resetTurn();
    }
  }
}
