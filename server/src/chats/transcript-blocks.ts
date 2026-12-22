// Port of app/chats/transcript_blocks.py: message envelope
// serialization and materialized block writes.
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { stableStringify } from "../backup/models.ts";

export type MessageDump = Record<string, unknown> & {
  id: string;
  role: unknown;
  content?: unknown[];
  metadata?: Record<string, unknown> | null;
};

export function enumValue(value: unknown): string {
  if (typeof value === "object" && value !== null && "value" in value) {
    return String((value as { value: unknown }).value ?? "");
  }
  return String(value ?? "");
}

export function messageEnvelope(message: MessageDump): string {
  const { content: _content, ...rest } = message;
  return stableStringify(rest);
}

export function writeMessageEnvelope(
  db: Database,
  args: {
    session_id: string;
    turn_id: string;
    message_id: string;
    ordinal: number;
    role: string;
    envelope_json: string;
    client_message_id: string | null;
    created_at: string;
    finished_at: string | null;
  },
): void {
  db.query(
    "INSERT INTO transcript_messages(" +
      "session_id, turn_id, message_id, ordinal, role, envelope_json, " +
      "client_message_id, created_at, finished_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(session_id, message_id) DO UPDATE SET " +
      "turn_id=excluded.turn_id, ordinal=excluded.ordinal, " +
      "role=excluded.role, envelope_json=excluded.envelope_json, " +
      "client_message_id=excluded.client_message_id, " +
      "created_at=excluded.created_at, finished_at=excluded.finished_at " +
      "WHERE transcript_messages.envelope_json " +
      "IS NOT excluded.envelope_json " +
      "OR transcript_messages.ordinal != excluded.ordinal " +
      "OR transcript_messages.created_at IS NOT excluded.created_at " +
      "OR transcript_messages.finished_at IS NOT excluded.finished_at " +
      "OR transcript_messages.client_message_id " +
      "IS NOT excluded.client_message_id",
  ).run(
    args.session_id,
    args.turn_id,
    args.message_id,
    args.ordinal,
    args.role,
    args.envelope_json,
    args.client_message_id,
    args.created_at,
    args.finished_at,
  );
}

const NAMESPACE_URL_BYTES = new Uint8Array([
  0x6b, 0xa7, 0xb8, 0x11, 0x9d, 0xad, 0x11, 0xd1, 0x80, 0xb4, 0x00, 0xc0, 0x4f,
  0xd4, 0x30, 0xc8,
]);

export function blockIdentity(
  sessionId: string,
  messageId: string,
  ordinal: number,
): string {
  // uuid5(NAMESPACE_URL, "qwenpaw:content:<json list>") as hex.
  const key = `[${JSON.stringify(sessionId)}, ${JSON.stringify(messageId)}, ${ordinal}]`;
  const name = new TextEncoder().encode(`qwenpaw:content:${key}`);
  const input = new Uint8Array(NAMESPACE_URL_BYTES.length + name.length);
  input.set(NAMESPACE_URL_BYTES);
  input.set(name, NAMESPACE_URL_BYTES.length);
  const digest = createHash("sha1").update(input).digest();
  digest[6] = ((digest[6] as number) & 0x0f) | 0x50;
  digest[8] = ((digest[8] as number) & 0x3f) | 0x80;
  return digest.subarray(0, 16).toString("hex");
}

export function writeMessageBlocks(
  db: Database,
  args: {
    session_id: string;
    message_id: string;
    content: unknown[];
  },
): void {
  const { session_id, message_id, content } = args;
  content.forEach((block, ordinal) => {
    const payload = stableStringify(block);
    const encoded = new TextEncoder().encode(payload);
    const blockObj = (
      typeof block === "object" && block !== null ? block : {}
    ) as Record<string, unknown>;
    db.query(
      "INSERT INTO transcript_blocks VALUES " +
        "(?, ?, ?, ?, ?, ?, ?, ?, 1) " +
        "ON CONFLICT(session_id, message_id, ordinal) DO UPDATE SET " +
        "kind = excluded.kind, content_hash = excluded.content_hash, " +
        "payload_json = excluded.payload_json, " +
        "byte_length = excluded.byte_length, version = " +
        "transcript_blocks.version + 1 " +
        "WHERE transcript_blocks.content_hash != excluded.content_hash",
    ).run(
      session_id,
      message_id,
      blockIdentity(session_id, message_id, ordinal),
      ordinal,
      String(blockObj["type"] ?? "unknown"),
      createHash("sha256").update(encoded).digest("hex"),
      payload,
      encoded.length,
    );
  });
  db.query(
    "DELETE FROM transcript_blocks WHERE session_id = ? " +
      "AND message_id = ? AND ordinal >= ?",
  ).run(session_id, message_id, content.length);
}
