import type { IAgentScopeRuntimeWebUIMessage } from "@agentscope-ai/chat";
import type { Message, TranscriptPosition } from "../../../api";
import type { HistorySteer } from "../../../api/types/chat";
import type { SteerReceipt } from "../steerTimeline";
import { contentToRequestParts } from "../utils";
import { extractTurnUsageFromOutputMessages } from "../turnUsage";

const ROLE_TOOL = "tool";
const ROLE_USER = "user";
const ROLE_ASSISTANT = "assistant";
const TYPE_PLUGIN_CALL_OUTPUT = "plugin_call_output";
const CARD_RESPONSE = "AgentScopeRuntimeResponseCard";

/** A single item inside a message's content array. */
export interface ContentItem {
  type: string;
  text?: string;
  [key: string]: unknown;
}

/** A backend message after role-normalisation (output of toOutputMessage). */
export interface OutputMessage extends Omit<Message, "role"> {
  role: string;
  metadata: unknown;
  sequence_number?: number;
}

export type FragmentedMessage = {
  content?: unknown;
  metadata?: unknown;
};

export const getTranscriptPosition = (
  message?: Pick<Message, "metadata">,
): TranscriptPosition | undefined => {
  const metadata = message?.metadata as Record<string, unknown> | undefined;
  const position = metadata?.qwenpaw_transcript_position;
  if (!position || typeof position !== "object") return undefined;
  const candidate = position as Partial<TranscriptPosition>;
  if (
    typeof candidate.turn_id !== "string" ||
    typeof candidate.turn_seq !== "number" ||
    typeof candidate.ordinal !== "number"
  ) {
    return undefined;
  }
  return candidate as TranscriptPosition;
};

interface HistoryContentFragment {
  content_start: number;
  content_end: number;
  content_total: number;
  text_content_index?: number;
  text_start?: number;
  text_end?: number;
  text_total?: number;
  serialized_start?: number;
  serialized_end?: number;
  serialized_total?: number;
  serialized_fragment?: string;
  serialized_fragments?: string[];
}

export const getHistoryContentFragment = (
  message: FragmentedMessage,
): HistoryContentFragment | undefined => {
  const metadata = message.metadata as Record<string, unknown> | undefined;
  const value = metadata?.qwenpaw_history_fragment;
  if (!value || typeof value !== "object") return undefined;
  const fragment = value as Partial<HistoryContentFragment>;
  if (
    typeof fragment.content_start !== "number" ||
    typeof fragment.content_end !== "number" ||
    typeof fragment.content_total !== "number"
  ) {
    return undefined;
  }
  return fragment as HistoryContentFragment;
};

export const mergeContentFragments = <T extends FragmentedMessage>(
  older: T,
  newer: T,
): T | null => {
  const olderFragment = getHistoryContentFragment(older);
  const newerFragment = getHistoryContentFragment(newer);
  if (
    !olderFragment ||
    !newerFragment ||
    olderFragment.content_total !== newerFragment.content_total
  ) {
    return null;
  }

  const serializedParts = (fragment: HistoryContentFragment) => {
    if (
      Array.isArray(fragment.serialized_fragments) &&
      fragment.serialized_fragments.every((part) => typeof part === "string")
    ) {
      return fragment.serialized_fragments;
    }
    return typeof fragment.serialized_fragment === "string"
      ? [fragment.serialized_fragment]
      : null;
  };
  const olderSerialized = serializedParts(olderFragment);
  const newerSerialized = serializedParts(newerFragment);
  const serializedFragment =
    olderSerialized !== null &&
    newerSerialized !== null &&
    olderFragment.serialized_total === newerFragment.serialized_total &&
    olderFragment.serialized_end === newerFragment.serialized_start &&
    olderFragment.content_start === newerFragment.content_start &&
    olderFragment.content_end === newerFragment.content_end;
  if (serializedFragment) {
    const fragments = [...olderSerialized, ...newerSerialized];
    const position: HistoryContentFragment = {
      ...newerFragment,
      serialized_start: olderFragment.serialized_start,
      serialized_fragments: fragments,
    };
    delete position.serialized_fragment;
    let content: unknown[] = [];
    if (
      position.serialized_start === 0 &&
      position.serialized_end === position.serialized_total
    ) {
      try {
        content = [JSON.parse(fragments.join(""))];
      } catch {
        return null;
      }
      delete position.serialized_start;
      delete position.serialized_end;
      delete position.serialized_total;
      delete position.serialized_fragment;
      delete position.serialized_fragments;
    }
    return {
      ...newer,
      content,
      metadata: {
        ...((newer.metadata as Record<string, unknown> | null) ?? {}),
        qwenpaw_history_fragment: position,
      },
    };
  }

  const olderContent = Array.isArray(older.content) ? older.content : null;
  const newerContent = Array.isArray(newer.content) ? newer.content : null;
  if (!olderContent || !newerContent) return null;

  const textFragment =
    olderFragment.text_content_index === newerFragment.text_content_index &&
    olderFragment.text_total === newerFragment.text_total &&
    olderFragment.text_end === newerFragment.text_start &&
    olderFragment.content_start === newerFragment.content_start &&
    olderFragment.content_end === newerFragment.content_end &&
    olderContent.length === 1 &&
    newerContent.length === 1;
  if (textFragment) {
    const olderBlock = olderContent[0] as Record<string, unknown>;
    const newerBlock = newerContent[0] as Record<string, unknown>;
    if (
      typeof olderBlock?.text !== "string" ||
      typeof newerBlock?.text !== "string"
    ) {
      return null;
    }
    const position = {
      ...newerFragment,
      text_start: olderFragment.text_start,
    };
    if (
      position.text_start === 0 &&
      position.text_end === position.text_total
    ) {
      delete position.text_content_index;
      delete position.text_start;
      delete position.text_end;
      delete position.text_total;
    }
    return {
      ...newer,
      content: [
        {
          ...newerBlock,
          text: olderBlock.text + newerBlock.text,
        },
      ],
      metadata: {
        ...((newer.metadata as Record<string, unknown> | null) ?? {}),
        qwenpaw_history_fragment: position,
      },
    };
  }

  if (olderFragment.content_end !== newerFragment.content_start) return null;
  const metadata = {
    ...((newer.metadata as Record<string, unknown> | null) ?? {}),
    qwenpaw_history_fragment: {
      content_start: olderFragment.content_start,
      content_end: newerFragment.content_end,
      content_total: newerFragment.content_total,
    },
  };
  return {
    ...newer,
    content: [...olderContent, ...newerContent],
    metadata,
  };
};
// Message conversion helpers: backend flat messages → card-based UI format

/**
 * Cryptographically random base36 suffix for locally generated ids.
 * The ids are not secrets, but sourcing them from the CSPRNG avoids any
 * predictability concern and keeps static analysis clean.
 */
export function randomBase36(length: number): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const byte of bytes) out += (byte % 36).toString(36);
  return out;
}

export function generateId(): string {
  return `${Date.now()}-${randomBase36(9)}`;
}

/**
 * Parse a metadata time string (e.g. "2026-05-27 10:44:53.362") to unix
 * seconds; returns 0 when the value is absent or not parseable.
 */
export const metadataTimeToSeconds = (ts: unknown): number => {
  if (!ts || typeof ts !== "string") return 0;
  const ms = new Date(ts.replace(" ", "T")).getTime();
  return Number.isNaN(ms) ? 0 : Math.floor(ms / 1000);
};

/** Parse metadata.timestamp string (e.g. "2026-05-27 10:44:53.362") to unix seconds. */
export const parseTimestamp = (msg: Record<string, unknown>): number =>
  metadataTimeToSeconds((msg.metadata as Record<string, unknown>)?.timestamp);

/**
 * Parse metadata.finished_at string to unix seconds (0 when absent).
 * `finished_at` is stamped when the reply actually ended; `timestamp` is
 * the created_at alias pinned at the first saved segment, which can be far
 * earlier for turns with long tool calls.
 */
export const parseFinishedAt = (msg: Record<string, unknown>): number =>
  metadataTimeToSeconds((msg.metadata as Record<string, unknown>)?.finished_at);

/** Extract plain text from a message's content array. */
export const extractTextFromContent = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return String(content || "");
  return (content as ContentItem[])
    .filter((c) => c.type === "text")
    .map((c) => c.text || "")
    .filter(Boolean)
    .join("\n");
};

export function normalizeOutputMessageContent(content: unknown): unknown {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content;
  return (content as ContentItem[]).map((c) => {
    if (c.type === "file") {
      return {
        ...c,
        file_name: (c.filename as string) || (c.file_name as string) || "file",
      };
    }
    return c;
  });
}

/**
 * Convert a backend message to a response output message.
 * Maps system + plugin_call_output → role "tool" and strips metadata.
 */
export const toOutputMessage = (msg: Message): OutputMessage => ({
  ...msg,
  role:
    msg.type === TYPE_PLUGIN_CALL_OUTPUT && msg.role === "system"
      ? ROLE_TOOL
      : msg.role,
  metadata: msg.metadata ?? null,
});

function historyMessageId(msg: Message): string | undefined {
  const id = typeof msg.id === "string" && msg.id ? msg.id : undefined;
  // Stored transcript IDs are stable and accepted by the paging endpoints.
  if (id && getTranscriptPosition(msg)) return id;
  // Unmigrated history can regenerate its transport IDs on every read.
  const originalId = (msg.metadata as Record<string, unknown>)?.original_id;
  if (typeof originalId === "string" && originalId) return originalId;
  return id;
}

/** Build a user card (AgentScopeRuntimeRequestCard) from a user message. */
export function buildUserCard(
  msg: Message,
  id = historyMessageId(msg) ?? generateId(),
): IAgentScopeRuntimeWebUIMessage {
  const contentParts = contentToRequestParts(msg.content);
  return {
    id,
    role: "user",
    cards: [
      {
        code: "AgentScopeRuntimeRequestCard",
        data: {
          created_at: parseTimestamp(msg),
          input: [
            {
              ...(getTranscriptPosition(msg) && msg.id ? { id: msg.id } : {}),
              role: "user",
              type: "message",
              content: contentParts,
              metadata: msg.metadata ?? null,
            },
          ],
        },
      },
    ],
  };
}

/**
 * Build an assistant response card (AgentScopeRuntimeResponseCard)
 * wrapping a group of consecutive non-user output messages.
 */
export const buildResponseCard = (
  outputMessages: OutputMessage[],
  terminal?: { status?: string; error?: unknown; finished_at?: string },
  turnId?: string,
  userTimestamp = 0,
  history = false,
  steerScope?: string | null,
  canFork = false,
  steerReceipts?: SteerReceipt[],
  stableId = generateId(),
): IAgentScopeRuntimeWebUIMessage => {
  const fallbackNow = Math.floor(Date.now() / 1000);
  const maxSeq = outputMessages.reduce(
    (max, m) => Math.max(max, m.sequence_number || 0),
    0,
  );

  const firstTs = outputMessages.length ? parseTimestamp(outputMessages[0]) : 0;
  const lastTs = outputMessages.length
    ? parseTimestamp(outputMessages[outputMessages.length - 1])
    : 0;
  // Prefer the real reply-end time (finished_at) over timestamp so turns
  // with long tool calls show the true completion time (#6826). Falls
  // back to timestamp for legacy sessions without the stamp.
  const finishedAt = outputMessages.reduce(
    (max, m) => Math.max(max, parseFinishedAt(m)),
    0,
  );

  const normalizedMessages = outputMessages.map((msg) => ({
    ...msg,
    content: normalizeOutputMessageContent(msg.content),
  }));

  const turnUsage = extractTurnUsageFromOutputMessages(outputMessages);
  const messageId = turnId ? `history-turn:${turnId}` : stableId;

  return {
    id: messageId,
    role: ROLE_ASSISTANT,
    cards: [
      {
        code: CARD_RESPONSE,
        data: {
          id: turnId ? `history-response:${turnId}` : `response_${stableId}`,
          output: normalizedMessages,
          metadata: {
            turn_id: turnId,
            steer_scope: steerScope,
            qwenpaw_history: history,
            can_fork: canFork,
            steer_receipts: steerReceipts,
            steer_receipts_loaded: steerReceipts !== undefined,
            fork_capability_status:
              terminal?.status === "running"
                ? "in_progress"
                : terminal?.status || "completed",
          },
          object: "response",
          status:
            terminal?.status === "running"
              ? "in_progress"
              : terminal?.status || "completed",
          created_at: firstTs || userTimestamp || fallbackNow,
          sequence_number: maxSeq + 1,
          error: terminal?.error ?? null,
          completed_at:
            metadataTimeToSeconds(terminal?.finished_at) ||
            finishedAt ||
            lastTs ||
            userTimestamp ||
            fallbackNow,
          usage: turnUsage?.usage ?? null,
          context_usage: turnUsage?.context_usage ?? null,
        },
      },
    ],
    msgStatus:
      terminal?.status === "running"
        ? "generating"
        : terminal?.status === "canceled"
          ? "interrupted"
          : "finished",
  };
};

function getTurnState(message: Message) {
  const meta = message.metadata as Record<string, unknown> | undefined;
  const nested = meta?.metadata;
  const stateMetadata =
    nested && typeof nested === "object"
      ? (nested as Record<string, unknown>)
      : meta;
  return stateMetadata?.qwenpaw_turn_state as
    { status?: string; error?: unknown; finished_at?: string } | undefined;
}

/**
 * Convert flat backend messages into the card-based format expected by
 * the @agentscope-ai/chat component.
 *
 * - User messages → AgentScopeRuntimeRequestCard
 * - Consecutive non-user messages (assistant / system / tool) → grouped
 *   into a single AgentScopeRuntimeResponseCard with all output messages.
 */
export const convertMessages = (
  messages: Message[],
  history = false,
  steerScope?: string | null,
  forkCapabilities: Record<string, boolean> = {},
  steer?: HistorySteer | null,
): IAgentScopeRuntimeWebUIMessage[] => {
  const sourceMessages = history
    ? messages.map((message) => {
        const metadata =
          message.metadata &&
          typeof message.metadata === "object" &&
          !Array.isArray(message.metadata)
            ? (message.metadata as Record<string, unknown>)
            : {};
        return {
          ...message,
          metadata: {
            ...metadata,
            qwenpaw_history: true,
          },
        };
      })
    : messages;
  const result: IAgentScopeRuntimeWebUIMessage[] = [];
  const userParts = new Map<string, number>();
  const len = sourceMessages.length;
  let i = 0;

  while (i < len) {
    let terminal:
      { status?: string; error?: unknown; finished_at?: string } | undefined;
    let userTimestamp = 0;
    let turnId: string | undefined;
    let userId: string | undefined;
    if (
      sourceMessages[i].role === ROLE_USER &&
      (sourceMessages[i].metadata as Record<string, unknown> | undefined)
        ?.input_kind !== "steer"
    ) {
      const user = sourceMessages[i++];
      userId = historyMessageId(user);
      if (userId) {
        const part = (userParts.get(userId) ?? 0) + 1;
        userParts.set(userId, part);
        if (part > 1) userId = `${userId}-part-${part}`;
      }
      userTimestamp = parseTimestamp(user);
      terminal = getTurnState(user);
      turnId = getTranscriptPosition(user)?.turn_id;
      result.push(buildUserCard(user, userId));
    }
    const startIdx = i;
    turnId ??= getTranscriptPosition(sourceMessages[i])?.turn_id;
    while (
      i < len &&
      (sourceMessages[i].role !== ROLE_USER ||
        (sourceMessages[i].metadata as Record<string, unknown> | undefined)
          ?.input_kind === "steer")
    ) {
      const candidateTurnId = getTranscriptPosition(sourceMessages[i])?.turn_id;
      if (turnId && candidateTurnId && candidateTurnId !== turnId) break;
      terminal ??= getTurnState(sourceMessages[i]);
      i++;
    }
    const outputMsgs = sourceMessages.slice(startIdx, i).map(toOutputMessage);
    if (
      outputMsgs.length ||
      terminal?.status === "failed" ||
      terminal?.status === "running" ||
      terminal?.status === "canceled"
    ) {
      const firstOutputId = outputMsgs.length
        ? historyMessageId(sourceMessages[startIdx])
        : undefined;
      const replyId = userId
        ? `reply-to-${userId}`
        : firstOutputId
          ? `reply-from-${firstOutputId}`
          : undefined;
      result.push(
        buildResponseCard(
          outputMsgs,
          terminal,
          turnId,
          userTimestamp,
          history,
          steerScope,
          turnId ? forkCapabilities[turnId] === true : false,
          turnId ? steer?.receipts_by_turn[turnId] : undefined,
          replyId,
        ),
      );
    }
  }

  return history
    ? result.map((message) => ({ ...message, history: true }))
    : result;
};
