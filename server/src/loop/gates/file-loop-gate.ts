// Port of loop/gates/file_loop_gate.py.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  StopAction,
  type StopGateContext,
  type StopHandlerResult,
} from "./base.ts";
import { LoopGate } from "./loop-gate.ts";

interface FileLoopState {
  active: boolean;
  iteration: number;
  workspaceDir: string;
}

export abstract class FileLoopGate extends LoopGate {
  protected readonly maxIterations = 30;

  override readonly priority = 90;

  protected activate(workspaceDir?: string | null): void {
    const ws = workspaceDir || ".";
    const stateDir = FileLoopGate.buildStateDir(ws, LoopGate.sessionId());
    mkdirSync(stateDir, { recursive: true });
    super.activate({
      active: true,
      iteration: 0,
      workspaceDir: ws,
    } satisfies FileLoopState);
  }

  override async check(_ctx: StopGateContext): Promise<StopHandlerResult> {
    void _ctx;
    const state = this.state<FileLoopState>();
    if (state === undefined || !state.active) {
      return { action: StopAction.Bypass };
    }
    state.iteration += 1;
    if (state.iteration > this.maxIterations) {
      this.deactivate();
      return {
        action: StopAction.Terminate,
        reason: `${this.name} max iterations (${this.maxIterations})`,
      };
    }
    const stateDir = FileLoopGate.buildStateDir(
      state.workspaceDir || ".",
      LoopGate.sessionId(),
    );
    if (this.isComplete(stateDir)) {
      this.deactivate();
      return {
        action: StopAction.Terminate,
        reason: `${this.name} completed`,
      };
    }
    return {
      action: StopAction.InterruptAndContinue,
      reason: `${this.name} iteration ${state.iteration}/${this.maxIterations}`,
    };
  }

  protected abstract isComplete(stateDir: string): boolean;

  static buildStateDir(workspaceDir: string, sid: string): string {
    return join(workspaceDir, ".qwenpaw", "loop_state", sid);
  }
}
