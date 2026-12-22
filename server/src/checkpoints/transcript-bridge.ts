// Bridge between checkpoints and the per-session transcript
// databases. Python goes through TranscriptCatalog leases and the
// event store; this port works at the same file/SQL level: catalog
// rows in transcript_catalog.db, one sqlite file per storage_id
// under transcripts/. Two behaviors differ from Python and are
// deliberate: export does not append turn.excluded events for
// running turns (no event store port yet), and restore refuses
// when the live session has a running turn instead of copying it
// through the event-sourced fork path.
import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import {
  ChatsStore,
  initializeTranscriptDb,
  validateTranscriptDb,
} from "../chats/store.ts";
import { sessionStorageIdentity } from "../chats/models.ts";
import { CheckpointError } from "./models.ts";
export interface SessionIdentity {
  session_id: string;
  user_id: string;
  channel: string;
}
const CATALOG_SCHEMA = `
CREATE TABLE IF NOT EXISTS transcript_files (
  storage_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  UNIQUE(channel, user_id, session_id)
);
CREATE TABLE IF NOT EXISTS deletion_operations (
  operation_id TEXT PRIMARY KEY,
  chat_ids_json TEXT NOT NULL,
  targets_json TEXT NOT NULL,
  phase TEXT NOT NULL,
  last_error TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS pending_forks (
  child_chat_id TEXT PRIMARY KEY,
  chat_json TEXT NOT NULL,
  provider TEXT NOT NULL,
  phase TEXT NOT NULL,
  external_id TEXT
);
PRAGMA user_version=1;
`;
export class TranscriptBridge {
  readonly workspaceDir: string;
  readonly chats: ChatsStore;
  constructor(workspaceDir: string) {
    this.workspaceDir = workspaceDir;
    this.chats = new ChatsStore(workspaceDir);
  }
  catalogPath(): string {
    return join(this.workspaceDir, "transcript_catalog.db");
  }
  private openCatalog(create: boolean): Database | null {
    const path = this.catalogPath();
    if (!existsSync(path) && !create) return null;
    mkdirSync(this.workspaceDir, { recursive: true });
    const db = new Database(path);
    if (create) db.exec(CATALOG_SCHEMA);
    return db;
  }
  private catalogRow(identity: SessionIdentity): {
    storage_id: string;
    session_id: string;
    user_id: string;
    channel: string;
  } | null {
    const db = this.openCatalog(false);
    if (!db) return null;
    try {
      const hasTable = db
        .query(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='transcript_files'",
        )
        .get();
      if (!hasTable) return null;
      const [, normUser] = sessionStorageIdentity(
        identity.session_id,
        identity.user_id,
        identity.channel,
      );
      const row = db
        .query(
          "SELECT storage_id, session_id, user_id, channel FROM transcript_files " +
            "WHERE session_id = ? AND channel = ? AND (user_id = ? OR (user_id = '' AND session_id = ?)) " +
            "ORDER BY user_id DESC LIMIT 1",
        )
        .get(identity.session_id, identity.channel, normUser, normUser) as {
        storage_id: string;
        session_id: string;
        user_id: string;
        channel: string;
      } | null;
      return row ?? null;
    } finally {
      db.close();
    }
  }
  storageIdFor(identity: SessionIdentity): string {
    const row = this.catalogRow(identity);
    if (!row)
      throw new CheckpointError("Conversation runtime state does not exist");
    return row.storage_id;
  }
  dbPathForStorage(storageId: string): string {
    return join(this.workspaceDir, "transcripts", storageId + ".db");
  }
  resolveDbPath(identity: SessionIdentity): string | null {
    const resolved = this.chats.resolveSessionDatabasePath(
      identity.session_id,
      identity.user_id,
      identity.channel,
    );
    if (resolved) return resolved;
    const row = this.catalogRow(identity);
    if (row) {
      const path = this.dbPathForStorage(row.storage_id);
      return existsSync(path) ? path : null;
    }
    const chat = this.chats.getChatBySession(
      identity.session_id,
      identity.user_id,
      identity.channel,
    );
    if (chat) {
      const path = this.dbPathForStorage(chat.storage_id);
      return existsSync(path) ? path : null;
    }
    return null;
  }
  private sessionRow(db: Database, sessionId: string) {
    return db
      .query("SELECT * FROM transcript_sessions WHERE session_id = ?")
      .get(sessionId) as {
      session_id: string;
      storage_id: string;
      user_id: string;
      channel: string;
      next_turn_seq: number;
    } | null;
  }
  private assertIdentity(
    row: {
      session_id: string;
      user_id: string;
      channel: string;
      storage_id: string;
    },
    identity: SessionIdentity,
    storageId: string,
  ): void {
    const stored = sessionStorageIdentity(
      row.session_id,
      row.user_id,
      row.channel,
    );
    const requested = sessionStorageIdentity(
      identity.session_id,
      identity.user_id,
      identity.channel,
    );
    if (
      stored[0] !== requested[0] ||
      stored[1] !== requested[1] ||
      stored[2] !== requested[2] ||
      row.storage_id !== storageId
    ) {
      throw new Error("transcript session identity mismatch");
    }
  }
  hasSession(identity: SessionIdentity): boolean {
    const path = this.resolveDbPath(identity);
    if (!path) return false;
    const db = new Database(path, { readonly: true });
    try {
      const row = this.sessionRow(db, identity.session_id);
      if (!row) return false;
      this.assertIdentity(row, identity, basename(path).replace(/\.db$/, ""));
      return true;
    } finally {
      db.close();
    }
  }
  ensureEmptySessionDatabase(identity: SessionIdentity): void {
    const catalog = this.openCatalog(true)!;
    try {
      const pending = catalog
        .query("SELECT targets_json FROM deletion_operations")
        .all() as Array<{ targets_json: string }>;
      const wanted = sessionStorageIdentity(
        identity.session_id,
        identity.user_id,
        identity.channel,
      );
      for (const op of pending) {
        const targets = JSON.parse(op.targets_json) as Array<
          Record<string, unknown>
        >;
        for (const target of targets) {
          const found = sessionStorageIdentity(
            String(target.session_id ?? ""),
            String(target.user_id ?? ""),
            String(target.channel ?? ""),
          );
          if (
            found[0] === wanted[0] &&
            found[1] === wanted[1] &&
            found[2] === wanted[2]
          ) {
            throw new CheckpointError("conversation deletion is pending");
          }
        }
      }
    } finally {
      catalog.close();
    }
    const chat = this.chats.getChatBySession(
      identity.session_id,
      identity.user_id,
      identity.channel,
    );
    if (!chat)
      throw new CheckpointError("Conversation runtime state does not exist");
    const existing = this.catalogRow(identity);
    if (existing && existing.storage_id !== chat.storage_id) {
      throw new CheckpointError("chat catalog identity mismatch");
    }
    const dbPath = this.dbPathForStorage(chat.storage_id);
    if (!existsSync(dbPath)) {
      const db = initializeTranscriptDb(dbPath);
      try {
        db.query(
          "INSERT INTO transcript_sessions(session_id, storage_id, user_id, channel) VALUES (?, ?, ?, ?)",
        ).run(
          identity.session_id,
          chat.storage_id,
          identity.user_id,
          identity.channel,
        );
      } finally {
        db.close();
      }
    }
    const catalog2 = this.openCatalog(true)!;
    try {
      catalog2
        .query(
          "INSERT INTO transcript_files(storage_id, session_id, user_id, channel) VALUES (?, ?, ?, ?) " +
            "ON CONFLICT(channel, user_id, session_id) DO NOTHING",
        )
        .run(
          chat.storage_id,
          identity.session_id,
          identity.user_id,
          identity.channel,
        );
    } finally {
      catalog2.close();
    }
  }
  isEmptySession(identity: SessionIdentity): boolean {
    const path = this.resolveDbPath(identity);
    if (!path) return false;
    const db = new Database(path, { readonly: true });
    try {
      const row = this.sessionRow(db, identity.session_id);
      if (!row) return false;
      this.assertIdentity(row, identity, basename(path).replace(/\.db$/, ""));
      const found = db
        .query(
          "SELECT EXISTS(SELECT 1 FROM transcript_turns WHERE session_id = ?) " +
            "OR EXISTS(SELECT 1 FROM session_runtime WHERE session_id = ?) " +
            "OR EXISTS(SELECT 1 FROM context_revisions WHERE session_id = ?) " +
            "OR EXISTS(SELECT 1 FROM event_log WHERE event_type <> 'session.created') AS has_state",
        )
        .get(identity.session_id, identity.session_id, identity.session_id) as {
        has_state: number;
      };
      return Number(found.has_state) === 0;
    } finally {
      db.close();
    }
  }
  readRuntimeState(identity: SessionIdentity): Record<string, unknown> | null {
    const path = this.resolveDbPath(identity);
    if (!path) return null;
    const db = new Database(path, { readonly: true });
    try {
      const row = this.sessionRow(db, identity.session_id);
      if (!row) return null;
      this.assertIdentity(row, identity, basename(path).replace(/\.db$/, ""));
      const found = db
        .query("SELECT state_json FROM session_runtime WHERE session_id = ?")
        .get(identity.session_id) as { state_json: string } | null;
      if (!found) return null;
      const state = JSON.parse(found.state_json) as unknown;
      return typeof state === "object" &&
        state !== null &&
        !Array.isArray(state)
        ? (state as Record<string, unknown>)
        : null;
    } finally {
      db.close();
    }
  }
  readProviderBinding(identity: SessionIdentity): unknown {
    const path = this.resolveDbPath(identity);
    if (!path) return null;
    const db = new Database(path, { readonly: true });
    try {
      const rows = db
        .query(
          "SELECT payload_json FROM event_log WHERE event_type = 'provider.session_bound' ORDER BY seq",
        )
        .all() as Array<{ payload_json: string }>;
      if (rows.length === 0) return null;
      return JSON.parse(rows[rows.length - 1]!.payload_json) as unknown;
    } finally {
      db.close();
    }
  }
  exportSessionDatabase(identity: SessionIdentity): Uint8Array {
    const path = this.resolveDbPath(identity);
    if (!path)
      throw new CheckpointError("Conversation database snapshot failed");
    const tmpPath = join(
      this.workspaceDir,
      `.ckpt-export-${process.pid}-${Date.now()}.db`,
    );
    try {
      const source = new Database(path, { readonly: true });
      try {
        const row = this.sessionRow(source, identity.session_id);
        if (!row) throw new Error("session not found");
        this.assertIdentity(row, identity, basename(path).replace(/\.db$/, ""));
        const escaped = tmpPath.replaceAll("'", "''");
        source.exec(`VACUUM INTO '${escaped}'`);
      } finally {
        source.close();
      }
      const snapshot = new Database(tmpPath);
      try {
        snapshot.exec("PRAGMA foreign_keys=ON");
        snapshot
          .query(
            "DELETE FROM transcript_turns WHERE session_id = ? AND status = 'running'",
          )
          .run(identity.session_id);
        snapshot
          .query(
            "UPDATE transcript_sessions SET next_turn_seq = " +
              "COALESCE((SELECT MAX(turn_seq) + 1 FROM transcript_turns WHERE session_id = ?), 1) " +
              "WHERE session_id = ?",
          )
          .run(identity.session_id, identity.session_id);
        const integrity = snapshot
          .query("PRAGMA integrity_check")
          .get() as Record<string, unknown> | null;
        const firstValue = integrity ? Object.values(integrity)[0] : null;
        if (firstValue !== "ok") {
          throw new Error("checkpoint database integrity check failed");
        }
      } finally {
        snapshot.close();
      }
      return readFileSync(tmpPath);
    } catch (exc) {
      if (exc instanceof CheckpointError) throw exc;
      throw new CheckpointError("Conversation database snapshot failed");
    } finally {
      try {
        unlinkSync(tmpPath);
      } catch {
        void 0;
      }
      try {
        unlinkSync(tmpPath + "-wal");
      } catch {
        void 0;
      }
      try {
        unlinkSync(tmpPath + "-shm");
      } catch {
        void 0;
      }
    }
  }
  restoreSessionDatabase(blob: Uint8Array, identity: SessionIdentity): void {
    const path = this.resolveDbPath(identity);
    if (!path)
      throw new CheckpointError("Checkpoint session database is invalid");
    const storageId = basename(path).replace(/\.db$/, "");
    const tmpPath = join(
      this.workspaceDir,
      `.ckpt-restore-${process.pid}-${Date.now()}.db`,
    );
    try {
      writeFileSync(tmpPath, blob);
      const source = new Database(tmpPath, { readonly: true });
      try {
        validateTranscriptDb(source);
        const integrity = source
          .query("PRAGMA integrity_check")
          .get() as Record<string, unknown> | null;
        const firstValue = integrity ? Object.values(integrity)[0] : null;
        if (firstValue !== "ok") {
          throw new Error("checkpoint database integrity check failed");
        }
        const row = this.sessionRow(source, identity.session_id);
        if (!row) throw new Error("session not found");
        this.assertIdentity(row, identity, storageId);
      } finally {
        source.close();
      }
      const live = new Database(path, { readonly: true });
      try {
        const running = live
          .query(
            "SELECT turn_id FROM transcript_turns WHERE session_id = ? AND status = 'running'",
          )
          .all(identity.session_id) as Array<{ turn_id: string }>;
        if (running.length > 0) {
          throw new CheckpointError(
            "Checkpoint restore refuses to overwrite a session with a running turn",
          );
        }
      } finally {
        live.close();
      }
      const staged = path + `.ckpt-${process.pid}.tmp`;
      writeFileSync(staged, blob);
      renameSync(staged, path);
    } catch (exc) {
      if (exc instanceof CheckpointError) throw exc;
      throw new CheckpointError("Checkpoint session database is invalid");
    } finally {
      try {
        unlinkSync(tmpPath);
      } catch {
        void 0;
      }
      try {
        unlinkSync(tmpPath + "-wal");
      } catch {
        void 0;
      }
      try {
        unlinkSync(tmpPath + "-shm");
      } catch {
        void 0;
      }
    }
  }
  importLegacyState(
    state: Record<string, unknown>,
    identity: SessionIdentity,
  ): Uint8Array {
    const chat = this.chats.getChatBySession(
      identity.session_id,
      identity.user_id,
      identity.channel,
    );
    if (!chat)
      throw new CheckpointError("Legacy checkpoint session state is invalid");
    const messages = legacyStateToMessages(state);
    const tmpDir = join(
      this.workspaceDir,
      `.ckpt-legacy-${process.pid}-${Date.now()}`,
    );
    mkdirSync(tmpDir, { recursive: true });
    const dbPath = join(tmpDir, "session.db");
    try {
      const db = initializeTranscriptDb(dbPath);
      try {
        db.query(
          "INSERT INTO transcript_sessions(session_id, storage_id, user_id, channel, next_turn_seq) VALUES (?, ?, ?, ?, ?)",
        ).run(
          identity.session_id,
          chat.storage_id,
          identity.user_id,
          identity.channel,
          messages.length + 1,
        );
        messages.forEach((message, index) => {
          const turnId = `legacy:${index + 1}`;
          db.query(
            "INSERT INTO transcript_turns(session_id, turn_seq, turn_id, status, created_at, finished_at) VALUES (?, ?, ?, 'completed', ?, ?)",
          ).run(
            identity.session_id,
            index + 1,
            turnId,
            message.createdAt,
            message.createdAt,
          );
          const envelope = JSON.stringify({
            id: message.messageId,
            type: "message",
            role: message.role,
            status: "completed",
            metadata: { timestamp: message.createdAt },
          });
          db.query(
            "INSERT INTO transcript_messages(session_id, turn_id, message_id, ordinal, role, envelope_json, client_message_id, created_at, finished_at) VALUES (?, ?, ?, 0, ?, ?, NULL, ?, ?)",
          ).run(
            identity.session_id,
            turnId,
            message.messageId,
            message.role,
            envelope,
            message.createdAt,
            message.createdAt,
          );
          db.query(
            "INSERT INTO transcript_blocks(session_id, message_id, block_id, ordinal, kind, content_hash, payload_json, byte_length, version) VALUES (?, ?, ?, 0, 'text', ?, ?, ?, 1)",
          ).run(
            identity.session_id,
            message.messageId,
            message.messageId + "-b0",
            "h-" + message.messageId,
            JSON.stringify({ type: "text", text: message.text }),
            Buffer.byteLength(message.text, "utf8"),
          );
        });
        const agent = state.agent as Record<string, unknown> | undefined;
        const usage = legacyCurrentUsage(state);
        db.query(
          "INSERT INTO session_runtime(session_id, context_generation, state_json, current_usage_json, updated_at) VALUES (?, 0, ?, ?, ?)",
        ).run(
          identity.session_id,
          JSON.stringify(state),
          usage === null ? null : JSON.stringify(usage),
          new Date().toISOString().replace(/Z$/, "+00:00"),
        );
        void agent;
      } finally {
        db.close();
      }
      return readFileSync(dbPath);
    } finally {
      try {
        unlinkSync(dbPath);
      } catch {
        void 0;
      }
      try {
        unlinkSync(join(tmpDir, "session.db-wal"));
      } catch {
        void 0;
      }
      try {
        unlinkSync(join(tmpDir, "session.db-shm"));
      } catch {
        void 0;
      }
    }
  }
}
export interface LegacyMessage {
  role: string;
  text: string;
  messageId: string;
  createdAt: string;
}
export function legacyCurrentUsage(state: Record<string, unknown>): unknown {
  const agent = state.agent;
  if (typeof agent !== "object" || agent === null || Array.isArray(agent)) {
    return null;
  }
  const inner = (agent as Record<string, unknown>).state;
  if (typeof inner !== "object" || inner === null || Array.isArray(inner)) {
    return null;
  }
  const context = (inner as Record<string, unknown>).context;
  if (!Array.isArray(context)) return null;
  for (let i = context.length - 1; i >= 0; i--) {
    const message = context[i] as Record<string, unknown> | undefined;
    if (!message || message.role !== "assistant") continue;
    const metadata = message.metadata;
    if (
      typeof metadata !== "object" ||
      metadata === null ||
      Array.isArray(metadata)
    ) {
      continue;
    }
    const usage = (metadata as Record<string, unknown>).qwenpaw_turn_usage;
    if (typeof usage === "object" && usage !== null) return usage;
  }
  return null;
}
export function legacyStateToMessages(
  state: Record<string, unknown>,
): LegacyMessage[] {
  const agent = state.agent;
  const context: unknown[] = [];
  if (typeof agent === "object" && agent !== null && !Array.isArray(agent)) {
    const inner = (agent as Record<string, unknown>).state;
    if (
      typeof inner === "object" &&
      inner !== null &&
      !Array.isArray(inner) &&
      Array.isArray((inner as Record<string, unknown>).context)
    ) {
      context.push(
        ...((inner as Record<string, unknown>).context as unknown[]),
      );
    }
  }
  const out: LegacyMessage[] = [];
  context.forEach((raw, index) => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return;
    const message = raw as Record<string, unknown>;
    const role = typeof message.role === "string" ? message.role : "user";
    if (role !== "user" && role !== "assistant" && role !== "system") return;
    const text = legacyText(message.content);
    if (!text) return;
    const stamp = new Date(Date.UTC(2020, 0, 1) + index * 1000)
      .toISOString()
      .replace(/Z$/, "+00:00");
    out.push({
      role,
      text,
      messageId: `legacy-msg-${index + 1}`,
      createdAt: stamp,
    });
  });
  return out;
}
function legacyText(content: unknown): string | null {
  if (typeof content === "string") return content.trim() || null;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const block of content) {
    if (
      typeof block === "object" &&
      block !== null &&
      (block as Record<string, unknown>).type === "text" &&
      typeof (block as Record<string, unknown>).text === "string"
    ) {
      parts.push((block as Record<string, string>).text!);
    }
  }
  const text = parts.filter(Boolean).join("\n").trim();
  return text || null;
}
