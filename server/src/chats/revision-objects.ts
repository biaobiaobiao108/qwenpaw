// Port of app/chats/revision_objects.py: content-addressed JSON
// objects shared by context and agent revisions.
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { stableStringify } from "../backup/models.ts";

export function canonicalJson(value: unknown): string {
  return stableStringify(value);
}

export function digest(payload: string): string {
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

export function writeObject(
  db: Database,
  value: unknown,
  codec = "json-v1",
): string {
  const payload = canonicalJson(value);
  const contentHash = digest(`${codec}\0${payload}`);
  const encoded = new TextEncoder().encode(payload);
  db.query(
    "INSERT OR IGNORE INTO content_objects(" +
      "content_hash, codec, payload, byte_length) VALUES (?, ?, ?, ?)",
  ).run(contentHash, codec, encoded, encoded.length);
  return contentHash;
}

export function readObject(
  db: Database,
  contentHash: string,
  verifyHash = false,
): [string, unknown] {
  const row = db
    .query("SELECT codec, payload FROM content_objects WHERE content_hash = ?")
    .get(contentHash) as { codec: string; payload: Uint8Array } | null;
  if (row === null) throw new Error("revision object is missing");
  const codec = String(row.codec);
  const payload = row.payload;
  if (verifyHash) {
    const hash = createHash("sha256");
    hash.update(new TextEncoder().encode(codec));
    hash.update(new Uint8Array([0]));
    hash.update(payload);
    if (hash.digest("hex") !== contentHash)
      throw new Error("revision object hash mismatch");
  }
  return [codec, JSON.parse(new TextDecoder().decode(payload)) as unknown];
}
