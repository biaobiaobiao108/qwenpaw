// Port of tool_calls/_context.py. Python asyncio.Event becomes a
// promise with a resolver; deadlines are epoch ms (performance.now()
// based monotonic values surface through remaining()).
import { AsyncLocalStorage } from "node:async_hooks";

export const CancelReason = {
  User: "user",
  Timeout: "timeout",
  TaskTimeout: "task_timeout",
  Agent: "agent",
  Shutdown: "shutdown",
} as const;
export type CancelReason = (typeof CancelReason)[keyof typeof CancelReason];

export const OffloadReason = {
  User: "user",
  Timeout: "timeout",
} as const;
export type OffloadReason = (typeof OffloadReason)[keyof typeof OffloadReason];

export function formatCancelMessage(
  toolName: string,
  cancelReason: CancelReason | null,
): string {
  if (cancelReason === CancelReason.User) {
    return (
      `Tool \`${toolName}\` was cancelled by the user. ` +
      "Do not retry this tool call unless the user explicitly asks."
    );
  }
  if (cancelReason === CancelReason.Timeout) {
    return (
      `Tool \`${toolName}\` was cancelled due to timeout. ` +
      "Do not retry with the same timeout unless the user asks; " +
      "consider a longer timeout or a different approach."
    );
  }
  if (cancelReason === CancelReason.TaskTimeout) {
    return (
      `Tool \`${toolName}\` was cancelled because the task timed out. ` +
      "Do not retry this tool call unless a new task is started."
    );
  }
  const reason = cancelReason ?? "unknown";
  return (
    `Tool \`${toolName}\` was cancelled (reason=${reason}). ` +
    "Do not retry unless appropriate for the new situation."
  );
}

// Minimal one-shot signal mirroring asyncio.Event.
export class CancelSignal {
  protected resolver: (() => void) | null = null;
  protected promise: Promise<void> | null = null;
  protected fired = false;

  set(): void {
    this.fired = true;
    this.resolver?.();
    this.resolver = null;
  }

  isSet(): boolean {
    return this.fired;
  }

  wait(): Promise<void> {
    if (this.fired) return Promise.resolve();
    this.promise ??= new Promise<void>((resolve) => {
      this.resolver = resolve;
    });
    return this.promise;
  }
}

// Deadline-change signal: resolves waiters, then re-arms on clear.
export class DeadlineSignal extends CancelSignal {
  clear(): void {
    this.fired = false;
    this.promise = null;
    this.resolver = null;
  }
}

class ToolCancellation extends CancelSignal {
  private readonly controller = new AbortController();
  get signal(): AbortSignal {
    return this.controller.signal;
  }
  override set(): void {
    super.set();
    this.controller.abort();
  }
}

export class ToolCallContext {
  readonly toolCallId: string;
  readonly executionId: string;
  readonly toolName: string;
  readonly sessionId: string;
  readonly agentId: string;
  readonly rootSessionId: string;
  readonly rootAgentId: string;
  readonly startedAt: number;
  offloadDeadline: number | null;
  killDeadline: number | null = null;
  readonly cancelEvent = new ToolCancellation();
  readonly deadlineChangedEvent = new DeadlineSignal();
  cancelReason: CancelReason | null = null;
  offloadReason: OffloadReason | null = null;
  extra: Record<string, unknown> = {};
  governanceMetadata: Record<string, unknown> = {};

  constructor(args: {
    toolCallId: string;
    executionId?: string;
    toolName: string;
    sessionId: string;
    agentId: string;
    rootSessionId: string;
    rootAgentId: string;
    startedAt: number;
    offloadDeadline: number | null;
  }) {
    this.toolCallId = args.toolCallId;
    this.executionId = args.executionId ?? crypto.randomUUID();
    this.toolName = args.toolName;
    this.sessionId = args.sessionId;
    this.agentId = args.agentId;
    this.rootSessionId = args.rootSessionId;
    this.rootAgentId = args.rootAgentId;
    this.startedAt = args.startedAt;
    this.offloadDeadline = args.offloadDeadline;
  }

  get isCancelled(): boolean {
    return this.cancelEvent.isSet();
  }

  remaining(): number | null {
    if (this.killDeadline === null) return null;
    return Math.max(0, this.killDeadline - performance.now());
  }
}

// Port of tool_calls/_ctxvars.py: ALS slot for the in-flight call.
const currentCallContext = new AsyncLocalStorage<ToolCallContext | null>();

export function getCallContext(): ToolCallContext | null {
  return currentCallContext.getStore() ?? null;
}

export function runWithCallContext<T>(
  ctx: ToolCallContext,
  fn: () => Promise<T>,
): Promise<T> {
  return currentCallContext.run(ctx, fn);
}
