// Port of app/chats/transcript_catalog.py: workspace catalog over
// per-session transcript databases. Python's condition-variable
// leases become synchronous handle leases (bun:sqlite calls are
// synchronous); async recording leases decrement on completion.
// Operations that still need the Scroll history store (clone,
// fork, checkpoint restore) throw explicitly until that slice
// lands.
import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import {
  ChatsStore,
  getTranscriptPage,
  getUserMessagePage,
  getUserMessageText,
  type HistoryPage,
  type TranscriptCursor,
  type UserMessagePage,
} from "./store.ts";
import { TranscriptStore, type RuntimeSnapshot } from "./transcript-store.ts";
import { migrationStatus, validateSourceBinding } from "./legacy-status.ts";
import { sessionStorageIdentity } from "./models.ts";
import type { MessageDump } from "./transcript-blocks.ts";

export interface SessionIdentity {
  session_id: string;
  user_id: string;
  channel: string;
}

interface CatalogRow {
  storage_id: string;
  session_id: string;
  user_id: string;
  channel: string;
}

interface SessionHandle {
  store: TranscriptStore;
  active: number;
  runningTurns: Set<string>;
}

export interface StagedSessionDeletion {
  storage_id: string;
  files: Array<[string, string]>;
}

export interface DeletionTarget extends Record<string, unknown> {
  session_id: string;
  user_id: string;
  channel: string;
  storage_id?: string | null;
}

export interface DeletionOperation {
  operation_id: string;
  chat_ids: string[];
  targets: DeletionTarget[];
  phase: string;
  last_error: string | null;
  attempt_count: number;
}

export interface PendingFork {
  child_chat_id: string;
  chat: Record<string, unknown>;
  provider: string;
  phase: string;
  external_id: string | null;
}

const DELETING_PREFIX = ".deleting-";

function findSessionRow(
  db: Database,
  sessionId: string,
  userId: string,
  channel: string,
): CatalogRow | null {
  const [, normalizedUser] = sessionStorageIdentity(sessionId, userId, channel);
  const rows = db
    .query(
      "SELECT * FROM transcript_files WHERE session_id = ? " +
        "AND channel = ? AND (user_id = ? OR " +
        "(user_id = '' AND session_id = ?))",
    )
    .all(sessionId, channel, normalizedUser, normalizedUser) as CatalogRow[];
  if (rows.length > 1)
    throw new Error("conflicting transcript storage identities");
  return rows[0] ?? null;
}

export function resolveSessionDatabasePath(
  workspaceDir: string,
  identity: SessionIdentity,
): string | null {
  const catalogPath = join(workspaceDir, "transcript_catalog.db");
  if (!existsSync(catalogPath)) return null;
  const db = new Database(catalogPath, { readonly: true });
  try {
    const row = findSessionRow(
      db,
      identity.session_id,
      identity.user_id,
      identity.channel,
    );
    if (row === null) return null;
    const path = join(workspaceDir, "transcripts", `${row.storage_id}.db`);
    return existsSync(path) ? path : null;
  } finally {
    db.close();
  }
}

export class TranscriptCatalog {
  readonly workspaceDir: string;
  readonly catalogPath: string;
  readonly transcriptDir: string;
  private readonly conn: Database;
  private readonly recoverOrphanedTurns: boolean;
  private closed = false;
  private readonly handles = new Map<string, SessionHandle>();
  private readonly stagedDeletions = new Set<string>();
  private readonly migrationResets = new Set<string>();

  constructor(
    workspaceDir: string,
    opts: {
      recoverOrphanedTurns?: boolean;
      recoverOnOpen?: boolean;
    } = {},
  ) {
    this.workspaceDir = workspaceDir;
    mkdirSync(workspaceDir, { recursive: true });
    this.catalogPath = join(workspaceDir, "transcript_catalog.db");
    this.transcriptDir = join(workspaceDir, "transcripts");
    mkdirSync(this.transcriptDir, { recursive: true });
    this.recoverOrphanedTurns = opts.recoverOrphanedTurns ?? true;
    // Probe byte: on exFAT the first write to an empty file can
    // change its inode; reopen so DELETE mode sees a stable inode.
    if (
      !existsSync(this.catalogPath) ||
      statSync(this.catalogPath).size === 0
    ) {
      new Database(this.catalogPath).close();
    }
    this.conn = new Database(this.catalogPath);
    try {
      this.conn.exec("PRAGMA foreign_keys=ON");
      this.conn.exec("PRAGMA busy_timeout=5000");
      this.conn.exec("PRAGMA journal_mode=DELETE");
      this.createSchema();
      if (opts.recoverOnOpen ?? true) this.recoverStartupState();
    } catch (exc) {
      this.conn.close();
      throw exc;
    }
  }

  private createSchema(): void {
    this.conn.exec("BEGIN");
    try {
      this.conn.exec(
        "CREATE TABLE IF NOT EXISTS transcript_files (" +
          "storage_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, " +
          "user_id TEXT NOT NULL, channel TEXT NOT NULL, " +
          "UNIQUE(channel, user_id, session_id));" +
          "CREATE TABLE IF NOT EXISTS deletion_operations (" +
          "operation_id TEXT PRIMARY KEY, chat_ids_json TEXT NOT NULL, " +
          "targets_json TEXT NOT NULL, phase TEXT NOT NULL, " +
          "last_error TEXT, attempt_count INTEGER NOT NULL DEFAULT 0);" +
          "CREATE TABLE IF NOT EXISTS pending_forks (" +
          "child_chat_id TEXT PRIMARY KEY, chat_json TEXT NOT NULL, " +
          "provider TEXT NOT NULL, phase TEXT NOT NULL, external_id TEXT);",
      );
      this.conn.exec("COMMIT");
    } catch (exc) {
      try {
        this.conn.exec("ROLLBACK");
      } catch {
        void 0;
      }
      throw exc;
    }
    this.conn.exec("PRAGMA user_version=1");
    const columns = new Set(
      (
        this.conn.query("PRAGMA table_info(transcript_files)").all() as Array<{
          name: string;
        }>
      ).map((r) => r.name),
    );
    const expected = ["storage_id", "session_id", "user_id", "channel"];
    if (
      columns.size !== expected.length ||
      !expected.every((c) => columns.has(c))
    ) {
      throw new Error("unsupported transcript catalog schema");
    }
  }

  private storePath(storageId: string): string {
    return join(this.transcriptDir, `${storageId}.db`);
  }

  private stagedPath(path: string): string {
    const dir = path.slice(0, path.lastIndexOf("/"));
    const name = path.slice(path.lastIndexOf("/") + 1);
    return join(dir, `${DELETING_PREFIX}${name}`);
  }

  recoverStartupState(): void {
    if (this.closed) throw new Error("transcript catalog is closed");
    this.recoverStagedDeletions();
    this.rebuildFromChats();
  }

  private recoverStagedDeletions(): void {
    const stagedDatabases = readdirSync(this.transcriptDir)
      .filter((n) => n.startsWith(DELETING_PREFIX) && n.endsWith(".db"))
      .map((n) => join(this.transcriptDir, n));
    if (stagedDatabases.length === 0) return;
    const chatsPath = join(this.workspaceDir, "chats.json");
    let retained: Set<string> | null = null;
    if (existsSync(chatsPath)) {
      try {
        retained = new Set(
          new ChatsStore(this.workspaceDir)
            .load()
            .chats.map((c) => c.storage_id),
        );
      } catch {
        retained = null;
      }
    }
    for (const staged of stagedDatabases) {
      const name = staged.slice(staged.lastIndexOf("/") + 1);
      const storageId = name.slice(DELETING_PREFIX.length, -3);
      const files: Array<[string, string]> = [
        this.storePath(storageId),
        `${this.storePath(storageId)}-wal`,
        `${this.storePath(storageId)}-shm`,
      ].map((p) => [p, this.stagedPath(p)] as [string, string]);
      if (retained === null || retained.has(storageId)) {
        for (const [original, stagedPath] of files) {
          if (!existsSync(stagedPath)) continue;
          if (existsSync(original))
            throw new Error("conflicting staged transcript deletion");
          renameSync(stagedPath, original);
        }
        continue;
      }
      for (const [, stagedPath] of files) {
        if (existsSync(stagedPath)) rmSync(stagedPath, { force: true });
      }
      this.conn
        .query("DELETE FROM transcript_files WHERE storage_id = ?")
        .run(storageId);
    }
  }

  private rebuildFromChats(): void {
    const chatsPath = join(this.workspaceDir, "chats.json");
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(readFileSync(chatsPath, "utf8")) as Record<
        string,
        unknown
      >;
    } catch {
      return;
    }
    const chats = Array.isArray(raw["chats"]) ? raw["chats"] : [];
    for (const entry of chats) {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry))
        continue;
      const chat = entry as Record<string, unknown>;
      const storageId = chat["storage_id"];
      const sessionId = chat["session_id"];
      const userId = chat["user_id"];
      const channel = chat["channel"];
      if (!(
        typeof storageId === "string" &&
        storageId &&
        typeof sessionId === "string" &&
        sessionId &&
        typeof userId === "string" &&
        typeof channel === "string"
      )) {
        continue;
      }
      const dbPath = this.storePath(storageId);
      const registered = this.catalogRow({
        session_id: sessionId,
        user_id: userId,
        channel,
      });
      if (registered !== null) {
        if (registered.storage_id !== storageId)
          throw new Error("chat catalog identity mismatch");
        continue;
      }
      if (!existsSync(dbPath)) continue;
      const store = new TranscriptStore(dbPath, { storage_id: storageId });
      try {
        if (!(
          store.hasSession({
            session_id: sessionId,
            user_id: userId,
            channel,
          }) || store.isPristine()
        )) {
          throw new Error("chat database identity mismatch");
        }
      } finally {
        store.close();
      }
      this.conn
        .query(
          "INSERT INTO transcript_files(storage_id, session_id, user_id, channel) " +
            "VALUES (?, ?, ?, ?) ON CONFLICT(storage_id) DO UPDATE SET " +
            "session_id = excluded.session_id, user_id = excluded.user_id, " +
            "channel = excluded.channel",
        )
        .run(storageId, sessionId, userId, channel);
    }
  }

  private catalogRow(identity: SessionIdentity): CatalogRow | null {
    return findSessionRow(
      this.conn,
      identity.session_id,
      identity.user_id,
      identity.channel,
    );
  }

  private chatSpecRaw(
    identity: SessionIdentity,
  ): Record<string, unknown> | null {
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(
        readFileSync(join(this.workspaceDir, "chats.json"), "utf8"),
      ) as Record<string, unknown>;
    } catch {
      return null;
    }
    const chats = Array.isArray(raw["chats"]) ? raw["chats"] : [];
    const wanted = sessionStorageIdentity(
      identity.session_id,
      identity.user_id,
      identity.channel,
    );
    for (const entry of chats) {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry))
        continue;
      const chat = entry as Record<string, unknown>;
      const actual = sessionStorageIdentity(
        String(chat["session_id"] ?? ""),
        String(chat["user_id"] ?? ""),
        String(chat["channel"] ?? ""),
      );
      if (
        actual[0] === wanted[0] &&
        actual[1] === wanted[1] &&
        actual[2] === wanted[2]
      ) {
        return chat;
      }
    }
    return null;
  }

  private chatStorageId(identity: SessionIdentity): string | null {
    const chat = this.chatSpecRaw(identity);
    if (chat === null) return null;
    const value = chat["storage_id"];
    return typeof value === "string" && value ? value : null;
  }

  private ensureCatalogSession(args: {
    identity: SessionIdentity;
    create: boolean;
    storage_id?: string | null;
    initialize_identity?: boolean;
    initialize_migration?: boolean;
  }): CatalogRow | null {
    const existing = this.catalogRow(args.identity);
    if (existing !== null) return existing;
    if (!args.create) return null;
    const { session_id, user_id, channel } = args.identity;
    this.conn.exec("BEGIN IMMEDIATE");
    try {
      const raced = this.catalogRow(args.identity);
      if (raced !== null) {
        this.conn.exec("COMMIT");
        return raced;
      }
      const storageId =
        args.storage_id ??
        this.chatStorageId(args.identity) ??
        crypto.randomUUID();
      const target = this.storePath(storageId);
      const useStaging =
        (args.initialize_identity || args.initialize_migration) &&
        !existsSync(target);
      const stagingDir = useStaging
        ? mkdtempSync(join(this.transcriptDir, ".recording-"))
        : null;
      try {
        const path = stagingDir ? join(stagingDir, `${storageId}.db`) : target;
        const store = new TranscriptStore(path, { storage_id: storageId });
        try {
          if (!(
            store.hasSession({
              session_id,
              user_id,
              channel,
            }) || store.isPristine()
          )) {
            throw new Error("orphan transcript identity mismatch");
          }
          if (args.initialize_migration) {
            store.recordLegacyMigration({ session_id, user_id, channel });
          } else if (args.initialize_identity) {
            store.ensureSessionIdentity({ session_id, user_id, channel });
          }
        } finally {
          store.close();
        }
        if (stagingDir) renameSync(path, target);
      } finally {
        if (stagingDir) rmSync(stagingDir, { recursive: true, force: true });
      }
      this.conn
        .query(
          "INSERT INTO transcript_files(session_id, user_id, channel, storage_id) " +
            "VALUES (?, ?, ?, ?)",
        )
        .run(session_id, user_id, channel, storageId);
      const row = this.catalogRow(args.identity);
      this.conn.exec("COMMIT");
      return row;
    } catch (exc) {
      try {
        this.conn.exec("ROLLBACK");
      } catch {
        void 0;
      }
      throw exc;
    }
  }

  private waitForMigrationReset(key: string): void {
    // Python waits on a condition variable; in single-threaded JS a
    // reset in progress can only be observed by re-entrant calls.
    if (this.migrationResets.has(key))
      throw new Error("transcript migration reset in progress");
    if (this.closed) throw new Error("transcript catalog is closed");
  }

  private acquireHandle(args: {
    identity: SessionIdentity;
    create: boolean;
    storage_id?: string | null;
    initialize_identity?: boolean;
    initialize_migration?: boolean;
  }): SessionHandle | null {
    const key = sessionStorageIdentity(
      args.identity.session_id,
      args.identity.user_id,
      args.identity.channel,
    ).join("\u0000");
    this.waitForMigrationReset(key);
    const row = this.ensureCatalogSession(args);
    if (row === null) return null;
    const storageId = String(row.storage_id);
    if (this.stagedDeletions.has(storageId)) return null;
    let handle = this.handles.get(storageId);
    if (!handle) {
      const path = this.storePath(storageId);
      mkdirSync(this.transcriptDir, { recursive: true });
      const store = new TranscriptStore(path, { storage_id: storageId });
      try {
        if (args.initialize_identity) {
          store.ensureSessionIdentity(args.identity);
        }
        if (this.recoverOrphanedTurns) store.recoverRunningTurns();
      } catch (exc) {
        store.close();
        throw exc;
      }
      handle = { store, active: 0, runningTurns: new Set() };
      this.handles.set(storageId, handle);
    }
    handle.active += 1;
    return handle;
  }

  private releaseHandle(storageId: string, handle: SessionHandle): void {
    handle.active -= 1;
    if (handle.active === 0 && handle.runningTurns.size === 0) {
      this.handles.delete(storageId);
      handle.store.close();
    }
  }

  withLease<T>(
    args: {
      identity: SessionIdentity;
      create: boolean;
      storage_id?: string | null;
      initialize_identity?: boolean;
      initialize_migration?: boolean;
    },
    fn: (handle: { store: TranscriptStore; storageId: string } | null) => T,
  ): T {
    const handle = this.acquireHandle(args);
    if (handle === null) return fn(null);
    const row = this.catalogRow(args.identity);
    const storageId = row ? String(row.storage_id) : "";
    try {
      return fn({ store: handle.store, storageId });
    } finally {
      this.releaseHandle(storageId, handle);
    }
  }

  async recordingLease<T>(
    identity: SessionIdentity,
    turnId: string,
    fn: () => Promise<T> | T,
  ): Promise<T> {
    const handle = this.acquireHandle({
      identity,
      create: true,
      initialize_identity: true,
    });
    if (handle === null) throw new Error("failed to create transcript session");
    const row = this.catalogRow(identity);
    const storageId = row ? String(row.storage_id) : "";
    handle.runningTurns.add(turnId);
    try {
      return await fn();
    } finally {
      this.releaseTurn(identity, turnId);
      this.releaseHandle(storageId, handle);
    }
  }

  private resolveCatalogRow(args: {
    session_id: string;
    user_id?: string | null;
    channel?: string | null;
  }): CatalogRow | null {
    if (
      args.user_id !== undefined &&
      args.user_id !== null &&
      args.channel !== undefined &&
      args.channel !== null
    ) {
      return this.catalogRow({
        session_id: args.session_id,
        user_id: args.user_id,
        channel: args.channel,
      });
    }
    const rows = this.conn
      .query("SELECT * FROM transcript_files WHERE session_id = ?")
      .all(args.session_id) as CatalogRow[];
    if (rows.length > 1)
      throw new Error("ambiguous transcript session identity");
    return rows[0] ?? null;
  }

  private releaseTurn(
    identity: {
      session_id: string;
      user_id?: string | null;
      channel?: string | null;
    },
    turnId: string,
  ): void {
    const row = this.resolveCatalogRow(identity);
    if (row === null) return;
    const storageId = String(row.storage_id);
    const handle = this.handles.get(storageId);
    if (!handle) return;
    handle.runningTurns.delete(turnId);
    if (handle.active === 0 && handle.runningTurns.size === 0) {
      this.handles.delete(storageId);
      handle.store.close();
    }
  }

  private identityForSession(args: {
    session_id: string;
    user_id?: string | null;
    channel?: string | null;
  }): [string, string] | null {
    const row = this.resolveCatalogRow(args);
    if (row === null) return null;
    return [String(row.user_id), String(row.channel)];
  }

  startTurn(args: {
    session_id: string;
    user_id: string;
    channel: string;
    turn_id: string;
    replaces_turn_id?: string | null;
    created_at?: string | null;
  }): void {
    this.withLease(
      {
        identity: {
          session_id: args.session_id,
          user_id: args.user_id,
          channel: args.channel,
        },
        create: true,
      },
      (handle) => {
        if (handle === null)
          throw new Error("failed to create transcript session");
        handle.store.startTurn(args);
        const internal = this.handles.get(handle.storageId);
        internal?.runningTurns.add(String(args.turn_id));
      },
    );
  }

  readProviderState(identity: SessionIdentity): {
    binding: Record<string, unknown> | null;
    boundaries: Record<string, Record<string, unknown>>;
    has_history: boolean;
  } {
    return this.withLease({ identity, create: false }, (handle) =>
      handle === null
        ? { binding: null, boundaries: {}, has_history: false }
        : handle.store.readProviderState({
            session_id: identity.session_id,
          }),
    );
  }

  readLegacyTurnBlocks(
    identity: SessionIdentity,
  ): Record<string, Array<[string, unknown]>> {
    return this.withLease({ identity, create: false }, (handle) =>
      handle === null
        ? {}
        : handle.store.readLegacyTurnBlocks({
            session_id: identity.session_id,
          }),
    );
  }

  recordProviderFact(
    args: {
      kind: string;
      data: Record<string, unknown>;
      turn_id?: string | null;
    } & SessionIdentity,
  ): void {
    this.withLease(
      {
        identity: {
          session_id: args.session_id,
          user_id: args.user_id,
          channel: args.channel,
        },
        create: false,
      },
      (handle) => {
        if (handle === null)
          throw new Error("provider conversation database is missing");
        handle.store.recordProviderFact({
          session_id: args.session_id,
          kind: args.kind,
          data: args.data,
          turn_id: args.turn_id ?? null,
        });
      },
    );
  }

  hasSession(identity: SessionIdentity): boolean {
    return this.withLease({ identity, create: false }, (handle) =>
      handle === null ? false : handle.store.hasSession(identity),
    );
  }

  storageIdFor(identity: SessionIdentity): string {
    const row = this.catalogRow(identity);
    if (row === null) throw new Error(identity.session_id);
    return String(row.storage_id);
  }

  importLegacyMessages(args: {
    session_id: string;
    user_id: string;
    channel: string;
    messages: MessageDump[];
  }): boolean {
    return this.withLease(
      {
        identity: {
          session_id: args.session_id,
          user_id: args.user_id,
          channel: args.channel,
        },
        create: true,
      },
      (handle) => {
        if (handle === null)
          throw new Error("failed to create transcript session");
        return handle.store.importLegacyMessages(args);
      },
    );
  }

  ensureSessionDatabase(identity: SessionIdentity): void {
    this.withLease({ identity, create: true }, () => undefined);
  }

  ensureEmptySessionDatabase(identity: SessionIdentity): void {
    const wanted = sessionStorageIdentity(
      identity.session_id,
      identity.user_id,
      identity.channel,
    );
    const operations = this.conn
      .query("SELECT targets_json FROM deletion_operations")
      .all() as Array<{ targets_json: string }>;
    for (const operation of operations) {
      const targets = JSON.parse(operation.targets_json) as Array<
        Record<string, unknown>
      >;
      const hit = targets.some((target) => {
        const actual = sessionStorageIdentity(
          String(target["session_id"] ?? ""),
          String(target["user_id"] ?? ""),
          String(target["channel"] ?? ""),
        );
        return (
          actual[0] === wanted[0] &&
          actual[1] === wanted[1] &&
          actual[2] === wanted[2]
        );
      });
      if (hit) throw new Error("conversation deletion is pending");
    }
    const row = this.catalogRow(identity);
    const chatStorageId = this.chatStorageId(identity);
    if (chatStorageId === null) throw new Error(identity.session_id);
    if (row !== null && String(row.storage_id) !== chatStorageId)
      throw new Error("chat catalog identity mismatch");
    this.withLease(
      {
        identity,
        create: true,
        storage_id: chatStorageId,
        initialize_identity: true,
      },
      (handle) => {
        if (handle === null) throw new Error("failed to create empty session");
      },
    );
  }

  recordedTurnStatus(identity: SessionIdentity, turnId: string): string | null {
    return this.withLease(
      { identity, create: false },
      (handle) =>
        handle?.store.recordedTurnStatus(identity.session_id, turnId) ?? null,
    );
  }

  turnUserContentHash(
    identity: SessionIdentity,
    turnId: string,
  ): string | null {
    return this.withLease({ identity, create: false }, (handle) =>
      handle === null
        ? null
        : handle.store.turnUserContentHash(identity.session_id, turnId),
    );
  }

  isEmptySession(identity: SessionIdentity): boolean {
    return this.withLease({ identity, create: false }, (handle) =>
      handle === null ? false : handle.store.isEmptySession(identity),
    );
  }

  readRuntimeState(identity: SessionIdentity): RuntimeSnapshot | null {
    return this.withLease({ identity, create: false }, (handle) =>
      handle === null ? null : handle.store.readRuntimeState(identity),
    );
  }

  readCurrentUsage(
    identity: SessionIdentity,
  ): [number, Record<string, unknown> | null] | null {
    return this.withLease({ identity, create: false }, (handle) =>
      handle === null ? null : handle.store.readCurrentUsage(identity),
    );
  }

  recordLegacyMigration(
    args: SessionIdentity & { complete?: boolean },
  ): boolean {
    const identity: SessionIdentity = {
      session_id: args.session_id,
      user_id: args.user_id,
      channel: args.channel,
    };
    return this.withLease(
      { identity, create: true, initialize_migration: true },
      (handle) => {
        if (handle === null)
          throw new Error("failed to create migration session");
        return handle.store.recordLegacyMigration(args);
      },
    );
  }

  resetIncompleteMigration(args: {
    session_id: string;
    user_id: string;
    channel: string;
    provider_binding?: Record<string, unknown> | null;
  }): boolean {
    const identity: SessionIdentity = {
      session_id: args.session_id,
      user_id: args.user_id,
      channel: args.channel,
    };
    const key = sessionStorageIdentity(
      identity.session_id,
      identity.user_id,
      identity.channel,
    ).join("\u0000");
    this.waitForMigrationReset(key);
    const row = this.catalogRow(identity);
    const chat = row === null ? this.chatSpecRaw(identity) : null;
    const storageId =
      row !== null
        ? String(row.storage_id)
        : chat !== null && typeof chat["storage_id"] === "string"
          ? chat["storage_id"]
          : null;
    if (storageId === null) return false;
    if (
      row === null &&
      this.conn
        .query("SELECT 1 FROM transcript_files WHERE storage_id = ?")
        .get(storageId) !== null
    ) {
      throw new Error("chat catalog identity mismatch");
    }
    if (this.stagedDeletions.has(storageId))
      throw new Error("conversation is being deleted");
    const path = this.storePath(storageId);
    if (!["incomplete", "missing"].includes(migrationStatus(path, identity))) {
      return false;
    }
    this.migrationResets.add(key);
    try {
      const handle = this.handles.get(storageId);
      if (handle) {
        if (handle.runningTurns.size > 0)
          throw new Error("conversation has an active turn");
        if (handle.active > 0)
          throw new Error("conversation has an active lease");
        this.handles.delete(storageId);
        handle.store.close();
      }
      if (this.closed) throw new Error("transcript catalog is closed");
      const current = this.catalogRow(identity);
      if (
        (current === null) !== (row === null) ||
        (current !== null && String(current.storage_id) !== storageId)
      ) {
        throw new Error("conversation storage changed");
      }
      if (this.stagedDeletions.has(storageId))
        throw new Error("conversation is being deleted");
      const status = migrationStatus(path, identity);
      if (!["incomplete", "missing"].includes(status)) return false;
      if (status === "incomplete")
        validateSourceBinding(path, args.provider_binding ?? null);
      const staging = `${path}.migrating`;
      for (const candidate of [path, staging]) {
        for (const suffix of ["", "-wal", "-shm", "-journal"]) {
          const target = candidate + suffix;
          if (existsSync(target)) rmSync(target, { force: true });
        }
      }
      const rawIdentity: SessionIdentity =
        current !== null
          ? {
              session_id: String(current.session_id),
              user_id: String(current.user_id),
              channel: String(current.channel),
            }
          : {
              session_id: String(chat?.["session_id"] ?? identity.session_id),
              user_id: String(chat?.["user_id"] ?? identity.user_id),
              channel: String(chat?.["channel"] ?? identity.channel),
            };
      const store = new TranscriptStore(staging, {
        storage_id: storageId,
      });
      try {
        store.recordLegacyMigration(rawIdentity);
      } finally {
        store.close();
      }
      renameSync(staging, path);
      this.conn.exec("BEGIN");
      try {
        this.conn
          .query("DELETE FROM transcript_files WHERE storage_id = ?")
          .run(storageId);
        this.conn
          .query(
            "INSERT INTO transcript_files " +
              "(storage_id, session_id, user_id, channel) VALUES (?, ?, ?, ?)",
          )
          .run(
            storageId,
            rawIdentity.session_id,
            rawIdentity.user_id,
            rawIdentity.channel,
          );
        this.conn.exec("COMMIT");
      } catch (exc) {
        try {
          this.conn.exec("ROLLBACK");
        } catch {
          void 0;
        }
        throw exc;
      }
      return true;
    } finally {
      this.migrationResets.delete(key);
    }
  }

  hasIncompleteLegacyMigration(identity: SessionIdentity): boolean {
    const key = sessionStorageIdentity(
      identity.session_id,
      identity.user_id,
      identity.channel,
    ).join("\u0000");
    this.waitForMigrationReset(key);
    const row = this.catalogRow(identity);
    if (row === null) return false;
    return ["incomplete", "missing"].includes(
      migrationStatus(this.storePath(String(row.storage_id)), identity),
    );
  }

  writeRuntimeState(
    args: Parameters<TranscriptStore["writeRuntimeState"]>[0],
  ): [number, boolean] {
    return this.withLease(
      {
        identity: {
          session_id: args.session_id,
          user_id: args.user_id,
          channel: args.channel,
        },
        create: true,
      },
      (handle) => {
        if (handle === null)
          throw new Error("failed to create runtime session");
        return handle.store.writeRuntimeState(args);
      },
    );
  }

  readTurnContext(
    args: SessionIdentity & { turn_id: string },
  ): RuntimeSnapshot | null {
    return this.withLease(
      {
        identity: {
          session_id: args.session_id,
          user_id: args.user_id,
          channel: args.channel,
        },
        create: false,
      },
      (handle) => (handle === null ? null : handle.store.readTurnContext(args)),
    );
  }

  turnContextExists(args: SessionIdentity & { turn_id: string }): boolean {
    return this.withLease(
      {
        identity: {
          session_id: args.session_id,
          user_id: args.user_id,
          channel: args.channel,
        },
        create: false,
      },
      (handle) =>
        handle === null ? false : handle.store.turnContextExists(args),
    );
  }

  updateRuntimeState(args: {
    session_id: string;
    user_id: string;
    channel: string;
    path: string[];
    value: unknown;
    create_if_missing: boolean;
    delete?: boolean;
  }): void {
    const identity: SessionIdentity = {
      session_id: args.session_id,
      user_id: args.user_id,
      channel: args.channel,
    };
    this.withLease({ identity, create: args.create_if_missing }, (handle) => {
      if (handle === null) throw new Error(args.session_id);
      try {
        handle.store.updateRuntimeState({
          session_id: args.session_id,
          path: args.path,
          value: args.value,
          delete: args.delete ?? false,
        });
      } catch (exc) {
        if (!args.create_if_missing) throw exc;
        handle.store.writeRuntimeState({
          session_id: args.session_id,
          user_id: args.user_id,
          channel: args.channel,
          state: {},
          only_if_missing: true,
        });
        handle.store.updateRuntimeState({
          session_id: args.session_id,
          path: args.path,
          value: args.value,
          delete: args.delete ?? false,
        });
      }
    });
  }

  replaceRuntimeState(
    args: Parameters<TranscriptStore["replaceRuntimeState"]>[0],
  ): void {
    this.withLease(
      {
        identity: {
          session_id: args.session_id,
          user_id: args.user_id,
          channel: args.channel,
        },
        create: true,
      },
      (handle) => {
        if (handle === null)
          throw new Error("failed to create runtime session");
        handle.store.replaceRuntimeState(args);
      },
    );
  }

  private writeExisting<T>(
    method: (store: TranscriptStore) => T,
    args: {
      session_id: string;
      user_id?: string | null;
      channel?: string | null;
      turn_id?: string | null | undefined;
    },
  ): T {
    const identity = this.identityForSession({
      session_id: args.session_id,
      user_id: args.user_id ?? null,
      channel: args.channel ?? null,
    });
    if (identity === null) throw new Error("transcript session does not exist");
    const [userId, channel] = identity;
    try {
      return this.withLease(
        {
          identity: {
            session_id: args.session_id,
            user_id: userId,
            channel,
          },
          create: false,
        },
        (handle) => {
          if (handle === null)
            throw new Error("transcript session does not exist");
          return method(handle.store);
        },
      );
    } catch (exc) {
      if (args.turn_id !== undefined && args.turn_id !== null) {
        this.releaseTurn(
          {
            session_id: args.session_id,
            user_id: userId,
            channel,
          },
          String(args.turn_id),
        );
      }
      throw exc;
    }
  }

  historySteers(args: {
    session_id: string;
    user_id?: string | null;
    channel?: string | null;
    messages: MessageDump[];
  }): Record<string, unknown> {
    return this.writeExisting(
      (store) =>
        store.historySteers({
          session_id: args.session_id,
          messages: args.messages,
        }) as unknown as Record<string, unknown>,
      args,
    );
  }

  canForkTurn(args: {
    session_id: string;
    user_id?: string | null;
    channel?: string | null;
    turn_id: string;
  }): boolean {
    return this.writeExisting(
      (store) =>
        store.canForkTurn({
          session_id: args.session_id,
          turn_id: args.turn_id,
        }),
      args,
    );
  }

  acceptSteer(
    args: Parameters<TranscriptStore["acceptSteer"]>[0] & {
      user_id?: string | null;
      channel?: string | null;
    },
  ): ReturnType<TranscriptStore["acceptSteer"]> {
    return this.writeExisting(
      (store) =>
        store.acceptSteer({
          session_id: args.session_id,
          turn_id: args.turn_id,
          client_message_id: args.client_message_id,
          content: args.content,
        }),
      args,
    );
  }

  applySteers(
    args: Parameters<TranscriptStore["applySteers"]>[0] & {
      user_id?: string | null;
      channel?: string | null;
    },
  ): void {
    this.writeExisting(
      (store) =>
        store.applySteers({
          session_id: args.session_id,
          turn_id: args.turn_id,
          messages: args.messages,
          step_index: args.step_index,
        }),
      args,
    );
  }

  failSteers(
    args: Parameters<TranscriptStore["failSteers"]>[0] & {
      user_id?: string | null;
      channel?: string | null;
    },
  ): void {
    this.writeExisting(
      (store) =>
        store.failSteers({
          session_id: args.session_id,
          turn_id: args.turn_id ?? null,
          reason: args.reason,
        }),
      args,
    );
  }

  listSteers(args: {
    session_id: string;
    user_id?: string | null;
    channel?: string | null;
    turn_id?: string | null;
    latest?: boolean;
    include_messages?: boolean;
  }): ReturnType<TranscriptStore["listSteers"]> {
    return this.writeExisting(
      (store) =>
        store.listSteers({
          session_id: args.session_id,
          turn_id: args.turn_id ?? null,
          latest: args.latest ?? false,
          include_messages: args.include_messages ?? false,
        }),
      args,
    );
  }

  upsertMessage(
    args: Parameters<TranscriptStore["upsertMessage"]>[0] & {
      user_id?: string | null;
      channel?: string | null;
    },
  ): void {
    this.writeExisting(
      (store) =>
        store.upsertMessage({
          session_id: args.session_id,
          turn_id: args.turn_id,
          message: args.message,
          ordinal: args.ordinal,
          created_at: args.created_at ?? null,
          finished_at: args.finished_at ?? null,
          force_event: args.force_event ?? false,
        }),
      args,
    );
  }

  finishTurn(
    args: Parameters<TranscriptStore["finishTurn"]>[0] & {
      user_id?: string | null;
      channel?: string | null;
    },
  ): void {
    this.writeExisting(
      (store) =>
        store.finishTurn({
          session_id: args.session_id,
          turn_id: args.turn_id,
          status: args.status,
          error: args.error ?? null,
          finished_at: args.finished_at ?? null,
        }),
      args,
    );
    this.releaseTurn(
      {
        session_id: args.session_id,
        user_id: args.user_id ?? null,
        channel: args.channel ?? null,
      },
      String(args.turn_id),
    );
  }

  commitTurn(
    args: Parameters<TranscriptStore["commitTurn"]>[0] & {
      user_id?: string | null;
      channel?: string | null;
    },
  ): void {
    this.writeExisting(
      (store) =>
        store.commitTurn({
          session_id: args.session_id,
          turn_id: args.turn_id,
          status: args.status,
          messages: args.messages,
          runtime: args.runtime ?? null,
          usage: args.usage ?? null,
          error: args.error ?? null,
          finished_at: args.finished_at ?? null,
        }),
      args,
    );
    this.releaseTurn(
      {
        session_id: args.session_id,
        user_id: args.user_id ?? null,
        channel: args.channel ?? null,
      },
      String(args.turn_id),
    );
  }

  failTurn(
    args: Parameters<TranscriptStore["failTurn"]>[0] & {
      user_id?: string | null;
      channel?: string | null;
    },
  ): boolean {
    const result = this.writeExisting(
      (store) =>
        store.failTurn({
          session_id: args.session_id,
          turn_id: args.turn_id,
          error: args.error,
        }),
      args,
    );
    this.releaseTurn(
      {
        session_id: args.session_id,
        user_id: args.user_id ?? null,
        channel: args.channel ?? null,
      },
      String(args.turn_id),
    );
    return result;
  }

  setCurrentUsage(
    args: Parameters<TranscriptStore["setCurrentUsage"]>[0] & {
      user_id?: string | null;
      channel?: string | null;
    },
  ): void {
    this.writeExisting(
      (store) =>
        store.setCurrentUsage({
          session_id: args.session_id,
          usage: args.usage,
          context_usage: args.context_usage,
        }),
      args,
    );
  }

  attachTurnUsage(
    args: Parameters<TranscriptStore["attachTurnUsage"]>[0] & {
      user_id?: string | null;
      channel?: string | null;
    },
  ): boolean {
    return Boolean(
      this.writeExisting(
        (store) =>
          store.attachTurnUsage({
            session_id: args.session_id,
            turn_id: args.turn_id,
            usage: args.usage,
            context_usage: args.context_usage,
          }),
        args,
      ),
    );
  }

  readReplayPage(args: {
    session_id: string;
    user_id?: string | null;
    channel?: string | null;
    turn_id: string;
    through: number;
    after: number;
  }): Array<[number, string]> {
    const identity = this.identityForSession({
      session_id: args.session_id,
      user_id: args.user_id ?? null,
      channel: args.channel ?? null,
    });
    if (identity === null) throw new Error("transcript session does not exist");
    const [userId, channel] = identity;
    return this.withLease(
      {
        identity: {
          session_id: args.session_id,
          user_id: userId,
          channel,
        },
        create: false,
      },
      (handle) => {
        if (handle === null)
          throw new Error("transcript session does not exist");
        return handle.store.readReplayPage({
          session_id: args.session_id,
          turn_id: args.turn_id,
          through: args.through,
          after: args.after,
        });
      },
    );
  }

  getPage(args: {
    session_id: string;
    user_id: string;
    channel: string;
    before?: TranscriptCursor | null;
    after_message_id?: string | null;
    before_message_id?: string | null;
    limit?: number;
    max_bytes?: number;
    max_content_blocks?: number;
  }): HistoryPage | null {
    return this.withLease(
      {
        identity: {
          session_id: args.session_id,
          user_id: args.user_id,
          channel: args.channel,
        },
        create: false,
      },
      (handle) =>
        handle === null
          ? null
          : getTranscriptPage(
              handle.store.path,
              {
                sessionId: args.session_id,
                userId: args.user_id,
                channel: args.channel,
              },
              {
                before: args.before ?? null,
                afterMessageId: args.after_message_id ?? null,
                beforeMessageId: args.before_message_id ?? null,
                limit: args.limit ?? 20,
                maxBytes: args.max_bytes ?? 2 * 1024 * 1024,
                maxContentBlocks: args.max_content_blocks ?? 40,
              },
            ),
    );
  }

  getUserMessageText(args: {
    session_id: string;
    user_id: string;
    channel: string;
    message_id: string;
  }): string | null {
    return this.withLease(
      {
        identity: {
          session_id: args.session_id,
          user_id: args.user_id,
          channel: args.channel,
        },
        create: false,
      },
      (handle) =>
        handle === null
          ? null
          : getUserMessageText(
              handle.store.path,
              {
                sessionId: args.session_id,
                userId: args.user_id,
                channel: args.channel,
              },
              args.message_id,
            ),
    );
  }

  getUserMessagePage(args: {
    session_id: string;
    user_id: string;
    channel: string;
    before?: TranscriptCursor | null;
    limit?: number;
  }): UserMessagePage | null {
    return this.withLease(
      {
        identity: {
          session_id: args.session_id,
          user_id: args.user_id,
          channel: args.channel,
        },
        create: false,
      },
      (handle) =>
        handle === null
          ? null
          : getUserMessagePage(
              handle.store.path,
              {
                sessionId: args.session_id,
                userId: args.user_id,
                channel: args.channel,
              },
              { before: args.before ?? null, limit: args.limit ?? 200 },
            ),
    );
  }

  exportSessionDatabase(identity: SessionIdentity): Uint8Array {
    return this.withLease({ identity, create: false }, (handle) => {
      if (handle === null) throw new Error(identity.session_id);
      return handle.store.exportDatabase(identity);
    });
  }

  restoreSessionDatabase(blob: Uint8Array, identity: SessionIdentity): void {
    this.withLease({ identity, create: false }, (handle) => {
      if (handle === null) throw new Error(identity.session_id);
      handle.store.restoreDatabase(blob, identity);
    });
  }

  cloneSession(args: {
    source_session_id: string;
    source_user_id: string;
    source_channel: string;
    target_session_id: string;
    target_user_id: string;
    target_channel: string;
    target_storage_id?: string | null;
  }): boolean {
    const targetExisted =
      this.catalogRow({
        session_id: args.target_session_id,
        user_id: args.target_user_id,
        channel: args.target_channel,
      }) !== null;
    try {
      return this.withLease(
        {
          identity: {
            session_id: args.source_session_id,
            user_id: args.source_user_id,
            channel: args.source_channel,
          },
          create: false,
        },
        (source) => {
          if (source === null) return false;
          return this.withLease(
            {
              identity: {
                session_id: args.target_session_id,
                user_id: args.target_user_id,
                channel: args.target_channel,
              },
              create: true,
              storage_id: args.target_storage_id ?? null,
            },
            (target) => {
              if (target === null)
                throw new Error("failed to create fork session");
              return target.store.cloneCompletedSessionFrom({
                source_path: source.store.path,
                source_session_id: args.source_session_id,
                target_session_id: args.target_session_id,
                target_user_id: args.target_user_id,
                target_channel: args.target_channel,
              });
            },
          );
        },
      );
    } catch (exc) {
      if (!targetExisted) {
        this.deleteSession(
          args.target_session_id,
          args.target_user_id,
          args.target_channel,
        );
      }
      throw exc;
    }
  }

  forkAtTurn(args: {
    source_session_id: string;
    source_user_id: string;
    source_channel: string;
    source_chat_id: string;
    turn_id: string;
    target_session_id: string;
    target_user_id: string;
    target_channel: string;
    target_storage_id: string;
    native_context?: boolean;
  }): number {
    const targetExisted =
      this.catalogRow({
        session_id: args.target_session_id,
        user_id: args.target_user_id,
        channel: args.target_channel,
      }) !== null;
    try {
      return this.withLease(
        {
          identity: {
            session_id: args.source_session_id,
            user_id: args.source_user_id,
            channel: args.source_channel,
          },
          create: false,
        },
        (source) => {
          if (source === null)
            throw new Error("source transcript session not found");
          return this.withLease(
            {
              identity: {
                session_id: args.target_session_id,
                user_id: args.target_user_id,
                channel: args.target_channel,
              },
              create: true,
              storage_id: args.target_storage_id,
            },
            (target) => {
              if (target === null)
                throw new Error("failed to create fork session");
              return target.store.forkCompletedTurnFrom({
                source_path: source.store.path,
                source_session_id: args.source_session_id,
                source_chat_id: args.source_chat_id,
                turn_id: args.turn_id,
                target_session_id: args.target_session_id,
                target_user_id: args.target_user_id,
                target_channel: args.target_channel,
                native_context: args.native_context ?? false,
              });
            },
          );
        },
      );
    } catch (exc) {
      if (!targetExisted) {
        this.deleteSession(
          args.target_session_id,
          args.target_user_id,
          args.target_channel,
        );
      }
      throw exc;
    }
  }

  sessionMessagePayloads(args: {
    start_date: string;
    end_date: string;
  }): Array<[string, string, Array<Record<string, unknown>>]> {
    const rows = this.conn
      .query(
        "SELECT session_id, user_id, channel FROM transcript_files ORDER BY session_id",
      )
      .all() as CatalogRow[];
    const result: Array<[string, string, Array<Record<string, unknown>>]> = [];
    for (const row of rows) {
      const sessionId = String(row.session_id);
      const messages = this.withLease(
        {
          identity: {
            session_id: sessionId,
            user_id: String(row.user_id),
            channel: String(row.channel),
          },
          create: false,
        },
        (handle) =>
          handle === null
            ? []
            : handle.store.messagePayloads({
                session_id: sessionId,
                start_date: args.start_date,
                end_date: args.end_date,
              }),
      );
      if (messages.length > 0)
        result.push([sessionId, String(row.channel), messages]);
    }
    return result;
  }

  sessionRuntimePayloads(): Array<[string, string, Record<string, unknown>]> {
    const rows = this.conn
      .query(
        "SELECT session_id, user_id, channel FROM transcript_files ORDER BY session_id",
      )
      .all() as CatalogRow[];
    const result: Array<[string, string, Record<string, unknown>]> = [];
    for (const row of rows) {
      const sessionId = String(row.session_id);
      const userId = String(row.user_id);
      const channel = String(row.channel);
      const snapshot = this.withLease(
        {
          identity: {
            session_id: sessionId,
            user_id: userId,
            channel,
          },
          create: false,
        },
        (handle) =>
          handle === null
            ? null
            : handle.store.readRuntimeState({
                session_id: sessionId,
                user_id: userId,
                channel,
              }),
      );
      if (snapshot !== null) result.push([sessionId, channel, snapshot.state]);
    }
    return result;
  }

  findTurnForMessage(args: {
    session_id: string;
    user_id?: string | null;
    channel?: string | null;
    message_id?: string | null;
    client_message_id?: string | null;
  }): string | null {
    const identity = this.identityForSession({
      session_id: args.session_id,
      user_id: args.user_id ?? null,
      channel: args.channel ?? null,
    });
    if (identity === null) return null;
    const [userId, channel] = identity;
    return this.withLease(
      {
        identity: {
          session_id: args.session_id,
          user_id: userId,
          channel,
        },
        create: false,
      },
      (handle) =>
        handle === null
          ? null
          : handle.store.findTurnForMessage({
              session_id: args.session_id,
              message_id: args.message_id ?? null,
              client_message_id: args.client_message_id ?? null,
            }),
    );
  }

  deleteSession(
    sessionId: string,
    userId?: string | null,
    channel?: string | null,
  ): boolean {
    const identity = this.resolveCatalogRow({
      session_id: sessionId,
      user_id: userId ?? null,
      channel: channel ?? null,
    });
    if (identity === null) return false;
    const deletion = this.stageSessionDeletion(
      String(identity.session_id),
      String(identity.user_id),
      String(identity.channel),
    );
    if (deletion === null) return false;
    try {
      this.conn.exec("BEGIN");
      try {
        this.conn
          .query("DELETE FROM transcript_files WHERE storage_id = ?")
          .run(deletion.storage_id);
        this.conn.exec("COMMIT");
      } catch (exc) {
        try {
          this.conn.exec("ROLLBACK");
        } catch {
          void 0;
        }
        throw exc;
      }
      for (const [, staged] of [...deletion.files].reverse()) {
        if (existsSync(staged)) rmSync(staged, { force: true });
      }
    } catch (exc) {
      this.restoreStagedSessionDeletion(deletion);
      this.conn
        .query(
          "INSERT OR IGNORE INTO transcript_files(" +
            "storage_id, session_id, user_id, channel) VALUES (?, ?, ?, ?)",
        )
        .run(
          deletion.storage_id,
          String(identity.session_id),
          String(identity.user_id),
          String(identity.channel),
        );
      throw exc;
    }
    this.stagedDeletions.delete(deletion.storage_id);
    return true;
  }

  stageSessionDeletion(
    sessionId: string,
    userId: string,
    channel: string,
  ): StagedSessionDeletion | null {
    const key = sessionStorageIdentity(sessionId, userId, channel).join(
      "\u0000",
    );
    this.waitForMigrationReset(key);
    const row = this.resolveCatalogRow({
      session_id: sessionId,
      user_id: userId,
      channel,
    });
    if (row === null) return null;
    const storageId = String(row.storage_id);
    const handle = this.handles.get(storageId);
    if (handle && handle.active > 0)
      throw new Error("conversation has an active lease");
    if (handle) {
      this.handles.delete(storageId);
      handle.store.close();
    }
    const originals = [
      this.storePath(storageId),
      `${this.storePath(storageId)}-wal`,
      `${this.storePath(storageId)}-shm`,
    ];
    const files: Array<[string, string]> = originals
      .filter((p) => existsSync(p))
      .map((p) => [p, this.stagedPath(p)] as [string, string]);
    const moved: Array<[string, string]> = [];
    try {
      for (const [original, staged] of files) {
        if (existsSync(staged)) throw new Error(`File exists: ${staged}`);
        renameSync(original, staged);
        moved.push([original, staged]);
      }
    } catch (exc) {
      for (const [original, staged] of [...moved].reverse()) {
        renameSync(staged, original);
      }
      throw exc;
    }
    this.stagedDeletions.add(storageId);
    return { storage_id: storageId, files };
  }

  restoreStagedSessionDeletion(deletion: StagedSessionDeletion): void {
    for (const [original, staged] of deletion.files) {
      if (!existsSync(staged)) continue;
      if (existsSync(original))
        throw new Error("conflicting transcript rollback");
      renameSync(staged, original);
    }
    this.stagedDeletions.delete(deletion.storage_id);
  }

  commitStagedSessionDeletion(deletion: StagedSessionDeletion): boolean {
    this.conn.exec("BEGIN");
    try {
      this.conn
        .query("DELETE FROM transcript_files WHERE storage_id = ?")
        .run(deletion.storage_id);
      this.conn.exec("COMMIT");
    } catch (exc) {
      try {
        this.conn.exec("ROLLBACK");
      } catch {
        void 0;
      }
      throw exc;
    }
    this.stagedDeletions.delete(deletion.storage_id);
    let cleanupComplete = true;
    for (const [, staged] of deletion.files) {
      try {
        if (existsSync(staged)) rmSync(staged, { force: true });
      } catch (exc) {
        cleanupComplete = false;
        console.warn(
          `Staged transcript cleanup will retry after restart: ${staged}`,
          exc,
        );
      }
    }
    return cleanupComplete;
  }

  beginDeletionOperation(chatIds: string[], targets: DeletionTarget[]): string {
    const operationId = crypto.randomUUID();
    const copied = targets.map((t) => ({ ...t }));
    this.conn.exec("BEGIN");
    try {
      for (const target of copied) {
        const row = this.resolveCatalogRow({
          session_id: target.session_id,
          user_id: target.user_id,
          channel: target.channel,
        });
        target["storage_id"] = row !== null ? String(row.storage_id) : null;
      }
      this.conn
        .query(
          "INSERT INTO deletion_operations(" +
            "operation_id, chat_ids_json, targets_json, phase) " +
            "VALUES (?, ?, ?, 'prepared')",
        )
        .run(operationId, JSON.stringify(chatIds), JSON.stringify(copied));
      this.conn.exec("COMMIT");
    } catch (exc) {
      try {
        this.conn.exec("ROLLBACK");
      } catch {
        void 0;
      }
      throw exc;
    }
    return operationId;
  }

  hasPendingSessionDeletion(
    sessionId: string,
    userId: string,
    channel: string,
  ): boolean {
    const wanted = sessionStorageIdentity(sessionId, userId, channel);
    return this.pendingDeletionOperations().some((operation) =>
      operation.targets.some((target) => {
        const actual = sessionStorageIdentity(
          target.session_id,
          target.user_id,
          target.channel,
        );
        return (
          actual[0] === wanted[0] &&
          actual[1] === wanted[1] &&
          actual[2] === wanted[2]
        );
      }),
    );
  }

  cleanupDeletionTarget(target: DeletionTarget): void {
    const row = this.resolveCatalogRow({
      session_id: target.session_id,
      user_id: target.user_id,
      channel: target.channel,
    });
    const storageId = target.storage_id ?? null;
    if (row !== null && String(row.storage_id) !== storageId)
      throw new Error("deletion target has a new storage owner");
    if (row !== null) {
      this.deleteSession(target.session_id, target.user_id, target.channel);
    }
    if (storageId !== null) {
      const path = this.storePath(storageId);
      for (const suffix of ["", "-wal", "-shm"]) {
        const staged = this.stagedPath(path + suffix);
        if (existsSync(staged)) rmSync(staged, { force: true });
      }
    }
  }

  markDeletionMappingDeleted(operationId: string): void {
    this.conn
      .query(
        "UPDATE deletion_operations SET phase = 'cleanup_pending' " +
          "WHERE operation_id = ?",
      )
      .run(operationId);
  }

  recordDeletionCleanupFailure(operationId: string, error: string): void {
    this.conn
      .query(
        "UPDATE deletion_operations SET phase = 'cleanup_pending', " +
          "last_error = ?, attempt_count = attempt_count + 1 " +
          "WHERE operation_id = ?",
      )
      .run(error.slice(0, 500), operationId);
  }

  finishDeletionOperation(operationId: string): void {
    this.conn
      .query("DELETE FROM deletion_operations WHERE operation_id = ?")
      .run(operationId);
  }

  pendingDeletionOperations(): DeletionOperation[] {
    const rows = this.conn
      .query(
        "SELECT operation_id, chat_ids_json, targets_json, phase, " +
          "last_error, attempt_count FROM deletion_operations ORDER BY rowid",
      )
      .all() as Array<{
      operation_id: string;
      chat_ids_json: string;
      targets_json: string;
      phase: string;
      last_error: string | null;
      attempt_count: number | bigint;
    }>;
    return rows.map((row) => ({
      operation_id: String(row.operation_id),
      chat_ids: JSON.parse(row.chat_ids_json) as string[],
      targets: JSON.parse(row.targets_json) as DeletionTarget[],
      phase: String(row.phase),
      last_error: row.last_error,
      attempt_count: Number(row.attempt_count),
    }));
  }

  hasPendingDeletion(chatId: string): boolean {
    return this.pendingDeletionOperations().some((op) =>
      op.chat_ids.includes(chatId),
    );
  }

  beginPendingFork(chat: Record<string, unknown>, provider: string): void {
    this.conn
      .query(
        "INSERT INTO pending_forks(child_chat_id, chat_json, provider, phase) " +
          "VALUES (?, ?, ?, 'local_ready')",
      )
      .run(String(chat["id"]), JSON.stringify(chat), provider);
  }

  markPendingForkCalling(childChatId: string): void {
    this.conn
      .query(
        "UPDATE pending_forks SET phase = 'provider_calling' " +
          "WHERE child_chat_id = ?",
      )
      .run(childChatId);
  }

  markPendingForkBound(childChatId: string, externalId: string): void {
    this.conn
      .query(
        "UPDATE pending_forks SET phase = 'provider_bound', " +
          "external_id = ? WHERE child_chat_id = ?",
      )
      .run(externalId, childChatId);
  }

  finishPendingFork(childChatId: string): void {
    this.conn
      .query("DELETE FROM pending_forks WHERE child_chat_id = ?")
      .run(childChatId);
  }

  pendingForks(): PendingFork[] {
    const rows = this.conn
      .query(
        "SELECT child_chat_id, chat_json, provider, phase, external_id " +
          "FROM pending_forks ORDER BY rowid",
      )
      .all() as Array<{
      child_chat_id: string;
      chat_json: string;
      provider: string;
      phase: string;
      external_id: string | null;
    }>;
    return rows.map((row) => ({
      child_chat_id: String(row.child_chat_id),
      chat: JSON.parse(row.chat_json) as Record<string, unknown>,
      provider: String(row.provider),
      phase: String(row.phase),
      external_id: row.external_id,
    }));
  }

  pendingForkFor(parentChatId: string, turnId: string): PendingFork | null {
    return (
      this.pendingForks().find(
        (pending) =>
          pending.chat["parent_chat_id"] === parentChatId &&
          pending.chat["fork_turn_id"] === turnId,
      ) ?? null
    );
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const handles = [...this.handles.values()];
    this.handles.clear();
    for (const handle of handles) handle.store.close();
    this.conn.close();
  }
}
