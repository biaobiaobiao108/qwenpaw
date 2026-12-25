// The agent runtime, chat registry and task tracker are injected
// seams (workspace.stream_query, channel-delivery pin,
// isolated_turn_usage). Channel delivery goes through the injected
// sender (ChannelManager.sendText/sendEvent). When a seam is absent
// the agent path fails explicitly instead of silently dropping the
// run; the text path is fully wired.
import { randomUUID } from "node:crypto";
import type { CronJobSpec } from "./models.ts";
import {
  boundedTraceMeta,
  cronSessionId,
  CronExecutionTimeout,
  CronRunTimeout,
  drainWithTimeout,
  pythonRepr,
  validateExecutionModel,
  type CronProviderLookup,
} from "./execution-support.ts";
import type { InboxTraceStore } from "./trace-store.ts";

export interface CronSendTextArgs {
  channel: string;
  userId: string;
  sessionId: string;
  text: string;
  meta: Record<string, unknown>;
}

export interface CronSendEventArgs {
  channel: string;
  userId: string;
  sessionId: string;
  event: unknown;
  meta: Record<string, unknown>;
}

export interface CronChannelSender {
  sendText(args: CronSendTextArgs): Promise<void>;
  sendEvent?(args: CronSendEventArgs): Promise<void>;
}

export interface CronChatSpecLike {
  id: string;
}

export interface CronChatManagerLike {
  getOrCreateChat(args: {
    sessionId: string;
    userId: string;
    channel: string;
    name: string;
    source: string;
  }): Promise<CronChatSpecLike | null>;
  touchChat(chatId: string): Promise<unknown>;
  markChatFinished?(chatId: string, ...rest: unknown[]): Promise<unknown>;
}

export interface CronTaskTrackerLike {
  attachOrStart(
    chatId: string,
    payload: unknown,
    streamFn: (payload: unknown) => AsyncIterable<string>,
    opts: {
      owner: unknown;
      onFinished: CronChatManagerLike["markChatFinished"];
      channelId: string;
      channelHandoffSafe: boolean;
    },
  ): Promise<{ queue: unknown; isNewRun: boolean }>;
  detachSubscriber(chatId: string, queue: unknown): Promise<void>;
  streamFromQueue(
    queue: unknown,
    chatId: string,
    opts?: { cancelRun?: boolean },
  ): AsyncIterable<unknown>;
}

export interface CronExecutorDeps {
  agentId: string;
  traceStore: InboxTraceStore;
  channelSender: CronChannelSender;
  streamQuery?: (
    req: Record<string, unknown>,
    signal: AbortSignal,
  ) => AsyncIterable<unknown>;
  chatManager?: CronChatManagerLike | null | undefined;
  taskTracker?: CronTaskTrackerLike | null | undefined;
  taskOwner?: unknown;
  providerLookup?: CronProviderLookup | undefined;
  backend?: string | undefined;
}

export interface CronExecuteResult {
  task_type: "text" | "agent";
  run_id: string | null;
  final_text?: string;
  session_id?: string;
  delivery_status: "success" | "failed" | "suppressed" | "no_content";
  delivery_error: string | null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function isCompletedMessage(event: unknown): boolean {
  if (event === null || typeof event !== "object") return false;
  const rec = event as Record<string, unknown>;
  return rec["object"] === "message" && rec["status"] === "completed";
}

function ensureAsciiJson(value: unknown): string {
  const text = JSON.stringify(value) ?? "null";
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x80) out += ch;
    else if (code <= 0xffff) out += `\\u${code.toString(16).padStart(4, "0")}`;
    else {
      const cp = code - 0x10000;
      const hi = 0xd800 + (cp >> 10);
      const lo = 0xdc00 + (cp & 0x3ff);
      out += `\\u${hi.toString(16).padStart(4, "0")}\\u${lo.toString(16).padStart(4, "0")}`;
    }
  }
  return out;
}

function eventToSse(event: unknown): string {
  if (event !== null && typeof event === "object") {
    return `data: ${ensureAsciiJson(event)}\n\n`;
  }
  return `data: ${ensureAsciiJson({ text: String(event) })}\n\n`;
}

interface RunOutput {
  deliveryError: string | null;
  finalNoContent: boolean;
  finalText: string;
  events: Array<{ at: number; event: unknown }>;
}

function answerText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .map(asRecord)
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

export class CronExecutor {
  private readonly deps: CronExecutorDeps;

  constructor(deps: CronExecutorDeps) {
    this.deps = deps;
  }

  async execute(
    job: CronJobSpec,
    opts: { signal?: AbortSignal | undefined; slot?: number } = {},
  ): Promise<CronExecuteResult> {
    opts.signal?.throwIfAborted();
    const targetUserId = job.dispatch.target.user_id;
    const targetSessionId = job.dispatch.target.session_id;
    const targetChannel = job.dispatch.channel;
    const runId = randomUUID();
    const dispatchMeta: Record<string, unknown> = { ...job.dispatch.meta };
    if (job.task_type === "agent") {
      // Agent cron replies still print to the console channel, but
      // should not raise frontend push bubbles (Inbox remains opt-in).
      dispatchMeta["suppress_console_push"] = true;
    }
    console.info(
      `cron execute: job_id=${job.id ?? ""} channel=${targetChannel} task_type=${job.task_type} target_user_id=${targetUserId.slice(0, 40)} target_session_id=${targetSessionId.slice(0, 40)}`,
    );

    if (job.task_type === "text" && job.text) {
      let textDeliveryError: string | null = null;
      try {
        await this.deps.channelSender.sendText({
          channel: targetChannel,
          userId: targetUserId,
          sessionId: targetSessionId,
          text: job.text.trim(),
          meta: dispatchMeta,
        });
      } catch (exc) {
        textDeliveryError = pythonRepr(exc);
        console.warn(
          `cron text delivery failed: job_id=${job.id ?? ""} channel=${targetChannel} error=${textDeliveryError}`,
        );
      }
      return {
        task_type: "text",
        run_id: null,
        final_text: job.text.trim(),
        delivery_status: textDeliveryError ? "failed" : "success",
        delivery_error: textDeliveryError,
      };
    }

    if (!job.request) {
      throw new Error("cron agent job requires a request");
    }
    const req: Record<string, unknown> = structuredClone(job.request);
    req["channel"] = targetChannel;
    req["user_id"] = targetUserId || "cron";
    const requestContext: Record<string, unknown> = {
      ...asRecord(req["request_context"]),
    };
    requestContext["source"] = "cron";
    requestContext["cron_job_id"] = job.id ?? "";
    requestContext["cron_run_id"] = runId;
    requestContext["approval_level"] = job.runtime.tool_safety ? "auto" : "off";
    req["request_context"] = requestContext;

    const shareSession = job.runtime.share_session;
    if (shareSession) {
      req["session_id"] = targetSessionId || `cron:${job.id ?? ""}`;
    } else {
      req["session_id"] = cronSessionId({
        targetSessionId,
        jobId: job.id,
      });
      if (opts.slot) req["session_id"] += ":slot:" + opts.slot;
      req["session_source"] = "cron";
    }
    const runSessionId = req["session_id"] as string;
    const runUserId = req["user_id"] as string;
    requestContext["cron_run_session_id"] = runSessionId;

    const chatManager = this.deps.chatManager ?? null;
    let chatSpec: CronChatSpecLike | null = null;
    if (chatManager) {
      try {
        chatSpec = await chatManager.getOrCreateChat({
          sessionId: runSessionId,
          userId: runUserId,
          channel: targetChannel,
          name: job.name || `Cron: ${job.id ?? ""}`,
          source: "cron",
        });
      } catch (exc) {
        console.debug(
          `cron: failed to register chat spec for job ${job.id ?? ""}: ${pythonRepr(exc)}`,
        );
        chatSpec = null;
      }
    }

    const controller = new AbortController();
    const signal = opts.signal
      ? AbortSignal.any([controller.signal, opts.signal])
      : controller.signal;
    const state: RunOutput = {
      events: [],
      finalText: "",
      deliveryError: null,
      finalNoContent: false,
    };
    const deliver = async (event: unknown): Promise<void> => {
      try {
        signal.throwIfAborted();
        const sendEvent = this.deps.channelSender.sendEvent;
        if (!sendEvent) throw new Error("channel sendEvent is not available");
        await sendEvent.call(this.deps.channelSender, {
          channel: targetChannel,
          userId: targetUserId,
          sessionId: targetSessionId,
          event,
          meta: dispatchMeta,
        });
      } catch (exc) {
        if (state.deliveryError === null) {
          state.deliveryError = pythonRepr(exc);
          console.warn(
            `cron agent delivery failed: job_id=${job.id ?? ""} channel=${targetChannel} error=${state.deliveryError}`,
          );
        }
      }
    };

    await this.deps.traceStore.createTrace(runId, {
      job_id: job.id,
      job_name: job.name,
      task_type: "agent",
      dispatch_channel: job.dispatch.channel,
      target_user_id: boundedTraceMeta(targetUserId),
      target_session_id: boundedTraceMeta(targetSessionId),
      run_session_id: runSessionId,
      share_session: shareSession,
      silent: job.dispatch.silent,
    });

    const appendDelta = () =>
      this.deps.traceStore.appendTraceEvents(runId, state.events.splice(0));
    try {
      const events = this.runEvents({
        job,
        req,
        deliver,
        state,
        signal,
      });
      const top = this.consumeTop({
        events,
        chatSpec,
        chatManager,
        channelId: targetChannel,
      });
      try {
        await drainWithTimeout({
          iterator: top[Symbol.asyncIterator](),
          timeoutSeconds: job.runtime.timeout_seconds,
          signal,
        });
      } catch (exc) {
        if (
          exc instanceof Error &&
          exc.name === "AbortError" &&
          signal.reason?.cronTimeout === true
        ) {
          throw new CronRunTimeout(job.runtime.timeout_seconds);
        }
        throw exc;
      }
      signal.throwIfAborted();
      await appendDelta();
      await this.deps.traceStore.finalizeTrace(runId, "success");
      const deliveryStatus: CronExecuteResult["delivery_status"] = job.dispatch
        .silent
        ? "suppressed"
        : state.deliveryError
          ? "failed"
          : state.finalNoContent
            ? "no_content"
            : "success";
      return {
        task_type: "agent",
        run_id: runId,
        session_id: runSessionId,
        final_text: state.finalText,
        delivery_status: deliveryStatus,
        delivery_error: state.deliveryError,
      };
    } catch (exc) {
      controller.abort();
      if (exc instanceof CronRunTimeout) {
        console.warn(
          `cron execute: job_id=${job.id ?? ""} timed out after ${job.runtime.timeout_seconds}s`,
        );
        await appendDelta();
        await this.deps.traceStore.finalizeTrace(
          runId,
          "timeout",
          `timed out after ${job.runtime.timeout_seconds}s`,
        );
        throw new CronExecutionTimeout({
          runId,
          timeoutSeconds: job.runtime.timeout_seconds,
        });
      }
      if (exc instanceof Error && exc.name === "AbortError") {
        console.info(`cron execute: job_id=${job.id ?? ""} cancelled`);
        await appendDelta();
        await this.deps.traceStore.finalizeTrace(
          runId,
          "cancelled",
          "execution cancelled",
        );
        throw exc;
      }
      await appendDelta();
      await this.deps.traceStore.finalizeTrace(runId, "error", pythonRepr(exc));
      throw exc;
    } finally {
      if (chatSpec && chatManager) {
        try {
          await chatManager.touchChat(chatSpec.id);
        } catch (exc) {
          console.debug(
            `cron: failed to touch chat for job ${job.id ?? ""}: ${pythonRepr(exc)}`,
          );
        }
      }
    }
  }

  private async *runEvents(args: {
    job: CronJobSpec;
    req: Record<string, unknown>;
    deliver: (event: unknown) => Promise<void>;
    state: RunOutput;
    signal: AbortSignal;
  }): AsyncGenerator<unknown> {
    const { job, req, deliver, state } = args;
    validateExecutionModel(req, this.deps.providerLookup);
    if (
      req["model_slot_override"] !== null &&
      req["model_slot_override"] !== undefined
    ) {
      const backend = this.deps.backend ?? "qwenpaw";
      if (backend !== "qwenpaw") {
        throw new Error(
          "Per-task execution models require the QwenPaw backend; select Default for this agent",
        );
      }
    }
    const streamQuery = this.deps.streamQuery;
    if (!streamQuery) {
      throw new Error(
        "streamQuery is not available: the agent runtime is not wired",
      );
    }
    let finalEvent: unknown;
    let hasFinal = false;
    args.signal.throwIfAborted();
    for await (const event of streamQuery(req, args.signal)) {
      args.signal.throwIfAborted();
      const msg = asRecord(event);
      const answer =
        isCompletedMessage(event) &&
        (msg.role === undefined || msg.role === "assistant") &&
        (msg.type === undefined || msg.type === "message");
      if (isCompletedMessage(event) && msg.type !== "reasoning") {
        state.events.push({ at: Date.now() / 1000, event });
        if (answer) state.finalText = answerText(msg.content);
      }
      if (msg.object === "response" && msg.status === "failed")
        throw new Error(
          String(asRecord(msg.error).message || "Cron agent failed"),
        );
      if (msg.object === "response" && msg.status === "cancelled")
        throw new DOMException("execution cancelled", "AbortError");
      yield event;
      if (job.dispatch.silent) continue;
      if (job.dispatch.mode === "final") {
        if (answer) {
          finalEvent = event;
          hasFinal = true;
        }
        continue;
      }
      await deliver(event);
    }
    if (hasFinal) {
      await deliver(finalEvent);
    } else if (job.dispatch.mode === "final" && !job.dispatch.silent) {
      state.finalNoContent = true;
      console.warn(
        `cron final delivery: no completed message in stream for job_id=${job.id ?? ""}`,
      );
    }
  }

  private async *consumeTop(args: {
    events: AsyncGenerator<unknown>;
    chatSpec: CronChatSpecLike | null;
    chatManager: CronChatManagerLike | null;
    channelId: string;
  }): AsyncGenerator<unknown> {
    const tracker = this.deps.taskTracker ?? null;
    if (!args.chatSpec || !tracker) {
      yield* args.events;
      return;
    }
    const chatSpec = args.chatSpec;
    const errBox: { error: unknown } = { error: undefined };
    const events = args.events;
    const streamFn = (_payload: unknown): AsyncIterable<string> => {
      return (async function* (): AsyncGenerator<string> {
        try {
          for await (const event of events) yield eventToSse(event);
        } catch (exc) {
          errBox.error = exc;
          throw exc;
        }
      })();
    };
    const onFinished = args.chatManager?.markChatFinished
      ? args.chatManager.markChatFinished.bind(args.chatManager)
      : undefined;
    const { queue, isNewRun } = await tracker.attachOrStart(
      chatSpec.id,
      null,
      streamFn,
      {
        owner: this.deps.taskOwner ?? null,
        onFinished,
        channelId: args.channelId,
        channelHandoffSafe: false,
      },
    );
    if (!isNewRun) {
      await tracker.detachSubscriber(chatSpec.id, queue);
      throw new Error("A task is already running for this cron chat");
    }
    yield* tracker.streamFromQueue(queue, chatSpec.id, {
      cancelRun: true,
    });
    if (errBox.error !== undefined) throw errBox.error;
  }
}
