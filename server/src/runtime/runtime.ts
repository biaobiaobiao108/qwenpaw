// Port of runtime/runtime.py Runtime orchestration: the 8-phase
// lifecycle around slash dispatch, agent build and execution.
// Agent construction is an injected seam (AgentBuilder port); the
// cancel-save partial-response injection (envelope partial blocks,
// dangling tool-call closure, cron context restore) is not ported
// yet, so the default cancel-save only snapshots agent state
// through the injected session saver.
import { randomUUID } from "node:crypto";
import { Envelope } from "./envelope.ts";
import { AgentExecutor, type ExecutorAgentLike } from "./executor.ts";
import { HookAction, HookContext, HookRegistry } from "./hooks.ts";
import { Phase } from "./phases.ts";
import { ProviderTurn } from "./provider-turn.ts";
import { runWithRuntimeModel } from "../providers/model-selection.ts";
import { requestIdentity } from "./turn-context.ts";
import {
  requestInputToMsgs,
  getLastUserText,
  EXTERNAL_USER_QUERY_MESSAGE_TAG,
  type RequestMessageLike,
} from "./message-convert.ts";
import type { SlashCommandRegistry } from "./slash-command-registry.ts";
import type { Msg } from "../agentscope/message.ts";
import { textMsg } from "../agentscope/message.ts";
import type { SteerControl } from "./steer.ts";
import { REGENERATE_FROM, stampConsoleTurn } from "./console-turn-state.ts";
import { StateProxy } from "./state-utils.ts";

export class ConfigurationRequiredError extends Error {
  readonly errorCode: string | null;
  constructor(message: string, errorCode: string | null = null) {
    super(message);
    this.name = "ConfigurationException";
    this.errorCode = errorCode;
  }
}

export interface RuntimeAgentLike extends ExecutorAgentLike {
  model?: unknown;
  name?: string;
  close?: () => void | Promise<void>;
  stateDict?: () => Record<string, unknown>;
}

export interface RuntimeModeLike {
  name?: string;
  onTurnStart: (ctx: HookContext) => Promise<void>;
}

export interface RuntimeRequestLike {
  session_id?: string;
  user_id?: string;
  channel?: string;
  agent_id?: string;
  root_session_id?: string;
  root_agent_id?: string;
  input?: RequestMessageLike[] | null;
  request_context?: Record<string, unknown> | null;
  _channel_actor_unknown?: boolean;
  _channel_control_state?: Record<string, unknown> | null;
  _trusted_tag?: string;
  [key: string]: unknown;
}

export interface RuntimeDeps {
  hooks: HookRegistry;
  buildAgent: (ctx: HookContext) => Promise<RuntimeAgentLike>;
  slashCommands?: SlashCommandRegistry | null;
  workspaceDir?: string | null;
  agentId?: string;
  workspace?: unknown;
  appServices?: unknown;
  modes?: RuntimeModeLike[];
  currentSteer?: (() => SteerControl | null) | undefined;
  recordAgentActivity?: (() => Promise<void>) | undefined;
  saveOnCancel?: ((ctx: HookContext) => Promise<void>) | undefined;
  sessionSaver?:
    | ((args: {
        sessionId: string;
        userId: string;
        channel: string;
        state: Record<string, unknown>;
      }) => Promise<void>)
    | undefined;
}

const CANCEL_REASONS = new Set([
  "user",
  "timeout",
  "task_timeout",
  "agent",
  "shutdown",
]);

export function cancellationReason(error: Error | null): string | null {
  if (!error || error.name !== "AbortError") return null;
  const reason = (error as Error & { reason?: unknown }).reason;
  return typeof reason === "string" && CANCEL_REASONS.has(reason)
    ? reason
    : null;
}

export function runtimeCancelMessage(cancelReason: string | null): string {
  let detail: string;
  switch (cancelReason) {
    case "user":
      detail = "The tool call was cancelled by the user.";
      break;
    case "timeout":
      detail = "The tool call was cancelled due to timeout.";
      break;
    case "task_timeout":
      detail = "The tool call was cancelled because the task timed out.";
      break;
    case "agent":
      detail = "The tool call was cancelled by the agent.";
      break;
    case "shutdown":
      detail = "The tool call was interrupted during shutdown.";
      break;
    default:
      detail = "The tool call was interrupted before completion.";
  }
  return `<system-reminder>${detail}</system-reminder>`;
}

function isEphemeralRequest(request: RuntimeRequestLike): boolean {
  const context = request.request_context;
  if (context === null || typeof context !== "object") return false;
  const value = (context as Record<string, unknown>)["acp_ephemeral"];
  return (
    value === true ||
    (typeof value === "string" &&
      ["1", "true", "yes"].includes(value.toLowerCase()))
  );
}

function isAbortLike(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "AbortError" || error.name === "GeneratorExit")
  );
}

export class Runtime {
  private readonly deps: RuntimeDeps;

  constructor(deps: RuntimeDeps) {
    this.deps = deps;
  }

  normalizeRequest(request: RuntimeRequestLike): RuntimeRequestLike {
    if (!request.session_id)
      request.session_id = randomUUID().replace(/-/g, "");
    if (!request.user_id) {
      const actorUnknownEmpty =
        request._channel_actor_unknown === true && request.user_id === "";
      if (!actorUnknownEmpty) request.user_id = request.session_id;
    }
    return request;
  }

  private buildContext(request: RuntimeRequestLike): HookContext {
    const workspaceDir =
      this.deps.workspaceDir ??
      (typeof this.deps.workspace === "object" &&
      this.deps.workspace !== null &&
      typeof (this.deps.workspace as Record<string, unknown>)[
        "workspace_dir"
      ] === "string"
        ? ((this.deps.workspace as Record<string, unknown>)[
            "workspace_dir"
          ] as string)
        : null);
    const agentId = request.agent_id || this.deps.agentId || "default";
    const sessionId = request.session_id as string;
    const trustedTag =
      typeof request._trusted_tag === "string" && request._trusted_tag
        ? request._trusted_tag
        : EXTERNAL_USER_QUERY_MESSAGE_TAG;
    const ctx = new HookContext({
      request,
      sessionId,
      agentId,
      rootSessionId: request.root_session_id || sessionId,
      rootAgentId: request.root_agent_id || agentId,
      workspaceDir,
      workspace: this.deps.workspace ?? null,
      appServices: this.deps.appServices ?? null,
    });
    ctx.input_msgs = requestInputToMsgs(
      request.input ?? [],
      trustedTag,
    ) as unknown[];
    return ctx;
  }

  private applyContextInjections(ctx: HookContext): void {
    const injections = ctx.context_injections;
    if (injections.length === 0) return;
    const sorted = [...injections].sort(
      (a, b) => (a.priority ?? 100) - (b.priority ?? 100),
    );
    const parts = sorted
      .map((inj) => inj.content)
      .filter((c) => typeof c === "string" && c.length > 0);
    if (parts.length === 0) return;
    ctx.input_msgs.unshift(textMsg("user", parts.join("\n\n"), "system"));
  }

  private async startModes(ctx: HookContext): Promise<void> {
    for (const mode of this.deps.modes ?? []) {
      try {
        await mode.onTurnStart(ctx);
      } catch (exc) {
        console.warn(
          `mode '${mode.name ?? "?"}' turn start raised: ${exc instanceof Error ? exc.message : String(exc)}`,
        );
      }
    }
  }

  private async trySaveOnCancel(ctx: HookContext): Promise<void> {
    if (this.deps.saveOnCancel) {
      await this.deps.saveOnCancel(ctx);
      return;
    }
    const request = ctx.request as RuntimeRequestLike;
    if (isEphemeralRequest(request)) return;
    const agent = ctx.agent as RuntimeAgentLike | null;
    if (!agent) return;
    if (!this.deps.sessionSaver) {
      console.warn(
        `cancel-save: session saver not wired (session=${ctx.session_id})`,
      );
      return;
    }
    try {
      const requestContext = request.request_context ?? {};
      const proxy = new StateProxy();
      proxy.data = agent.stateDict ? agent.stateDict() : {};
      // A failed replacement must not destroy the previously saved turn.
      if (requestContext[REGENERATE_FROM]) return;
      stampConsoleTurn(
        proxy as unknown as { state?: Record<string, unknown> | null },
        request as {
          channel?: string | null;
          input?: Array<{ metadata?: Record<string, unknown> | null }> | null;
        },
        isAbortLike(ctx.error) ? "canceled" : "failed",
        ctx.error,
      );
      const userId =
        (typeof request.user_id === "string" && request.user_id) ||
        ctx.session_id;
      const channel =
        typeof request.channel === "string" ? request.channel : "";
      await this.deps.sessionSaver({
        sessionId: ctx.session_id,
        userId,
        channel,
        state: proxy.stateDict(),
      });
      console.info(
        `cancel-save: persisted interrupted turn (session=${ctx.session_id} reason=${cancellationReason(ctx.error) ?? "unknown"})`,
      );
    } catch (exc) {
      console.debug(
        `cancel-save: failed (session=${ctx.session_id}): ${exc instanceof Error ? exc.message : String(exc)}`,
      );
      throw exc;
    }
  }

  async *run(
    request: RuntimeRequestLike,
    signal?: AbortSignal,
  ): AsyncGenerator<unknown> {
    const providerTurn = new ProviderTurn();
    const events = this.runInner(request, signal);
    try {
      for (;;) {
        const result = await providerTurn.bind(() => events.next());
        if (result.done) return;
        yield result.value;
      }
    } finally {
      try {
        await providerTurn.bind(async () => {
          await events.return(undefined);
        });
      } catch {
        void 0;
      }
      await providerTurn.close();
    }
  }

  private async *runInner(
    request: RuntimeRequestLike,
    signal?: AbortSignal,
  ): AsyncGenerator<unknown> {
    request = this.normalizeRequest(request);
    if (request._channel_control_state) {
      request._channel_control_state["resolution"] = null;
    }
    const ctx = this.buildContext(request);
    const hooks = this.deps.hooks;
    const envelope = new Envelope(ctx.session_id);
    ctx.extras["_envelope"] = envelope;
    let skipAgent = false;
    let responseCompleted = false;
    let errorHandled = false;
    const observeCompletion = (value: unknown): unknown => {
      if (
        value !== null &&
        typeof value === "object" &&
        (value as Record<string, unknown>)["object"] === "response" &&
        (value as Record<string, unknown>)["status"] === "completed"
      )
        responseCompleted = true;
      return value;
    };

    const control = this.deps.currentSteer?.() ?? null;
    if (control && control.ownsRequest(request)) {
      control.envelope = envelope;
      const inputs = request.input ?? [];
      const lastId =
        inputs.length > 0 ? inputs[inputs.length - 1]?.id : undefined;
      if (inputs.length > 0 && lastId)
        envelope.bindTurn(control.turnId, lastId, control.scope);
    }

    try {
      const pre = await hooks.run(Phase.PreDispatch, ctx);
      if (pre.action === HookAction.ShortCircuit) {
        yield* this.fromMsgObserved(envelope, pre.payload, observeCompletion);
        return;
      }
      if (pre.action === HookAction.SkipAgent) skipAgent = true;

      const text = getLastUserText(
        ctx.input_msgs as Array<Msg & { getTextContent?: () => string | null }>,
      );
      const cmdMsg = this.deps.slashCommands
        ? await this.deps.slashCommands.dispatch(text ?? "", ctx)
        : null;
      if (cmdMsg) {
        yield* this.fromMsgObserved(
          envelope,
          cmdMsg as unknown as {
            content?: Array<{ type?: string; text?: string }>;
          },
          observeCompletion,
        );
        skipAgent = true;
      } else {
        const post = await hooks.run(Phase.PostDispatch, ctx);
        if (post.action === HookAction.ShortCircuit) {
          yield* this.fromMsgObserved(
            envelope,
            post.payload,
            observeCompletion,
          );
          skipAgent = true;
        } else if (post.action === HookAction.SkipAgent) {
          skipAgent = true;
        }
      }

      if (!skipAgent) {
        const preBuild = await hooks.run(Phase.PreAgentBuild, ctx);
        if (preBuild.action === HookAction.ShortCircuit) {
          yield* this.fromMsgObserved(
            envelope,
            preBuild.payload,
            observeCompletion,
          );
          skipAgent = true;
        } else if (preBuild.action === HookAction.SkipAgent) {
          skipAgent = true;
        }
      }

      if (!skipAgent) {
        const agent = await this.deps.buildAgent(ctx);
        ctx.agent = agent;
        await this.startModes(ctx);
        await hooks.run(Phase.PostAgentBuild, ctx);
        const preExecute = await hooks.run(Phase.PreExecute, ctx);
        if (preExecute.action === HookAction.ShortCircuit) {
          yield* this.fromMsgObserved(
            envelope,
            preExecute.payload,
            observeCompletion,
          );
          skipAgent = true;
        } else if (preExecute.action === HookAction.SkipAgent) {
          skipAgent = true;
        }
      }

      if (!skipAgent) {
        this.applyContextInjections(ctx);
        yield* envelope.emitResponseCreated();
        const agent = ctx.agent as RuntimeAgentLike;
        const executor = new AgentExecutor(agent, envelope);
        if (this.deps.recordAgentActivity)
          await this.deps.recordAgentActivity();
        const events = executor.run(ctx.input_msgs, signal);
        const iterator = events[Symbol.asyncIterator]();
        for (;;) {
          const result = await runWithRuntimeModel(agent.model ?? null, () =>
            requestIdentity.run(ctx, () => iterator.next()),
          );
          if (result.done) break;
          yield result.value;
        }
      }

      await hooks.run(Phase.PostResponse, ctx);
      for await (const ev of envelope.finalize()) yield observeCompletion(ev);
      errorHandled = true;
    } catch (exc) {
      if (exc instanceof ConfigurationRequiredError) {
        ctx.error = exc;
        console.info(
          `runtime: configuration required session=${ctx.session_id} code=${exc.errorCode ?? "CONFIGURATION_REQUIRED"}`,
        );
        for await (const ev of envelope.errorEnvelope(
          exc.message,
          exc.errorCode ?? "CONFIGURATION_REQUIRED",
        ))
          yield ev;
        errorHandled = true;
        throw exc;
      }
      if (isAbortLike(exc)) {
        const abortError =
          exc instanceof Error ? exc : new Error("execution cancelled");
        ctx.error = abortError;
        try {
          await hooks.run(Phase.OnError, ctx);
        } catch {
          console.debug(
            `ON_ERROR hooks skipped due to re-cancellation (session=${ctx.session_id})`,
          );
        }
        await this.trySaveOnCancel(ctx);
        for await (const ev of envelope.cancelEnvelope()) yield ev;
        errorHandled = true;
        throw exc;
      }
      const error = exc instanceof Error ? exc : new Error(String(exc));
      ctx.error = error;
      await this.trySaveOnCancel(ctx);
      console.error(
        `runtime: unhandled error session=${ctx.session_id}: ${error.message}`,
        error,
      );
      await hooks.run(Phase.OnError, ctx);
      const errText =
        typeof ctx.extras["_error_text"] === "string"
          ? (ctx.extras["_error_text"] as string)
          : error.message || error.name;
      const errCode =
        typeof ctx.extras["_error_code"] === "string"
          ? (ctx.extras["_error_code"] as string)
          : error.name;
      for await (const ev of envelope.errorEnvelope(errText, errCode)) yield ev;
      errorHandled = true;
      throw exc;
    } finally {
      try {
        const agent = ctx.agent as RuntimeAgentLike | null;
        if (agent?.close) {
          try {
            await agent.close();
          } catch (exc) {
            console.warn(
              `runtime: agent.close() failed session=${ctx.session_id}: ${exc instanceof Error ? exc.message : String(exc)}`,
            );
          }
        }
        if (!errorHandled && !responseCompleted && ctx.error === null) {
          // Consumer closed the stream early (GeneratorExit equivalent):
          // persist without yielding into a closing generator.
          const abortError = new Error("execution cancelled");
          abortError.name = "AbortError";
          ctx.error = abortError;
          try {
            await this.trySaveOnCancel(ctx);
          } catch (exc) {
            console.debug(
              `cancel-save on close failed (session=${ctx.session_id}): ${exc instanceof Error ? exc.message : String(exc)}`,
            );
          }
        }
      } finally {
        try {
          await hooks.run(Phase.Finally, ctx);
        } catch (exc) {
          console.warn(
            `runtime: FINALLY hooks failed session=${ctx.session_id}: ${exc instanceof Error ? exc.message : String(exc)}`,
          );
        }
        if (request._channel_control_state !== undefined)
          request._channel_control_state = null;
      }
    }
  }

  private async *fromMsgObserved(
    envelope: Envelope,
    payload: unknown,
    observe: (value: unknown) => unknown,
  ): AsyncGenerator<unknown> {
    const msg =
      payload !== null && typeof payload === "object" && !Array.isArray(payload)
        ? (payload as {
            content?: Array<{ type?: string; text?: string }>;
            metadata?: Record<string, unknown> | null;
            getTextContent?: () => string | null;
          })
        : { content: [{ type: "text", text: String(payload ?? "") }] };
    for await (const ev of envelope.fromMsg(msg)) yield observe(ev);
  }
}
