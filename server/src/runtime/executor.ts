// Port of runtime/executor.py: drive the agent's reply stream
// with heartbeat wrapping and translate events through the
// Envelope. Agent is duck-typed on replyStream.
import { Envelope } from "./envelope.ts";
import {
  HEARTBEAT_INTERVAL_SECONDS,
  HEARTBEAT_TICK,
  iterWithHeartbeat,
} from "./heartbeat.ts";
import { SteerOutput } from "./steer.ts";

export interface ExecutorAgentLike {
  replyStream: (
    msgs: unknown[],
    signal?: AbortSignal,
  ) => AsyncGenerator<unknown>;
  state?: {
    context?: unknown[];
  } | null;
}

function isAbortLike(exc: unknown): boolean {
  return (
    exc instanceof Error &&
    (exc.name === "AbortError" || exc.name === "GeneratorExit")
  );
}

export class AgentExecutor {
  private readonly agent: ExecutorAgentLike;
  private readonly envelope: Envelope;

  constructor(agent: ExecutorAgentLike, envelope: Envelope) {
    this.agent = agent;
    this.envelope = envelope;
  }

  async *run(msgs: unknown[], signal?: AbortSignal): AsyncGenerator<unknown> {
    const agentIter = this.agent
      .replyStream(msgs, signal)
      [Symbol.asyncIterator]();
    const events = iterWithHeartbeat(
      agentIter,
      Math.min(1.0, HEARTBEAT_INTERVAL_SECONDS),
    );
    let lastActivity = performance.now() / 1000;
    let failure: unknown = null;
    let hasFailure = false;
    try {
      for await (const event of events) {
        if (event === HEARTBEAT_TICK) {
          yield* this.envelope.flushToolSnapshots();
          if (
            performance.now() / 1000 - lastActivity >=
            HEARTBEAT_INTERVAL_SECONDS
          ) {
            yield* this.envelope.heartbeat();
            lastActivity = performance.now() / 1000;
          }
          continue;
        }
        if (event instanceof SteerOutput) {
          yield event.output;
          continue;
        }
        lastActivity = performance.now() / 1000;
        this.maybeStampFinishedAt(event);
        yield* this.envelope.translateEvent(
          event as Parameters<Envelope["translateEvent"]>[0],
        );
      }
    } catch (exc) {
      failure = exc;
      hasFailure = true;
      throw exc;
    } finally {
      try {
        await events.return(undefined as never);
      } catch (exc) {
        // eslint-disable-next-line no-unsafe-finally -- mirrors Python: cleanup errors replace a clean/aborted exit
        if (!hasFailure || isAbortLike(failure)) throw exc;
        console.warn("Executor cleanup failed", exc);
      }
    }
  }

  private maybeStampFinishedAt(event: unknown): void {
    // Backfill finished_at on the reply's assistant message; see
    // the Python docstring (issue #6826). Best-effort: failures are
    // logged and never break the stream.
    try {
      const rec = event as Record<string, unknown>;
      const rawType = rec["type"];
      const evtType =
        typeof rawType === "object" && rawType !== null
          ? (rawType as { value: unknown }).value
          : rawType;
      if (evtType !== "REPLY_END") return;
      const context = this.agent.state?.context as
        Array<Record<string, unknown>> | undefined;
      if (!context || context.length === 0) return;
      const replyId = rec["reply_id"];
      let target: Record<string, unknown> | null = null;
      if (replyId !== undefined && replyId !== null) {
        for (let i = context.length - 1; i >= 0; i--) {
          if (context[i]?.["id"] === replyId) {
            target = context[i] as Record<string, unknown>;
            break;
          }
        }
      }
      if (target === null) {
        const last = context[context.length - 1] as Record<string, unknown>;
        if (last?.["role"] === "assistant") target = last;
      }
      if (target === null || target["finished_at"]) return;
      target["finished_at"] =
        (rec["created_at"] as string | undefined) ?? new Date().toISOString();
    } catch (exc) {
      console.warn("executor: failed to stamp finished_at on REPLY_END", exc);
    }
  }
}
