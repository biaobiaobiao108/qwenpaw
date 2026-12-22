// Port of thread_store.py: thread index + custom labels persisted as JSON
// under a state directory. threads.json holds the thread index and
// labels.json the custom labels; both are written atomically.
// The Python process lock (flock) becomes an O_EXCL lock file with a
// spin wait; the in-process RLock is unnecessary in the single-threaded
// Bun server, so store methods are plain synchronous functions.
import {
  existsSync,
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { MailError } from "./errors.ts";
import { extractAddresses, parseAddress } from "./mime.ts";

export const SYSTEM_LABELS: ReadonlySet<string> = new Set([
  "inbox",
  "sent",
  "spam",
  "trash",
]);

export const STATE_DIR_ENV = "QWENPAWMAIL_STATE_DIR";
const PROCESS_LOCK_FILE = ".thread_store.lock";
const KEY_SEP = String.fromCharCode(0);

export const FIRST_SYNC_DAYS = 90;
export const FIRST_SYNC_LIMIT = 500;

const SUBJECT_PREFIX_RE =
  /^\s*(?:(?:re|fw|fwd|aw|sv)\s*(?:\[\d+\])?\s*[:：]|回复\s*[:：]|答复\s*[:：]|转发\s*[:：])\s*/i;
const MSGID_RE = /<[^<>\s]+>/g;

export function resolveStateDir(
  emailAddress?: string | null,
  env: Record<string, string | undefined> = process.env,
): string {
  const raw = (env[STATE_DIR_ENV] ?? "").trim();
  if (raw) return resolve(raw);
  const safe = (emailAddress || "default").replace(/[^A-Za-z0-9@._+-]/g, "_");
  return resolve(homedir(), ".qwenpawmail-mcp", "state", safe);
}

export function normalizeSubject(subject: string | null | undefined): string {
  let text = (subject ?? "").trim();
  for (;;) {
    const stripped = text.replace(SUBJECT_PREFIX_RE, "");
    if (stripped === text) break;
    text = stripped.trim();
  }
  return text.toLowerCase();
}

export function parseMessageIds(value: string | null | undefined): string[] {
  if (!value) return [];
  return value.match(MSGID_RE) ?? [];
}

export function parseTimestamp(
  dateHeader: string | null | undefined,
): number | null {
  if (!dateHeader) return null;
  const parsed = Date.parse(dateHeader);
  return Number.isNaN(parsed) ? null : parsed / 1000;
}

const SENT_PAT = /sent|已发送|发件/i;
const TRASH_PAT = /trash|deleted|已删除|回收站/i;
const SPAM_PAT = /junk|spam|垃圾|广告|订阅/i;
const DRAFT_PAT = /draft|草稿/i;

export function classifyFolder(name: string, flags?: string[] | null): string {
  const flagText = (flags ?? []).join(" ").toLowerCase();
  if (name.toUpperCase() === "INBOX") return "inbox";
  if (flagText.includes("\\sent") || SENT_PAT.test(name)) return "sent";
  if (flagText.includes("\\trash") || TRASH_PAT.test(name)) return "trash";
  if (flagText.includes("\\junk") || SPAM_PAT.test(name)) return "spam";
  if (flagText.includes("\\drafts") || DRAFT_PAT.test(name)) return "drafts";
  return "other";
}

export interface FolderInfoLike {
  name: string;
  flags?: string[];
}

export function detectSpecialFolders(folders: FolderInfoLike[]): {
  sent: string[];
  trash: string | null;
  spam: string[];
} {
  const sent: string[] = [];
  const trash: string[] = [];
  const spam: string[] = [];
  for (const folder of folders) {
    const kind = classifyFolder(folder.name, folder.flags);
    if (kind === "sent") sent.push(folder.name);
    else if (kind === "trash") trash.push(folder.name);
    else if (kind === "spam") spam.push(folder.name);
  }
  const preferred = [
    "已删除",
    "Trash",
    "Deleted Messages",
    "Deleted Items",
    "回收站",
  ];
  let trashFolder: string | null = null;
  for (const candidate of preferred) {
    if (trash.includes(candidate)) {
      trashFolder = candidate;
      break;
    }
  }
  if (trashFolder === null && trash.length > 0)
    trashFolder = trash[0] as string;
  return { sent, trash: trashFolder, spam };
}

function threadIdFor(anchor: string): string {
  return createHash("sha1").update(anchor, "utf8").digest("hex").slice(0, 16);
}

function dateToTs(
  value: string | null | undefined,
  endOfDay = false,
): number | null {
  if (!value) return null;
  const [y, m, d] = value.split("-").map((part) => Number.parseInt(part, 10));
  const date = new Date(y as number, (m as number) - 1, d as number);
  if (endOfDay) date.setHours(23, 59, 59, 0);
  return date.getTime() / 1000;
}

export interface ThreadMessage {
  uid: string;
  folder: string;
  system_label: string;
  subject: string;
  from: string;
  to: string;
  date: string;
  timestamp: number | null;
  message_id: string;
  in_reply_to: string;
  references: string;
  seen: boolean;
  flagged: boolean;
  size: number | null;
}

export interface ThreadRecord {
  thread_id: string;
  messages: ThreadMessage[];
}

export interface ThreadStoreData {
  version: number;
  folders: Record<
    string,
    { last_seen_uid?: number; uidvalidity?: number | null }
  >;
  threads: Record<string, ThreadRecord>;
  msg_index: Record<string, string>;
}

export interface SyncClient {
  listFolders(): Promise<FolderInfoLike[]>;
  fetchEnvelopesAfter(opts: {
    folder: string;
    lastSeenUid?: number | null;
    since?: string | null;
    limit?: number | null;
  }): Promise<{ envelopes: ThreadEnvelope[]; uidvalidity: number | null }>;
}

export interface ThreadEnvelope {
  uid: string;
  subject?: string;
  from?: string;
  to?: string;
  date?: string;
  message_id?: string;
  in_reply_to?: string;
  references?: string;
  seen?: boolean;
  flagged?: boolean;
  size?: number | null;
  folder?: string;
}

interface ThreadSummary {
  thread_id: string;
  subject: string;
  participants: string[];
  message_count: number;
  latest_date: string;
  latest_timestamp: number | null;
  labels: string[];
  unread_count: number;
}

export class ThreadStore {
  readonly stateDir: string;
  private readonly threadsPath: string;
  private readonly labelsPath: string;
  private data: ThreadStoreData;
  private labels: Record<string, string[]>;

  constructor(stateDir: string) {
    this.stateDir = stateDir;
    mkdirSync(stateDir, { recursive: true });
    this.threadsPath = join(stateDir, "threads.json");
    this.labelsPath = join(stateDir, "labels.json");
    this.data = loadJson<ThreadStoreData>(this.threadsPath) ?? {
      version: 1,
      folders: {},
      threads: {},
      msg_index: {},
    };
    this.labels = loadJson<Record<string, string[]>>(this.labelsPath) ?? {};
  }

  static forEmail(stateDir: string, emailAddress: string): ThreadStore {
    const safe = emailAddress
      .replace(/@/g, "_at_")
      .replace(/[^A-Za-z0-9._+-]/g, "_");
    const namespaced = join(stateDir, safe);
    mkdirSync(namespaced, { recursive: true });
    return new ThreadStore(namespaced);
  }

  private static atomicWrite(path: string, obj: unknown): void {
    const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(obj), "utf8");
      renameSync(tmp, path);
    } catch (exc) {
      try {
        unlinkSync(tmp);
      } catch {
        // Best effort cleanup.
      }
      throw exc;
    }
  }

  private reloadUnlocked(): void {
    this.data = loadJson<ThreadStoreData>(this.threadsPath) ?? {
      version: 1,
      folders: {},
      threads: {},
      msg_index: {},
    };
    this.labels = loadJson<Record<string, string[]>>(this.labelsPath) ?? {};
  }

  /** Serialize and refresh across processes via an O_EXCL lock file. */
  async processTransaction<T>(fn: () => T | Promise<T>): Promise<T> {
    const lockPath = join(this.stateDir, PROCESS_LOCK_FILE);
    mkdirSync(this.stateDir, { recursive: true });
    let fd: number | null = null;
    const deadline = Date.now() + 30_000;
    while (fd === null) {
      try {
        fd = openSync(lockPath, "wx");
      } catch {
        if (Date.now() > deadline) {
          throw new MailError(
            "Timed out waiting for the mail thread store lock.",
          );
        }
        const until = Date.now() + 25;
        while (Date.now() < until) {
          // busy wait 25ms
        }
      }
    }
    try {
      this.reloadUnlocked();
      return await fn();
    } finally {
      closeSync(fd);
      try {
        unlinkSync(lockPath);
      } catch {
        // Already removed.
      }
    }
  }

  save(): void {
    ThreadStore.atomicWrite(this.threadsPath, this.data);
    ThreadStore.atomicWrite(this.labelsPath, this.labels);
  }

  addMessage(
    envelope: ThreadEnvelope,
    folder: string,
    systemLabel: string,
  ): string {
    const mids = parseMessageIds(envelope.message_id);
    const mid = mids[0] ?? null;
    const refs = parseMessageIds(envelope.references);
    const irt = parseMessageIds(envelope.in_reply_to);
    const chain = [...refs, ...irt.filter((id) => !refs.includes(id))];
    const threads = this.data.threads;
    const index = this.data.msg_index;

    let tid: string | null = null;
    if (mid && index[mid] && threads[index[mid] as string]) {
      tid = index[mid] as string;
    }
    if (tid === null) {
      for (const ref of chain) {
        if (index[ref] && threads[index[ref] as string]) {
          tid = index[ref] as string;
          break;
        }
      }
    }
    if (tid === null && chain.length > 0) {
      tid = threadIdFor(chain[0] as string);
    }
    if (tid === null) {
      tid = this.headlessThreadId(envelope);
    }

    if (!threads[tid]) {
      threads[tid] = { thread_id: tid, messages: [] };
    }
    const thread = threads[tid] as ThreadRecord;
    const key = `${folder}${KEY_SEP}${envelope.uid}`;
    const existingKeys = new Set(
      thread.messages.map((m) => `${m.folder}${KEY_SEP}${m.uid}`),
    );
    if (!existingKeys.has(key)) {
      thread.messages.push({
        uid: envelope.uid,
        folder,
        system_label: systemLabel,
        subject: envelope.subject ?? "",
        from: envelope.from ?? "",
        to: envelope.to ?? "",
        date: envelope.date ?? "",
        timestamp: parseTimestamp(envelope.date),
        message_id: mid ?? "",
        in_reply_to: envelope.in_reply_to ?? "",
        references: envelope.references ?? "",
        seen: Boolean(envelope.seen),
        flagged: Boolean(envelope.flagged),
        size: envelope.size ?? null,
      });
    }
    for (const known of [...(mid ? [mid] : []), ...chain]) {
      index[known] = tid;
    }
    return tid;
  }

  private headlessThreadId(envelope: ThreadEnvelope): string {
    const norm = normalizeSubject(envelope.subject);
    const participants = new Set(extractAddresses(envelope.from, envelope.to));
    for (const [tid, thread] of Object.entries(this.data.threads)) {
      for (const message of thread.messages) {
        if (normalizeSubject(message.subject) !== norm) continue;
        const other = new Set(extractAddresses(message.from, message.to));
        if ([...participants].some((p) => other.has(p))) return tid;
      }
    }
    const anchor = `subject:${norm}|${[...participants].sort().join("|")}`;
    return threadIdFor(anchor);
  }

  async sync(
    client: SyncClient,
    folders?: string[] | null,
  ): Promise<Record<string, unknown>> {
    const folderInfos = await client.listFolders();
    const special = detectSpecialFolders(folderInfos);
    const syncFolders = folders ?? ["INBOX", ...special.sent];
    let newCount = 0;
    for (const folder of syncFolders) {
      const label = special.sent.includes(folder) ? "sent" : "inbox";
      if (!this.data.folders[folder]) this.data.folders[folder] = {};
      const state = this.data.folders[folder] as {
        last_seen_uid?: number;
        uidvalidity?: number | null;
      };
      const lastSeen = state.last_seen_uid ?? null;
      const storedValidity = state.uidvalidity ?? null;
      let envelopes: ThreadEnvelope[] | null = null;
      let uidvalidity: number | null = null;
      if (lastSeen) {
        const fetched = await client.fetchEnvelopesAfter({
          folder,
          lastSeenUid: lastSeen,
        });
        envelopes = fetched.envelopes;
        uidvalidity = fetched.uidvalidity;
        if (
          storedValidity !== null &&
          uidvalidity !== null &&
          uidvalidity !== storedValidity
        ) {
          this.purgeFolderMessages(folder);
          envelopes = null;
        }
      }
      if (envelopes === null) {
        const sinceDate = new Date(
          Date.now() - FIRST_SYNC_DAYS * 24 * 60 * 60 * 1000,
        );
        const since = [
          sinceDate.getFullYear(),
          String(sinceDate.getMonth() + 1).padStart(2, "0"),
          String(sinceDate.getDate()).padStart(2, "0"),
        ].join("-");
        const fetched = await client.fetchEnvelopesAfter({
          folder,
          since,
          limit: FIRST_SYNC_LIMIT,
        });
        envelopes = fetched.envelopes;
        uidvalidity = fetched.uidvalidity;
      }
      let maxUid = lastSeen ?? 0;
      for (const env of envelopes) {
        this.addMessage(env, folder, label);
        const parsed = Number.parseInt(String(env.uid ?? 0), 10);
        if (!Number.isNaN(parsed)) maxUid = Math.max(maxUid, parsed);
      }
      state.last_seen_uid = maxUid;
      if (uidvalidity !== null) state.uidvalidity = uidvalidity;
      newCount += envelopes.length;
    }
    this.save();
    return {
      synced_folders: [...syncFolders],
      new_messages: newCount,
      sent_folders: special.sent,
      trash_folder: special.trash,
    };
  }

  private purgeFolderMessages(folder: string): void {
    const threads = this.data.threads;
    const empty: string[] = [];
    for (const [tid, thread] of Object.entries(threads)) {
      thread.messages = thread.messages.filter((m) => m.folder !== folder);
      if (thread.messages.length === 0) empty.push(tid);
    }
    for (const tid of empty) {
      delete threads[tid];
      delete this.labels[tid];
    }
    const index = this.data.msg_index;
    for (const mid of Object.keys(index)) {
      if (!threads[index[mid] as string]) delete index[mid];
    }
  }

  private sortedMessages(thread: ThreadRecord): ThreadMessage[] {
    return [...thread.messages].sort(
      (a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0),
    );
  }

  systemLabelsFor(thread: ThreadRecord): string[] {
    return [
      ...new Set(thread.messages.map((m) => m.system_label || "inbox")),
    ].sort();
  }

  customLabelsFor(threadId: string): string[] {
    return [...(this.labels[threadId] ?? [])];
  }

  threadSummary(threadId: string): ThreadSummary {
    const thread = this.data.threads[threadId] as ThreadRecord;
    const msgs = this.sortedMessages(thread);
    const first = msgs[0] as ThreadMessage;
    const last = msgs[msgs.length - 1] as ThreadMessage;
    const participants = [
      ...new Set(msgs.flatMap((m) => extractAddresses(m.from, m.to))),
    ].sort();
    const labels = [
      ...new Set([
        ...this.systemLabelsFor(thread),
        ...this.customLabelsFor(threadId),
      ]),
    ].sort();
    return {
      thread_id: threadId,
      subject: first.subject || "",
      participants,
      message_count: msgs.length,
      latest_date: last.date || "",
      latest_timestamp: last.timestamp,
      labels,
      unread_count: msgs.filter((m) => !m.seen).length,
    };
  }

  listThreads(
    opts: {
      labels?: string[] | null;
      sender?: string | null;
      recipient?: string | null;
      subject?: string | null;
      before?: string | null;
      after?: string | null;
      limit?: number;
      offset?: number;
    } = {},
  ): { threads: Record<string, unknown>[]; total: number } {
    const limit = Math.max(1, Math.min(Math.trunc(opts.limit ?? 20), 100));
    const offset = Math.max(0, Math.trunc(opts.offset ?? 0));
    const beforeTs = dateToTs(opts.before);
    const afterTs = dateToTs(opts.after);
    const summaries: ThreadSummary[] = [];
    for (const tid of Object.keys(this.data.threads)) {
      const summ = this.threadSummary(tid);
      const thread = this.data.threads[tid] as ThreadRecord;
      if (
        opts.labels &&
        opts.labels.length > 0 &&
        !opts.labels.every((label) =>
          summ.labels.some((l) => l.toLowerCase() === label.toLowerCase()),
        )
      ) {
        continue;
      }
      if (
        opts.sender &&
        !thread.messages.some((m) =>
          (m.from || "")
            .toLowerCase()
            .includes((opts.sender as string).toLowerCase()),
        )
      ) {
        continue;
      }
      if (
        opts.recipient &&
        !thread.messages.some((m) =>
          (m.to || "")
            .toLowerCase()
            .includes((opts.recipient as string).toLowerCase()),
        )
      ) {
        continue;
      }
      if (
        opts.subject &&
        !summ.subject.toLowerCase().includes(opts.subject.toLowerCase())
      ) {
        continue;
      }
      const ts = summ.latest_timestamp ?? 0;
      if (beforeTs !== null && ts >= beforeTs) continue;
      if (afterTs !== null && ts < afterTs) continue;
      summaries.push(summ);
    }
    summaries.sort(
      (a, b) => (b.latest_timestamp ?? 0) - (a.latest_timestamp ?? 0),
    );
    const total = summaries.length;
    const page = summaries.slice(offset, offset + limit);
    const threads = page.map((summary) => {
      const rest = { ...summary } as unknown as Record<string, unknown>;
      delete rest.latest_timestamp;
      return rest;
    });
    return { threads, total };
  }

  getThread(threadId: string): Record<string, unknown> {
    const thread = this.data.threads[threadId];
    if (!thread) {
      throw new MailError(
        `Thread '${threadId}' not found. Use list_threads to see available thread ids.`,
      );
    }
    const msgs = this.sortedMessages(thread);
    const summ = this.threadSummary(threadId);
    const rest = { ...summ } as unknown as Record<string, unknown>;
    delete rest.latest_timestamp;
    return {
      ...rest,
      messages: msgs.map((message) => {
        const copy = { ...message } as unknown as Record<string, unknown>;
        delete copy.timestamp;
        return copy;
      }),
    };
  }

  threadForMessageId(messageId: string): string | null {
    const tid = this.data.msg_index[messageId];
    return tid && this.data.threads[tid] ? tid : null;
  }

  threadForUid(folder: string, uid: string): string | null {
    for (const [tid, thread] of Object.entries(this.data.threads)) {
      for (const message of thread.messages) {
        if (message.folder === folder && message.uid === uid) return tid;
      }
    }
    return null;
  }

  timestampForMessageId(messageId: string): number | null {
    const tid = this.threadForMessageId(messageId);
    if (tid === null) return null;
    for (const message of (this.data.threads[tid] as ThreadRecord).messages) {
      if (message.message_id === messageId) return message.timestamp;
    }
    return null;
  }

  threadMessages(threadId: string): ThreadMessage[] {
    const thread = this.data.threads[threadId];
    if (!thread) {
      throw new MailError(
        `Thread '${threadId}' not found. Use list_threads to see available thread ids.`,
      );
    }
    return this.sortedMessages(thread).map((message) => ({ ...message }));
  }

  updateLabels(
    threadId: string,
    opts: { add?: string[] | null; remove?: string[] | null } = {},
  ): string[] {
    if (!this.data.threads[threadId]) {
      throw new MailError(
        `Thread '${threadId}' not found. Use list_threads to see available thread ids.`,
      );
    }
    for (const label of [...(opts.add ?? []), ...(opts.remove ?? [])]) {
      if (SYSTEM_LABELS.has(label.trim().toLowerCase())) {
        throw new MailError(
          `Label '${label}' is a reserved system label (inbox/sent/spam/trash) derived from message folders; it cannot be added or removed.`,
        );
      }
    }
    const current = [...(this.labels[threadId] ?? [])];
    for (const rawLabel of opts.add ?? []) {
      const label = rawLabel.trim();
      if (label && !current.includes(label)) current.push(label);
    }
    for (const rawLabel of opts.remove ?? []) {
      const label = rawLabel.trim();
      const idx = current.indexOf(label);
      if (idx >= 0) current.splice(idx, 1);
    }
    if (current.length > 0) this.labels[threadId] = current;
    else delete this.labels[threadId];
    this.save();
    return current;
  }

  removeMessages(
    threadId: string,
    messages: { folder: string; uid: string }[],
  ): void {
    const thread = this.data.threads[threadId];
    if (!thread) return;
    const removed = new Set(
      messages.map((m) => `${m.folder}${KEY_SEP}${m.uid}`),
    );
    thread.messages = thread.messages.filter(
      (m) => !removed.has(`${m.folder}${KEY_SEP}${m.uid}`),
    );
    if (thread.messages.length === 0) {
      this.removeThread(threadId);
    } else {
      this.save();
    }
  }

  removeThread(threadId: string): void {
    delete this.data.threads[threadId];
    delete this.labels[threadId];
    for (const mid of Object.keys(this.data.msg_index)) {
      if (this.data.msg_index[mid] === threadId) {
        delete this.data.msg_index[mid];
      }
    }
    this.save();
  }

  pendingReplyCount(): number {
    let count = 0;
    for (const thread of Object.values(this.data.threads)) {
      const msgs = this.sortedMessages(thread);
      if (msgs.length === 0) continue;
      const last = msgs[msgs.length - 1] as ThreadMessage;
      if (last.system_label === "inbox" && (!last.seen || last.flagged)) {
        count++;
      }
    }
    return count;
  }
}

function loadJson<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

function topCounter(
  entries: [string, string][],
  topN = 10,
): { address: string; name: string; count: number }[] {
  const counts = new Map<string, number>();
  const names = new Map<string, string>();
  for (const [name, rawAddr] of entries) {
    const addr = rawAddr.toLowerCase();
    counts.set(addr, (counts.get(addr) ?? 0) + 1);
    if (name && !names.get(addr)) names.set(addr, name);
  }
  const ranked = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, topN);
  return ranked.map(([addr, n]) => ({
    address: addr,
    name: names.get(addr) ?? "",
    count: n,
  }));
}

export interface StatsEnvelope {
  message_id?: string;
  date?: string;
  from?: string;
  to?: string;
  in_reply_to?: string;
  seen?: boolean;
  flagged?: boolean;
  size?: number | null;
  uid?: string;
  folder?: string;
  subject?: string;
  has_attachment?: boolean;
}

export function computeMailboxStats(
  inboxEnvelopes: StatsEnvelope[],
  sentEnvelopes: StatsEnvelope[],
  days: number,
  store?: ThreadStore | null,
  truncated = false,
): Record<string, unknown> {
  const inboxByMid = new Map<string, number>();
  const daily = new Map<string, { received: number; sent: number }>();

  const dayOf = (env: StatsEnvelope): string | null => {
    const ts = parseTimestamp(env.date);
    if (ts === null) return null;
    const date = new Date(ts * 1000);
    return [
      date.getFullYear(),
      String(date.getMonth() + 1).padStart(2, "0"),
      String(date.getDate()).padStart(2, "0"),
    ].join("-");
  };

  const senderEntries: [string, string][] = [];
  for (const env of inboxEnvelopes) {
    for (const mid of parseMessageIds(env.message_id)) {
      const ts = parseTimestamp(env.date);
      if (ts !== null) inboxByMid.set(mid, ts);
    }
    const { name, address } = parseAddress(env.from ?? "");
    if (address) senderEntries.push([name, address]);
    const day = dayOf(env);
    if (day) {
      const entry = daily.get(day) ?? { received: 0, sent: 0 };
      entry.received++;
      daily.set(day, entry);
    }
  }

  const recipientEntries: [string, string][] = [];
  const responseHours: number[] = [];
  for (const env of sentEnvelopes) {
    for (const pair of env.to?.split(",") ?? []) {
      const { name, address } = parseAddress(pair);
      if (address) recipientEntries.push([name, address]);
    }
    const day = dayOf(env);
    if (day) {
      const entry = daily.get(day) ?? { received: 0, sent: 0 };
      entry.sent++;
      daily.set(day, entry);
    }
    const irt = parseMessageIds(env.in_reply_to);
    if (irt.length > 0) {
      let origTs = inboxByMid.get(irt[0] as string);
      if (origTs === undefined && store) {
        origTs = store.timestampForMessageId(irt[0] as string) ?? undefined;
      }
      const sentTs = parseTimestamp(env.date);
      if (origTs !== undefined && sentTs !== null && sentTs >= origTs) {
        responseHours.push((sentTs - origTs) / 3600);
      }
    }
  }

  const allEnvs = [...inboxEnvelopes, ...sentEnvelopes];
  const largest = allEnvs
    .filter((e) => e.size)
    .sort((a, b) => (b.size ?? 0) - (a.size ?? 0))
    .slice(0, 5);

  const sortedHours = [...responseHours].sort((a, b) => a - b);
  const mean =
    sortedHours.length > 0
      ? sortedHours.reduce((sum, v) => sum + v, 0) / sortedHours.length
      : null;
  const median =
    sortedHours.length === 0
      ? null
      : sortedHours.length % 2 === 1
        ? (sortedHours[Math.floor(sortedHours.length / 2)] as number)
        : ((sortedHours[sortedHours.length / 2 - 1] as number) +
            (sortedHours[sortedHours.length / 2] as number)) /
          2;

  return {
    days,
    total_received: inboxEnvelopes.length,
    total_sent: sentEnvelopes.length,
    unread_count: inboxEnvelopes.filter((e) => !e.seen).length,
    flagged_count: inboxEnvelopes.filter((e) => e.flagged).length,
    top_senders: topCounter(senderEntries),
    top_recipients: topCounter(recipientEntries),
    daily_trend: [...daily.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([date, counts]) => ({ date, ...counts })),
    avg_response_time_hours: {
      mean: mean === null ? null : Math.round(mean * 100) / 100,
      median: median === null ? null : Math.round(median * 100) / 100,
      samples: responseHours.length,
    },
    pending_replies: store ? store.pendingReplyCount() : null,
    attachment_count: allEnvs.filter((e) => e.has_attachment).length,
    largest_messages: largest.map((e) => ({
      uid: e.uid,
      folder: e.folder,
      subject: e.subject,
      size: e.size,
    })),
    truncated,
  };
}
