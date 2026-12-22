// Port of runtime/heartbeat.py: wrap an async iterator so it
// yields HEARTBEAT_TICK whenever the source is idle for the
// interval. One pending next() is kept alive across ticks, as in
// Python; cleanup closes the source and mirrors Python's
// failure-vs-cleanup error precedence.
export const HEARTBEAT_INTERVAL_SECONDS = 25.0;
export const HEARTBEAT_TICK: unique symbol = Symbol("heartbeat_tick");
export type HeartbeatTick = typeof HEARTBEAT_TICK;

function isAbortLike(exc: unknown): boolean {
  return (
    exc instanceof Error &&
    (exc.name === "AbortError" || exc.name === "GeneratorExit")
  );
}

export async function* iterWithHeartbeat<T>(
  source: AsyncIterator<T>,
  intervalSeconds: number,
): AsyncGenerator<T | HeartbeatTick> {
  let pending: Promise<IteratorResult<T>> | null = null;
  let failure: unknown = null;
  let hasFailure = false;
  try {
    for (;;) {
      if (pending === null) {
        pending = source.next();
        // Avoid an unhandled rejection if cleanup abandons it.
        void pending.catch(() => undefined);
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const raced = await Promise.race([
        pending.then(
          (value) => ({ kind: "value" as const, value }),
          (error: unknown) => ({ kind: "error" as const, error }),
        ),
        new Promise<{ kind: "tick" }>((resolveTick) => {
          timer = setTimeout(
            () => resolveTick({ kind: "tick" }),
            intervalSeconds * 1000,
          );
        }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
      if (raced.kind === "tick") {
        yield HEARTBEAT_TICK;
        continue;
      }
      const completed = pending;
      pending = null;
      if (raced.kind === "error") throw raced.error;
      void completed;
      const result = raced.value;
      if (result.done) return;
      yield result.value;
    }
  } catch (exc) {
    failure = exc;
    hasFailure = true;
    throw exc;
  } finally {
    let cleanupError: unknown = null;
    let hasCleanupError = false;
    try {
      if (pending !== null) {
        try {
          await pending;
        } catch {
          void 0;
        }
      }
      if (typeof source.return === "function") {
        await source.return();
      }
    } catch (exc) {
      cleanupError = exc;
      hasCleanupError = true;
    }
    if (hasCleanupError) {
      // eslint-disable-next-line no-unsafe-finally -- mirrors Python: cleanup errors replace a clean/aborted exit
      if (!hasFailure || isAbortLike(failure)) throw cleanupError;
      console.warn("Heartbeat cleanup failed", cleanupError);
    }
  }
}
