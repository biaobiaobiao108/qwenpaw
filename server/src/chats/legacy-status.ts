// Port of app/chats/legacy_status.py: classify a transcript
// database's migration state without opening a writable store.
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { basename, extname } from "node:path";
import { sessionStorageIdentity } from "./models.ts";

export function migrationStatus(
  path: string,
  identity: { session_id: string; user_id: string; channel: string },
): string {
  if (!existsSync(path)) return "missing";
  const db = new Database(path, { readonly: true });
  try {
    const rows = db
      .query(
        "SELECT session_id, user_id, channel, storage_id " +
          "FROM transcript_sessions",
      )
      .all() as Array<{
      session_id: string;
      user_id: string;
      channel: string;
      storage_id: string;
    }>;
    const expected = sessionStorageIdentity(
      identity.session_id,
      identity.user_id,
      identity.channel,
    );
    const stem = basename(path, extname(path));
    for (const row of rows) {
      const actual = sessionStorageIdentity(
        String(row.session_id),
        String(row.user_id),
        String(row.channel),
      );
      if (
        actual[0] !== expected[0] ||
        actual[1] !== expected[1] ||
        actual[2] !== expected[2] ||
        row.storage_id !== stem
      ) {
        throw new Error("legacy migration database identity mismatch");
      }
    }
    const keyRows = db
      .query(
        "SELECT idempotency_key FROM event_log " +
          "WHERE idempotency_key IN (?, ?)",
      )
      .all(
        `migration:started:${identity.session_id}`,
        `migration:completed:${identity.session_id}`,
      ) as Array<{ idempotency_key: string }>;
    const keys = new Set(keyRows.map((r) => String(r.idempotency_key)));
    if (keys.has(`migration:completed:${identity.session_id}`))
      return "completed";
    if (!keys.has(`migration:started:${identity.session_id}`)) {
      const populated = db
        .query(
          "SELECT 1 FROM session_runtime UNION ALL " +
            "SELECT 1 FROM transcript_turns LIMIT 1",
        )
        .get();
      return populated !== null ? "native" : "unmigrated";
    }
    const realRevision = db
      .query(
        "SELECT 1 FROM context_revisions WHERE kind NOT IN " +
          "('migration_approximate', 'migration_anchor') LIMIT 1",
      )
      .get();
    const realTurn = db
      .query(
        "SELECT 1 FROM transcript_turns " +
          "WHERE turn_id NOT LIKE 'legacy:%' LIMIT 1",
      )
      .get();
    if (realRevision !== null || realTurn !== null)
      throw new Error("incomplete migration contains real turn data");
    return "incomplete";
  } finally {
    db.close();
  }
}

export function validateSourceBinding(
  path: string,
  binding: Record<string, unknown> | null,
): void {
  const db = new Database(path, { readonly: true });
  try {
    const row = db
      .query(
        "SELECT payload_json FROM event_log " +
          "WHERE event_type = 'provider.session_bound' " +
          "ORDER BY seq DESC LIMIT 1",
      )
      .get() as { payload_json: string } | null;
    if (row !== null) {
      const payload = JSON.parse(row.payload_json) as unknown;
      // JSON comparison, matching Python dict equality on parsed data.
      if (JSON.stringify(payload) !== JSON.stringify(binding))
        throw new Error("legacy provider binding source is missing or changed");
    }
  } finally {
    db.close();
  }
}
