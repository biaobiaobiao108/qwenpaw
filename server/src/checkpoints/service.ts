// Port of checkpoints/service.py snapshot/timeline/gc logic and
// restore.py transaction orchestration, minus the live-workspace
// hooks that need the agent runtime: legacy session migration
// before operations and the cron/task quiesce guard are no-ops
// here because the TS runtime does not host those writers yet.
// Restore still takes the pre-restore snapshot and rolls back to
// it on failure, including the session database blob.
import { existsSync, readdirSync, rmdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  CheckpointError,
  type CheckpointEntry,
  type GcResult,
  type RestorePlan,
  type RestoreResult,
  type SnapshotResult,
} from "./models.ts";
import {
  DEFAULT_AUTO_DEBOUNCE_SECONDS,
  DEFAULT_GC_KEEP_COUNT,
  DEFAULT_GC_KEEP_DAYS,
  DEFAULT_MEMORY_QUIESCE_TIMEOUT,
  DEFAULT_PRE_RESTORE_RETENTION_DAYS,
  DEFAULT_QUERY_PREVIEW_CHARS,
  DEFAULT_TIMELINE_LIMIT,
  DEFAULT_TIMELINE_MAX_LIMIT,
  CheckpointPolicy,
  encodeMetadata,
  isQwenPawStatePath,
  latestUserQuery,
  metadataFromCommitMessage,
  queryFromCommitMessage,
  refKind,
  refSessionKey,
  sanitizeRefComponent,
  sessionKey,
  sessionSnapshotPath,
} from "./policy.ts";
import { CheckpointRepository } from "./repository.ts";
import { TranscriptBridge, type SessionIdentity } from "./transcript-bridge.ts";
const REF_FIELD_SEPARATOR = "\u001f";
const REF_RECORD_SEPARATOR = "\u001e";
interface RefRecord {
  ref: string;
  commit: string;
  timestamp_ms: number;
  message: string;
}
export interface CheckpointServiceDeps {
  workspaceDir: string;
  repository?: CheckpointRepository;
  policy?: CheckpointPolicy;
  bridge?: TranscriptBridge;
}
function changedPaths(
  repository: CheckpointRepository,
  targetCommit: string,
  currentCommit: string | null,
): Set<string> {
  if (!currentCommit || currentCommit === targetCommit) return new Set();
  const output = repository.runGit([
    "diff-tree",
    "--name-status",
    "-r",
    "--no-commit-id",
    "-M",
    targetCommit,
    currentCommit,
  ]);
  const paths = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length >= 2) paths.add(parts[parts.length - 1]!);
    if (parts[0]!.startsWith("R") && parts.length >= 3) paths.add(parts[1]!);
  }
  return paths;
}
function sanitizeFilename(name: string): string {
  return name.replace(/[\\/:*?"<>|]/g, "--");
}
function sessionFilename(sessionId: string, userId = ""): string {
  if (!sessionId)
    throw new CheckpointError("session_id must not be None or empty");
  const safeSid = sanitizeFilename(sessionId);
  let safeUid = userId ? sanitizeFilename(userId) : "";
  if (safeUid && safeUid === safeSid) safeUid = "";
  return safeUid ? `${safeUid}_${safeSid}.json` : `${safeSid}.json`;
}
function legacyConversationRel(identity: SessionIdentity): string {
  const parts = ["sessions"];
  if (identity.channel) parts.push(sanitizeFilename(identity.channel));
  parts.push(sessionFilename(identity.session_id, identity.user_id));
  return parts.join("/");
}
function isFileRestoreCandidate(rel: string, convRel: string): boolean {
  if (!rel || rel === convRel) return false;
  if (rel.startsWith("sessions/") || rel.startsWith(".qwenpaw-checkpoint/")) {
    return false;
  }
  if (rel === "MEMORY.md" || rel.startsWith("memory/")) return false;
  return !isQwenPawStatePath(rel);
}
interface PreparedRestore {
  entry: CheckpointEntry;
  previousHead: string | null;
  plan: RestorePlan;
  conversationBlob: Uint8Array;
  touched: Set<string>;
  currentTree: string | null;
  legacyConversation: boolean;
}
// Python asyncio.Event analogue: query_gate starts set; maintenance
// (reset/restore) clears it so PRE_DISPATCH checkpoint gate hooks
// block new queries until maintenance finishes.
export class AsyncGate {
  private open = true;
  private waiters: Array<() => void> = [];
  get isSet(): boolean {
    return this.open;
  }
  set(): void {
    this.open = true;
    const waiters = this.waiters;
    this.waiters = [];
    for (const resolve of waiters) resolve();
  }
  clear(): void {
    this.open = false;
  }
  async wait(): Promise<void> {
    if (this.open) return;
    await new Promise<void>((resolve) => this.waiters.push(resolve));
  }
}

export class CheckpointService {
  readonly repository: CheckpointRepository;
  readonly policy: CheckpointPolicy;
  readonly bridge: TranscriptBridge;
  readonly queryGate = new AsyncGate();
  private tail: Promise<unknown> = Promise.resolve();
  constructor(deps: CheckpointServiceDeps) {
    this.repository =
      deps.repository ?? new CheckpointRepository(deps.workspaceDir);
    this.policy =
      deps.policy ?? new CheckpointPolicy(this.repository.configFile);
    this.bridge =
      deps.bridge ?? new TranscriptBridge(this.repository.workspaceDir);
  }
  get workspaceDir(): string {
    return this.repository.workspaceDir;
  }
  private withLock<T>(fn: () => T): Promise<T> {
    const run = this.tail.then(fn, fn);
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
  get autoEnabled(): boolean {
    return this.policy.boolean("auto", "enabled", false);
  }
  get autoDebounceSeconds(): number {
    return this.policy.number(
      "auto",
      "debounce_seconds",
      DEFAULT_AUTO_DEBOUNCE_SECONDS,
      {
        minimum: 0,
        maximum: 300,
      },
    );
  }
  get timelineDefaultLimit(): number {
    return this.policy.number(
      "timeline",
      "default_limit",
      DEFAULT_TIMELINE_LIMIT,
      {
        minimum: 1,
        maximum: this.timelineMaxLimit,
      },
    );
  }
  get timelineMaxLimit(): number {
    return this.policy.number(
      "timeline",
      "max_limit",
      DEFAULT_TIMELINE_MAX_LIMIT,
      {
        minimum: 1,
        maximum: 10_000,
      },
    );
  }
  get queryPreviewChars(): number {
    return this.policy.number(
      "display",
      "query_preview_chars",
      DEFAULT_QUERY_PREVIEW_CHARS,
      {
        minimum: 20,
        maximum: 10_000,
      },
    );
  }
  get gcKeepCount(): number {
    return this.policy.number("gc", "gc_keep_count", DEFAULT_GC_KEEP_COUNT, {
      minimum: 0,
      maximum: 1_000_000,
    });
  }
  get gcKeepDays(): number {
    return this.policy.number("gc", "gc_keep_days", DEFAULT_GC_KEEP_DAYS, {
      minimum: 0,
      maximum: 36_500,
    });
  }
  get preRestoreRetentionDays(): number {
    return this.policy.number(
      "gc",
      "pre_restore_retention_days",
      DEFAULT_PRE_RESTORE_RETENTION_DAYS,
      { minimum: 0, maximum: 36_500 },
    );
  }
  get memoryQuiesceTimeout(): number {
    return this.policy.number(
      "safety",
      "include_memory_quiesce_timeout",
      DEFAULT_MEMORY_QUIESCE_TIMEOUT,
      { minimum: 1, maximum: 600 },
    );
  }
  async autoSettings(): Promise<[boolean, number]> {
    return [this.autoEnabled, this.autoDebounceSeconds];
  }
  async setAutoEnabled(enabled: boolean): Promise<[boolean, number]> {
    this.policy.setAutoEnabled(enabled);
    return [this.autoEnabled, this.autoDebounceSeconds];
  }
  async gcSettings(): Promise<Record<string, number>> {
    return this.gcSettingsSync();
  }
  private gcSettingsSync(): Record<string, number> {
    return {
      gc_keep_count: this.gcKeepCount,
      gc_keep_days: this.gcKeepDays,
      pre_restore_retention_days: this.preRestoreRetentionDays,
    };
  }
  async setGcSettings(values: {
    gc_keep_count: number;
    gc_keep_days: number;
    pre_restore_retention_days: number;
  }): Promise<Record<string, number>> {
    this.policy.setGcRetention(values);
    return this.gcSettingsSync();
  }
  async snapshot(
    identity: SessionIdentity & { message?: string },
  ): Promise<string> {
    const result = await this.makeSnapshotResult({
      kind: "snap",
      session_id: identity.session_id,
      user_id: identity.user_id,
      channel: identity.channel,
      name: identity.message ?? null,
      message: identity.message ?? "",
    });
    return result.ref.split("/").pop() ?? result.ref;
  }
  async makeSnapshot(opts: {
    kind: string;
    session_id: string;
    user_id: string;
    channel: string;
    name?: string | null;
    message?: string;
    query?: string | null;
  }): Promise<string> {
    const result = await this.makeSnapshotResult(opts);
    return result.ref;
  }
  async makeSnapshotResult(opts: {
    kind: string;
    session_id: string;
    user_id: string;
    channel: string;
    name?: string | null;
    message?: string;
    query?: string | null;
  }): Promise<SnapshotResult> {
    if (!["auto", "snap", "pre-restore"].includes(opts.kind)) {
      throw new Error(`Unsupported checkpoint kind: ${opts.kind}`);
    }
    return this.withLock(() =>
      this.createSnapshotUnlocked({
        kind: opts.kind,
        session_id: opts.session_id,
        user_id: opts.user_id,
        channel: opts.channel,
        name: opts.name ?? null,
        message: opts.message ?? "",
        queryOverride: opts.query ?? null,
      }),
    );
  }
  createSnapshotUnlocked(opts: {
    kind: string;
    session_id: string;
    user_id: string;
    channel: string;
    name: string | null;
    message: string;
    queryOverride: string | null;
    treeOverride?: string | null;
  }): SnapshotResult {
    const identity: SessionIdentity = {
      session_id: opts.session_id,
      user_id: opts.user_id,
      channel: opts.channel,
    };
    const key = sessionKey(identity);
    const conversationPath = sessionSnapshotPath(identity);
    this.ensureCheckpointSession(identity);
    const runtime = this.runtimeSnapshot(identity);
    const conversationBlob = this.sessionDatabaseSnapshot(identity);
    const virtualFiles: Record<string, string | Uint8Array> = {
      [conversationPath]: conversationBlob,
    };
    const parentCommit = this.sessionHead(key);
    let nowMs = Date.now();
    let ref: string;
    let subject: string;
    if (opts.kind === "auto") {
      ref = `refs/auto/${key}/${nowMs}`;
      while (this.repository.refExists(ref)) {
        nowMs += 1;
        ref = `refs/auto/${key}/${nowMs}`;
      }
      subject = `auto ${key} ${nowMs}`;
    } else if (opts.kind === "snap") {
      const label = sanitizeRefComponent(
        opts.name || opts.message || `snap-${nowMs}`,
      );
      ref = `refs/snap/${key}/${label}`;
      const baseRef = ref;
      let suffix = 1;
      while (this.repository.refExists(ref)) {
        suffix += 1;
        ref = `${baseRef}-${suffix}`;
      }
      subject = `snapshot ${key} ${label}`;
    } else {
      ref = `refs/pre-restore/${nowMs}-${key}`;
      while (this.repository.refExists(ref)) {
        nowMs += 1;
        ref = `refs/pre-restore/${nowMs}-${key}`;
      }
      subject = `pre-restore ${key} ${nowMs}`;
    }
    const tree = opts.treeOverride
      ? this.repository.addVirtualFilesToTree(opts.treeOverride, virtualFiles)
      : this.repository.writeWorkspaceTree(virtualFiles);
    const body = opts.message ? opts.message.trim() : subject;
    let query = opts.queryOverride;
    if (query === null) {
      query = runtime ? latestUserQuery(runtime) : null;
    }
    const metadata = encodeMetadata(query, {
      channel: opts.channel,
      user_id: opts.user_id,
      session_id: opts.session_id,
      parent_commit: parentCommit,
    });
    const commit = this.repository.runGit(["commit-tree", tree], {
      inputText: `${subject}\n\n${body}\n\n${metadata}\n`,
    });
    this.repository.runGit(["update-ref", ref, commit]);
    this.repository.setSessionHead(key, commit);
    return {
      ref,
      commit,
      tree,
      parent_commit: parentCommit,
      timestamp_ms: nowMs,
    };
  }
  private ensureCheckpointSession(identity: SessionIdentity): void {
    try {
      if (!this.bridge.hasSession(identity)) {
        this.bridge.ensureEmptySessionDatabase(identity);
      }
    } catch (exc) {
      if (
        exc instanceof CheckpointError &&
        exc.message === "Conversation runtime state does not exist"
      ) {
        throw exc;
      }
      throw new CheckpointError("Conversation runtime state does not exist");
    }
  }
  private runtimeSnapshot(
    identity: SessionIdentity,
  ): Record<string, unknown> | null {
    const snapshot = this.bridge.readRuntimeState(identity);
    const binding =
      snapshot === null ? this.bridge.readProviderBinding(identity) : null;
    const empty =
      snapshot === null && !binding
        ? this.bridge.isEmptySession(identity)
        : false;
    if (snapshot === null && !binding && !empty) {
      throw new CheckpointError("Conversation runtime state does not exist");
    }
    return snapshot;
  }
  private sessionDatabaseSnapshot(identity: SessionIdentity): Uint8Array {
    try {
      return this.bridge.exportSessionDatabase(identity);
    } catch {
      throw new CheckpointError("Conversation database snapshot failed");
    }
  }
  restoreSessionDatabase(blob: Uint8Array, identity: SessionIdentity): void {
    try {
      this.bridge.restoreSessionDatabase(blob, identity);
    } catch (exc) {
      if (exc instanceof CheckpointError) throw exc;
      throw new CheckpointError("Checkpoint session database is invalid");
    }
  }
  restoreLegacySessionState(blob: Uint8Array, identity: SessionIdentity): void {
    try {
      const state = JSON.parse(Buffer.from(blob).toString("utf8")) as unknown;
      if (typeof state !== "object" || state === null || Array.isArray(state)) {
        throw new Error("session state must be an object");
      }
      const database = this.bridge.importLegacyState(
        state as Record<string, unknown>,
        identity,
      );
      this.restoreSessionDatabase(database, identity);
    } catch (exc) {
      if (exc instanceof CheckpointError) throw exc;
      throw new CheckpointError("Legacy checkpoint session state is invalid");
    }
  }
  async reset(): Promise<void> {
    this.queryGate.clear();
    try {
      await this.withLock(() => {
        this.repository.reset();
        this.policy.reload(true);
      });
    } finally {
      this.queryGate.set();
    }
  }
  async timeline(opts: {
    session_id: string;
    user_id: string;
    channel: string;
    limit?: number | null;
    includeAll?: boolean;
  }): Promise<CheckpointEntry[]> {
    return this.withLock(() =>
      this.timelineSync(
        opts.session_id,
        opts.user_id,
        opts.channel,
        opts.limit ?? null,
        opts.includeAll ?? false,
      ),
    );
  }
  async graphEntries(limit = 1000): Promise<CheckpointEntry[]> {
    const resolved = Math.max(1, Math.min(1000, limit));
    return this.withLock(() => this.timelineSync("", "", "", resolved, true));
  }
  private timelineSync(
    sessionId: string,
    userId: string,
    channel: string,
    limit: number | null,
    includeAll: boolean,
  ): CheckpointEntry[] {
    const wanted = limit === null ? this.timelineDefaultLimit : limit;
    const resolved = Math.max(1, Math.min(this.timelineMaxLimit, wanted));
    const key = sessionKey({ channel, user_id: userId, session_id: sessionId });
    const allRecords = this.listRefRecords();
    const sessionRecords = allRecords.filter(
      (item) => refSessionKey(item.ref) === key,
    );
    const records = includeAll ? allRecords : sessionRecords;
    const currentRecords = [...sessionRecords].sort(
      (a, b) => b.timestamp_ms - a.timestamp_ms,
    );
    const restoreIndexes = new Map<string, number>();
    currentRecords.forEach((item, index) => {
      restoreIndexes.set(item.ref, index + 1);
    });
    const recordsByKey = new Map<string, RefRecord[]>();
    for (const record of records) {
      const recordKey = refSessionKey(record.ref);
      if (recordKey) {
        const list = recordsByKey.get(recordKey) ?? [];
        list.push(record);
        recordsByKey.set(recordKey, list);
      }
    }
    const heads = new Map<string, string | null>();
    for (const [recordKey, keyRecords] of recordsByKey) {
      heads.set(recordKey, this.headForRecords(recordKey, keyRecords));
    }
    const entries = records.map((record) =>
      this.entryFromRecord(record, {
        restoreIndex: restoreIndexes.get(record.ref) ?? null,
        isHead: record.commit === heads.get(refSessionKey(record.ref)),
      }),
    );
    entries.sort((a, b) => b.timestamp_ms - a.timestamp_ms);
    return entries.slice(0, resolved);
  }
  private listRefRecords(): RefRecord[] {
    const fmt =
      "%(refname)%1f%(objectname)%1f%(creatordate:unix)%1f%(contents)%1e";
    const output = this.repository.runGit([
      "for-each-ref",
      `--format=${fmt}`,
      "refs/auto",
      "refs/snap",
      "refs/pre-restore",
    ]);
    const records: RefRecord[] = [];
    for (const rawRecord of output.split(REF_RECORD_SEPARATOR)) {
      const trimmed = rawRecord.replace(/^[\r\n]+/, "").replace(/[\r\n]+$/, "");
      if (!trimmed) continue;
      const parts = trimmed.split(REF_FIELD_SEPARATOR);
      if (parts.length < 4) continue;
      const [ref, commit, timestamp] = parts as [string, string, string];
      const message = parts.slice(3).join(REF_FIELD_SEPARATOR);
      const parsed = Number.parseInt(timestamp, 10);
      const timestampMs = Number.isNaN(parsed) ? 0 : parsed * 1000;
      records.push({
        ref,
        commit,
        timestamp_ms: this.timestampFromRef(ref, timestampMs),
        message: message.replace(/\r?\n$/, ""),
      });
    }
    return records;
  }
  sessionHead(key: string): string | null {
    const records = this.listRefRecords().filter(
      (item) => refSessionKey(item.ref) === key,
    );
    return this.headForRecords(key, records);
  }
  private headForRecords(key: string, records: RefRecord[]): string | null {
    if (records.length === 0) return null;
    const stored = this.repository.getSessionHead(key);
    if (stored && records.some((record) => record.commit === stored)) {
      return stored;
    }
    let best = records[0]!;
    for (const record of records) {
      if (record.timestamp_ms > best.timestamp_ms) best = record;
    }
    return best.commit;
  }
  async deleteSessions(
    sessions: Array<[string, string, string]>,
  ): Promise<string[]> {
    const keys = new Set(
      sessions
        .filter(([sessionId]) => sessionId)
        .map(([sessionId, userId, channel]) =>
          sessionKey({ channel, user_id: userId, session_id: sessionId }),
        ),
    );
    if (keys.size === 0) return [];
    return this.withLock(() => this.deleteSessionsSync(keys));
  }
  private deleteSessionsSync(keys: Set<string>): string[] {
    const refs = this.listRefRecords()
      .filter((record) => keys.has(refSessionKey(record.ref)))
      .map((record) => record.ref);
    if (refs.length > 0) {
      const commands = refs.map((ref) => `delete ${ref}\n`).join("");
      this.repository.runGit(["update-ref", "--stdin"], {
        inputText: commands,
      });
    }
    this.repository.removeSessionHeads(keys);
    return refs;
  }
  private entryFromRef(
    ref: string,
    commit: string,
    opts: { restoreIndex?: number | null; isHead?: boolean } = {},
  ): CheckpointEntry {
    const message = this.repository.runGit([
      "log",
      "-1",
      "--format=%B",
      commit,
    ]);
    return this.entryFromRecord(
      {
        ref,
        commit,
        timestamp_ms: this.entryTimestamp(ref, commit),
        message,
      },
      opts,
    );
  }
  private entryFromRecord(
    record: RefRecord,
    opts: { restoreIndex?: number | null; isHead?: boolean } = {},
  ): CheckpointEntry {
    const parts = record.ref.split("/");
    const kind = refKind(record.ref);
    const key = refSessionKey(record.ref);
    const name = parts.length > 3 ? parts.slice(3).join("/") : "";
    const subject = record.message ? record.message.split(/\r?\n/)[0]! : "";
    const metadata = metadataFromCommitMessage(record.message);
    const parentRaw = metadata.parent;
    const parent =
      typeof parentRaw === "string" && parentRaw ? parentRaw : null;
    const channelRaw = metadata.channel;
    const chan =
      typeof channelRaw === "string" && channelRaw
        ? channelRaw
        : key
          ? key.split("-", 1)[0]!
          : "unknown";
    return {
      ref: record.ref,
      kind,
      session_key: key,
      name,
      commit: record.commit,
      timestamp_ms: record.timestamp_ms,
      subject,
      query: queryFromCommitMessage(record.message),
      channel: chan,
      restore_index: opts.restoreIndex ?? null,
      parent_commit: parent,
      is_head: opts.isHead ?? false,
      user_id: typeof metadata.user_id === "string" ? metadata.user_id : "",
      session_id:
        typeof metadata.session_id === "string" ? metadata.session_id : "",
    };
  }
  private entryTimestamp(ref: string, commit: string): number {
    return this.timestampFromRef(ref, this.commitTimestamp(commit));
  }
  private commitTimestamp(commit: string): number {
    try {
      const parsed = Number.parseInt(
        this.repository.runGit(["show", "-s", "--format=%ct", commit]),
        10,
      );
      return Number.isNaN(parsed) ? 0 : parsed * 1000;
    } catch {
      return 0;
    }
  }
  private timestampFromRef(ref: string, fallbackMs: number): number {
    const parts = ref.split("/");
    const tail = parts[parts.length - 1] ?? "";
    if (ref.startsWith("refs/auto/") && /^\d+$/.test(tail)) {
      return Number.parseInt(tail, 10);
    }
    if (ref.startsWith("refs/pre-restore/")) {
      const maybe = tail.split("-", 1)[0] ?? "";
      if (/^\d+$/.test(maybe)) return Number.parseInt(maybe, 10);
    }
    return fallbackMs;
  }
  resolveTarget(targetRaw: string, identity: SessionIdentity): CheckpointEntry {
    const target = targetRaw.trim();
    const explicitIndex = target.startsWith("#");
    const indexTarget = explicitIndex ? target.slice(1) : target;
    const timeline = this.timelineSync(
      identity.session_id,
      identity.user_id,
      identity.channel,
      this.timelineMaxLimit,
      false,
    );
    const key = sessionKey(identity);
    const isIndex =
      /^\d+$/.test(indexTarget) && (explicitIndex || indexTarget.length < 7);
    if (isIndex) {
      const index = Number.parseInt(indexTarget, 10);
      if (index >= 1 && index <= timeline.length) return timeline[index - 1]!;
    }
    const snapRef = `refs/snap/${key}/${sanitizeRefComponent(target)}`;
    if (this.repository.refExists(snapRef)) {
      return this.entryFromRef(
        snapRef,
        this.repository.runGit(["rev-parse", snapRef]),
      );
    }
    for (const entry of timeline) {
      if (entry.ref === target || entry.ref.endsWith(`/${target}`)) {
        return entry;
      }
      if (target.length >= 7 && entry.commit.startsWith(target)) return entry;
    }
    if (isIndex) {
      throw new CheckpointError(`Timeline index out of range: ${target}`);
    }
    throw new CheckpointError(
      `Unknown restore target for this session: ${target}`,
    );
  }
  async restore(opts: {
    target: string | null;
    session_id: string;
    user_id: string;
    channel: string;
    dry_run?: boolean;
  }): Promise<RestoreResult> {
    if (!opts.target) {
      throw new CheckpointError(
        "Usage: /checkpoint restore <N | snap_name | sha> [--dry-run | --confirm]",
      );
    }
    return this.runRestore({
      target: opts.target,
      session_id: opts.session_id,
      user_id: opts.user_id,
      channel: opts.channel,
      dryRun: opts.dry_run ?? false,
    });
  }
  async restoreWithMemory(opts: {
    target: string | null;
    session_id: string;
    user_id: string;
    channel: string;
    dry_run?: boolean;
  }): Promise<RestoreResult> {
    if (!opts.target) {
      throw new CheckpointError(
        "Usage: /checkpoint restore <target> --include-memory --confirm",
      );
    }
    return this.runRestore({
      target: opts.target,
      session_id: opts.session_id,
      user_id: opts.user_id,
      channel: opts.channel,
      includeMemory: true,
      dryRun: opts.dry_run ?? false,
    });
  }
  async restoreWithFiles(opts: {
    target: string | null;
    session_id: string;
    user_id: string;
    channel: string;
    include_memory?: boolean;
    selected_files?: string[] | null;
    dry_run?: boolean;
  }): Promise<RestoreResult> {
    if (!opts.target) {
      throw new CheckpointError(
        "Usage: /checkpoint restore <target> --include-files --confirm",
      );
    }
    if (!(opts.dry_run ?? false) && (opts.selected_files ?? null) === null) {
      throw new CheckpointError(
        "Applying workspace-file restore requires an explicit `--files` selection.",
      );
    }
    return this.runRestore({
      target: opts.target,
      session_id: opts.session_id,
      user_id: opts.user_id,
      channel: opts.channel,
      includeMemory: opts.include_memory ?? false,
      includeFiles: true,
      selectedFiles: opts.dry_run ? null : (opts.selected_files ?? null),
      dryRun: opts.dry_run ?? false,
    });
  }
  private async runRestore(opts: {
    target: string;
    session_id: string;
    user_id: string;
    channel: string;
    includeMemory?: boolean;
    includeFiles?: boolean;
    selectedFiles?: string[] | null;
    dryRun: boolean;
  }): Promise<RestoreResult> {
    const identity: SessionIdentity = {
      session_id: opts.session_id,
      user_id: opts.user_id,
      channel: opts.channel,
    };
    const binding = this.bridge.readProviderBinding(identity);
    if (binding) {
      throw new CheckpointError(
        "Native provider context cannot be rolled back by a local checkpoint. Fork the required turn using the provider's native fork operation instead.",
      );
    }
    const includeMemory = opts.includeMemory ?? false;
    const includeFiles = opts.includeFiles ?? false;
    if (!opts.dryRun) this.queryGate.clear();
    try {
      return this.withLock(() => {
        const prepared = this.prepareRestore({
          target: opts.target,
          identity,
          includeMemory,
          includeFiles,
          selectedFiles: opts.selectedFiles ?? null,
        });
        if (opts.dryRun) {
          return this.resultFromPlan(prepared.plan, true, null);
        }
        const description = includeFiles
          ? `Before file restore to ${opts.target}`
          : includeMemory
            ? `Before memory restore to ${opts.target}`
            : `Before restore to ${opts.target}`;
        const preRef = this.applyRestoreTransaction(prepared, {
          identity,
          includeFiles,
          description,
          includeMemory,
        });
        return this.resultFromPlan(prepared.plan, false, preRef);
      });
    } finally {
      if (!opts.dryRun) this.queryGate.set();
    }
  }
  private prepareRestore(opts: {
    target: string;
    identity: SessionIdentity;
    includeMemory: boolean;
    includeFiles: boolean;
    selectedFiles: string[] | null;
  }): PreparedRestore {
    const entry = this.resolveTarget(opts.target, opts.identity);
    const key = sessionKey(opts.identity);
    const previousHead = this.sessionHead(key);
    let conversationPath = sessionSnapshotPath(opts.identity);
    let legacyConversation = false;
    if (!this.repository.treeHasBlob(entry.commit, conversationPath)) {
      const legacyPath = legacyConversationRel(opts.identity);
      if (this.repository.treeHasBlob(entry.commit, legacyPath)) {
        conversationPath = legacyPath;
        legacyConversation = true;
      }
    }
    let touched = new Set<string>();
    let currentTree: string | null = null;
    if (opts.includeFiles) {
      currentTree = this.repository.writeWorkspaceTree();
      touched = this.fileRestoreCandidates({
        targetCommit: entry.commit,
        currentTree,
        convRel: conversationPath,
        selectedFiles: opts.selectedFiles,
      });
    }
    const restored: string[] = [];
    const deleted: string[] = [];
    if (opts.includeFiles) {
      const planned = this.repository.planTreeRestore(entry.commit, touched);
      restored.push(...planned.restored);
      deleted.push(...planned.deleted);
    }
    if (opts.includeMemory) {
      const planned = this.memoryPlan(entry.commit);
      restored.push(...planned.restored);
      deleted.push(...planned.deleted);
    }
    const plan: RestorePlan = {
      target: opts.target,
      commit: entry.commit,
      conversation_path: conversationPath,
      restore_paths: restored,
      delete_paths: deleted,
      file_paths: opts.includeFiles ? [...touched].sort() : [],
      include_memory: opts.includeMemory,
      include_files: opts.includeFiles,
    };
    const conversationBlob = this.repository.readBlob(
      entry.commit,
      conversationPath,
    );
    return {
      entry,
      previousHead,
      plan,
      conversationBlob,
      touched,
      currentTree,
      legacyConversation,
    };
  }
  private resultFromPlan(
    plan: RestorePlan,
    dryRun: boolean,
    preRestoreRef: string | null,
  ): RestoreResult {
    return {
      target: plan.target,
      commit: plan.commit,
      restored_paths: [plan.conversation_path, ...plan.restore_paths],
      pre_restore_ref: preRestoreRef,
      dry_run: dryRun,
      include_memory: plan.include_memory,
      include_files: plan.include_files,
      deleted_paths: plan.delete_paths,
      file_paths: plan.file_paths,
    };
  }
  private applyRestoreTransaction(
    prepared: PreparedRestore,
    opts: {
      identity: SessionIdentity;
      includeFiles: boolean;
      description: string;
      includeMemory: boolean;
    },
  ): string {
    let preSnapshot: SnapshotResult | null = null;
    let memoryStarted = false;
    try {
      preSnapshot = this.createSnapshotUnlocked({
        kind: "pre-restore",
        session_id: opts.identity.session_id,
        user_id: opts.identity.user_id,
        channel: opts.identity.channel,
        name: null,
        message: opts.description,
        queryOverride: null,
        treeOverride: opts.includeFiles ? prepared.currentTree : null,
      });
      if (prepared.legacyConversation) {
        this.restoreLegacySessionState(
          prepared.conversationBlob,
          opts.identity,
        );
      } else {
        this.restoreSessionDatabase(prepared.conversationBlob, opts.identity);
      }
      if (opts.includeFiles) {
        this.repository.restoreTreePaths(
          prepared.entry.commit,
          prepared.touched,
        );
      }
      if (opts.includeMemory) {
        memoryStarted = true;
        this.memoryRestore(prepared.entry.commit);
      }
      this.repository.setSessionHead(
        sessionKey(opts.identity),
        prepared.entry.commit,
      );
      return preSnapshot.ref;
    } catch (exc) {
      if (preSnapshot !== null) {
        this.rollbackRestore({
          preCommit: preSnapshot.commit,
          conversationPath: prepared.plan.conversation_path,
          identity: opts.identity,
          filePaths: prepared.touched,
          includeMemory: memoryStarted,
          previousHead: prepared.previousHead,
        });
      }
      throw exc;
    }
  }
  private rollbackRestore(opts: {
    preCommit: string;
    conversationPath: string;
    identity: SessionIdentity;
    filePaths: Set<string>;
    includeMemory: boolean;
    previousHead: string | null;
  }): void {
    try {
      const conversation = this.repository.readBlob(
        opts.preCommit,
        opts.conversationPath,
      );
      this.restoreSessionDatabase(conversation, opts.identity);
      this.repository.restoreTreePaths(opts.preCommit, opts.filePaths);
      if (opts.includeMemory) this.memoryRestore(opts.preCommit);
      const key = sessionKey(opts.identity);
      if (opts.previousHead === null) {
        this.repository.removeSessionHeads(new Set([key]));
      } else {
        this.repository.setSessionHead(key, opts.previousHead);
      }
    } catch {
      throw new CheckpointError(
        "Restore failed and rollback to the pre-restore checkpoint also failed; inspect the pre-restore ref manually.",
      );
    }
  }
  private fileRestoreCandidates(opts: {
    targetCommit: string;
    currentTree: string;
    convRel: string;
    selectedFiles: string[] | null;
  }): Set<string> {
    const touched = changedPaths(
      this.repository,
      opts.targetCommit,
      opts.currentTree,
    );
    const candidates = new Set(
      [...touched].filter((rel) => isFileRestoreCandidate(rel, opts.convRel)),
    );
    if (opts.selectedFiles === null) return candidates;
    const selected = new Set(
      opts.selectedFiles.map((rel) =>
        this.normalizeSelectedFile(rel, opts.convRel),
      ),
    );
    const unavailable = [...selected].filter((rel) => !candidates.has(rel));
    if (unavailable.length > 0) {
      const rendered = unavailable
        .sort()
        .map((rel) => `\`${rel}\``)
        .join(", ");
      throw new CheckpointError(
        `Selected file(s) are not changed between the target checkpoint and the current workspace: ${rendered}.`,
      );
    }
    return selected;
  }
  private normalizeSelectedFile(rel: string, convRel: string): string {
    const normalizedRaw = (rel ?? "").trim().replaceAll("\\", "/");
    const parts = normalizedRaw
      .split("/")
      .filter((part) => part !== "" && part !== ".");
    const first = parts[0] ?? "";
    if (
      !normalizedRaw ||
      normalizedRaw.startsWith("/") ||
      parts.includes("..") ||
      first.endsWith(":")
    ) {
      throw new CheckpointError(
        `\`--files\` path must be workspace-relative: \`${rel}\`.`,
      );
    }
    const normalized = parts.join("/");
    if (!isFileRestoreCandidate(normalized, convRel)) {
      throw new CheckpointError(
        `\`--files\` cannot restore QwenPaw state path \`${rel}\`.`,
      );
    }
    return normalized;
  }
  private memoryCheckpointPaths(commit: string): string[] {
    return this.repository.listTreePaths(commit, ["MEMORY.md", "memory/"]);
  }
  private currentMemoryPaths(): Set<string> {
    const paths = new Set<string>();
    const workspaceDir = this.repository.workspaceDir;
    const memoryMd = join(workspaceDir, "MEMORY.md");
    const memoryDir = join(workspaceDir, "memory");
    const exists = (path: string): boolean => {
      try {
        statSync(path);
        return true;
      } catch {
        return false;
      }
    };
    if (exists(memoryMd)) paths.add("MEMORY.md");
    const walk = (dir: string): void => {
      let names: string[];
      try {
        names = readdirSync(dir);
      } catch {
        return;
      }
      for (const name of names) {
        const path = join(dir, name);
        const stat = statSync(path, { throwIfNoEntry: false });
        if (!stat) continue;
        const rel = path
          .slice(workspaceDir.length + 1)
          .split("\\")
          .join("/");
        if (stat.isSymbolicLink()) {
          paths.add(rel);
        } else if (stat.isDirectory()) {
          walk(path);
        } else {
          paths.add(rel);
        }
      }
    };
    if (existsSync(memoryDir)) walk(memoryDir);
    return paths;
  }
  private memoryPlan(commit: string): {
    restored: string[];
    deleted: string[];
  } {
    const targetPaths = this.memoryCheckpointPaths(commit);
    const currentPaths = this.currentMemoryPaths();
    return this.repository.planTreeRestore(
      commit,
      new Set([...currentPaths, ...targetPaths]),
    );
  }
  private memoryRestore(commit: string): {
    restored: string[];
    deleted: string[];
  } {
    const targetPaths = this.memoryCheckpointPaths(commit);
    const currentPaths = this.currentMemoryPaths();
    const result = this.repository.restoreTreePaths(
      commit,
      new Set([...currentPaths, ...targetPaths]),
    );
    this.removeEmptyMemoryDirs();
    return result;
  }
  private removeEmptyMemoryDirs(): void {
    const memoryDir = join(this.repository.workspaceDir, "memory");
    const walk = (dir: string): void => {
      let names: string[];
      try {
        names = readdirSync(dir);
      } catch {
        return;
      }
      for (const name of names) {
        const path = join(dir, name);
        try {
          if (statSync(path).isDirectory()) walk(path);
        } catch {
          void 0;
        }
      }
      try {
        rmdirSync(dir);
      } catch {
        void 0;
      }
    };
    if (existsSync(memoryDir)) walk(memoryDir);
  }
  async gc(opts: {
    session_id: string;
    user_id: string;
    channel: string;
    compact?: boolean;
    allSessions?: boolean;
    dryRun?: boolean;
    keepCount?: number | null;
    keepDays?: number | null;
    preRestoreDays?: number | null;
  }): Promise<GcResult> {
    return this.withLock(() =>
      this.gcSync({
        session_id: opts.session_id,
        user_id: opts.user_id,
        channel: opts.channel,
        compact: opts.compact ?? false,
        allSessions: opts.allSessions ?? false,
        dryRun: opts.dryRun ?? false,
        keepCount: opts.keepCount ?? null,
        keepDays: opts.keepDays ?? null,
        preRestoreDays: opts.preRestoreDays ?? null,
      }),
    );
  }
  private static keptAutoRefsBySession(
    records: RefRecord[],
    keepCount: number,
  ): Set<string> {
    const bySession = new Map<string, RefRecord[]>();
    for (const record of records) {
      const recordKey = refSessionKey(record.ref);
      const groupKey = recordKey || record.ref;
      const list = bySession.get(groupKey) ?? [];
      list.push(record);
      bySession.set(groupKey, list);
    }
    const kept = new Set<string>();
    for (const sessionRecords of bySession.values()) {
      sessionRecords.sort((a, b) => b.timestamp_ms - a.timestamp_ms);
      for (const record of sessionRecords.slice(0, keepCount)) {
        kept.add(record.ref);
      }
    }
    return kept;
  }
  private gcSync(opts: {
    session_id: string;
    user_id: string;
    channel: string;
    compact: boolean;
    allSessions: boolean;
    dryRun: boolean;
    keepCount: number | null;
    keepDays: number | null;
    preRestoreDays: number | null;
  }): GcResult {
    const resolvedCount =
      opts.keepCount === null ? this.gcKeepCount : opts.keepCount;
    const resolvedDays =
      opts.keepDays === null ? this.gcKeepDays : opts.keepDays;
    const resolvedPreDays =
      opts.preRestoreDays === null
        ? this.preRestoreRetentionDays
        : opts.preRestoreDays;
    const key = sessionKey({
      channel: opts.channel,
      user_id: opts.user_id,
      session_id: opts.session_id,
    });
    const records = this.listRefRecords();
    const scoped = opts.allSessions
      ? records
      : records.filter((record) => refSessionKey(record.ref) === key);
    const nowMs = Date.now();
    const keepCutoff = nowMs - resolvedDays * 86_400_000;
    const preCutoff = nowMs - resolvedPreDays * 86_400_000;
    const bySession = new Map<string, RefRecord[]>();
    for (const record of scoped) {
      const recordKey = refSessionKey(record.ref);
      if (recordKey) {
        const list = bySession.get(recordKey) ?? [];
        list.push(record);
        bySession.set(recordKey, list);
      }
    }
    const headCommits = new Map<string, string | null>();
    for (const [recordKey, keyRecords] of bySession) {
      headCommits.set(recordKey, this.headForRecords(recordKey, keyRecords));
    }
    const autoRecords = scoped.filter((record) =>
      record.ref.startsWith("refs/auto/"),
    );
    const keptAuto = opts.compact
      ? new Set<string>()
      : CheckpointService.keptAutoRefsBySession(autoRecords, resolvedCount);
    const deleteRefs: string[] = [];
    const keepRefs: string[] = [];
    for (const record of autoRecords) {
      if (headCommits.get(refSessionKey(record.ref)) === record.commit) {
        keepRefs.push(record.ref);
      } else if (opts.compact) {
        deleteRefs.push(record.ref);
      } else if (
        keptAuto.has(record.ref) ||
        record.timestamp_ms >= keepCutoff
      ) {
        keepRefs.push(record.ref);
      } else {
        deleteRefs.push(record.ref);
      }
    }
    const preRecords = scoped.filter((record) =>
      record.ref.startsWith("refs/pre-restore/"),
    );
    for (const record of preRecords) {
      if (headCommits.get(refSessionKey(record.ref)) === record.commit) {
        keepRefs.push(record.ref);
      } else if (record.timestamp_ms < preCutoff) {
        deleteRefs.push(record.ref);
      } else {
        keepRefs.push(record.ref);
      }
    }
    if (!opts.dryRun && deleteRefs.length > 0) {
      const commitsByRef = new Map(
        scoped.map((record) => [record.ref, record.commit]),
      );
      const commands = deleteRefs
        .map((ref) => `delete ${ref} ${commitsByRef.get(ref)!}\n`)
        .join("");
      this.repository.runGit(["update-ref", "--stdin"], {
        inputText: commands,
      });
      this.repository.runGit(["gc", "--auto"]);
    }
    return {
      deleted_refs: deleteRefs,
      kept_refs: keepRefs,
      dry_run: opts.dryRun,
    };
  }
}
