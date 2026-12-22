import { Database } from "bun:sqlite";
import { dirname } from "node:path";

// Port of src/qwenpaw/channel_protocol/response_receipts.py store:
// same file (<scope>.receipts.sqlite3 under channel_state/), same
// schema, same insert-ignore + conflict semantics.

export interface ReceiptRow {
  key: string;
  value: unknown;
  resolution_note: string | null;
  resolved_at_ms: number | null;
}

export function receiptsPath(workspaceDir: string, scope: string): string {
  return `${workspaceDir}/channel_state/${scope}.receipts.sqlite3`;
}

export class ReceiptStore {
  private path: string;
  constructor(path: string) {
    this.path = path;
  }

  private connect(): Database {
    // bun:sqlite creates parent dirs only via filesystem; ensure first.
    const dir = dirname(this.path);
    Bun.spawnSync(["mkdir", "-p", dir]);
    const db = new Database(this.path);
    db.exec("PRAGMA synchronous=FULL");
    db.exec(
      "CREATE TABLE IF NOT EXISTS receipts (" +
        "key TEXT PRIMARY KEY, namespace TEXT NOT NULL, " +
        "value TEXT NOT NULL, resolution_note TEXT, resolved_at_ms INTEGER)",
    );
    db.exec(
      "CREATE INDEX IF NOT EXISTS receipts_namespace ON receipts(namespace, key)",
    );
    return db;
  }

  static namespaceOf(key: string): string {
    const idx = key.indexOf(":");
    return idx > 0 ? key.slice(0, idx) : key;
  }

  get(key: string): unknown | null {
    const db = this.connect();
    try {
      const row = db
        .query("SELECT value FROM receipts WHERE key = ?")
        .get(key) as { value: string } | null;
      return row ? (JSON.parse(row.value) as unknown) : null;
    } finally {
      db.close();
    }
  }

  put(key: string, value: unknown): void {
    const raw = JSON.stringify(value);
    const db = this.connect();
    try {
      db.transaction(() => {
        db.query(
          "INSERT OR IGNORE INTO receipts(key, namespace, value) VALUES(?, ?, ?)",
        ).run(key, ReceiptStore.namespaceOf(key), raw);
        const prev = db
          .query("SELECT value FROM receipts WHERE key = ?")
          .get(key) as { value: string };
        if (prev.value !== raw) throw new Error("RESPONSE_RECEIPT_CONFLICT");
      })();
    } finally {
      db.close();
    }
  }

  list(namespace?: string, limit = 100, offset = 0): ReceiptRow[] {
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 1000 ||
      !Number.isInteger(offset) ||
      offset < 0
    ) {
      throw new Error("RESPONSE_RECEIPT_PAGE");
    }
    const db = this.connect();
    try {
      const rows = (
        namespace
          ? db
              .query(
                "SELECT key, value, resolution_note, resolved_at_ms FROM receipts WHERE namespace = ? ORDER BY key LIMIT ? OFFSET ?",
              )
              .all(namespace, limit, offset)
          : db
              .query(
                "SELECT key, value, resolution_note, resolved_at_ms FROM receipts ORDER BY key LIMIT ? OFFSET ?",
              )
              .all(limit, offset)
      ) as Array<Record<string, unknown>>;
      return rows.map((r) => ({
        key: String(r.key),
        value: JSON.parse(String(r.value)) as unknown,
        resolution_note: (r.resolution_note as string | null) ?? null,
        resolved_at_ms: (r.resolved_at_ms as number | null) ?? null,
      }));
    } finally {
      db.close();
    }
  }

  resolve(key: string, note: string): ReceiptRow {
    if (typeof note !== "string" || !note.trim() || note.length > 8192) {
      throw new Error("RESPONSE_RECEIPT_NOTE");
    }
    const db = this.connect();
    try {
      let row: Record<string, unknown> | null = null;
      db.transaction(() => {
        const cur = db
          .query(
            "UPDATE receipts SET resolution_note = ?, resolved_at_ms = ? WHERE key = ?",
          )
          .run(note.trim(), Date.now(), key);
        if (cur.changes !== 1) throw new Error("RESPONSE_RECEIPT_UNKNOWN");
        row = db
          .query(
            "SELECT key, value, resolution_note, resolved_at_ms FROM receipts WHERE key = ?",
          )
          .get(key) as Record<string, unknown>;
      })();
      const r = row as unknown as Record<string, unknown>;
      return {
        key: String(r.key),
        value: JSON.parse(String(r.value)) as unknown,
        resolution_note: (r.resolution_note as string | null) ?? null,
        resolved_at_ms: (r.resolved_at_ms as number | null) ?? null,
      };
    } finally {
      db.close();
    }
  }
}
