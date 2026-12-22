// Port of runtime/steer.py: request-bound steering at native
// agent reasoning boundaries. The AgentScope agent is a duck-typed
// interface over the state the control reads and mutates.
import type { Msg } from "../agentscope/message.ts";
import type { SteerReceipt } from "../chats/transcript-store.ts";
import type { WireMessage } from "./schemas.ts";
import { Envelope } from "./envelope.ts";
import { requestInputToMsgs } from "./message-convert.ts";

export const TRANSCRIPT_TURN_ID_CONTEXT_KEY = "_qwenpaw_transcript_turn_id";

export class SteerOutput {
  readonly output: unknown;
  readonly type = "qwenpaw.steer";
  constructor(output: unknown) {
    this.output = output;
  }
}

export interface SteerRecorderLike {
  readonly turnId: string;
  readonly ready: boolean;
  steerIo(
    method: "acceptSteer",
    args: { client_message_id: string; content: unknown },
  ): Promise<SteerReceipt>;
  steerIo(method: "failSteers", args: { reason: string }): Promise<void>;
  applySteers(messages: Msg[], stepIndex: number): Promise<void>;
}

export interface SteerAgentState {
  context: Msg[];
  middle_context: Record<string, unknown>;
  cur_iter: number;
  reply_context: { structured_schema: unknown };
  hasAwaitingToolCalls(agentName: string): boolean;
}

export interface SteerAgentLike {
  state: SteerAgentState;
  name: string;
  reactConfig: { max_iters: number };
}

const STEER_FIELDS: Record<string, string> = {
  text: "text",
  image: "image_url",
  audio: "data",
  video: "video_url",
  file: "file_url",
};

export class SteerControl {
  readonly recorder: SteerRecorderLike;
  readonly turnId: string;
  scope = "";
  agent: SteerAgentLike | null = null;
  envelope: Envelope | null = null;
  closed = false;
  readonly pending: SteerReceipt[] = [];
  private tail: Promise<void> = Promise.resolve();

  constructor(recorder: SteerRecorderLike) {
    this.recorder = recorder;
    this.turnId = recorder.turnId;
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn);
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  ownsRequest(request: {
    request_context?: Record<string, unknown> | null;
  }): boolean {
    const context = request.request_context ?? {};
    return context[TRANSCRIPT_TURN_ID_CONTEXT_KEY] === this.turnId;
  }

  get unavailable(): string | null {
    if (this.closed || this.agent === null || this.envelope === null) {
      return "no_active_turn";
    }
    if (!this.recorder.ready) return "transcript_unavailable";
    if (
      this.agent.state.reply_context.structured_schema !== null &&
      this.agent.state.reply_context.structured_schema !== undefined
    ) {
      return "structured_output";
    }
    if (this.agent.state.hasAwaitingToolCalls(this.agent.name)) {
      return "blocking_interaction";
    }
    if (this.agent.state.cur_iter >= this.agent.reactConfig.max_iters) {
      return "iteration_limit";
    }
    return null;
  }

  async accept(
    clientMessageId: string,
    content: Array<Record<string, unknown>>,
  ): Promise<SteerReceipt> {
    if (
      !content ||
      content.length === 0 ||
      content.some((part) => {
        const field = STEER_FIELDS[String(part["type"] ?? "")];
        return (
          field === undefined ||
          typeof part[field] !== "string" ||
          !(part[field] as string).trim()
        );
      })
    ) {
      throw new Error("unsupported_content");
    }
    return this.withLock(async () => {
      if (this.unavailable) throw new Error(this.unavailable);
      const receipt = await this.recorder.steerIo("acceptSteer", {
        client_message_id: clientMessageId,
        content,
      });
      if (
        receipt.status === "accepted" &&
        !this.pending.some((r) => r.client_message_id === clientMessageId)
      ) {
        this.pending.push(receipt);
      }
      return receipt;
    });
  }

  async *apply(agent: SteerAgentLike): AsyncGenerator<SteerOutput> {
    let batch: SteerReceipt[] = [];
    await this.withLock(async () => {
      if (this.pending.length === 0 || this.closed) return;
      if (this.unavailable) {
        await this.closeLocked(this.unavailable);
        return;
      }
      batch = [...this.pending];
    });
    if (batch.length === 0) return;
    // The consumer records this segment before allocating steer ordinals.
    // Never hold admission's lock while waiting for that consumer.
    if (this.envelope) {
      for await (const obj of this.envelope.closeInputSegment()) {
        yield new SteerOutput(obj);
      }
    }
    let messages: WireMessage[] = [];
    await this.withLock(async () => {
      if (this.closed) return;
      if (this.unavailable) {
        await this.closeLocked(this.unavailable);
        return;
      }
      const envelope = this.envelope as Envelope;
      messages = batch.map((r) => envelope.prepareSteer(r as never));
      const converted = requestInputToMsgs(
        messages.map((m) => ({
          id: m.id,
          role: m.role,
          content: m.content as unknown as Array<Record<string, unknown>>,
          metadata: m.metadata ?? null,
        })),
      );
      if (
        converted.length !== messages.length ||
        converted.some(
          (msg, i) =>
            msg.content.length !== (messages[i]?.content.length ?? -1),
        )
      ) {
        await this.closeLocked("unsupported_content");
        messages = [];
        return;
      }
      converted.forEach((msg, i) => {
        msg.id = (messages[i] as WireMessage).id;
      });
      const context = [...agent.state.context, ...converted];
      await this.recorder.applySteers(
        messages as unknown as Msg[],
        agent.state.cur_iter,
      );
      agent.state.context = context;
      const marker = agent.state.middle_context["qwenpaw_steer_boundary"] as
        Record<string, unknown> | undefined;
      const applied =
        marker && marker["turn_id"] === this.turnId
          ? (marker["message_ids"] as string[])
          : [];
      agent.state.middle_context["qwenpaw_steer_boundary"] = {
        turn_id: this.turnId,
        message_ids: [...applied, ...messages.map((m) => m.id)],
      };
      const appliedIds = new Set(batch.map((r) => r.client_message_id));
      for (let i = this.pending.length - 1; i >= 0; i--) {
        if (
          appliedIds.has((this.pending[i] as SteerReceipt).client_message_id)
        ) {
          this.pending.splice(i, 1);
        }
      }
      for (const message of messages) envelope.appendSteer(message);
    });
    for (const message of messages) yield new SteerOutput(message);
  }

  async continueReply(reason: string): Promise<boolean> {
    return this.withLock(async () => {
      if (
        reason === "completed" &&
        this.pending.length > 0 &&
        !this.unavailable
      ) {
        return true;
      }
      await this.closeLocked(this.unavailable ?? reason);
      return false;
    });
  }

  private async closeLocked(reason: string): Promise<void> {
    this.closed = true;
    if (this.pending.length > 0) {
      await this.recorder.steerIo("failSteers", { reason });
    }
    this.pending.length = 0;
  }

  async close(reason = "turn_finished"): Promise<void> {
    await this.withLock(() => this.closeLocked(reason));
  }
}

export class SteerMiddleware {
  readonly control: SteerControl;
  constructor(control: SteerControl) {
    this.control = control;
  }

  async *onReply(
    agent: SteerAgentLike,
    nextHandler: () => AsyncGenerator<{
      type?: string;
      finished_reason?: string;
    }>,
  ): AsyncGenerator<unknown> {
    this.control.agent = agent;
    for await (const event of nextHandler()) {
      const type =
        typeof event.type === "object" && event.type !== null
          ? (event.type as { value: string }).value
          : event.type;
      if (type === "REPLY_END") {
        if (await this.control.continueReply(event.finished_reason ?? "")) {
          continue;
        }
      }
      yield event;
    }
  }

  async *onReasoning(
    agent: SteerAgentLike,
    nextHandler: () => AsyncGenerator<unknown>,
  ): AsyncGenerator<unknown> {
    yield* this.control.apply(agent);
    yield* nextHandler();
  }
}
