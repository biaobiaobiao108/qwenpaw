// Port of tool_calls/_hooks.py.
import type { ToolCallContext } from "./context.ts";
import type { ToolFinalResponse } from "./entry.ts";

export type BeforeHook = (
  input: Record<string, unknown>,
  ctx: ToolCallContext,
) => Promise<Record<string, unknown> | null>;

export type AfterHook = (
  response: ToolFinalResponse,
  ctx: ToolCallContext,
) => Promise<ToolFinalResponse | null>;

export interface ToolHookPair {
  before: BeforeHook | null;
  after: AfterHook | null;
  defaultTimeoutSecs: number | null;
  maxInternalTimeoutSecs: number | null;
}

const EMPTY_PAIR: ToolHookPair = {
  before: null,
  after: null,
  defaultTimeoutSecs: null,
  maxInternalTimeoutSecs: null,
};

export class ToolHookRegistry {
  private hooks = new Map<string, ToolHookPair>();

  register(
    toolName: string,
    fields: {
      before?: BeforeHook | null;
      after?: AfterHook | null;
      defaultTimeoutSecs?: number | null;
      maxInternalTimeoutSecs?: number | null;
    },
  ): void {
    // Calling multiple times merges fields; only explicitly-passed
    // fields overwrite.
    const existing = this.hooks.get(toolName) ?? EMPTY_PAIR;
    this.hooks.set(toolName, {
      before: fields.before !== undefined ? fields.before : existing.before,
      after: fields.after !== undefined ? fields.after : existing.after,
      defaultTimeoutSecs:
        fields.defaultTimeoutSecs !== undefined
          ? fields.defaultTimeoutSecs
          : existing.defaultTimeoutSecs,
      maxInternalTimeoutSecs:
        fields.maxInternalTimeoutSecs !== undefined
          ? fields.maxInternalTimeoutSecs
          : existing.maxInternalTimeoutSecs,
    });
  }

  unregister(toolName: string): void {
    this.hooks.delete(toolName);
  }

  get(toolName: string): ToolHookPair {
    return this.hooks.get(toolName) ?? EMPTY_PAIR;
  }
}
