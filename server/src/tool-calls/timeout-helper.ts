// Port of tool_calls/_timeout_helper.py. Deadlines are
// performance.now() epoch ms; secs arguments are durations.
import { getCallContext, type ToolCallContext } from "./context.ts";

export const OFFLOAD_TIMEOUT_RATIO = 0.5;
export const MIN_BACKGROUND_WINDOW_SECS = 30.0;
export const COORDINATOR_OWNED_EXEC_TIMEOUT_SECS = 24 * 3600;

export function armKillDeadline(
  ctx: ToolCallContext,
  secs: number,
  opts: { onlyIfUnset?: boolean } = {},
): boolean {
  // Arm kill_deadline and keep offload strictly earlier when needed.
  const onlyIfUnset = opts.onlyIfUnset ?? true;
  if (onlyIfUnset && ctx.killDeadline !== null) return true;
  if (secs === null || secs === undefined || Number.isNaN(secs) || secs < 0) {
    return false;
  }
  const now = performance.now();
  const desiredKill = now + secs * 1000;
  ctx.killDeadline = desiredKill;
  if (ctx.offloadDeadline !== null && ctx.offloadDeadline >= desiredKill) {
    let pulled = now + Math.max(0, secs * OFFLOAD_TIMEOUT_RATIO) * 1000;
    if (pulled >= desiredKill && secs > 0) {
      pulled = desiredKill - Math.min(1, (secs / 2) * 1000);
    }
    ctx.offloadDeadline = pulled;
  }
  ctx.deadlineChangedEvent.set();
  return true;
}

export async function cancellableWait<T>(
  taskOrPromise: Promise<T> | (() => Promise<T>),
  opts: {
    fallbackSecs?: number | null;
    asKillDeadline?: boolean;
  } = {},
): Promise<T> {
  // Run until completion or ctx.cancelEvent fires. With a call
  // context, cancellation rejects with a cancel-marked Error.
  const promise =
    typeof taskOrPromise === "function"
      ? (taskOrPromise as () => Promise<T>)()
      : taskOrPromise;
  const ctx = getCallContext();
  const fallbackSecs = opts.fallbackSecs ?? null;
  if (ctx === null) {
    if (fallbackSecs === null) return promise;
    return Promise.race([
      promise,
      Bun.sleep(fallbackSecs * 1000).then(() => {
        throw new Error("cancellable_wait timed out");
      }),
    ]);
  }
  if (opts.asKillDeadline && fallbackSecs !== null) {
    armKillDeadline(ctx, fallbackSecs);
  }
  return Promise.race([
    promise,
    ctx.cancelEvent.wait().then(() => {
      throw new ToolCancelledError(ctx.cancelReason);
    }),
  ]);
}

export class ToolCancelledError extends Error {
  readonly cancelReason: string | null;
  constructor(cancelReason: string | null) {
    super(`tool cancelled by manager (reason=${cancelReason})`);
    this.name = "AbortError";
    this.cancelReason = cancelReason;
  }
}

export function effectiveTimeout(
  defaultSecs: number,
  opts: { maxAmplify?: number } = {},
): number {
  const ctx = getCallContext();
  if (ctx === null) return defaultSecs;
  if (ctx.killDeadline === null) return defaultSecs;
  const remaining = Math.max(0, ctx.killDeadline - performance.now());
  const remainingSecs = remaining / 1000;
  return Math.max(
    0,
    Math.min(remainingSecs, defaultSecs * (opts.maxAmplify ?? 5.0)),
  );
}
