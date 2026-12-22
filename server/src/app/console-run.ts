import type { ConsoleRun, ConsoleRunHub } from "./console-chat.ts";
import { isTerminalItem, type WorkspaceStreamQuery } from "./stream-query.ts";
import type { RuntimeRequestLike } from "../runtime/runtime.ts";
import { pythonJsonDumps } from "../runtime/schemas.ts";

// Both task and chat subscribers must see exactly the outcome that the
// caller persists. Wait for upstream settlement before publishing success.
export async function streamConsoleRun(
  hub: ConsoleRunHub,
  run: ConsoleRun,
  request: RuntimeRequestLike,
  createQuery: () => WorkspaceStreamQuery,
): Promise<Record<string, unknown>> {
  const signal = run.controller.signal;
  let terminal: Record<string, unknown> | undefined;
  let failure: unknown;
  const emit = (item: unknown) =>
    hub.emit(run, `data: ${pythonJsonDumps(item)}\n\n`);
  try {
    if (!signal.aborted) {
      const query = createQuery();
      const iterator = query.streamQuery(request, signal);
      // Do not await return() behind a stalled next(). The runtime retains its
      // identity lock until cleanup actually finishes.
      while (!signal.aborted) {
        const next = await new Promise<IteratorResult<unknown>>(
          (resolve, reject) => {
            const abort = () => resolve({ done: true, value: undefined });
            signal.addEventListener("abort", abort, { once: true });
            iterator
              .next()
              .then(resolve, reject)
              .finally(() => signal.removeEventListener("abort", abort));
          },
        );
        if (signal.aborted) {
          void iterator.return?.(undefined).catch(() => undefined);
          break;
        }
        if (next.done) break;
        if (terminal) continue;
        if (isTerminalItem(next.value)) terminal = next.value;
        else emit(next.value);
      }
    }
  } catch (error) {
    failure = error;
    if (terminal?.status === "completed") terminal = undefined;
  }
  const base = { object: "response", session_id: request.session_id };
  const outcome = signal.aborted
    ? { ...base, status: "cancelled" }
    : (terminal ?? {
        ...base,
        status: "failed",
        error: {
          code: "sdk_error",
          message:
            failure instanceof Error
              ? failure.message
              : "Stream ended without a terminal response.",
        },
      });
  emit(outcome);
  return outcome;
}
