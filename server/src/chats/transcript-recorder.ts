// Persists one request turn before acknowledging completion.
// Receipts travel via AsyncLocalStorage (see replay-persistence.ts);
// the degraded-on-error contract applies.
import { ReplayReceipt, setReplayReceipt } from "./replay-persistence.ts";
import { TranscriptStore } from "./transcript-store.ts";
import type { MessageDump } from "./transcript-blocks.ts";

export const TRANSCRIPT_TURN_ID_CONTEXT_KEY = "_qwenpaw_transcript_turn_id";
export const TRANSCRIPT_RECORDING_READY_KEY =
  "_qwenpaw_transcript_recording_ready";
export const TURN_COMMIT_KEY = "_qwenpaw_turn_commit";
export const REGENERATE_FROM = "qwenpaw_regenerate_from";
const CLIENT_MESSAGE_ID_KEY = "qwenpaw_client_message_id";

export type TurnStatus = "running" | "completed" | "failed" | "cancelled";

export interface RecorderMessage extends MessageDump {
  status?: string;
  sequence_number?: number;
}

export interface RecorderRequest {
  session_id?: string | null;
  user_id?: string | null;
  channel?: string | null;
  input: RecorderMessage[];
  request_context?: Record<string, unknown>;
}

export interface RecorderResponse {
  output: RecorderMessage[];
  status?: string;
  completed_at?: string | null;
  error?: unknown;
}

export interface RecorderStoreLike {
  importLegacyMessages(args: {
    session_id: string;
    user_id: string;
    channel: string;
    messages: MessageDump[];
  }): boolean;
  startTurn(args: {
    session_id: string;
    user_id: string;
    channel: string;
    turn_id: string;
    replaces_turn_id?: string | null;
  }): void;
  upsertMessage(args: {
    created_at?: string;
    session_id: string;
    turn_id: string;
    message: MessageDump;
    ordinal: number;
    finished_at?: string | null;
  }): void;
  commitTurn(args: {
    session_id: string;
    turn_id: string;
    status: TurnStatus;
    messages: Array<[MessageDump, number]>;
    runtime?: unknown;
    usage?: { usage?: unknown; context_usage?: unknown } | null;
    error?: Record<string, unknown> | null;
    finished_at?: string | null;
  }): void;
  failTurn(args: {
    session_id: string;
    turn_id: string;
    user_id?: string;
    channel?: string;
    error: Record<string, unknown>;
  }): boolean;
  applySteers(args: {
    session_id: string;
    turn_id: string;
    messages: Array<[MessageDump, number]>;
    step_index: number;
  }): void;
  acceptSteer(args: {
    session_id: string;
    turn_id: string;
    client_message_id: string;
    content: unknown;
  }): {
    session_id: string;
    turn_id: string;
    client_message_id: string;
    user_message_id: string;
    content: unknown;
    append_seq: number;
    revision: number;
    status: string;
  };
  failSteers(args: {
    session_id: string;
    turn_id: string;
    reason: string;
  }): void;
  findTurnForMessage(args: {
    session_id: string;
    message_id?: string | null;
    client_message_id?: string | null;
  }): string | null;
}

const TERMINAL_STATUS: Record<string, TurnStatus> = {
  completed: "completed",
  failed: "failed",
  cancelled: "cancelled",
};

function uuidHex(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

function isMessageValue(v: unknown): v is RecorderMessage {
  return (
    typeof v === "object" &&
    v !== null &&
    "id" in v &&
    "content" in v &&
    !("output" in v)
  );
}

function isResponseValue(v: unknown): v is RecorderResponse {
  return typeof v === "object" && v !== null && "output" in v;
}

export class TranscriptRecorder {
  private readonly store: RecorderStoreLike | null;
  private readonly request: RecorderRequest;
  private readonly sessionId: string;
  private readonly userId: string;
  private readonly channel: string;
  readonly turnId: string;
  private legacyMessages: MessageDump[];
  private readonly ordinals = new Map<string, number>();
  private nextOrdinal = 0;
  private started = false;
  private finishedFlag = false;
  private degraded = false;

  constructor(args: {
    store: RecorderStoreLike | null;
    request: RecorderRequest;
    legacy_messages?: MessageDump[] | null;
  }) {
    this.store = args.store;
    this.request = args.request;
    this.sessionId = String(args.request.session_id ?? "") || uuidHex();
    this.userId = String(args.request.user_id ?? "") || this.sessionId;
    this.channel = String(args.request.channel ?? "") || "";
    this.turnId = TranscriptRecorder.resolveTurnId(args.request);
    this.legacyMessages = args.legacy_messages ?? [];
    if (
      typeof args.request.request_context !== "object" ||
      args.request.request_context === null
    ) {
      args.request.request_context = {};
    }
    const ctx = args.request.request_context;
    ctx[TRANSCRIPT_TURN_ID_CONTEXT_KEY] = this.turnId;
    ctx[TRANSCRIPT_RECORDING_READY_KEY] = false;
    if (args.store !== null) ctx[TURN_COMMIT_KEY] = {};
  }

  get ready(): boolean {
    return this.started && !this.degraded && this.store !== null;
  }

  get finished(): boolean {
    return this.finishedFlag;
  }

  private context(): Record<string, unknown> {
    return this.request.request_context ?? {};
  }

  async finishFailed(error: Record<string, unknown>): Promise<void> {
    if (!this.started || this.finishedFlag || this.store === null) return;
    if (this.store instanceof TranscriptStore) {
      this.store.failTurn({
        session_id: this.sessionId,
        turn_id: this.turnId,
        error,
      });
    } else {
      this.store.failTurn({
        session_id: this.sessionId,
        user_id: this.userId,
        channel: this.channel,
        turn_id: this.turnId,
        error,
      });
    }
    this.finishedFlag = true;
  }

  async steerIo(
    method: "applySteers",
    args: {
      messages: Array<[MessageDump, number]>;
      step_index: number;
    },
  ): Promise<void>;
  async steerIo(
    method: "acceptSteer",
    args: { client_message_id: string; content: unknown },
  ): Promise<ReturnType<RecorderStoreLike["acceptSteer"]>>;
  async steerIo(method: "failSteers", args: { reason: string }): Promise<void>;
  async steerIo(
    method: "applySteers" | "acceptSteer" | "failSteers",
    args: Record<string, unknown>,
  ): Promise<unknown> {
    if (!this.ready || this.store === null)
      throw new Error("transcript_unavailable");
    const store = this.store as RecorderStoreLike & Record<string, unknown>;
    const fn = store[method] as (a: Record<string, unknown>) => unknown;
    return fn.call(store, {
      session_id: this.sessionId,
      user_id: this.userId,
      channel: this.channel,
      turn_id: this.turnId,
      ...args,
    });
  }

  async applySteers(
    messages: RecorderMessage[],
    stepIndex: number,
  ): Promise<void> {
    const batch: Array<[MessageDump, number]> = [];
    for (const message of messages) {
      const ordinal = this.nextOrdinal;
      this.nextOrdinal += 1;
      this.ordinals.set(message.id, ordinal);
      message.metadata = {
        ...(message.metadata ?? {}),
        qwenpaw_transcript_position: {
          turn_id: this.turnId,
          ordinal,
        },
      };
      batch.push([message, ordinal]);
    }
    await this.steerIo("applySteers", {
      messages: batch,
      step_index: stepIndex,
    });
  }

  async start(): Promise<void> {
    if (this.store === null || this.started || this.degraded) return;
    this.started = true;
    if (this.legacyMessages.length > 0) {
      const legacy = this.legacyMessages;
      this.legacyMessages = [];
      await this.write(() =>
        this.store?.importLegacyMessages({
          session_id: this.sessionId,
          user_id: this.userId,
          channel: this.channel,
          messages: legacy,
        }),
      );
      if (this.degraded) return;
    }
    const replacesTurnId = await this.replacementTurnId();
    if (this.degraded) return;
    await this.write(() =>
      this.store?.startTurn({
        session_id: this.sessionId,
        user_id: this.userId,
        channel: this.channel,
        turn_id: this.turnId,
        replaces_turn_id: replacesTurnId,
      }),
    );
    if (this.degraded) return;
    for (const message of this.request.input ?? []) {
      if (
        typeof message !== "object" ||
        message === null ||
        !("content" in message) ||
        "output" in message
      ) {
        continue;
      }
      const msg = message as RecorderMessage;
      // The console SDK sends user input without an id (identity is
      // metadata.qwenpaw_client_message_id). Recording under an
      // undefined id skipped the write path entirely, so user turns
      // never reached the transcript and vanished on reload.
      if (typeof msg.id !== "string" || !msg.id) {
        msg.id = `msg_${uuidHex()}`;
      }
      if (msg.role === "user" && !msg.timestamp)
        msg.timestamp = new Date().toISOString();
      await this.recordMessage(msg);
    }
    this.context()[TRANSCRIPT_RECORDING_READY_KEY] = !this.degraded;
  }

  async observe(value: unknown): Promise<void> {
    setReplayReceipt(null);
    if (!this.started || this.degraded) return;
    if (isMessageValue(value)) {
      const message = value;
      if (!this.ordinals.has(message.id)) {
        this.ordinals.set(message.id, this.nextOrdinal);
        this.nextOrdinal += 1;
      }
      const ordinal = this.ordinals.get(message.id) as number;
      message.metadata = {
        ...(message.metadata ?? {}),
        qwenpaw_transcript_position: {
          turn_id: this.turnId,
          ordinal,
        },
      };
      if (this.store !== null) {
        setReplayReceipt(
          new ReplayReceipt(
            this.store as TranscriptStore,
            this.sessionId,
            this.userId,
            this.channel,
            this.turnId,
            message.id,
            ordinal,
            message.sequence_number ?? 0,
            false,
          ),
        );
      }
      const content = message.content;
      if (
        Array.isArray(content) &&
        content.length > 0 &&
        message.status !== "in_progress"
      ) {
        await this.recordMessage(message);
      }
      return;
    }
    if (!isResponseValue(value)) return;
    const terminal = TERMINAL_STATUS[value.status ?? "completed"];
    if (terminal !== undefined) {
      const messages: Array<[MessageDump, number]> = [];
      for (const message of value.output) {
        if (!message.content || message.content.length === 0) continue;
        if (!this.ordinals.has(message.id)) {
          this.ordinals.set(message.id, this.nextOrdinal);
          this.nextOrdinal += 1;
        }
        messages.push([message, this.ordinals.get(message.id) as number]);
      }
      await this.finish(terminal, {
        messages,
        error: TranscriptRecorder.normalizedError(value.error),
        finished_at: value.completed_at ?? null,
      });
      if (!this.degraded) {
        for (const message of value.output) {
          if (!this.ordinals.has(message.id)) continue;
          message.metadata = {
            ...(message.metadata ?? {}),
            qwenpaw_transcript_position: {
              turn_id: this.turnId,
              ordinal: this.ordinals.get(message.id) as number,
            },
          };
        }
      }
    }
  }

  async finish(
    status: TurnStatus,
    args: {
      error?: Record<string, unknown> | null;
      finished_at?: string | null;
      messages?: Array<[MessageDump, number]>;
    } = {},
  ): Promise<void> {
    if (
      !this.started ||
      this.finishedFlag ||
      this.store === null ||
      this.degraded
    ) {
      return;
    }
    const pending = (this.context()[TURN_COMMIT_KEY] ?? {}) as Record<
      string,
      unknown
    >;
    await this.write(() =>
      this.store?.commitTurn({
        session_id: this.sessionId,
        turn_id: this.turnId,
        status,
        error: args.error ?? null,
        finished_at: args.finished_at ?? null,
        messages: args.messages ?? [],
        runtime: pending["runtime"] as never,
        usage: pending["usage"] as never,
      }),
    );
    if (!this.degraded) this.finishedFlag = true;
  }

  private async recordMessage(
    message: RecorderMessage,
    finishedAt?: string | null,
  ): Promise<void> {
    if (this.store === null || this.degraded) return;
    let ordinal = this.ordinals.get(message.id);
    if (ordinal === undefined) {
      ordinal = this.nextOrdinal;
      this.ordinals.set(message.id, ordinal);
      this.nextOrdinal += 1;
    }
    await this.write(() =>
      this.store?.upsertMessage({
        created_at:
          message.role === "user" &&
          typeof message.timestamp === "string" &&
          Number.isFinite(Date.parse(message.timestamp))
            ? message.timestamp
            : undefined,
        session_id: this.sessionId,
        turn_id: this.turnId,
        message,
        ordinal,
        finished_at: finishedAt ?? null,
      }),
    );
    const sequence = message.sequence_number;
    if (
      !this.degraded &&
      typeof sequence === "number" &&
      Number.isInteger(sequence) &&
      Array.isArray(message.content) &&
      message.content.length > 0 &&
      message.status !== undefined &&
      message.status in TERMINAL_STATUS
    ) {
      setReplayReceipt(
        new ReplayReceipt(
          this.store as TranscriptStore,
          this.sessionId,
          this.userId,
          this.channel,
          this.turnId,
          message.id,
          ordinal,
          sequence,
        ),
      );
    }
  }

  private async replacementTurnId(): Promise<string | null> {
    if (this.store === null) return null;
    const target = this.context()[REGENERATE_FROM];
    if (!target) return null;
    let messageId: string | null = null;
    let clientMessageId: string | null = null;
    if (typeof target === "object") {
      const obj = target as Record<string, unknown>;
      messageId = obj["message_id"] ? String(obj["message_id"]) : null;
      clientMessageId = obj["client_message_id"]
        ? String(obj["client_message_id"])
        : null;
    } else {
      clientMessageId = String(target);
    }
    const store = this.store;
    return (
      (await this.write(() =>
        store.findTurnForMessage({
          session_id: this.sessionId,
          message_id: messageId,
          client_message_id: clientMessageId,
        }),
      )) ?? null
    );
  }

  private async write<T>(fn: () => T): Promise<T> {
    try {
      return await fn();
    } catch (exc) {
      this.degraded = true;
      console.warn(
        `Transcript recording degraded for session ${this.sessionId}`,
        exc,
      );
      throw exc;
    }
  }

  private static resolveTurnId(request: RecorderRequest): string {
    const ctx = request.request_context ?? {};
    for (const key of ["delivery_id", "turn_id"] as const) {
      const candidate = ctx[key];
      if (candidate) return `${key}:${String(candidate)}`;
    }
    const regenerationTarget = ctx[REGENERATE_FROM];
    for (const message of request.input ?? []) {
      const metadata = message.metadata ?? {};
      const clientId = metadata[CLIENT_MESSAGE_ID_KEY];
      if (clientId) {
        if (regenerationTarget)
          return `regenerate:${String(clientId)}:${uuidHex()}`;
        return `client:${String(clientId)}`;
      }
    }
    if (regenerationTarget) {
      const targetId =
        typeof regenerationTarget === "object"
          ? (regenerationTarget as Record<string, unknown>)["message_id"]
          : regenerationTarget;
      return `regenerate:${String(targetId ?? "") || "turn"}:${uuidHex()}`;
    }
    return `turn:${uuidHex()}`;
  }

  private static normalizedError(
    value: unknown,
  ): Record<string, unknown> | null {
    if (!value) return null;
    if (typeof value === "object" && !Array.isArray(value)) {
      const obj = value as Record<string, unknown>;
      return {
        code: obj["code"] ? String(obj["code"]) : "error",
        message: "",
      };
    }
    const name =
      value instanceof Error
        ? value.constructor.name
        : typeof value === "object" && value !== null
          ? (value as object).constructor.name
          : typeof value;
    return { code: name, message: "" };
  }
}

export { TranscriptRecorder as default };
