// Port of loop/gates/loop_gate.py: per-session state isolation via
// activate()/deactivate()/_state(), keyed by the current session id
// (AsyncLocalStorage, default "default").
import { getCurrentSessionId } from "../../runtime/turn-context.ts";
import { StopGate } from "./base.ts";

export abstract class LoopGate extends StopGate {
  protected sessions = new Map<string, unknown>();

  static sessionId(): string {
    return getCurrentSessionId();
  }

  protected state<T>(): T | undefined {
    return this.sessions.get(getCurrentSessionId()) as T | undefined;
  }

  protected activate(state: unknown = null): void {
    this.sessions.set(getCurrentSessionId(), state);
  }

  protected deactivate(): void {
    this.sessions.delete(getCurrentSessionId());
  }

  hasState(): boolean {
    return this.sessions.has(getCurrentSessionId());
  }

  override resetSession(): void {
    this.deactivate();
  }
}
