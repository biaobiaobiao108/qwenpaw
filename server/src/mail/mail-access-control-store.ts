// Port of app/mail/mail_access_control.py. Synchronous file store
// like Python; the path is injected (Python defaults to
// WORKING_DIR/mail_access_control.json, routes pass per-workspace).
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

export const MAIL_ACCESS_CONTROL_FILE = "mail_access_control.json";

const DOMAIN_RE =
  /^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)+$/;
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

function sliceCp(value: string, max: number): string {
  const chars = Array.from(value);
  return chars.length <= max ? value : chars.slice(0, max).join("");
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function strValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value);
}

function intValue(value: unknown): number {
  const num =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : Number.NaN;
  return Number.isFinite(num) ? Math.trunc(num) : 0;
}

function floatValue(value: unknown): number {
  const num =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : Number.NaN;
  return Number.isFinite(num) ? num : 0;
}

export interface MailMessageRecord {
  display_name: string;
  subject: string;
  body_preview: string;
  timestamp: number;
  uid: number;
  date: string;
}

export class MailPendingEntry {
  sender_address: string;
  agent_id: string;
  display_name: string;
  subject: string;
  body_preview: string;
  timestamp: number;
  remark: string;
  uid: number;
  date: string;
  messages: MailMessageRecord[] = [];

  constructor(args: {
    sender_address: string;
    agent_id: string;
    display_name?: string;
    subject?: string;
    body_preview?: string;
    timestamp?: number;
    remark?: string;
    uid?: number;
    date?: string;
    messages?: Array<Record<string, unknown>> | null;
  }) {
    this.sender_address = args.sender_address;
    this.agent_id = args.agent_id;
    this.display_name = args.display_name ?? "";
    this.subject = args.subject ?? "";
    this.body_preview = args.body_preview ?? "";
    this.timestamp = args.timestamp ?? 0;
    this.remark = args.remark ?? "";
    this.uid = args.uid ?? 0;
    this.date = args.date ?? "";
    if (args.messages) {
      for (const message of args.messages) {
        if (message !== null && typeof message === "object")
          this.appendMessageDict(message);
      }
    }
    if (this.messages.length === 0) {
      // Backward compatibility: legacy entries stored only one message
      // in the sender-level fields.
      this.appendMessage({
        display_name: this.display_name,
        subject: this.subject,
        body_preview: this.body_preview,
        uid: this.uid,
        date: this.date,
        timestamp: this.timestamp,
      });
    }
  }

  private appendMessageDict(message: Record<string, unknown>): boolean {
    return this.appendMessage({
      display_name: strValue(message["display_name"]),
      subject: strValue(message["subject"]),
      body_preview: strValue(message["body_preview"]),
      uid: intValue(message["uid"]),
      date: strValue(message["date"]),
      timestamp: floatValue(message["timestamp"]),
    });
  }

  appendMessage(args: {
    display_name?: string;
    subject?: string;
    body_preview?: string;
    uid?: number;
    date?: string;
    timestamp?: number;
  }): boolean {
    const {
      display_name = "",
      subject = "",
      body_preview = "",
      uid = 0,
      date = "",
      timestamp = 0,
    } = args;
    if (uid && this.messages.some((m) => m.uid === uid)) return false;
    if (!uid) {
      const identity = [subject, date, body_preview];
      const dup = this.messages.some(
        (m) =>
          [m.subject, m.date, m.body_preview].join("\u0000") ===
          identity.join("\u0000"),
      );
      if (dup) return false;
    }
    this.messages.push({
      display_name: sliceCp(display_name, 200),
      subject: sliceCp(subject, 200),
      body_preview: sliceCp(body_preview, 500),
      timestamp: timestamp || Date.now() / 1000,
      uid,
      date,
    });
    return true;
  }

  mergeFrom(other: MailPendingEntry): void {
    for (const message of other.messages)
      this.appendMessageDict(message as unknown as Record<string, unknown>);
  }

  toDict(): Record<string, unknown> {
    return {
      sender_address: this.sender_address,
      agent_id: this.agent_id,
      display_name: this.display_name,
      subject: this.subject,
      body_preview: this.body_preview,
      timestamp: this.timestamp,
      remark: this.remark,
      uid: this.uid,
      date: this.date,
      messages: this.messages.map((m) => ({ ...m })),
    };
  }

  static fromDict(data: Record<string, unknown>): MailPendingEntry {
    return new MailPendingEntry({
      sender_address: strValue(data["sender_address"]),
      agent_id: strValue(data["agent_id"]),
      display_name: strValue(data["display_name"]),
      subject: strValue(data["subject"]),
      body_preview: strValue(data["body_preview"]),
      timestamp: floatValue(data["timestamp"]),
      remark: strValue(data["remark"]),
      uid: intValue(data["uid"]),
      date: strValue(data["date"]),
      messages: Array.isArray(data["messages"])
        ? (data["messages"] as Array<Record<string, unknown>>)
        : null,
    });
  }
}

export class MailUserInfo {
  remark: string;
  display_name: string;
  constructor(remark = "", display_name = "") {
    this.remark = remark;
    this.display_name = display_name;
  }
  toDict(): Record<string, string> {
    return { remark: this.remark, display_name: this.display_name };
  }
  static fromDict(data: unknown): MailUserInfo {
    if (data !== null && typeof data === "object" && !Array.isArray(data)) {
      const rec = data as Record<string, unknown>;
      return new MailUserInfo(
        strValue(rec["remark"]),
        strValue(rec["display_name"]),
      );
    }
    return new MailUserInfo(data ? String(data) : "");
  }
}

export class AgentMailAcl {
  whitelist: Map<string, MailUserInfo> = new Map();
  blacklist: Map<string, MailUserInfo> = new Map();
  pending: MailPendingEntry[] = [];
  approved_replay: MailPendingEntry[] = [];

  toDict(): Record<string, unknown> {
    const dumpList = (list: Map<string, MailUserInfo>) => {
      const out: Record<string, unknown> = {};
      for (const [k, v] of list) out[k] = v.toDict();
      return out;
    };
    return {
      whitelist: dumpList(this.whitelist),
      blacklist: dumpList(this.blacklist),
      pending: this.pending.map((p) => p.toDict()),
      approved_replay: this.approved_replay.map((p) => p.toDict()),
    };
  }

  static fromDict(data: Record<string, unknown>): AgentMailAcl {
    const acl = new AgentMailAcl();
    const loadList = (key: string): Map<string, MailUserInfo> => {
      const out = new Map<string, MailUserInfo>();
      const raw = asRecord(data[key]);
      for (const [k, v] of Object.entries(raw))
        out.set(k, MailUserInfo.fromDict(v));
      return out;
    };
    acl.whitelist = loadList("whitelist");
    acl.blacklist = loadList("blacklist");
    const toEntries = (key: string): MailPendingEntry[] =>
      Array.isArray(data[key])
        ? (data[key] as unknown[]).map((p) =>
            MailPendingEntry.fromDict(asRecord(p)),
          )
        : [];
    let pending = toEntries("pending");
    const approvedReplay = toEntries("approved_replay");

    // Migrate files written by the old approval flow: an approved sender
    // retained in pending moves to the durable replay outbox.
    const visiblePending: MailPendingEntry[] = [];
    for (const entry of pending) {
      if (acl.whitelist.has(entry.sender_address)) {
        if (!entry.messages.some((m) => m.uid)) continue;
        const existing = approvedReplay.find(
          (item) => item.sender_address === entry.sender_address,
        );
        if (!existing) approvedReplay.push(entry);
        else existing.mergeFrom(entry);
      } else {
        visiblePending.push(entry);
      }
    }
    pending = visiblePending;
    acl.pending = pending;
    acl.approved_replay = approvedReplay;
    return acl;
  }
}

export function validateWildcardAddress(address: string): void {
  if (!address.startsWith("*@")) return;
  const domain = address.slice(2);
  if (!domain || domain === "*") {
    throw new Error(
      `Invalid wildcard address '${address}': domain must be a valid domain name, '*@*' is not allowed.`,
    );
  }
  if (!DOMAIN_RE.test(domain)) {
    throw new Error(
      `Invalid wildcard address '${address}': '${domain}' is not a valid domain format.`,
    );
  }
}

export class MailAccessControlStore {
  static readonly MAX_PENDING = 500;
  private readonly path: string;
  private data: Map<string, AgentMailAcl> = new Map();
  private lastMtime = 0;
  private domainWhitelist: Map<string, Set<string>> = new Map();
  private domainBlacklist: Map<string, Set<string>> = new Map();

  constructor(path: string) {
    this.path = path;
    this.load();
  }

  private load(): void {
    if (!existsSync(this.path)) return;
    try {
      const mtime = statSync(this.path).mtimeMs / 1000;
      const raw = JSON.parse(readFileSync(this.path, "utf8")) as unknown;
      if (raw === null || typeof raw !== "object" || Array.isArray(raw))
        throw new Error("mail access control file is not an object");
      const next = new Map<string, AgentMailAcl>();
      for (const [k, v] of Object.entries(raw as Record<string, unknown>))
        next.set(k, AgentMailAcl.fromDict(asRecord(v)));
      this.data = next;
      this.rebuildDomainSets();
      // Only remember mtime after a successful parse so a corrupted
      // file keeps triggering reload attempts once repaired.
      this.lastMtime = mtime;
    } catch (exc) {
      console.error(
        `Failed to load mail access control data from ${this.path}: ${exc instanceof Error ? exc.message : String(exc)}`,
      );
    }
  }

  private reloadIfStale(): void {
    try {
      if (!existsSync(this.path)) return;
      const current = statSync(this.path).mtimeMs / 1000;
      if (current > this.lastMtime) this.load();
    } catch {
      void 0;
    }
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      const payload: Record<string, unknown> = {};
      for (const [k, v] of this.data) payload[k] = v.toDict();
      const tmp = `${this.path}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify(payload, null, 2), "utf8");
      renameSync(tmp, this.path);
      this.lastMtime = statSync(this.path).mtimeMs / 1000;
      this.rebuildDomainSets();
    } catch (exc) {
      console.error(
        `Failed to save mail access control data to ${this.path}: ${exc instanceof Error ? exc.message : String(exc)}`,
      );
      // Roll back the in-memory snapshot so a retry cannot observe an
      // unsaved entry as durable.
      this.data = new Map();
      this.domainWhitelist = new Map();
      this.domainBlacklist = new Map();
      this.lastMtime = 0;
      this.load();
      throw new Error(
        `Could not persist mail access control data to ${this.path}`,
        { cause: exc },
      );
    }
  }

  private acl(agentId: string): AgentMailAcl {
    let existing = this.data.get(agentId);
    if (!existing) {
      existing = new AgentMailAcl();
      this.data.set(agentId, existing);
    }
    return existing;
  }

  private rebuildDomainSets(): void {
    const dw = new Map<string, Set<string>>();
    const db = new Map<string, Set<string>>();
    for (const [agentId, acl] of this.data) {
      const wset = new Set<string>();
      for (const addr of acl.whitelist.keys())
        if (addr.startsWith("*@")) wset.add(addr.slice(2).toLowerCase());
      if (wset.size) dw.set(agentId, wset);
      const bset = new Set<string>();
      for (const addr of acl.blacklist.keys())
        if (addr.startsWith("*@")) bset.add(addr.slice(2).toLowerCase());
      if (bset.size) db.set(agentId, bset);
    }
    this.domainWhitelist = dw;
    this.domainBlacklist = db;
  }

  checkSender(agentId: string, senderEmail: string): string {
    this.reloadIfStale();
    const acl = this.data.get(agentId);
    if (!acl) return "unknown";
    const senderLower = senderEmail.toLowerCase().trim();
    if (acl.whitelist.has(senderLower)) return "allow";
    if (acl.blacklist.has(senderLower)) return "deny";
    const domain = MailAccessControlStore.extractDomain(senderLower);
    if (domain) {
      const wset = this.domainWhitelist.get(agentId);
      if (wset?.has(domain)) return "allow";
      const bset = this.domainBlacklist.get(agentId);
      if (bset?.has(domain)) return "deny";
    }
    if (acl.pending.some((e) => e.sender_address === senderLower))
      return "pending";
    return "unknown";
  }

  static extractDomain(email: string): string {
    const at = email.lastIndexOf("@");
    return at < 0 ? "" : email.slice(at + 1);
  }

  getAcl(agentId: string): Record<string, unknown> {
    this.reloadIfStale();
    return this.acl(agentId).toDict();
  }

  getAllAcls(): Record<string, Record<string, unknown>> {
    this.reloadIfStale();
    const out: Record<string, Record<string, unknown>> = {};
    for (const [k, v] of this.data) out[k] = v.toDict();
    return out;
  }

  private validateWildcard(address: string): void {
    validateWildcardAddress(address);
  }

  addToWhitelist(
    agentId: string,
    address: string,
    remark = "",
    displayName = "",
  ): void {
    this.addManyToWhitelist(agentId, [[address, remark, displayName]]);
  }

  addManyToWhitelist(
    agentId: string,
    entries: Array<[string, string, string]>,
  ): number {
    const normalized: Array<[string, string, string]> = [];
    for (const [addressRaw, remark, displayName] of entries) {
      const address = addressRaw.toLowerCase().trim();
      this.validateWildcard(address);
      normalized.push([address, remark, displayName]);
    }
    if (normalized.length === 0) return 0;
    this.reloadIfStale();
    const acl = this.acl(agentId);
    for (const [address, remark, displayName] of normalized) {
      const existing = acl.whitelist.get(address);
      acl.whitelist.set(
        address,
        new MailUserInfo(
          remark || (existing ? existing.remark : ""),
          displayName || (existing ? existing.display_name : ""),
        ),
      );
      acl.blacklist.delete(address);
      acl.pending = acl.pending.filter((p) => p.sender_address !== address);
    }
    this.save();
    return normalized.length;
  }

  removeFromWhitelist(agentId: string, address: string): void {
    this.removeManyFromWhitelist(agentId, [address]);
  }

  removeManyFromWhitelist(agentId: string, addresses: string[]): number {
    const normalized = addresses.map((a) => a.toLowerCase().trim());
    if (normalized.length === 0) return 0;
    this.reloadIfStale();
    const acl = this.acl(agentId);
    for (const address of normalized) acl.whitelist.delete(address);
    this.save();
    return normalized.length;
  }

  addToBlacklist(
    agentId: string,
    address: string,
    remark = "",
    displayName = "",
  ): void {
    this.addManyToBlacklist(agentId, [[address, remark, displayName]]);
  }

  addManyToBlacklist(
    agentId: string,
    entries: Array<[string, string, string]>,
  ): number {
    const normalized: Array<[string, string, string]> = [];
    for (const [addressRaw, remark, displayName] of entries) {
      const address = addressRaw.toLowerCase().trim();
      this.validateWildcard(address);
      normalized.push([address, remark, displayName]);
    }
    if (normalized.length === 0) return 0;
    this.reloadIfStale();
    const acl = this.acl(agentId);
    for (const [address, remark, displayName] of normalized) {
      const existing = acl.blacklist.get(address);
      acl.blacklist.set(
        address,
        new MailUserInfo(
          remark || (existing ? existing.remark : ""),
          displayName || (existing ? existing.display_name : ""),
        ),
      );
      acl.whitelist.delete(address);
      acl.pending = acl.pending.filter((p) => p.sender_address !== address);
      acl.approved_replay = acl.approved_replay.filter(
        (p) => p.sender_address !== address,
      );
    }
    this.save();
    return normalized.length;
  }

  removeFromBlacklist(agentId: string, address: string): void {
    this.removeManyFromBlacklist(agentId, [address]);
  }

  removeManyFromBlacklist(agentId: string, addresses: string[]): number {
    const normalized = addresses.map((a) => a.toLowerCase().trim());
    if (normalized.length === 0) return 0;
    this.reloadIfStale();
    const acl = this.acl(agentId);
    for (const address of normalized) acl.blacklist.delete(address);
    this.save();
    return normalized.length;
  }

  addPending(
    agentId: string,
    senderAddressRaw: string,
    args: {
      displayName?: string;
      subject?: string;
      bodyPreview?: string;
      uid?: number;
      date?: string;
    } = {},
  ): void {
    const senderAddress = senderAddressRaw.toLowerCase().trim();
    const {
      displayName = "",
      subject = "",
      bodyPreview = "",
      uid = 0,
      date = "",
    } = args;
    this.reloadIfStale();
    const acl = this.acl(agentId);
    for (const existing of acl.pending) {
      if (existing.sender_address === senderAddress) {
        if (
          existing.appendMessage({
            display_name: displayName,
            subject,
            body_preview: bodyPreview,
            uid,
            date,
          })
        )
          this.save();
        return;
      }
    }
    if (acl.pending.length >= MailAccessControlStore.MAX_PENDING) {
      acl.pending.sort((a, b) => a.timestamp - b.timestamp);
      acl.pending.shift();
    }
    acl.pending.push(
      new MailPendingEntry({
        sender_address: senderAddress,
        agent_id: agentId,
        display_name: sliceCp(displayName, 200),
        subject: sliceCp(subject, 200),
        body_preview: sliceCp(bodyPreview, 500),
        timestamp: Date.now() / 1000,
        uid,
        date,
      }),
    );
    this.save();
  }

  getPendingEntry(
    agentId: string,
    senderAddressRaw: string,
  ): Record<string, unknown> | null {
    const senderAddress = senderAddressRaw.toLowerCase().trim();
    this.reloadIfStale();
    for (const entry of this.acl(agentId).pending) {
      if (entry.sender_address === senderAddress) return entry.toDict();
    }
    return null;
  }

  getAllPending(): Array<Record<string, unknown>> {
    this.reloadIfStale();
    const result: Array<Record<string, unknown>> = [];
    for (const acl of this.data.values())
      for (const p of acl.pending) result.push(p.toDict());
    result.sort(
      (a, b) => Number(b["timestamp"] ?? 0) - Number(a["timestamp"] ?? 0),
    );
    return result;
  }

  getPendingCount(): number {
    this.reloadIfStale();
    let total = 0;
    for (const acl of this.data.values()) total += acl.pending.length;
    return total;
  }

  approvePending(agentId: string, senderAddress: string, remark = ""): boolean {
    this.approveMany(agentId, [[senderAddress, remark]]);
    return true;
  }

  approveMany(
    agentId: string,
    entries: Array<[string, string]>,
  ): Array<Record<string, unknown> | null> {
    const normalized = entries.map(
      ([addr, remark]) =>
        [addr.toLowerCase().trim(), remark] as [string, string],
    );
    if (normalized.length === 0) return [];
    const snapshots: Array<Record<string, unknown> | null> = [];
    this.reloadIfStale();
    const acl = this.acl(agentId);
    for (const [senderAddress, remarkRaw] of normalized) {
      let effectiveRemark = remarkRaw;
      let displayName = "";
      const pendingEntry = acl.pending.find(
        (item) => item.sender_address === senderAddress,
      );
      snapshots.push(pendingEntry ? pendingEntry.toDict() : null);
      if (pendingEntry) {
        if (!effectiveRemark) effectiveRemark = pendingEntry.remark;
        displayName = pendingEntry.display_name;
        if (pendingEntry.messages.some((m) => m.uid)) {
          const existingReplay = acl.approved_replay.find(
            (item) => item.sender_address === senderAddress,
          );
          if (!existingReplay) acl.approved_replay.push(pendingEntry);
          else existingReplay.mergeFrom(pendingEntry);
        }
      }
      acl.pending = acl.pending.filter(
        (item) => item.sender_address !== senderAddress,
      );
      acl.whitelist.set(
        senderAddress,
        new MailUserInfo(effectiveRemark, displayName),
      );
      acl.blacklist.delete(senderAddress);
    }
    this.save();
    return snapshots;
  }

  getApprovedReplay(agentId: string): Array<Record<string, unknown>> {
    this.reloadIfStale();
    return this.acl(agentId).approved_replay.map((e) => e.toDict());
  }

  ackApprovedReplayMessages(
    agentId: string,
    senderAddressRaw: string,
    uids: number[],
  ): number {
    const senderAddress = senderAddressRaw.toLowerCase().trim();
    const acknowledged = new Set(
      uids.filter((u) => u).map((u) => Math.trunc(u)),
    );
    if (acknowledged.size === 0) return 0;
    this.reloadIfStale();
    const acl = this.acl(agentId);
    let removed = 0;
    for (const replayEntry of [...acl.approved_replay]) {
      if (replayEntry.sender_address !== senderAddress) continue;
      const before = replayEntry.messages.length;
      replayEntry.messages = replayEntry.messages.filter(
        (m) => !acknowledged.has(m.uid),
      );
      removed = before - replayEntry.messages.length;
      if (replayEntry.messages.length === 0) {
        acl.approved_replay = acl.approved_replay.filter(
          (item) => item !== replayEntry,
        );
      } else {
        const first = replayEntry.messages[0]!;
        replayEntry.display_name = first.display_name;
        replayEntry.subject = first.subject;
        replayEntry.body_preview = first.body_preview;
        replayEntry.timestamp = first.timestamp;
        replayEntry.uid = first.uid;
        replayEntry.date = first.date;
      }
      break;
    }
    if (removed) this.save();
    return removed;
  }

  denyPending(agentId: string, senderAddress: string, remark = ""): boolean {
    this.denyMany(agentId, [[senderAddress, remark]]);
    return true;
  }

  denyMany(agentId: string, entries: Array<[string, string]>): number {
    const normalized = entries.map(
      ([addr, remark]) =>
        [addr.toLowerCase().trim(), remark] as [string, string],
    );
    if (normalized.length === 0) return 0;
    this.reloadIfStale();
    const acl = this.acl(agentId);
    for (const [senderAddress, remarkRaw] of normalized) {
      let effectiveRemark = remarkRaw;
      let displayName = "";
      const pendingEntry = acl.pending.find(
        (item) => item.sender_address === senderAddress,
      );
      if (pendingEntry) {
        if (!effectiveRemark) effectiveRemark = pendingEntry.remark;
        displayName = pendingEntry.display_name;
      }
      acl.pending = acl.pending.filter(
        (item) => item.sender_address !== senderAddress,
      );
      acl.approved_replay = acl.approved_replay.filter(
        (item) => item.sender_address !== senderAddress,
      );
      acl.blacklist.set(
        senderAddress,
        new MailUserInfo(effectiveRemark, displayName),
      );
      acl.whitelist.delete(senderAddress);
    }
    this.save();
    return normalized.length;
  }

  dismissPending(agentId: string, senderAddress: string): boolean {
    return this.dismissMany(agentId, [senderAddress]) > 0;
  }

  dismissMany(agentId: string, senderAddresses: string[]): number {
    const normalized = senderAddresses.map((a) => a.toLowerCase().trim());
    if (normalized.length === 0) return 0;
    this.reloadIfStale();
    const acl = this.acl(agentId);
    const before = acl.pending.length;
    const drop = new Set(normalized);
    acl.pending = acl.pending.filter((p) => !drop.has(p.sender_address));
    const removed = before - acl.pending.length;
    if (removed) this.save();
    return removed;
  }

  updatePendingRemark(
    agentId: string,
    senderAddressRaw: string,
    remark: string,
  ): boolean {
    const senderAddress = senderAddressRaw.toLowerCase().trim();
    this.reloadIfStale();
    const acl = this.acl(agentId);
    for (const entry of acl.pending) {
      if (entry.sender_address === senderAddress) {
        entry.remark = remark;
        this.save();
        return true;
      }
    }
    return false;
  }

  updateRemark(agentId: string, addressRaw: string, remark: string): boolean {
    const address = addressRaw.toLowerCase().trim();
    this.reloadIfStale();
    const acl = this.acl(agentId);
    const white = acl.whitelist.get(address);
    if (white) {
      white.remark = remark;
      this.save();
      return true;
    }
    const black = acl.blacklist.get(address);
    if (black) {
      black.remark = remark;
      this.save();
      return true;
    }
    return false;
  }
}

export function validateAclAddress(addressRaw: string): void {
  const address = (addressRaw || "").toLowerCase().trim();
  if (address.startsWith("*@")) {
    validateWildcardAddress(address);
    return;
  }
  if (!EMAIL_RE.test(address)) {
    throw new Error(
      `Invalid email address '${address}': expected 'user@domain' or a '*@domain' wildcard.`,
    );
  }
}

const stores = new Map<string, MailAccessControlStore>();

export function getMailAccessControlStore(
  workspaceDir: string,
): MailAccessControlStore {
  let key: string;
  try {
    key = realpathSync(workspaceDir);
  } catch {
    key = resolve(workspaceDir);
  }
  let existing = stores.get(key);
  if (!existing) {
    existing = new MailAccessControlStore(join(key, MAIL_ACCESS_CONTROL_FILE));
    stores.set(key, existing);
  }
  return existing;
}
