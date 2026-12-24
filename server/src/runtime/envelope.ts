// SSE envelope state machine translating AgentScope events into
// the frontend wire protocol (plain wire objects from ./schemas.ts).
import {
  completedContent,
  dataContent,
  functionCallDump,
  functionCallOutputDump,
  inProgress,
  makeContent,
  makeMessage,
  messageCompleted,
  messageInProgress,
  pythonJsonDumps,
  textContent,
  type AgentResponse,
  type RunStatus,
  type WireContent,
  type WireMessage,
} from "./schemas.ts";
import { mediaTypeToBlockType } from "./message-convert.ts";

export const QWENPAW_MEDIA_OMITTED_KEY = "qwenpaw_media_omitted";
const COMPLETION_METADATA_KEY = "qwenpaw_model_completion";

function envInt(name: string, fallback: number, min: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (Number.isNaN(parsed)) return fallback;
  return Math.max(min, parsed);
}

export const TOOL_RESULT_SNAPSHOT_MIN_BYTES = envInt(
  "QWENPAW_TOOL_RESULT_SNAPSHOT_MIN_BYTES",
  1024,
  1,
);
export const TOOL_RESULT_SNAPSHOT_GROWTH = envInt(
  "QWENPAW_TOOL_RESULT_SNAPSHOT_GROWTH",
  2,
  1,
);

export function genMsgId(): string {
  return `msg_${crypto.randomUUID().replace(/-/g, "")}`;
}

export interface AgentScopeEvent {
  type?: string | { value: string };
  block_id?: string;
  delta?: string | null;
  tool_call_id?: string;
  tool_call_name?: string;
  media_type?: string | null;
  url?: string | null;
  data?: string | null;
  state?: string | { value: string } | null;
  input_tokens?: number;
  output_tokens?: number;
  cache?: { read: number; write: number };
  name?: string;
  metadata?: Record<string, unknown> | null;
  [key: string]: unknown;
}

class EventMetadataExcludedOutput {
  readonly output: unknown;
  constructor(output: unknown) {
    this.output = output;
  }
}

type DataBlockState = {
  type: string;
  source: Record<string, unknown>;
};
type OutputOrderEntry = { type: "text"; fragments: string[] } | DataBlockState;

interface ToolCallState {
  name: string;
  argument_fragments?: string[];
  message?: WireMessage;
  output_text_fragments?: string[];
  output_data_blocks: Record<string, DataBlockState>;
  accumulated_bytes: number;
  last_emitted_bytes: number;
  last_emitted_at?: number;
  output_message?: WireMessage;
  output_order?: OutputOrderEntry[];
}

interface TextBlockState {
  index: number;
  text_fragments?: string[];
}

interface ReasoningBlockState {
  msg_id: string;
  envelope: WireMessage;
  text_fragments?: string[];
}

function withEventMetadata<T>(obj: T, event: AgentScopeEvent): T {
  const eventMetadata = event.metadata;
  if (
    typeof eventMetadata !== "object" ||
    eventMetadata === null ||
    Array.isArray(eventMetadata) ||
    Object.keys(eventMetadata).length === 0
  ) {
    return obj;
  }
  const host = obj as { metadata?: unknown };
  const outputMetadata: Record<string, unknown> = { ...eventMetadata };
  if (
    typeof host.metadata === "object" &&
    host.metadata !== null &&
    !Array.isArray(host.metadata)
  ) {
    Object.assign(outputMetadata, host.metadata);
  }
  return { ...(obj as Record<string, unknown>), metadata: outputMetadata } as T;
}

export class Envelope {
  private readonly responseObj: AgentResponse;
  private messageId: string;
  private completedMessage: WireMessage;
  private messageStarted = false;
  private textBlocks = new Map<string, TextBlockState>();
  private readonly reasoningBlocks = new Map<string, ReasoningBlockState>();
  private readonly toolCalls = new Map<string, ToolCallState>();
  private readonly dataBlocks = new Map<
    string,
    { media_type: string; data_acc: string }
  >();
  inputAnchor: string | null = null;
  steerScope = "";
  private seqCounter = 0;
  private errorText: string | null = null;
  private errorCode = "error";
  private finalized = false;
  private cancelled = false;

  constructor(sessionId = "") {
    this.responseObj = {
      id: `response_${crypto.randomUUID().replace(/-/g, "")}`,
      object: "response",
      output: [],
      status: "created",
      created_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      session_id: sessionId,
    };
    this.messageId = genMsgId();
    this.completedMessage = makeMessage({
      id: this.messageId,
      type: "message",
      role: "assistant",
      status: "in_progress",
    });
    this.completedMessage.name = "assistant";
    this.completedMessage.object = "message";
  }

  private nextSeq(): number {
    this.seqCounter += 1;
    return this.seqCounter;
  }

  private absorbTurnMetadata(metadata: Record<string, unknown>): void {
    const notice = metadata[QWENPAW_MEDIA_OMITTED_KEY];
    if (typeof notice !== "object" || notice === null || Array.isArray(notice))
      return;
    const count = (notice as Record<string, unknown>)["count"];
    if (typeof count !== "number" || !Number.isInteger(count) || count <= 0) {
      return;
    }
    if (
      typeof this.completedMessage.metadata !== "object" ||
      this.completedMessage.metadata === null
    ) {
      this.completedMessage.metadata = {};
    }
    this.completedMessage.metadata[QWENPAW_MEDIA_OMITTED_KEY] = notice;
  }

  private tagSeq<T>(obj: T): T {
    const rec = obj as Record<string, unknown>;
    const maybeMessage = obj as Partial<WireMessage>;
    if (
      this.inputAnchor &&
      typeof maybeMessage.type === "string" &&
      "content" in rec &&
      "role" in rec
    ) {
      const metadata = { ...(maybeMessage.metadata ?? {}) };
      if (this.steerScope) metadata["steer_scope"] = this.steerScope;
      if (maybeMessage.role !== "user") {
        metadata["after_user_message_id"] ??= this.inputAnchor;
      }
      maybeMessage.metadata = metadata;
    }
    rec["sequence_number"] = this.nextSeq();
    return obj;
  }

  async *emitResponseCreated(): AsyncGenerator<unknown> {
    this.responseObj.status = "created";
    yield this.tagSeq(this.responseObj);
    this.responseObj.status = "in_progress";
    yield this.tagSeq(this.responseObj);
  }

  private shouldFinalizeTextMessage(): boolean {
    return this.messageStarted && this.completedMessage.content.length > 0;
  }

  private async *finalizeTextMessage(): AsyncGenerator<unknown> {
    this.completedMessage.status = "completed";
    this.responseObj.output.push(this.completedMessage);
    yield this.tagSeq(this.completedMessage);
    this.messageId = genMsgId();
    this.completedMessage = makeMessage({
      id: this.messageId,
      type: "message",
      role: "assistant",
      status: "in_progress",
    });
    this.completedMessage.name = "assistant";
    this.completedMessage.object = "message";
    this.messageStarted = false;
    this.textBlocks = new Map();
  }

  async *closeInputSegment(): AsyncGenerator<unknown> {
    if (this.shouldFinalizeTextMessage()) {
      yield* this.finalizeTextMessage();
    }
  }

  prepareSteer(receipt: {
    user_message_id: string;
    client_message_id: string;
    append_seq: number;
    content: WireContent[];
  }): WireMessage {
    return this.tagSeq({
      id: receipt.user_message_id,
      object: "message",
      name: "user",
      role: "user",
      type: "message",
      content: receipt.content,
      status: "completed",
      metadata: {
        input_kind: "steer",
        client_message_id: receipt.client_message_id,
        append_seq: receipt.append_seq,
      },
    }) as WireMessage;
  }

  bindTurn(turnId: string, anchor: string, scope: string): void {
    this.inputAnchor = anchor;
    this.steerScope = scope;
    this.responseObj.metadata = {
      turn_id: turnId,
      steer_scope: scope,
      initial_user_message_id: anchor,
    };
  }

  appendSteer(message: WireMessage): void {
    this.responseObj.output.push(message);
    this.inputAnchor = message.id;
  }

  async *translateEvent(event: AgentScopeEvent): AsyncGenerator<unknown> {
    for await (const output of this.translateEventInner(event)) {
      if (output instanceof EventMetadataExcludedOutput) {
        yield output.output;
        continue;
      }
      const metadata = event.metadata;
      if (
        typeof metadata === "object" &&
        metadata !== null &&
        !Array.isArray(metadata)
      ) {
        this.absorbTurnMetadata(metadata);
      }
      yield withEventMetadata(output, event);
    }
  }

  private async *translateEventInner(
    event: AgentScopeEvent,
  ): AsyncGenerator<unknown> {
    const rawType = event.type;
    const evtType =
      typeof rawType === "object" && rawType !== null
        ? rawType.value
        : (rawType ?? "");

    if (evtType === "TEXT_BLOCK_START") {
      if (!this.messageStarted) {
        yield this.tagSeq(this.completedMessage);
        this.messageStarted = true;
      }
      const blockId = String(event.block_id ?? "");
      this.textBlocks.set(blockId, {
        index: this.textBlocks.size,
        text_fragments: [],
      });
      return;
    }

    if (evtType === "TEXT_BLOCK_DELTA") {
      if (!this.messageStarted) {
        yield this.tagSeq(this.completedMessage);
        this.messageStarted = true;
      }
      const blockId = String(event.block_id ?? "");
      let state = this.textBlocks.get(blockId);
      if (!state) {
        state = { index: this.textBlocks.size, text_fragments: [] };
        this.textBlocks.set(blockId, state);
      }
      const delta = event.delta ?? "";
      state.text_fragments?.push(delta);
      const chunk = textContent({
        text: delta,
        delta: true,
        index: state.index,
      });
      chunk.msg_id = this.messageId;
      yield this.tagSeq(chunk);
      return;
    }

    if (evtType === "TEXT_BLOCK_END") {
      const blockId = String(event.block_id ?? "");
      const state = this.textBlocks.get(blockId);
      if (!state) return;
      const text = (state.text_fragments ?? []).join("");
      const finalChunk = textContent({
        text,
        delta: false,
        index: state.index,
      });
      finalChunk.msg_id = this.messageId;
      yield this.tagSeq(finalChunk);
      this.completedMessage.content.push(
        textContent({ text, delta: false, index: state.index }),
      );
      delete state.text_fragments;
      return;
    }

    if (evtType === "THINKING_BLOCK_START") {
      if (this.shouldFinalizeTextMessage()) {
        for await (const obj of this.finalizeTextMessage()) {
          yield new EventMetadataExcludedOutput(obj);
        }
      }
      const blockId = String(event.block_id ?? "");
      const rMsgId = genMsgId();
      const rEnvelope = makeMessage({
        id: rMsgId,
        type: "reasoning",
        role: "assistant",
        status: "in_progress",
      });
      rEnvelope.name = "assistant";
      rEnvelope.object = "message";
      this.reasoningBlocks.set(blockId, {
        msg_id: rMsgId,
        envelope: rEnvelope,
        text_fragments: [],
      });
      yield this.tagSeq(rEnvelope);
      return;
    }

    if (evtType === "THINKING_BLOCK_DELTA") {
      const blockId = String(event.block_id ?? "");
      const delta = event.delta ?? "";
      let state = this.reasoningBlocks.get(blockId);
      if (!state) {
        if (this.shouldFinalizeTextMessage()) {
          for await (const obj of this.finalizeTextMessage()) {
            yield new EventMetadataExcludedOutput(obj);
          }
        }
        const rMsgId = genMsgId();
        const rEnvelope = makeMessage({
          id: rMsgId,
          type: "reasoning",
          role: "assistant",
          status: "in_progress",
        });
        rEnvelope.name = "assistant";
        rEnvelope.object = "message";
        state = { msg_id: rMsgId, envelope: rEnvelope, text_fragments: [] };
        this.reasoningBlocks.set(blockId, state);
        yield this.tagSeq(rEnvelope);
      }
      state.text_fragments?.push(delta);
      const rChunk = textContent({ text: delta, delta: true, index: 0 });
      rChunk.msg_id = state.msg_id;
      yield this.tagSeq(rChunk);
      return;
    }

    if (evtType === "THINKING_BLOCK_END") {
      const blockId = String(event.block_id ?? "");
      const state = this.reasoningBlocks.get(blockId);
      if (!state) return;
      const text = (state.text_fragments ?? []).join("");
      const rFinal = textContent({ text, delta: false, index: 0 });
      rFinal.msg_id = state.msg_id;
      yield this.tagSeq(rFinal);
      state.envelope.content.push(
        textContent({ text, delta: false, index: 0 }),
      );
      state.envelope.status = "completed";
      this.responseObj.output.push(state.envelope);
      delete state.text_fragments;
      yield this.tagSeq(state.envelope);
      return;
    }

    if (evtType === "TOOL_CALL_START") {
      if (this.shouldFinalizeTextMessage()) {
        for await (const obj of this.finalizeTextMessage()) {
          yield new EventMetadataExcludedOutput(obj);
        }
      }
      const callId = String(event.tool_call_id ?? "");
      const msgId = genMsgId();
      const pluginCallMessage = makeMessage({
        id: msgId,
        type: "plugin_call",
        role: "assistant",
        status: "in_progress",
      });
      pluginCallMessage.name = "assistant";
      pluginCallMessage.object = "message";
      const stubContent = dataContent({
        data: functionCallDump({
          call_id: callId,
          name: event.tool_call_name ?? null,
          arguments: "",
        }),
        delta: true,
        index: 0,
      });
      stubContent.msg_id = msgId;
      yield this.tagSeq(messageInProgress(pluginCallMessage));
      yield this.tagSeq(inProgress(stubContent));
      this.toolCalls.set(callId, {
        name: String(event.tool_call_name ?? ""),
        argument_fragments: [],
        message: pluginCallMessage,
        output_text_fragments: [],
        output_data_blocks: {},
        accumulated_bytes: 0,
        last_emitted_bytes: 0,
      });
      return;
    }

    if (evtType === "TOOL_CALL_DELTA") {
      const callId = String(event.tool_call_id ?? "");
      const state = this.toolCalls.get(callId);
      if (!state) return;
      const argumentDelta = event.delta ?? "";
      state.argument_fragments?.push(argumentDelta);
      const deltaContent = dataContent({
        data: functionCallDump({ arguments: argumentDelta }, true),
        delta: true,
        index: 0,
      });
      deltaContent.msg_id = state.message?.id ?? null;
      yield this.tagSeq(inProgress(deltaContent));
      return;
    }

    if (evtType === "TOOL_CALL_END") {
      const callId = String(event.tool_call_id ?? "");
      const state = this.toolCalls.get(callId);
      if (!state) return;
      // A start event can precede the chunk that first carries the
      // tool name; the end event always knows it. Backfill so the
      // final block never renders with an empty ("unknown") name.
      if (!state.name && event.tool_call_name) {
        state.name = String(event.tool_call_name);
      }
      const argumentsText = (state.argument_fragments ?? []).join("");
      delete state.argument_fragments;
      const finalContent = dataContent({
        data: functionCallDump({
          call_id: callId,
          name: state.name,
          arguments: argumentsText,
        }),
        delta: false,
      });
      finalContent.msg_id = (state.message as WireMessage).id;
      (state.message as WireMessage).content.push(finalContent);
      yield this.tagSeq(completedContent(finalContent));
      this.responseObj.output.push(state.message as WireMessage);
      yield this.tagSeq(messageCompleted(state.message as WireMessage));
      return;
    }

    if (evtType === "TOOL_RESULT_START") {
      const callId = String(event.tool_call_id ?? "");
      let state = this.toolCalls.get(callId);
      if (!state) {
        state = {
          name: String(event.tool_call_name ?? ""),
          argument_fragments: [],
          output_text_fragments: [],
          output_data_blocks: {},
          accumulated_bytes: 0,
          last_emitted_bytes: 0,
        };
        this.toolCalls.set(callId, state);
      }
      const outMsgId = genMsgId();
      const outMessage = makeMessage({
        id: outMsgId,
        type: "plugin_call_output",
        role: "tool",
        status: "in_progress",
      });
      outMessage.name = "assistant";
      outMessage.object = "message";
      const stubContent = dataContent({
        data: functionCallOutputDump({
          call_id: callId,
          name: state.name,
          output: "",
        }),
        delta: false,
        index: 0,
      });
      stubContent.msg_id = outMsgId;
      yield this.tagSeq(messageInProgress(outMessage));
      yield this.tagSeq(inProgress(stubContent));
      state.output_message = outMessage;
      state.output_text_fragments = [];
      state.output_data_blocks = {};
      state.accumulated_bytes = 0;
      state.last_emitted_bytes = 0;
      state.output_order = [];
      return;
    }

    if (evtType === "TOOL_RESULT_TEXT_DELTA") {
      const callId = String(event.tool_call_id ?? "");
      const state = this.toolCalls.get(callId);
      if (!state) return;
      const delta = event.delta ?? "";
      state.output_text_fragments?.push(delta);
      const order = (state.output_order ??= []) as Array<{
        type: string;
        fragments?: string[];
      }>;
      if (order.length === 0 || order[order.length - 1]?.type !== "text") {
        order.push({
          type: "text",
          fragments: [],
        });
      }
      (order[order.length - 1] as { fragments: string[] }).fragments.push(
        delta,
      );
      if (!Envelope.shouldEmitToolSnapshot(state, delta.length)) return;
      if (!state.output_message) {
        const outMessage = makeMessage({
          id: genMsgId(),
          type: "plugin_call_output",
          role: "tool",
          status: "in_progress",
        });
        outMessage.name = "assistant";
        outMessage.object = "message";
        state.output_message = outMessage;
        const stubContent = dataContent({
          data: functionCallOutputDump({
            call_id: callId,
            name: state.name,
            output: "",
          }),
          delta: false,
          index: 0,
        });
        stubContent.msg_id = outMessage.id;
        yield this.tagSeq(messageInProgress(outMessage));
        yield this.tagSeq(inProgress(stubContent));
      }
      const deltaContent = this.buildToolResultContent(callId, state);
      deltaContent.msg_id = state.output_message.id;
      yield this.tagSeq(inProgress(deltaContent));
      return;
    }

    if (evtType === "TOOL_RESULT_DATA_DELTA") {
      const callId = String(event.tool_call_id ?? "");
      const state = this.toolCalls.get(callId);
      if (!state) return;
      const blockId = String(event.block_id ?? "");
      const mediaType = event.media_type ?? null;
      const blockType = mediaTypeToBlockType(mediaType);
      const blocksDict = state.output_data_blocks;
      const url = event.url ?? null;
      const b64 = event.data ?? null;
      const newDataBlock = !(blockId in blocksDict);
      if (blockId in blocksDict) {
        const existing = blocksDict[blockId] as DataBlockState;
        if (b64) {
          existing.source["data"] = String(existing.source["data"] ?? "") + b64;
        }
      } else {
        let source: Record<string, unknown> = {};
        if (url) {
          source = { type: "url", url, media_type: mediaType ?? "" };
        } else if (b64) {
          source = { type: "base64", data: b64, media_type: mediaType ?? "" };
        }
        const block: DataBlockState = { type: blockType, source };
        blocksDict[blockId] = block;
        (state.output_order ??= []).push(block);
      }
      if (
        !Envelope.shouldEmitToolSnapshot(
          state,
          (b64 ?? "").length + (url ?? "").length,
          newDataBlock,
        )
      ) {
        return;
      }
      if (!state.output_message) {
        const outMessage = makeMessage({
          id: genMsgId(),
          type: "plugin_call_output",
          role: "tool",
          status: "in_progress",
        });
        outMessage.name = "assistant";
        outMessage.object = "message";
        state.output_message = outMessage;
        const stubContent = dataContent({
          data: functionCallOutputDump({
            call_id: callId,
            name: state.name,
            output: "",
          }),
          delta: false,
          index: 0,
        });
        stubContent.msg_id = outMessage.id;
        yield this.tagSeq(messageInProgress(outMessage));
        yield this.tagSeq(inProgress(stubContent));
      }
      const deltaContent = this.buildToolResultContent(callId, state);
      deltaContent.msg_id = state.output_message.id;
      yield this.tagSeq(inProgress(deltaContent));
      return;
    }

    if (evtType === "TOOL_RESULT_END") {
      const callId = String(event.tool_call_id ?? "");
      const state = this.toolCalls.get(callId);
      if (!state) return;
      const rawToolState = event.state ?? null;
      const toolState =
        typeof rawToolState === "object" && rawToolState !== null
          ? rawToolState.value
          : rawToolState;
      const finalContent = this.buildToolResultContent(
        callId,
        state,
        toolState as string | null,
      );
      let outMessage = state.output_message;
      if (!outMessage) {
        outMessage = makeMessage({
          id: genMsgId(),
          type: "plugin_call_output",
          role: "tool",
          status: "in_progress",
        });
        outMessage.name = "assistant";
        outMessage.object = "message";
        yield this.tagSeq(messageInProgress(outMessage));
      }
      finalContent.msg_id = outMessage.id;
      outMessage.content.push(finalContent);
      yield this.tagSeq(completedContent(finalContent));
      this.responseObj.output.push(outMessage);
      delete state.output_text_fragments;
      delete state.output_order;
      yield this.tagSeq(messageCompleted(outMessage));
      return;
    }

    if (evtType === "DATA_BLOCK_START") {
      const blockId = String(event.block_id ?? "");
      const mediaType = String(event.media_type ?? "");
      if (!this.messageStarted) {
        yield this.tagSeq(this.completedMessage);
        this.messageStarted = true;
      }
      this.dataBlocks.set(blockId, { media_type: mediaType, data_acc: "" });
      return;
    }

    if (evtType === "DATA_BLOCK_DELTA") {
      const blockId = String(event.block_id ?? "");
      const state = this.dataBlocks.get(blockId);
      if (!state) return;
      state.data_acc += event.data ?? "";
      return;
    }

    if (evtType === "DATA_BLOCK_END") {
      const blockId = String(event.block_id ?? "");
      const state = this.dataBlocks.get(blockId);
      if (!state) return;
      const mediaType = state.media_type;
      const b64Data = state.data_acc;
      const major = mediaType ? (mediaType.split("/", 1)[0] ?? "") : "";
      const index = this.completedMessage.content.length;
      let contentBlock: WireContent;
      if (major === "audio") {
        const fmt = mediaType.includes("/")
          ? (mediaType.split("/", 1)[1] ?? "")
          : "";
        contentBlock = makeContent({
          type: "audio",
          data: b64Data,
          format: fmt,
          delta: false,
          index,
        });
      } else if (major === "video") {
        contentBlock = makeContent({
          type: "video",
          video_url: `data:${mediaType};base64,${b64Data}`,
          delta: false,
          index,
        });
      } else {
        contentBlock = makeContent({
          type: "image",
          image_url: `data:${mediaType};base64,${b64Data}`,
          delta: false,
          index,
        });
      }
      contentBlock.msg_id = this.messageId;
      this.completedMessage.content.push(contentBlock);
      yield this.tagSeq(contentBlock);
      return;
    }

    if (evtType === "MODEL_CALL_END" || evtType === "REPLY_END") {
      const eventMetadata = event.metadata ?? {};
      if (
        evtType === "MODEL_CALL_END" ||
        COMPLETION_METADATA_KEY in eventMetadata
      ) {
        const completion = eventMetadata[COMPLETION_METADATA_KEY];
        const metadata = { ...(this.responseObj.metadata ?? {}) };
        if (
          typeof completion === "object" &&
          completion !== null &&
          !Array.isArray(completion)
        ) {
          metadata[COMPLETION_METADATA_KEY] = { ...completion };
        } else {
          delete metadata[COMPLETION_METADATA_KEY];
        }
        this.responseObj.metadata =
          Object.keys(metadata).length > 0 ? metadata : null;
      }
      if (evtType === "REPLY_END") {
        if (eventMetadata.turn_progress)
          this.responseObj.metadata = {
            ...this.responseObj.metadata,
            turn_progress: eventMetadata.turn_progress,
          };
        return;
      }
      const usage = {
        input_tokens: event.input_tokens ?? 0,
        output_tokens: event.output_tokens ?? 0,
        ...(event.cache
          ? {
              cache_observed: true,
              cache_read_tokens: event.cache.read,
              cache_write_tokens: event.cache.write,
              cache_eligible_input_tokens: event.input_tokens ?? 0,
            }
          : {}),
      };
      this.responseObj.usage = usage;
      if (this.messageStarted) this.completedMessage.usage = usage;
      return;
    }

    if (evtType === "TURN_PROGRESS") {
      const eventMetadata = event.metadata ?? {};
      const progress = eventMetadata.turn_progress;
      if (progress && typeof progress === "object") {
        this.responseObj.metadata = {
          ...this.responseObj.metadata,
          turn_progress: progress,
        };
        yield this.tagSeq(this.responseObj);
      }
      return;
    }

    if (evtType === "EXCEED_MAX_ITERS" || evtType === "TURN_LIMIT") {
      const reason =
        evtType === "EXCEED_MAX_ITERS"
          ? "max_iterations"
          : String(event.reason);
      this.responseObj.metadata = {
        ...this.responseObj.metadata,
        stop_reason: reason,
      };
      const agentName = String(event.name ?? "agent");
      const errMsgId = genMsgId();
      const errMessage = makeMessage({
        id: errMsgId,
        type: "message",
        role: "assistant",
        status: "in_progress",
      });
      errMessage.name = "assistant";
      errMessage.metadata = { stop_reason: reason };
      errMessage.object = "message";
      yield this.tagSeq(errMessage);
      const errText = textContent({
        text:
          evtType === "TURN_LIMIT"
            ? String(event.message)
            : `[Warning] Agent '${agentName}' has reached the maximum number of iterations.`,
        delta: false,
        index: 0,
      });
      errText.msg_id = errMsgId;
      yield this.tagSeq(errText);
      errMessage.content.push(errText);
      errMessage.status = "completed";
      this.responseObj.output.push(errMessage);
      yield this.tagSeq(errMessage);
      return;
    }

    if (evtType === "HINT_BLOCK") {
      console.warn(
        `HintBlockEvent received but not rendered: block_id=${String(event.block_id ?? "?")} source=${String(event.source ?? "")}`,
      );
      return;
    }
  }

  private static shouldEmitToolSnapshot(
    state: ToolCallState,
    addedBytes: number,
    force = false,
  ): boolean {
    const accumulated = (state.accumulated_bytes ?? 0) + addedBytes;
    state.accumulated_bytes = accumulated;
    const lastEmitted = state.last_emitted_bytes ?? 0;
    const now = performance.now() / 1000;
    if (lastEmitted && !force) {
      const threshold = Math.max(
        TOOL_RESULT_SNAPSHOT_MIN_BYTES,
        lastEmitted * TOOL_RESULT_SNAPSHOT_GROWTH,
      );
      if (
        accumulated < threshold &&
        now - (state.last_emitted_at ?? now) < 1.0
      ) {
        return false;
      }
    }
    state.last_emitted_bytes = accumulated;
    state.last_emitted_at = now;
    return true;
  }

  private buildToolResultContent(
    callId: string,
    state: ToolCallState,
    toolState: string | null = null,
  ): WireContent {
    const blocksDict = state.output_data_blocks ?? {};
    const textAcc = (state.output_text_fragments ?? []).join("");
    let toolOutput: string;
    if (Object.keys(blocksDict).length > 0) {
      const outputBlocks = (state.output_order ?? []).map((block) =>
        block.type === "text"
          ? {
              type: "text",
              text: (block as { fragments: string[] }).fragments.join(""),
            }
          : block,
      );
      toolOutput = pythonJsonDumps(outputBlocks);
    } else {
      toolOutput = textAcc;
    }
    const dataDict = functionCallOutputDump({
      call_id: callId,
      name: state.name,
      output: toolOutput,
    });
    if (toolState !== null && toolState !== undefined) {
      dataDict["state"] = toolState;
    }
    return dataContent({ data: dataDict, delta: false, index: 0 });
  }

  async *flushToolSnapshots(): AsyncGenerator<unknown> {
    const now = performance.now() / 1000;
    for (const [callId, state] of this.toolCalls) {
      if (
        state.output_text_fragments === undefined ||
        (state.accumulated_bytes ?? 0) === (state.last_emitted_bytes ?? 0) ||
        now - (state.last_emitted_at ?? now) < 1.0
      ) {
        continue;
      }
      const content = this.buildToolResultContent(callId, state);
      if (!state.output_message) continue;
      content.msg_id = state.output_message.id;
      state.last_emitted_bytes = state.accumulated_bytes;
      state.last_emitted_at = now;
      yield this.tagSeq(inProgress(content));
    }
  }

  async *heartbeat(): AsyncGenerator<unknown> {
    yield this.tagSeq({ object: "message", type: "heartbeat" });
  }

  async *fromMsg(cmdMsg: {
    content?: Array<{ type?: string; text?: string }>;
    metadata?: Record<string, unknown> | null;
    getTextContent?: () => string | null;
  }): AsyncGenerator<unknown> {
    const cmdText =
      cmdMsg.getTextContent?.() ??
      (cmdMsg.content ?? [])
        .filter((b) => b.type === "text")
        .map((b) => b.text ?? "")
        .join("");
    const metadata = cmdMsg.metadata ?? {};
    if (!this.messageStarted) {
      yield this.tagSeq(this.completedMessage);
      this.messageStarted = true;
    }
    const content = textContent({
      text: cmdText ?? "",
      delta: false,
      index: 0,
    });
    content.msg_id = this.messageId;
    yield this.tagSeq(content);
    this.completedMessage.content.push(content);
    this.completedMessage.status = "completed";
    this.completedMessage.metadata = metadata;
    this.responseObj.output.push(this.completedMessage);
    yield this.tagSeq(this.completedMessage);
    this.responseObj.status = "completed";
    this.responseObj.completed_at = new Date()
      .toISOString()
      .replace(/(\.\d{3})Z$/, "$1000+00:00");
    yield this.tagSeq(this.responseObj);
    this.finalized = true;
  }

  async *errorEnvelope(
    errorText: string,
    errorCode = "error",
  ): AsyncGenerator<unknown> {
    this.errorText = errorText;
    this.errorCode = errorCode;
    yield* this.finalizeResponse();
  }

  async *cancelEnvelope(): AsyncGenerator<unknown> {
    this.cancelled = true;
    yield* this.finalizeResponse();
  }

  async *finalize(): AsyncGenerator<unknown> {
    if (this.finalized) return;
    yield* this.finalizeResponse();
  }

  private terminalMessageStatus(): RunStatus {
    if (this.cancelled) return "cancelled";
    if (this.errorText) return "failed";
    return "completed";
  }

  private async *finalizeOpenReasoning(): AsyncGenerator<unknown> {
    const status = this.terminalMessageStatus();
    for (const state of this.reasoningBlocks.values()) {
      const message = state.envelope;
      if (message.status !== "in_progress") continue;
      const text = (state.text_fragments ?? []).join("");
      delete state.text_fragments;
      if (text && message.content.length === 0) {
        const content = textContent({
          text,
          delta: false,
          index: 0,
          msg_id: message.id,
          status,
        });
        message.content.push({ ...content });
        yield this.tagSeq(content);
      }
      if (message.content.length === 0) continue;
      message.status = status;
      this.responseObj.output.push(message);
      yield this.tagSeq(message);
    }
  }

  private async *finalizeOpenTools(): AsyncGenerator<unknown> {
    const status = this.terminalMessageStatus();
    for (const [callId, state] of this.toolCalls) {
      const callMessage = state.message;
      if (callMessage && callMessage.status === "in_progress") {
        const argumentsText = (state.argument_fragments ?? []).join("");
        delete state.argument_fragments;
        const content = dataContent({
          data: functionCallDump({
            call_id: callId,
            name: state.name,
            arguments: argumentsText,
          }),
          delta: false,
          index: 0,
          msg_id: callMessage.id,
          status,
        });
        callMessage.content = [{ ...content }];
        callMessage.status = status;
        yield this.tagSeq(content);
        this.responseObj.output.push(callMessage);
        yield this.tagSeq(callMessage);
      }
      const outputMessage = state.output_message;
      if (!outputMessage || outputMessage.status !== "in_progress") continue;
      const content = this.buildToolResultContent(callId, state, status);
      content.msg_id = outputMessage.id;
      content.status = status;
      outputMessage.content = [{ ...content }];
      outputMessage.status = status;
      yield this.tagSeq(content);
      this.responseObj.output.push(outputMessage);
      yield this.tagSeq(outputMessage);
    }
  }

  private async *finalizeResponse(): AsyncGenerator<unknown> {
    if (this.finalized) return;
    yield* this.finalizeOpenReasoning();
    yield* this.finalizeOpenTools();
    if (this.messageStarted) {
      for (const state of this.textBlocks.values()) {
        const fragments = state.text_fragments;
        if (fragments === undefined) continue;
        delete state.text_fragments;
        const text = fragments.join("");
        if (text) {
          this.completedMessage.content.push(
            textContent({ text, delta: false, index: state.index }),
          );
        }
      }
      if (this.completedMessage.content.length > 0) {
        this.completedMessage.status = this.terminalMessageStatus();
        this.responseObj.output.push(this.completedMessage);
        yield this.tagSeq(this.completedMessage);
      }
    }
    if (this.errorText) {
      this.responseObj.status = "failed";
      this.responseObj.error = {
        code: this.errorCode,
        message: this.errorText,
      };
    } else if (this.cancelled) {
      this.responseObj.status = "cancelled";
    } else {
      this.responseObj.status = "completed";
    }
    this.responseObj.completed_at = new Date()
      .toISOString()
      .replace(/(\.\d{3})Z$/, "$1000+00:00");
    yield this.tagSeq(this.responseObj);
    this.finalized = true;
  }

  collectPartialBlocks(): Array<[string, string]> {
    const result: Array<[string, string]> = [];
    for (const state of this.reasoningBlocks.values()) {
      if (state.envelope.status === "completed") continue;
      const text = (state.text_fragments ?? []).join("");
      if (text) result.push(["thinking", text]);
    }
    for (const state of this.textBlocks.values()) {
      const text = (state.text_fragments ?? []).join("");
      if (text) result.push(["text", text]);
    }
    return result;
  }

  collectToolOutput(): Record<string, string> {
    const result: Record<string, string> = {};
    for (const [callId, state] of this.toolCalls) {
      const output = (state.output_text_fragments ?? []).join("");
      if (output) result[callId] = output;
    }
    return result;
  }

  get response(): AgentResponse {
    return this.responseObj;
  }

  get agentRef(): null {
    return null;
  }
}
