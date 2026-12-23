// Port of app/workspace/workspace.py stream_query/_stream_query:
// lease the session for one request, run the Runtime pipeline,
// record every wire item into the transcript, register the console
// steer control for the turn, and settle recorder/steer on exit.
// Python also finalizes turn usage and schedules auto checkpoints
// at the terminal item (seams here), migrates legacy sessions
// through DatabaseSession (seam; default fails explicitly while a
// migration is incomplete), and serializes sessions through
// TaskTracker (a per-identity promise lock here).
import type {
  TranscriptCatalog,
  SessionIdentity,
} from "../chats/transcript-catalog.ts";
import { sessionStorageIdentity } from "../chats/models.ts";
import {
  TranscriptRecorder,
  TURN_COMMIT_KEY,
} from "../chats/transcript-recorder.ts";
import type { MessageDump } from "../chats/transcript-blocks.ts";
import type { AgentBuilder } from "../runtime/builder.ts";
import type { SlashCommandRegistry } from "../runtime/slash-command-registry.ts";
import type { HookRegistry } from "../runtime/hooks.ts";
import type { RuntimeModeLike } from "../runtime/runtime.ts";
import {
  Runtime,
  type RuntimeAgentLike,
  type RuntimeDeps,
  type RuntimeRequestLike,
} from "../runtime/runtime.ts";
import { SteerControl, type SteerRecorderLike } from "../runtime/steer.ts";
import { currentSessionId } from "../runtime/turn-context.ts";
import { createHash } from "node:crypto";
import { stableStringify } from "../backup/models.ts";

export interface SteerHolder {
  current: SteerControl | null;
}

export function createSteerHolder(): SteerHolder {
  return { current: null };
}

function pyStrRepr(value: string): string {
  if (value.includes("'") && !value.includes('"'))
    return `"${value.replace(/\\/g, "\\\\")}"`;
  return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

export function steerScopeKey(
  agentId: string,
  sessionId: string,
  userId: string,
  channel: string,
): string {
  const [sid, uid, ch] = sessionStorageIdentity(sessionId, userId, channel);
  return `${agentId}:(${pyStrRepr(sid)}, ${pyStrRepr(uid)}, ${pyStrRepr(ch)})`;
}

export interface SteerIdentityParts {
  agentId: string;
  sessionId: string;
  userId: string;
  channel: string;
}

export class SteerRegistry {
  private byScope = new Map<string, SteerControl>();

  register(control: SteerControl): void {
    this.byScope.set(control.scope, control);
  }

  unregister(scope: string, control: SteerControl): void {
    if (this.byScope.get(scope) === control) this.byScope.delete(scope);
  }

  forIdentity(identity: SteerIdentityParts): SteerControl | null {
    const scope = steerScopeKey(
      identity.agentId,
      identity.sessionId,
      identity.userId,
      identity.channel,
    );
    return this.byScope.get(scope) ?? null;
  }

  isRunning(agentId: string, sessionId: string): boolean {
    const prefix = `${agentId}:('${sessionId.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}',`;
    for (const scope of this.byScope.keys()) {
      if (scope.startsWith(prefix)) return true;
    }
    return false;
  }
}

export interface StreamQueryDeps {
  agentId: string;
  workspaceDir: string;
  catalog: TranscriptCatalog | null;
  hooks: HookRegistry;
  builder: AgentBuilder;
  cancelTools?: (sessionId: string) => Promise<number>;
  steerRegistry?: SteerRegistry;
  backend?: string;
  sessionSaver?: RuntimeDeps["sessionSaver"];
  onTerminalItem?: (
    item: unknown,
    request: RuntimeRequestLike,
  ) => Promise<void>;
  onCheckpoint?: (
    checkpoint: unknown,
    request: RuntimeRequestLike,
  ) => Promise<void>;
  ensureLegacyMigrated?: (identity: SessionIdentity) => Promise<void>;
  legacyMessagesFor?: (identity: SessionIdentity) => Promise<MessageDump[]>;
  canStartSession?: (identity: SessionIdentity) => boolean | Promise<boolean>;
  onTurnEnd?: (identity: SessionIdentity) => Promise<void>;
  hasPendingSessionDeletion?: (identity: SessionIdentity) => boolean;
  slashCommands?: SlashCommandRegistry | null | undefined;
  workspace?: unknown;
  modes?: RuntimeModeLike[];
  workspaceFor?:
    | ((agentId: string, workspaceDir: string) => Promise<unknown> | unknown)
    | undefined;
}

function isEphemeralRuntimeRequest(request: RuntimeRequestLike): boolean {
  const context = request.request_context;
  if (typeof context !== "object" || context === null) return false;
  const value = (context as Record<string, unknown>)["acp_ephemeral"];
  return (
    value === true ||
    (typeof value === "string" &&
      ["1", "true", "yes"].includes(value.toLowerCase()))
  );
}

const TERMINAL_STATUSES = new Set(["completed", "cancelled", "failed"]);

export function isTerminalItem(item: unknown): item is Record<string, unknown> {
  if (typeof item !== "object" || item === null) return false;
  const rec = item as Record<string, unknown>;
  return (
    rec["object"] === "response" &&
    typeof rec["status"] === "string" &&
    TERMINAL_STATUSES.has(rec["status"])
  );
}

function isCancelLike(error: unknown): boolean {
  if (error instanceof Error && error.name === "AbortError") return true;
  return (
    typeof error === "object" &&
    error !== null &&
    ((error as { code?: unknown }).code === "GeneratorExit" ||
      (error as { name?: unknown }).name === "GeneratorExit")
  );
}

class ItemPump {
  private items: unknown[] = [];
  private waiters: Array<() => void> = [];
  private doneFlag = false;
  private failureValue: unknown = null;
  aborted = false;

  push(item: unknown): void {
    this.items.push(item);
    this.wake();
  }

  finish(failure: unknown): void {
    this.doneFlag = true;
    this.failureValue = failure;
    this.wake();
  }

  private wake(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const resolve of waiters) resolve();
  }

  async take(): Promise<{ done: true } | { done: false; value: unknown }> {
    for (;;) {
      if (this.items.length > 0) {
        return { done: false, value: this.items.shift() };
      }
      if (this.doneFlag) return { done: true };
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
  }

  get failure(): unknown {
    return this.failureValue;
  }
}

export class WorkspaceStreamQuery {
  private readonly deps: StreamQueryDeps;
  private readonly locks = new Map<string, Promise<void>>();
  private readonly running = new Set<string>();
  private readonly stoppers = new Map<string, Set<() => void>>();

  constructor(deps: StreamQueryDeps) {
    this.deps = deps;
  }

  isRunning(sessionId: string): boolean {
    const key = `${this.deps.agentId}:${sessionId}`;
    return this.running.has(key);
  }

  /** Abort the running turn for a session, if any (Python
   * task_tracker.request_stop). The abort lands between streamed
   * items; returns whether a turn was running. */
  requestStop(sessionId: string): boolean {
    const key = `${this.deps.agentId}:${sessionId}`;
    const stoppers = this.stoppers.get(key);
    if (!stoppers || stoppers.size === 0) return false;
    for (const stop of [...stoppers]) stop();
    return true;
  }

  private identityOf(request: RuntimeRequestLike): SessionIdentity {
    const sessionId = String(request.session_id ?? "");
    const userId = String(request.user_id ?? "") || sessionId;
    const channel = String(request.channel ?? "") || "";
    return { session_id: sessionId, user_id: userId, channel };
  }

  private async withIdentityLock<T>(
    key: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    this.locks.set(key, chained);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(key) === chained) this.locks.delete(key);
    }
  }

  async *streamQuery(
    request: RuntimeRequestLike,
    signal?: AbortSignal,
  ): AsyncGenerator<unknown> {
    const workspace = this.deps.workspaceFor
      ? await this.deps.workspaceFor(this.deps.agentId, this.deps.workspaceDir)
      : (this.deps.workspace ?? null);
    const holder = createSteerHolder();
    const controller = new AbortController();
    const runtime = new Runtime({
      hooks: this.deps.hooks,
      buildAgent: async (ctx) =>
        (await this.deps.builder.build(
          ctx,
          holder.current,
        )) as unknown as RuntimeAgentLike,
      workspaceDir: this.deps.workspaceDir,
      agentId: this.deps.agentId,
      currentSteer: () => holder.current,
      sessionSaver: this.deps.sessionSaver,
      slashCommands: this.deps.slashCommands ?? null,
      workspace,
      modes: this.deps.modes ?? [],
    });
    runtime.normalizeRequest(request);
    const identity = this.identityOf(request);
    const lockKey = JSON.stringify([
      identity.session_id,
      identity.user_id,
      identity.channel,
    ]);

    // Serialize turns per session identity (Python session_execution
    // lease). The generator body runs inside the lock; items are
    // pumped to the consumer as they are produced.
    const pump = new ItemPump();
    let consumerAborted = false;
    const runKey = `${this.deps.agentId}:${identity.session_id}`;
    const stop = () => {
      if (consumerAborted) return;
      consumerAborted = true;
      controller.abort();
      pump.aborted = true;
      pump.finish(null);
    };
    if (signal?.aborted) return;
    signal?.addEventListener("abort", stop, { once: true });
    const stoppers = this.stoppers.get(runKey) ?? new Set<() => void>();
    stoppers.add(stop);
    this.stoppers.set(runKey, stoppers);
    const lockPromise = this.withIdentityLock(lockKey, async () => {
      if (consumerAborted) return;
      const cancelTools = () => {
        void this.deps
          .cancelTools?.(identity.session_id)
          .catch(() => console.warn("Tool cancellation failed"));
      };
      controller.signal.addEventListener("abort", cancelTools, { once: true });
      try {
        await this.runTurn(
          request,
          identity,
          runtime,
          pump,
          () => consumerAborted,
          holder,
          controller.signal,
        );
      } finally {
        controller.signal.removeEventListener("abort", cancelTools);
      }
    });
    const unregister = () => {
      signal?.removeEventListener("abort", stop);
      stoppers.delete(stop);
      if (!stoppers.size && this.stoppers.get(runKey) === stoppers)
        this.stoppers.delete(runKey);
    };
    void lockPromise.then(
      () => {
        unregister();
        pump.finish(null);
      },
      (error: unknown) => {
        unregister();
        pump.finish(error);
      },
    );
    try {
      for (;;) {
        const next = await pump.take();
        if (next.done) break;
        yield next.value;
      }
    } finally {
      if (stoppers.has(stop)) stop();
    }
    if (pump.failure !== null && pump.failure !== undefined) {
      throw pump.failure;
    }
    await lockPromise.catch(() => undefined);
  }

  private async runTurn(
    request: RuntimeRequestLike,
    identity: SessionIdentity,
    runtime: Runtime,
    pump: ItemPump,
    isAborted: () => boolean,
    holder: SteerHolder,
    signal: AbortSignal,
  ): Promise<void> {
    const catalog = this.deps.catalog;
    const ephemeral = isEphemeralRuntimeRequest(request);
    const store = ephemeral ? null : catalog;
    const runKey = `${this.deps.agentId}:${identity.session_id}`;
    this.running.add(runKey);
    try {
      if (store !== null) {
        if (this.deps.hasPendingSessionDeletion?.(identity)) {
          throw new Error("session has a pending deletion");
        }
        if (catalog?.hasIncompleteLegacyMigration(identity)) {
          if (this.deps.ensureLegacyMigrated) {
            await this.deps.ensureLegacyMigrated(identity);
          }
          if (catalog.hasIncompleteLegacyMigration(identity)) {
            throw new Error("Legacy migration is incomplete");
          }
        }
      }
      const canStart = await this.deps.canStartSession?.(identity);
      if (canStart === false) {
        throw new Error("session cannot start");
      }

      let legacyMessages: MessageDump[] = [];
      if (store !== null && catalog !== null && !catalog.hasSession(identity)) {
        legacyMessages = (await this.deps.legacyMessagesFor?.(identity)) ?? [];
      }

      const recorder = new TranscriptRecorder({
        store,
        request: request as never,
        legacy_messages: legacyMessages,
      });
      const requestChannel = String(request.channel ?? "") || "";
      // This runs under the identity lock and before any model/tool work.
      // An explicit regenerate has its own turn ID. Never restart a recorded
      // client submission, even if a previous process died during a side effect.
      if (
        requestChannel === "console" &&
        store &&
        recorder.turnId.startsWith("client:")
      ) {
        const recorded = store.recordedTurnStatus(identity, recorder.turnId);
        if (recorded) {
          const recordedHash = store.turnUserContentHash(
            identity,
            recorder.turnId,
          );
          const firstInput = (request.input ?? []).find(
            (m) =>
              m !== null &&
              typeof m === "object" &&
              "content" in m &&
              !("output" in m),
          ) as { content?: unknown } | undefined;
          const requestHash =
            recordedHash !== null && firstInput
              ? createHash("sha256")
                  .update(stableStringify(firstInput.content))
                  .digest("hex")
              : null;
          const conflict =
            recordedHash !== null &&
            requestHash !== null &&
            recordedHash !== requestHash;
          pump.push({
            object: "response",
            session_id: identity.session_id,
            status: "failed",
            metadata: { turn_id: recorder.turnId, recorded_status: recorded },
            error: {
              code: conflict ? "submission_conflict" : "submission_recorded",
              message: conflict
                ? "This client message id was already used with different content. Send a new turn."
                : "This submission was already recorded. Check the conversation before starting a new turn.",
            },
          });
          return;
        }
      }
      const scope = steerScopeKey(
        this.deps.agentId,
        identity.session_id,
        identity.user_id,
        identity.channel,
      );
      let control: SteerControl | null = null;
      let failure: unknown = null;
      let started = false;

      const settle = async () => {
        if (control !== null) control.closed = true;
        if (control !== null) {
          try {
            if (recorder.ready) {
              await control.close(
                failure === null
                  ? "turn_finished"
                  : isCancelLike(failure)
                    ? "cancelled"
                    : "failed",
              );
            }
          } catch (exc) {
            console.warn(
              `Steer cleanup failed (session=${identity.session_id}): ${exc instanceof Error ? exc.message : String(exc)}`,
            );
            if (failure === null || isCancelLike(failure)) {
              if (!recorder.finished) failure = exc;
            }
          }
        }
        try {
          if (failure === null) await recorder.finish("completed");
          else if (isCancelLike(failure)) await recorder.finish("cancelled");
        } catch (exc) {
          console.warn(
            `Turn settlement failed (session=${identity.session_id}): ${exc instanceof Error ? exc.message : String(exc)}`,
          );
          if (failure === null || isCancelLike(failure)) failure = exc;
        }
        if (failure !== null && !isCancelLike(failure)) {
          try {
            await recorder.finishFailed({
              code:
                failure instanceof Error ? failure.constructor.name : "Error",
              message: "",
            });
          } catch {
            console.warn(
              `Failure settlement failed (session=${identity.session_id})`,
            );
          }
        }
        if (control !== null) {
          holder.current = null;
          this.deps.steerRegistry?.unregister(scope, control);
        }
        if (failure !== null) throw failure;
      };

      const body = async () => {
        await recorder.start();
        started = true;
        const backend = this.deps.backend ?? "qwenpaw";
        if (
          backend === "qwenpaw" &&
          requestChannel === "console" &&
          recorder.ready
        ) {
          control = new SteerControl(recorder as unknown as SteerRecorderLike);
          control.scope = scope;
          this.deps.steerRegistry?.register(control);
          holder.current = control;
        }
        const stream = runtime.run(request, signal);
        try {
          for (;;) {
            if (isAborted()) {
              await stream.return(undefined);
              throw new DOMException("execution cancelled", "AbortError");
            }
            const next = await stream.next();
            signal.throwIfAborted();
            if (next.done) break;
            const item = next.value;
            if (isTerminalItem(item)) {
              try {
                await this.deps.onTerminalItem?.(item, request);
                await recorder.observe(item);
              } catch (exc) {
                const pending = this.pendingCommit(request);
                const postResponse = pending["post_response"];
                delete pending["post_response"];
                for (const key of Object.keys(pending)) delete pending[key];
                if (typeof postResponse === "function") {
                  try {
                    await (postResponse as (ok: boolean) => Promise<void>)(
                      false,
                    );
                  } catch {
                    console.warn("Post-save failure hook failed");
                  }
                }
                throw exc;
              }
              await this.afterTerminal(request);
            } else {
              await recorder.observe(item);
            }
            pump.push(item);
          }
        } catch (exc) {
          failure = exc;
          if (isAborted() && !isCancelLike(exc)) {
            const abort = new Error("execution cancelled");
            abort.name = "AbortError";
            failure = abort;
          }
        } finally {
          try {
            await stream.return(undefined);
          } catch {
            void 0;
          }
        }
      };

      try {
        if (store !== null && catalog !== null) {
          await catalog.recordingLease(identity, recorder.turnId, () =>
            currentSessionId.run(identity.session_id, body),
          );
        } else {
          await currentSessionId.run(identity.session_id, body);
        }
      } catch (exc) {
        if (failure === null) failure = exc;
      }
      void started;
      await settle();
      try {
        await this.deps.onTurnEnd?.(identity);
      } catch (exc) {
        console.warn(
          `Turn-end hook failed (session=${identity.session_id}): ${exc instanceof Error ? exc.message : String(exc)}`,
        );
      }
    } finally {
      this.running.delete(runKey);
    }
  }

  private pendingCommit(request: RuntimeRequestLike): Record<string, unknown> {
    const context = ((
      request as { request_context?: Record<string, unknown> | null }
    ).request_context ?? {}) as Record<string, unknown>;
    const pending = context[TURN_COMMIT_KEY];
    return typeof pending === "object" && pending !== null
      ? (pending as Record<string, unknown>)
      : {};
  }

  private async afterTerminal(request: RuntimeRequestLike): Promise<void> {
    const pending = this.pendingCommit(request);
    if (Object.keys(pending).length === 0) return;
    const postResponse = pending["post_response"];
    delete pending["post_response"];
    if (typeof postResponse === "function") {
      await (postResponse as (ok: boolean) => Promise<void>)(
        "runtime" in pending,
      );
    }
    const checkpoint = pending["checkpoint"];
    delete pending["checkpoint"];
    if (checkpoint !== undefined && checkpoint !== null) {
      try {
        await this.deps.onCheckpoint?.(checkpoint, request);
      } catch {
        console.warn("Auto checkpoint scheduling failed");
      }
    }
  }
}
