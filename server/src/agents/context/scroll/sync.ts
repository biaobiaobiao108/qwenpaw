// Port of agents/context/scroll/sync.py: import raw sessions/*.json
// conversation files into history.db (conversation_history) during
// an agent's first scroll startup. Non-destructive (session files
// are read-only), idempotent (same (session_id, dedup_key) the live
// writer uses, plus a .synced.json sha256 manifest), faithful (the
// live path's msg_to_entries serializer).
//
// TS adaptations: everything is synchronous (HistoryStore is), so
// threading.Event becomes a `stop: () => boolean` predicate and
// CancelledError a SyncCancelledError. filelock's flock becomes an
// O_EXCL lock file with a token (same approach as backup
// safe-swap); a crashed holder leaves a stale lock file behind,
// unlike flock. store paths are resolved with pythonResolve where
// Python uses Path.expanduser (no resolve()) - expanduser only.
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import type { Msg } from "../../../agentscope/message.ts";
import { msgToEntries } from "./serialize.ts";
import type { HistoryStore } from "./history.ts";
import type { LogEntry } from "../types.ts";

type JsonRecord = Record<string, unknown>;
export type StopPredicate = () => boolean;

export class SyncCancelledError extends Error {
  constructor(message = "scroll sync cancelled") {
    super(message);
    this.name = "CancelledError";
  }
}

export const MANIFEST_NAME = ".synced.json";
const MANIFEST_VERSION = 2;
const SESSION_PREFIX = "sync:";
export const MIGRATION_KEY = "registered-sessions-v1";
export const PENDING_MIGRATION = ".scroll-migration-pending";
const DEFAULT_CHANNEL = "console";

export interface FileResult {
  filename: string;
  sessionId: string;
  messages: number;
  unparseable: number;
  agedOut: number;
  rowsProcessed: number;
  rowsInserted: number;
  skipped: boolean;
  orphaned: boolean;
  blocked: boolean;
  errored: boolean;
  rowsRekeyed: number;
  rowsDeduplicated: number;
  agentRowsClaimed: number;
  legacySessionIds: string[];
}

function newFileResult(filename: string): FileResult {
  return {
    filename,
    sessionId: "",
    messages: 0,
    unparseable: 0,
    agedOut: 0,
    rowsProcessed: 0,
    rowsInserted: 0,
    skipped: false,
    orphaned: false,
    blocked: false,
    errored: false,
    rowsRekeyed: 0,
    rowsDeduplicated: 0,
    agentRowsClaimed: 0,
    legacySessionIds: [],
  };
}

export class SyncReport {
  files: FileResult[] = [];
  registryError: string | null = null;

  private counted(): FileResult[] {
    return this.files.filter(
      (f) => !f.skipped && !f.orphaned && !f.blocked && !f.errored,
    );
  }

  get sessions(): number {
    return new Set(
      this.counted()
        .map((f) => f.sessionId)
        .filter((s) => s !== ""),
    ).size;
  }
  get rowsInserted(): number {
    return this.counted().reduce((n, f) => n + f.rowsInserted, 0);
  }
  get syncedFiles(): number {
    return this.counted().length;
  }
  get skippedFiles(): number {
    return this.files.filter((f) => f.skipped).length;
  }
  get erroredFiles(): number {
    return this.files.filter((f) => f.errored).length;
  }
  get orphanedFiles(): number {
    return this.files.filter((f) => f.orphaned).length;
  }
  get unparseable(): number {
    return this.files.reduce((n, f) => n + f.unparseable, 0);
  }
  get agedOut(): number {
    return this.files.reduce((n, f) => n + f.agedOut, 0);
  }

  summary(): string {
    if (this.registryError) {
      return (
        "migration blocked: " +
        `${this.registryError}; ${this.files.length} session file(s) left untouched`
      );
    }
    if (this.files.length === 0) return "no sessions to sync";
    const parts: string[] = [
      `imported ${this.rowsInserted} rows from ${this.syncedFiles}/${this.files.length} file(s) into ${this.sessions} session(s)`,
    ];
    if (this.skippedFiles) parts.push(`${this.skippedFiles} unchanged`);
    if (this.orphanedFiles) parts.push(`${this.orphanedFiles} orphaned`);
    if (this.agedOut)
      parts.push(`${this.agedOut} message(s) older than retention`);
    if (this.unparseable)
      parts.push(`${this.unparseable} message(s) unparseable`);
    if (this.erroredFiles) parts.push(`${this.erroredFiles} file(s) errored`);
    return parts.join("; ");
  }
}

export interface ChatRegistry {
  mapping: Map<string, string>;
  error: string | null;
  hasRegisteredChats: boolean;
}

export function chatRegistryAvailable(registry: ChatRegistry): boolean {
  return registry.error === null;
}

export interface SyncPreflight {
  sessionFiles: Array<[string, string]>;
  registry: ChatRegistry;
  registryError: string | null;
}

function emptyRegistry(error: string | null = null): ChatRegistry {
  return { mapping: new Map(), error, hasRegisteredChats: false };
}

export function emptyPreflight(): SyncPreflight {
  return {
    sessionFiles: [],
    registry: emptyRegistry(),
    registryError: null,
  };
}

function expandUser(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith(`~${sep}`) || path.startsWith("~/")) {
    return join(homedir(), path.slice(2));
  }
  return path;
}

function sleepSyncMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

class ProcessLock {
  private fd: number | null = null;
  private token = "";
  private readonly lockPath: string;
  constructor(lockPath: string) {
    this.lockPath = lockPath;
  }
  acquire(stop?: StopPredicate): void {
    mkdirSync(dirname(this.lockPath), { recursive: true });
    const token = `${process.pid}:${Date.now()}:${Math.random()}`;
    for (;;) {
      if (stop?.()) throw new SyncCancelledError();
      try {
        this.fd = openSync(this.lockPath, "wx");
        writeFileSync(this.fd, token, "utf8");
        this.token = token;
        return;
      } catch (exc) {
        if ((exc as NodeJS.ErrnoException).code !== "EEXIST") throw exc;
        sleepSyncMs(100);
      }
    }
  }
  release(): void {
    if (this.fd !== null) {
      try {
        closeSync(this.fd);
      } catch {
        // already closed
      }
      this.fd = null;
    }
    try {
      if (readFileSync(this.lockPath, "utf8") === this.token) {
        unlinkSync(this.lockPath);
      }
    } catch {
      // already gone
    }
  }
}

function sha256File(path: string, stop?: StopPredicate): string {
  const hash = createHash("sha256");
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(65536);
    for (;;) {
      if (stop?.()) throw new SyncCancelledError();
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      hash.update(buf.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

function writeJsonAtomicSync(path: string, payload: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(payload, null, 2), {
    encoding: "utf8",
    mode: 0o600,
  });
  renameSync(tmp, path);
}

function loadManifest(manifestPath: string): JsonRecord {
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(manifestPath, "utf8")) as unknown;
  } catch {
    return { version: MANIFEST_VERSION, files: {} };
  }
  if (
    data === null ||
    typeof data !== "object" ||
    Array.isArray(data) ||
    !([1, MANIFEST_VERSION] as number[]).includes(
      (data as JsonRecord)["version"] as number,
    )
  ) {
    return { version: MANIFEST_VERSION, files: {} };
  }
  const record = data as JsonRecord;
  record["version"] = MANIFEST_VERSION;
  if (record["files"] === undefined) record["files"] = {};
  return record;
}

function saveManifest(manifestPath: string, manifest: JsonRecord): void {
  writeJsonAtomicSync(manifestPath, manifest);
}

export function sanitizeFilename(name: string): string {
  return name.replace(/[\\/:*?"<>|]/g, "--");
}

export function sessionFilename(sessionId: string, userId = ""): string {
  if (!sessionId) throw new Error("session_id must not be None or empty");
  const safeSid = sanitizeFilename(sessionId);
  let safeUid = userId ? sanitizeFilename(userId) : "";
  if (safeUid && safeUid === safeSid) safeUid = "";
  return safeUid ? `${safeUid}_${safeSid}.json` : `${safeSid}.json`;
}

export function sessionRelativePaths(
  sessionId: string,
  userId = "",
  channel = "",
): Set<string> {
  const filename = sessionFilename(sessionId, userId);
  const paths = new Set<string>([filename]);
  if (channel) {
    const safeChannel = sanitizeFilename(channel);
    if (safeChannel === "." || safeChannel === "..") {
      throw new Error(`invalid session channel: '${channel}'`);
    }
    const rel = `${safeChannel}/${filename}`;
    if (rel.startsWith("/") || rel.split("/").includes("..")) {
      throw new Error(`session path escapes save directory: '${channel}'`);
    }
    paths.add(rel);
  }
  return paths;
}

function iterSessionFiles(sessionsPath: string): Array<[string, string]> {
  const found: Array<[string, string]> = [];
  const walk = (dir: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    entries.sort();
    for (const name of entries) {
      const full = join(dir, name);
      let isDir!: boolean;
      try {
        isDir = statSync(full).isDirectory();
      } catch {
        continue;
      }
      if (isDir) {
        walk(full);
      } else if (name.endsWith(".json")) {
        found.push([full, relative(sessionsPath, full).split(sep).join("/")]);
      }
    }
  };
  walk(sessionsPath);
  found.sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  return found.filter(([, rel]) =>
    rel.split("/").every((part) => !part.startsWith(".")),
  );
}

interface RegistryChat {
  sessionId: string;
  userId: string;
  channel: string;
}

function parseChatsRegistry(data: unknown): RegistryChat[] | null {
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    return null;
  }
  const record = data as JsonRecord;
  const chatsRaw: unknown = record["chats"];
  if (chatsRaw !== undefined && !Array.isArray(chatsRaw)) return null;
  const chats: unknown[] = Array.isArray(chatsRaw) ? chatsRaw : [];
  const out: RegistryChat[] = [];
  for (const chat of chats) {
    if (chat === null || typeof chat !== "object" || Array.isArray(chat)) {
      return null;
    }
    const rec = chat as JsonRecord;
    const sessionId: unknown = rec["session_id"];
    const userId: unknown = rec["user_id"];
    if (typeof sessionId !== "string") return null;
    if (typeof userId !== "string") return null;
    const channelRaw: unknown = rec["channel"];
    if (channelRaw !== undefined && typeof channelRaw !== "string") return null;
    out.push({
      sessionId,
      userId,
      channel: typeof channelRaw === "string" ? channelRaw : DEFAULT_CHANNEL,
    });
  }
  return out;
}

export function loadChatSessionIdMap(chatsPath: string | null): ChatRegistry {
  if (chatsPath === null) {
    return emptyRegistry("chat registry path was not supplied");
  }
  const path = expandUser(chatsPath);
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (exc) {
    return emptyRegistry(
      `cannot read chat registry ${path}: ${exc instanceof Error ? exc.message : String(exc)}`,
    );
  }
  const chats = parseChatsRegistry(data);
  if (chats === null) {
    return emptyRegistry(`invalid chat registry ${path}`);
  }
  const mapping = new Map<string, string>();
  const ambiguous = new Set<string>();
  let registered = 0;
  for (const chat of chats) {
    if (!chat.sessionId) continue;
    registered += 1;
    let relNames: Set<string>;
    try {
      relNames = sessionRelativePaths(
        chat.sessionId,
        chat.userId,
        chat.channel,
      );
    } catch (exc) {
      return emptyRegistry(
        `invalid chat registry ${path}: ${exc instanceof Error ? exc.message : String(exc)}`,
      );
    }
    for (const relName of relNames) {
      const previous = mapping.get(relName);
      if (previous !== undefined && previous !== chat.sessionId) {
        ambiguous.add(relName);
        mapping.delete(relName);
      } else if (!ambiguous.has(relName)) {
        mapping.set(relName, chat.sessionId);
      }
    }
  }
  return {
    mapping,
    error: null,
    hasRegisteredChats: registered > 0,
  };
}

export function preflightSessions(
  sessionsDir: string,
  chatsPath: string | null,
): SyncPreflight {
  const sessionsPath = expandUser(sessionsDir);
  let isDir!: boolean;
  try {
    isDir = statSync(sessionsPath).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) return emptyPreflight();
  const sessionFiles = iterSessionFiles(sessionsPath);
  if (sessionFiles.length === 0) {
    return { sessionFiles, registry: emptyRegistry(), registryError: null };
  }
  const registry = loadChatSessionIdMap(chatsPath);
  let registryError = registry.error;
  if (
    registry.error === null &&
    sessionFiles.length > 0 &&
    !registry.hasRegisteredChats
  ) {
    registryError = `chat registry ${chatsPath} has no registered chats`;
  }
  return { sessionFiles, registry, registryError };
}

function msgFromDict(item: unknown): Msg {
  if (item === null || typeof item !== "object" || Array.isArray(item)) {
    throw new Error("message is not an object");
  }
  const rec = item as JsonRecord;
  const roleRaw: unknown = rec["role"];
  if (roleRaw !== "system" && roleRaw !== "user" && roleRaw !== "assistant") {
    throw new Error(`invalid message role: ${String(roleRaw)}`);
  }
  const contentRaw: unknown = rec["content"];
  const content = Array.isArray(contentRaw)
    ? (contentRaw as Msg["content"])
    : [];
  const msg: Msg = {
    id: typeof rec["id"] === "string" ? rec["id"] : "",
    role: roleRaw,
    content,
  };
  if (typeof rec["name"] === "string") msg.name = rec["name"];
  const tsRaw: unknown = rec["timestamp"] ?? rec["created_at"];
  if (typeof tsRaw === "string") msg.timestamp = tsRaw;
  if (
    rec["metadata"] !== null &&
    typeof rec["metadata"] === "object" &&
    !Array.isArray(rec["metadata"])
  ) {
    msg.metadata = rec["metadata"] as Record<string, unknown>;
  }
  return msg;
}

export function extractSession(
  data: JsonRecord,
  sessionId: string,
): {
  sessionId: string;
  messages: Msg[];
  unparseable: number;
  embeddedSessionId: string;
} {
  let agent: JsonRecord = data;
  const agentRaw: unknown = data["agent"];
  if (
    agentRaw !== null &&
    typeof agentRaw === "object" &&
    !Array.isArray(agentRaw)
  ) {
    agent = agentRaw as JsonRecord;
  }

  let rawMsgs: unknown[] = [];
  let embeddedSessionId = "";
  const stateRaw: unknown = agent["state"];
  if (
    stateRaw !== null &&
    typeof stateRaw === "object" &&
    !Array.isArray(stateRaw)
  ) {
    const state = stateRaw as JsonRecord;
    if (typeof state["session_id"] === "string") {
      embeddedSessionId = state["session_id"];
    }
    if (Array.isArray(state["context"])) rawMsgs = state["context"];
  } else {
    const memoryRaw: unknown = agent["memory"];
    if (
      memoryRaw !== null &&
      typeof memoryRaw === "object" &&
      !Array.isArray(memoryRaw)
    ) {
      const memory = memoryRaw as JsonRecord;
      const contentRaw: unknown = memory["content"];
      if (Array.isArray(contentRaw)) {
        for (const item of contentRaw) {
          if (Array.isArray(item) && item.length === 2) rawMsgs.push(item[0]);
          else rawMsgs.push(item);
        }
      }
    }
  }

  const messages: Msg[] = [];
  let unparseable = 0;
  for (const item of rawMsgs) {
    try {
      messages.push(msgFromDict(item));
    } catch {
      unparseable += 1;
    }
  }
  return { sessionId, messages, unparseable, embeddedSessionId };
}

function syncFile(opts: {
  history: HistoryStore;
  path: string;
  relName: string;
  sessionId: string;
  agentId?: string | null;
  dryRun?: boolean;
  cutoff?: string | null;
  legacySessionIds?: Set<string> | null;
  stop?: StopPredicate | undefined;
}): FileResult {
  const {
    history,
    path,
    relName,
    agentId = null,
    dryRun = false,
    cutoff = null,
    stop,
  } = opts;
  let sessionId = opts.sessionId;
  const res = newFileResult(relName);
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    res.errored = true;
    return res;
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    res.errored = true;
    return res;
  }

  let extracted: ReturnType<typeof extractSession>;
  try {
    extracted = extractSession(data as JsonRecord, sessionId);
  } catch {
    res.errored = true;
    return res;
  }
  sessionId = extracted.sessionId;
  const messages = extracted.messages;
  res.sessionId = sessionId;
  res.messages = messages.length;
  res.unparseable = extracted.unparseable;
  const embeddedSessionId = extracted.embeddedSessionId;

  const pendingEntries: Array<[LogEntry, string]> = [];
  for (let rowIndex = 0; rowIndex < messages.length; rowIndex += 1) {
    if (stop?.()) throw new SyncCancelledError();
    const msg = messages[rowIndex] as Msg;
    const createdAt = msg.timestamp ?? null;
    if (cutoff && createdAt && createdAt < cutoff) {
      res.agedOut += 1;
      continue;
    }
    const mid = msg.id || `${sessionId}#row${rowIndex}`;
    let anonPos = 0;
    let entries: LogEntry[];
    try {
      entries = msgToEntries(msg);
    } catch {
      res.unparseable += 1;
      continue;
    }
    for (const entry of entries) {
      let dedupKey: string;
      if (entry.kind === "tool_result") {
        dedupKey = entry.toolCallId ?? "";
        if (!dedupKey) dedupKey = `${mid}#anon${anonPos}`;
        anonPos += 1;
      } else {
        dedupKey = mid;
      }
      res.rowsProcessed += 1;
      if (!dryRun) pendingEntries.push([entry, dedupKey]);
    }
  }

  const sourceIds = new Set<string>(opts.legacySessionIds ?? []);
  if (embeddedSessionId && embeddedSessionId !== sessionId) {
    sourceIds.add(embeddedSessionId);
  }
  res.legacySessionIds = [...sourceIds].sort();

  if (!dryRun) {
    for (let offset = 0; offset < pendingEntries.length; offset += 500) {
      if (stop?.()) throw new SyncCancelledError();
      const batch = pendingEntries.slice(offset, offset + 500);
      const dedupKeys = new Set<string>();
      for (const [, key] of batch) {
        if (key) dedupKeys.add(String(key));
      }
      const [moved, removed] = history.reconcileSessionRows(
        sourceIds,
        sessionId,
        dedupKeys,
        { agentId },
      );
      res.rowsRekeyed += moved;
      res.rowsDeduplicated += removed;
      res.rowsInserted += history.appendMany({
        sessionId,
        agentId,
        entries: batch,
      });
    }
  }
  return res;
}

function skipIsSafe(history: HistoryStore, prior: JsonRecord): boolean {
  const expectedRows =
    Number(prior["rows_processed"] ?? prior["rows_inserted"] ?? 0) || 0;
  if (expectedRows <= 0) return true;
  const sessionId =
    typeof prior["session_id"] === "string" ? prior["session_id"] : "";
  if (!sessionId) return false;
  try {
    return history.count(sessionId) > 0;
  } catch {
    return false;
  }
}

export interface SyncSessionsOpts {
  history: HistoryStore;
  sessionsDir: string;
  chatsPath?: string | null;
  agentId?: string | null;
  dryRun?: boolean;
  useManifest?: boolean;
  force?: boolean;
  retentionDays?: number;
  preflight?: SyncPreflight | null;
  stop?: StopPredicate | undefined;
}

export function syncSessionsToHistory(opts: SyncSessionsOpts): SyncReport {
  const {
    history,
    agentId = null,
    dryRun = false,
    useManifest = true,
    force = false,
    retentionDays = 0,
    stop,
  } = opts;
  const sessionsPath = expandUser(opts.sessionsDir);
  const report = new SyncReport();
  let sessionsIsDir!: boolean;
  try {
    sessionsIsDir = statSync(sessionsPath).isDirectory();
  } catch {
    sessionsIsDir = false;
  }
  if (!sessionsIsDir) return report;

  const cutoff =
    retentionDays > 0
      ? new Date(Date.now() - retentionDays * 86400000)
          .toISOString()
          .replace(/Z$/, "+00:00")
      : null;

  const manifestPath = join(sessionsPath, MANIFEST_NAME);
  const manifest: JsonRecord = useManifest
    ? loadManifest(manifestPath)
    : { files: {} };
  const filesMeta = (manifest["files"] ?? {}) as Record<string, JsonRecord>;
  manifest["files"] = filesMeta;
  const resolved =
    opts.preflight ?? preflightSessions(sessionsPath, opts.chatsPath ?? null);
  const sessionFiles = resolved.sessionFiles;
  if (resolved.registryError) {
    report.registryError = resolved.registryError;
    for (const [, relName] of sessionFiles) {
      const blocked = newFileResult(relName);
      blocked.blocked = true;
      report.files.push(blocked);
    }
    return report;
  }

  const canonicalIds = resolved.registry.mapping;
  const stemCounts = new Map<string, number>();
  for (const [path] of sessionFiles) {
    const stem = basename(path).replace(/\.json$/, "");
    stemCounts.set(stem, (stemCounts.get(stem) ?? 0) + 1);
  }

  let dirty = false;
  const cachedFiles: Record<string, JsonRecord> = { ...filesMeta };
  if (useManifest && !dryRun && Object.keys(filesMeta).length > 0) {
    for (const name of Object.keys(cachedFiles)) {
      const meta = cachedFiles[name] as JsonRecord;
      filesMeta[name] = { ...meta, sha256: null };
    }
    saveManifest(manifestPath, manifest);
  }

  try {
    for (let index = 0; index < sessionFiles.length; index += 1) {
      const fileNumber = index + 1;
      if (stop?.()) throw new SyncCancelledError();
      const [path, relName] = sessionFiles[index] as [string, string];
      const canonicalId = canonicalIds.get(relName);
      if (canonicalId === undefined) {
        const orphan = newFileResult(relName);
        orphan.orphaned = true;
        report.files.push(orphan);
        continue;
      }

      let digest = "";
      if (useManifest && !force) {
        try {
          digest = sha256File(path, stop);
        } catch (exc) {
          if (exc instanceof SyncCancelledError) throw exc;
          const errored = newFileResult(relName);
          errored.errored = true;
          report.files.push(errored);
          continue;
        }
      }

      const prior: JsonRecord | undefined = cachedFiles[relName];
      const manifestMatches = Boolean(
        useManifest && !force && prior && prior["sha256"] === digest,
      );
      const canonicalMatches = Boolean(
        prior && prior["session_id"] === canonicalId,
      );
      let claimed = 0;
      if (!dryRun) claimed = history.claimSession(canonicalId, agentId);

      let shouldSkip = false;
      if (manifestMatches && canonicalMatches && prior) {
        shouldSkip = skipIsSafe(history, prior);
      }
      if (shouldSkip && prior) {
        if (!dryRun) {
          filesMeta[relName] = prior;
          dirty = true;
        }
        const skipped = newFileResult(relName);
        skipped.sessionId =
          typeof prior["session_id"] === "string" ? prior["session_id"] : "";
        skipped.rowsInserted = Number(prior["rows_inserted"] ?? 0) || 0;
        skipped.agentRowsClaimed = dryRun ? 0 : claimed;
        skipped.skipped = true;
        report.files.push(skipped);
        continue;
      }

      const legacySessionIds = new Set<string>();
      const priorSessionId =
        prior && typeof prior["session_id"] === "string"
          ? prior["session_id"]
          : "";
      if (priorSessionId && priorSessionId !== canonicalId) {
        legacySessionIds.add(priorSessionId);
      }
      if (prior) {
        const checked: unknown = prior["legacy_session_ids_checked"];
        if (Array.isArray(checked)) {
          for (const sourceId of checked) {
            if (sourceId) legacySessionIds.add(String(sourceId));
          }
        }
      }
      const stem = basename(path).replace(/\.json$/, "");
      if (stemCounts.get(stem) === 1) {
        legacySessionIds.add(`${SESSION_PREFIX}${stem}`);
      }

      const res = syncFile({
        history,
        path,
        relName,
        sessionId: canonicalId,
        agentId,
        dryRun,
        cutoff,
        legacySessionIds,
        stop,
      });
      report.files.push(res);
      res.agentRowsClaimed = dryRun ? 0 : claimed;
      if (res.errored || res.unparseable > 0) continue;
      if (useManifest && !dryRun) {
        filesMeta[relName] = {
          sha256: digest,
          session_id: res.sessionId,
          messages: res.messages,
          aged_out: res.agedOut,
          rows_processed: res.rowsProcessed,
          rows_inserted: res.rowsInserted,
          legacy_session_ids_checked: res.legacySessionIds,
        };
        dirty = true;
        if (fileNumber % 100 === 0) {
          saveManifest(manifestPath, manifest);
        }
      }
    }
  } finally {
    if (useManifest && !dryRun && dirty) {
      saveManifest(manifestPath, manifest);
    }
  }
  return report;
}

export function migrateAgentHistory(
  history: HistoryStore,
  workspaceDir: string,
  agentId: string,
  retentionDays: number,
  stop?: StopPredicate,
): void {
  const pending = join(workspaceDir, PENDING_MIGRATION);
  if (
    !existsSync(pending) &&
    history.migrationComplete(agentId, MIGRATION_KEY)
  ) {
    return;
  }
  const locks: ProcessLock[] = [];
  try {
    for (const lockPath of [
      join(workspaceDir, ".scroll-migration.lock"),
      `${history.dbPath}.migration.lock`,
    ]) {
      const lock = new ProcessLock(lockPath);
      lock.acquire(stop);
      locks.push(lock);
    }
    if (
      !existsSync(pending) &&
      history.migrationComplete(agentId, MIGRATION_KEY)
    ) {
      return;
    }
    const report = syncSessionsToHistory({
      history,
      sessionsDir: join(workspaceDir, "sessions"),
      chatsPath: join(workspaceDir, "chats.json"),
      agentId,
      retentionDays,
      force: existsSync(pending),
      stop,
    });
    if (stop?.()) throw new SyncCancelledError();
    if (
      report.registryError ||
      report.erroredFiles > 0 ||
      report.unparseable > 0
    ) {
      throw new Error(
        `History migration for ${agentId} incomplete: ${report.summary()}`,
      );
    }
    history.completeMigration(agentId, MIGRATION_KEY);
    try {
      unlinkSync(pending);
    } catch {
      // missing_ok
    }
  } finally {
    for (const lock of [...locks].reverse()) lock.release();
  }
}

export function invalidateAgentMigration(workspaceDir: string): void {
  const lock = new ProcessLock(join(workspaceDir, ".scroll-migration.lock"));
  lock.acquire();
  try {
    const pending = join(workspaceDir, PENDING_MIGRATION);
    writeFileSync(pending, "", { flag: "a" });
  } finally {
    lock.release();
  }
}

export function importSessionHistory(opts: {
  history: HistoryStore;
  workspaceDir: string;
  agentId: string;
  sessionId: string;
  userId: string;
  channel: string;
  retentionDays: number;
}): void {
  const sessions = join(opts.workspaceDir, "sessions");
  const names = sessionRelativePaths(opts.sessionId, opts.userId, opts.channel);
  const files: Array<[string, string]> = [...names]
    .sort()
    .map(
      (name) => [join(sessions, ...name.split("/")), name] as [string, string],
    )
    .filter(([full]) => existsSync(full));
  if (files.length === 0) {
    throw new Error(`Imported session ${opts.sessionId} is missing`);
  }
  const mapping = new Map<string, string>();
  for (const name of names) mapping.set(name, opts.sessionId);
  const report = syncSessionsToHistory({
    history: opts.history,
    sessionsDir: sessions,
    agentId: opts.agentId,
    useManifest: false,
    retentionDays: opts.retentionDays,
    preflight: {
      sessionFiles: files,
      registry: { mapping, error: null, hasRegisteredChats: true },
      registryError: null,
    },
  });
  if (report.erroredFiles > 0 || report.unparseable > 0) {
    throw new Error(`Imported history incomplete: ${report.summary()}`);
  }
}
