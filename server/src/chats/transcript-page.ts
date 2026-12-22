import type { Database } from "bun:sqlite";
// Port of TranscriptPageBuilder in app/chats/transcript_paging.py.
// Messages are plain JSON objects: the stored envelope merged with the
// block payloads read from transcript_blocks. Byte budgets measure
// JSON.stringify output; Python measures model_dump_json, whose field
// order matches the stored payload order, so counts agree for rows the
// Python recorder wrote.
export interface TranscriptCursor {
  turnSeq: number;
  ordinal: number;
  contentBefore: number;
  textBefore: number;
  snapshotTurnSeq: number | null;
  snapshotEventSeq: number | null;
}
export type WireMessage = Record<string, unknown> & {
  content: Array<Record<string, unknown>>;
  metadata?: Record<string, unknown>;
};
export class TranscriptPageBudgetError extends Error {}
const TURN_STATE = "qwenpaw_turn_state";
const ENVELOPE_RESERVE = 1024;
function byteLen(value: string): number {
  return Buffer.byteLength(value, "utf8");
}
function serialize(message: WireMessage): string {
  return JSON.stringify(message);
}
function cpLen(value: string): number {
  return Array.from(value).length;
}
function cpSlice(value: string, start: number, end: number): string {
  return Array.from(value).slice(start, end).join("");
}
function isTextBlock(block: Record<string, unknown>): boolean {
  return block.type === "text" && typeof block.text === "string";
}
function serializedBlock(block: Record<string, unknown>): string {
  return isTextBlock(block) ? (block.text as string) : JSON.stringify(block);
}
function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
export interface PageSelection {
  messages: WireMessage[];
  oldestPosition: TranscriptCursor | null;
  hasMore: boolean;
}
interface MessageRow {
  session_id: string;
  message_id: string;
  envelope_json: string;
  content_total: number;
  message_created_at: string;
  message_finished_at: string | null;
  ordinal: number;
  turn_id: string;
  turn_seq: number;
  turn_status: string;
  error_json: string | null;
  turn_finished_at: string | null;
}
function messageFromRow(row: MessageRow, content: unknown[]): WireMessage {
  const envelope = asRecord(JSON.parse(row.envelope_json) as unknown);
  const message: WireMessage = {
    ...envelope,
    content: content as Array<Record<string, unknown>>,
  };
  const metadata: Record<string, unknown> = { ...asRecord(message.metadata) };
  metadata.original_id ??= message.id;
  metadata.timestamp ??= row.message_created_at;
  metadata.qwenpaw_transcript_position = {
    turn_id: String(row.turn_id),
    turn_seq: Number(row.turn_seq),
    ordinal: Number(row.ordinal),
  };
  const turnStatus = String(row.turn_status);
  const terminal = turnStatus !== "running";
  const role = typeof message.role === "string" ? message.role : "";
  if (terminal && role !== "user") {
    const finishedAt = row.message_finished_at ?? row.turn_finished_at;
    if (finishedAt !== null && finishedAt !== undefined)
      metadata.finished_at ??= finishedAt;
  }
  let stateMetadata = metadata;
  const nested = metadata.metadata;
  if (typeof nested === "object" && nested !== null && !Array.isArray(nested)) {
    stateMetadata = { ...(nested as Record<string, unknown>) };
    metadata.metadata = stateMetadata;
  }
  const state: Record<string, unknown> = { status: turnStatus };
  if (
    (turnStatus === "failed" || turnStatus === "cancelled") &&
    row.turn_finished_at !== null
  ) {
    state.finished_at = row.turn_finished_at;
  }
  if (turnStatus === "cancelled") state.status = "canceled";
  if (turnStatus === "failed" && row.error_json)
    state.error = JSON.parse(row.error_json) as unknown;
  stateMetadata[TURN_STATE] ??= state;
  message.metadata = metadata;
  if (terminal) message.status = "completed";
  return message;
}
function readBlocks(
  db: Database,
  row: MessageRow,
  end: number,
  limit: number,
  maxBytes: number,
): [number, unknown[]] {
  const descriptors = db
    .query(
      "SELECT ordinal, byte_length FROM transcript_blocks " +
        "WHERE session_id = ? AND message_id = ? AND ordinal < ? " +
        "ORDER BY ordinal DESC LIMIT ?",
    )
    .all(row.session_id, row.message_id, end, limit) as Array<{
    ordinal: number;
    byte_length: number;
  }>;
  let start = end;
  let size = 0;
  for (const block of descriptors) {
    if (start < end && size + block.byte_length > maxBytes) break;
    start = Number(block.ordinal);
    size += Number(block.byte_length);
  }
  const bodies = db
    .query(
      "SELECT payload_json FROM transcript_blocks " +
        "WHERE session_id = ? AND message_id = ? " +
        "AND ordinal >= ? AND ordinal < ? ORDER BY ordinal",
    )
    .all(row.session_id, row.message_id, start, end) as Array<{
    payload_json: string;
  }>;
  return [start, bodies.map((b) => JSON.parse(b.payload_json) as unknown)];
}
function atomicEnd(
  message: WireMessage,
  row: MessageRow,
  before: TranscriptCursor | null,
): number {
  if (!before) return 0;
  if (
    before.textBefore <= 0 ||
    Number(row.turn_seq) !== before.turnSeq ||
    Number(row.ordinal) !== before.ordinal
  ) {
    return 0;
  }
  if (
    before.contentBefore <= 0 ||
    before.contentBefore > message.content.length
  )
    return 0;
  const content = message.content[before.contentBefore - 1]!;
  const serialized = serializedBlock(content);
  return Math.min(cpLen(serialized), before.textBefore);
}
function withContentFragment(
  message: WireMessage,
  contentStart: number,
  contentEnd: number,
): WireMessage {
  const fragment = structuredClone(message);
  const metadata: Record<string, unknown> = { ...asRecord(fragment.metadata) };
  const source = asRecord(metadata.qwenpaw_history_fragment);
  const origin = Number(source.content_start ?? 0);
  metadata.qwenpaw_history_fragment = {
    content_start: origin + contentStart,
    content_end: origin + contentEnd,
    content_total: source.content_total ?? message.content.length,
  };
  fragment.content = message.content.slice(contentStart, contentEnd);
  fragment.metadata = metadata;
  return fragment;
}
function withTextFragment(
  message: WireMessage,
  contentIndex: number,
  textStart: number,
  textEnd: number,
): WireMessage {
  const content = message.content[contentIndex]!;
  const fragment = withContentFragment(message, contentIndex, contentIndex + 1);
  const metadata: Record<string, unknown> = { ...asRecord(fragment.metadata) };
  const position: Record<string, unknown> = {
    ...asRecord(metadata.qwenpaw_history_fragment),
  };
  const text = String(content.text ?? "");
  position.text_content_index = position.content_start;
  position.text_start = textStart;
  position.text_end = textEnd;
  position.text_total = cpLen(text);
  fragment.content = [{ ...content, text: cpSlice(text, textStart, textEnd) }];
  fragment.metadata = { ...metadata, qwenpaw_history_fragment: position };
  return fragment;
}
function textFragment(
  message: WireMessage,
  contentIndex: number,
  textEnd: number,
  maxBytes: number,
): [WireMessage, number] {
  let best: WireMessage | null = null;
  let bestStart = textEnd;
  let low = 0;
  let high = textEnd - 1;
  while (low <= high) {
    const textStart = Math.floor((low + high) / 2);
    const candidate = withTextFragment(
      message,
      contentIndex,
      textStart,
      textEnd,
    );
    if (byteLen(serialize(candidate)) > maxBytes) {
      low = textStart + 1;
      continue;
    }
    best = candidate;
    bestStart = textStart;
    high = textStart - 1;
  }
  if (!best)
    throw new TranscriptPageBudgetError(
      "transcript page byte limit is too small",
    );
  return [best, bestStart];
}
function withSerializedFragment(
  message: WireMessage,
  contentIndex: number,
  serialized: string,
  fragmentStart: number,
  fragmentEnd: number,
): WireMessage {
  const fragment = withContentFragment(message, contentIndex, contentIndex + 1);
  const metadata: Record<string, unknown> = { ...asRecord(fragment.metadata) };
  const position: Record<string, unknown> = {
    ...asRecord(metadata.qwenpaw_history_fragment),
  };
  position.serialized_start = fragmentStart;
  position.serialized_end = fragmentEnd;
  position.serialized_total = cpLen(serialized);
  position.serialized_fragment = cpSlice(
    serialized,
    fragmentStart,
    fragmentEnd,
  );
  fragment.content = [];
  fragment.metadata = { ...metadata, qwenpaw_history_fragment: position };
  return fragment;
}
function serializedFragment(
  message: WireMessage,
  contentIndex: number,
  fragmentEnd: number,
  maxBytes: number,
): [WireMessage, number] {
  const serialized = JSON.stringify(message.content[contentIndex]!);
  let best: WireMessage | null = null;
  let bestStart = fragmentEnd;
  let low = 0;
  let high = fragmentEnd - 1;
  while (low <= high) {
    const fragmentStart = Math.floor((low + high) / 2);
    const candidate = withSerializedFragment(
      message,
      contentIndex,
      serialized,
      fragmentStart,
      fragmentEnd,
    );
    if (byteLen(serialize(candidate)) > maxBytes) {
      low = fragmentStart + 1;
      continue;
    }
    best = candidate;
    bestStart = fragmentStart;
    high = fragmentStart - 1;
  }
  if (!best)
    throw new TranscriptPageBudgetError(
      "transcript page byte limit is too small",
    );
  return [best, bestStart];
}
function atomicFragment(
  message: WireMessage,
  contentIndex: number,
  fragmentEnd: number,
  maxBytes: number,
): [WireMessage, number] {
  const content = message.content[contentIndex]!;
  if (isTextBlock(content))
    return textFragment(message, contentIndex, fragmentEnd, maxBytes);
  return serializedFragment(message, contentIndex, fragmentEnd, maxBytes);
}
function contentFragment(
  message: WireMessage,
  contentEnd: number,
  textEnd: number,
  maxBytes: number,
  maxContentBlocks: number,
): [WireMessage, number, number] {
  if (contentEnd <= 0 || message.content.length === 0) return [message, 0, 0];
  if (textEnd > 0) {
    const contentIndex = contentEnd - 1;
    const [fragment, textStart] = atomicFragment(
      message,
      contentIndex,
      textEnd,
      maxBytes,
    );
    return [
      fragment,
      textStart > 0 ? contentIndex + 1 : contentIndex,
      textStart,
    ];
  }
  const minimumStart = Math.max(0, contentEnd - maxContentBlocks);
  if (
    minimumStart === 0 &&
    contentEnd === message.content.length &&
    byteLen(serialize(message)) <= maxBytes
  ) {
    return [message, 0, 0];
  }
  let bestStart = contentEnd - 1;
  let fragment = withContentFragment(message, bestStart, contentEnd);
  let low = minimumStart;
  let high = contentEnd - 1;
  while (low <= high) {
    const contentStart = Math.floor((low + high) / 2);
    const candidate = withContentFragment(message, contentStart, contentEnd);
    if (byteLen(serialize(candidate)) > maxBytes) {
      low = contentStart + 1;
      continue;
    }
    bestStart = contentStart;
    fragment = candidate;
    high = contentStart - 1;
  }
  if (byteLen(serialize(fragment)) > maxBytes) {
    const serialized = serializedBlock(message.content[contentEnd - 1]!);
    const [textFrag, textStart] = atomicFragment(
      message,
      contentEnd - 1,
      cpLen(serialized),
      maxBytes,
    );
    return [textFrag, textStart > 0 ? contentEnd : contentEnd - 1, textStart];
  }
  return [fragment, bestStart, 0];
}
export function selectPage(
  db: Database,
  rows: MessageRow[],
  opts: {
    before: TranscriptCursor | null;
    snapshotTurnSeq: number;
    snapshotEventSeq: number;
    maxBytes: number;
    maxContentBlocks: number;
    hasMore: boolean;
  },
): PageSelection {
  const selected: WireMessage[] = [];
  let payloadBytes = 0;
  let contentBlocks = 0;
  const pageBudget = Math.max(1, opts.maxBytes - ENVELOPE_RESERVE);
  let oldestPosition: TranscriptCursor | null = null;
  let hasMore = opts.hasMore;
  const before = opts.before;
  for (const row of rows) {
    const remainingBlocks = opts.maxContentBlocks - contentBlocks;
    const separatorBytes = selected.length > 0 ? 1 : 0;
    const remainingBytes = pageBudget - payloadBytes - separatorBytes;
    if (remainingBlocks <= 0 || remainingBytes <= 0) {
      hasMore = true;
      break;
    }
    const total = Number(row.content_total);
    const continuing =
      before !== null &&
      before.turnSeq === Number(row.turn_seq) &&
      before.ordinal === Number(row.ordinal) &&
      before.contentBefore > 0;
    const end = continuing ? Math.min(total, before.contentBefore) : total;
    if (selected.length > 0 && end > remainingBlocks) {
      hasMore = true;
      break;
    }
    const [start, content] = readBlocks(
      db,
      row,
      end,
      remainingBlocks,
      remainingBytes,
    );
    const fullMessage = messageFromRow(row, content);
    const partial = start > 0 || end < total;
    if (partial) {
      const metadata: Record<string, unknown> = {
        ...asRecord(fullMessage.metadata),
      };
      metadata.qwenpaw_history_fragment = {
        content_start: start,
        content_end: end,
        content_total: total,
      };
      fullMessage.metadata = metadata;
    }
    const contentEnd = content.length;
    const localBefore: TranscriptCursor | null = continuing
      ? {
          turnSeq: before.turnSeq,
          ordinal: before.ordinal,
          contentBefore: contentEnd,
          textBefore: before.textBefore,
          snapshotTurnSeq: null,
          snapshotEventSeq: null,
        }
      : null;
    const fullBytes = byteLen(serialize(fullMessage));
    if (
      selected.length > 0 &&
      (fullBytes > remainingBytes ||
        fullMessage.content.length > remainingBlocks)
    ) {
      hasMore = true;
      break;
    }
    const textEnd = atomicEnd(fullMessage, row, localBefore);
    const [message0, contentStart0, textStart] = contentFragment(
      fullMessage,
      contentEnd,
      textEnd,
      remainingBytes,
      remainingBlocks,
    );
    const contentStart = contentStart0 + start;
    const messageBytes = byteLen(serialize(message0));
    if (selected.length > 0 && messageBytes > remainingBytes) {
      hasMore = true;
      break;
    }
    selected.push(message0);
    payloadBytes += separatorBytes + messageBytes;
    contentBlocks += Math.max(1, message0.content.length);
    oldestPosition = {
      turnSeq: Number(row.turn_seq),
      ordinal: Number(row.ordinal),
      contentBefore: contentStart,
      textBefore: textStart,
      snapshotTurnSeq: opts.snapshotTurnSeq,
      snapshotEventSeq: opts.snapshotEventSeq,
    };
    if (contentStart > 0 || textStart > 0) {
      hasMore = true;
      break;
    }
  }
  return { messages: selected, oldestPosition, hasMore };
}
