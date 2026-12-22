// Port of channels/access_control.py: per-channel whitelist,
// blacklist, and pending-approval store persisted to
// access_control.json under the workspace directory. File format
// is byte-compatible with the Python store (same keys, legacy
// string/list user-map formats parsed on load).
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

export const ACCESS_CONTROL_FILE = "access_control.json";

export interface UserInfo {
  remark: string;
  username: string;
}

export interface PendingEntry {
  user_id: string;
  channel: string;
  timestamp: number;
  first_message: string;
  remark: string;
  username: string;
}

export interface ChannelAcl {
  whitelist: Map<string, UserInfo>;
  blacklist: Map<string, UserInfo>;
  pending: PendingEntry[];
}

export type AclDict = {
  whitelist: Record<string, UserInfo>;
  blacklist: Record<string, UserInfo>;
  pending: PendingEntry[];
};

type JsonObj = Record<string, unknown>;

function parseUserInfo(value: unknown): UserInfo {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const record = value as JsonObj;
    return {
      remark: String(record.remark ?? ""),
      username: String(record.username ?? ""),
    };
  }
  return { remark: value ? String(value) : "", username: "" };
}

function parseUserMap(raw: unknown): Map<string, UserInfo> {
  const result = new Map<string, UserInfo>();
  if (Array.isArray(raw)) {
    for (const item of raw)
      result.set(String(item), { remark: "", username: "" });
    return result;
  }
  if (typeof raw !== "object" || raw === null) return result;
  for (const [key, value] of Object.entries(raw as JsonObj)) {
    result.set(String(key), parseUserInfo(value));
  }
  return result;
}

function parsePending(raw: unknown): PendingEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((entry) => {
    const record = entry as JsonObj;
    if (record.user_id === undefined || record.channel === undefined) {
      throw new Error("pending entry missing user_id/channel");
    }
    return {
      user_id: String(record.user_id),
      channel: String(record.channel),
      timestamp: typeof record.timestamp === "number" ? record.timestamp : 0,
      first_message: String(record.first_message ?? ""),
      remark: String(record.remark ?? ""),
      username: String(record.username ?? ""),
    };
  });
}

function aclToDict(acl: ChannelAcl): AclDict {
  const mapToRecord = (m: Map<string, UserInfo>): Record<string, UserInfo> => {
    const out: Record<string, UserInfo> = {};
    for (const [k, v] of m) out[k] = { remark: v.remark, username: v.username };
    return out;
  };
  return {
    whitelist: mapToRecord(acl.whitelist),
    blacklist: mapToRecord(acl.blacklist),
    pending: acl.pending.map((p) => ({ ...p })),
  };
}

export class AccessControlStore {
  private readonly path: string;
  private data = new Map<string, ChannelAcl>();
  private lastMtimeMs = 0;

  constructor(path: string) {
    this.path = path;
    this.load();
  }

  static forWorkspace(workspaceDir: string): AccessControlStore {
    return new AccessControlStore(join(workspaceDir, ACCESS_CONTROL_FILE));
  }

  filePath(): string {
    return this.path;
  }

  private load(): void {
    if (!existsSync(this.path)) return;
    try {
      this.lastMtimeMs = statSync(this.path).mtimeMs;
      const raw = JSON.parse(readFileSync(this.path, "utf8")) as unknown;
      const parsed = new Map<string, ChannelAcl>();
      if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
        for (const [key, value] of Object.entries(raw as JsonObj)) {
          const record = (value ?? {}) as JsonObj;
          parsed.set(key, {
            whitelist: parseUserMap(record.whitelist ?? {}),
            blacklist: parseUserMap(record.blacklist ?? {}),
            pending: parsePending(record.pending ?? []),
          });
        }
      }
      this.data = parsed;
    } catch (exc) {
      console.error(
        `Failed to load access control data from ${this.path} (${exc instanceof Error ? exc.name : typeof exc})`,
      );
    }
  }

  private reloadIfStale(): void {
    try {
      if (!existsSync(this.path)) return;
      const current = statSync(this.path).mtimeMs;
      if (current > this.lastMtimeMs) this.load();
    } catch {
      // Unreadable between checks; keep in-memory state.
    }
  }

  private save(): boolean {
    try {
      const payload: Record<string, AclDict> = {};
      for (const [k, v] of this.data) payload[k] = aclToDict(v);
      mkdirSync(dirname(this.path), { recursive: true });
      const tmp = `${this.path}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify(payload, null, 2), "utf8");
      renameSync(tmp, this.path);
      this.lastMtimeMs = statSync(this.path).mtimeMs;
      return true;
    } catch (exc) {
      console.error(
        `Failed to save access control data to ${this.path} (${exc instanceof Error ? exc.name : typeof exc})`,
      );
      return false;
    }
  }

  private acl(channel: string): ChannelAcl {
    let existing = this.data.get(channel);
    if (!existing) {
      existing = {
        whitelist: new Map(),
        blacklist: new Map(),
        pending: [],
      };
      this.data.set(channel, existing);
    }
    return existing;
  }

  checkOrAddPending(
    channel: string,
    userId: string,
    firstMessage = "",
    opts: { username?: string } = {},
  ): "allow" | "blocked" | "pending" {
    this.reloadIfStale();
    const acl = this.acl(channel);
    if (acl.whitelist.has(userId)) return "allow";
    if (acl.blacklist.has(userId)) return "blocked";
    const known = acl.pending.some(
      (p) => p.user_id === userId && p.channel === channel,
    );
    if (!known) {
      acl.pending.push({
        user_id: userId,
        channel,
        timestamp: Date.now() / 1000,
        first_message: firstMessage.slice(0, 200),
        remark: "",
        username: opts.username ?? "",
      });
      this.save();
    }
    return "pending";
  }

  isWhitelisted(channel: string, userId: string): boolean {
    this.reloadIfStale();
    return this.acl(channel).whitelist.has(userId);
  }

  isBlacklisted(channel: string, userId: string): boolean {
    this.reloadIfStale();
    return this.acl(channel).blacklist.has(userId);
  }

  getAcl(channel: string): AclDict {
    this.reloadIfStale();
    return aclToDict(this.acl(channel));
  }

  getAllAcls(): Record<string, AclDict> {
    this.reloadIfStale();
    const out: Record<string, AclDict> = {};
    for (const [k, v] of this.data) out[k] = aclToDict(v);
    return out;
  }

  addToWhitelist(
    channel: string,
    userId: string,
    remark = "",
    username = "",
  ): void {
    const acl = this.acl(channel);
    const existing = acl.whitelist.get(userId);
    acl.whitelist.set(userId, {
      remark: remark || existing?.remark || "",
      username: username || existing?.username || "",
    });
    acl.blacklist.delete(userId);
    acl.pending = acl.pending.filter(
      (p) => !(p.user_id === userId && p.channel === channel),
    );
    this.save();
  }

  removeFromWhitelist(channel: string, userId: string): void {
    this.acl(channel).whitelist.delete(userId);
    this.save();
  }

  setWhitelist(channel: string, userIds: string[]): void {
    const acl = this.acl(channel);
    const next = new Map<string, UserInfo>();
    for (const uid of userIds) {
      next.set(uid, acl.whitelist.get(uid) ?? { remark: "", username: "" });
    }
    acl.whitelist = next;
    this.save();
  }

  updateRemark(channel: string, userId: string, remark: string): boolean {
    const acl = this.acl(channel);
    const wl = acl.whitelist.get(userId);
    if (wl) {
      wl.remark = remark;
      this.save();
      return true;
    }
    const bl = acl.blacklist.get(userId);
    if (bl) {
      bl.remark = remark;
      this.save();
      return true;
    }
    return false;
  }

  updateUsername(channel: string, userId: string, username: string): boolean {
    const acl = this.acl(channel);
    let found = false;
    const wl = acl.whitelist.get(userId);
    if (wl) {
      wl.username = username;
      found = true;
    }
    const bl = acl.blacklist.get(userId);
    if (bl) {
      bl.username = username;
      found = true;
    }
    for (const entry of acl.pending) {
      if (entry.user_id === userId && entry.channel === channel) {
        entry.username = username;
        found = true;
      }
    }
    if (!found) return false;
    this.save();
    return true;
  }

  addToBlacklist(
    channel: string,
    userId: string,
    remark = "",
    username = "",
  ): void {
    const acl = this.acl(channel);
    const existing = acl.blacklist.get(userId);
    acl.blacklist.set(userId, {
      remark: remark || existing?.remark || "",
      username: username || existing?.username || "",
    });
    acl.whitelist.delete(userId);
    acl.pending = acl.pending.filter(
      (p) => !(p.user_id === userId && p.channel === channel),
    );
    this.save();
  }

  removeFromBlacklist(channel: string, userId: string): void {
    this.acl(channel).blacklist.delete(userId);
    this.save();
  }

  setBlacklist(channel: string, userIds: string[]): void {
    const acl = this.acl(channel);
    const next = new Map<string, UserInfo>();
    for (const uid of userIds) {
      next.set(uid, acl.blacklist.get(uid) ?? { remark: "", username: "" });
    }
    acl.blacklist = next;
    this.save();
  }

  addPending(
    channel: string,
    userId: string,
    firstMessage = "",
    username = "",
  ): void {
    const acl = this.acl(channel);
    const known = acl.pending.some(
      (p) => p.user_id === userId && p.channel === channel,
    );
    if (known) return;
    acl.pending.push({
      user_id: userId,
      channel,
      timestamp: Date.now() / 1000,
      first_message: firstMessage.slice(0, 200),
      remark: "",
      username,
    });
    this.save();
  }

  getAllPending(): PendingEntry[] {
    const result: PendingEntry[] = [];
    for (const acl of this.data.values()) {
      result.push(...acl.pending.map((p) => ({ ...p })));
    }
    result.sort((a, b) => b.timestamp - a.timestamp);
    return result;
  }

  updatePendingRemark(
    channel: string,
    userId: string,
    remark: string,
  ): boolean {
    const acl = this.acl(channel);
    for (const entry of acl.pending) {
      if (entry.user_id === userId && entry.channel === channel) {
        entry.remark = remark;
        this.save();
        return true;
      }
    }
    return false;
  }

  approvePending(channel: string, userId: string, remark = ""): boolean {
    return this.settlePending(channel, userId, remark, "whitelist");
  }

  denyPending(channel: string, userId: string, remark = ""): boolean {
    return this.settlePending(channel, userId, remark, "blacklist");
  }

  private settlePending(
    channel: string,
    userId: string,
    remark: string,
    target: "whitelist" | "blacklist",
  ): boolean {
    const acl = this.acl(channel);
    let effectiveRemark = remark;
    let username = "";
    for (const entry of acl.pending) {
      if (entry.user_id === userId && entry.channel === channel) {
        if (!effectiveRemark) effectiveRemark = entry.remark;
        username = entry.username;
        break;
      }
    }
    acl.pending = acl.pending.filter(
      (p) => !(p.user_id === userId && p.channel === channel),
    );
    acl[target].set(userId, { remark: effectiveRemark, username });
    acl[target === "whitelist" ? "blacklist" : "whitelist"].delete(userId);
    this.save();
    return true;
  }

  dismissPending(channel: string, userId: string): boolean {
    const acl = this.acl(channel);
    const before = acl.pending.length;
    acl.pending = acl.pending.filter(
      (p) => !(p.user_id === userId && p.channel === channel),
    );
    if (acl.pending.length < before) {
      this.save();
      return true;
    }
    return false;
  }

  importAllowFrom(channel: string, allowFrom: Set<string>): void {
    if (!allowFrom.size) return;
    const acl = this.acl(channel);
    for (const uid of allowFrom) {
      if (!acl.whitelist.has(uid)) {
        acl.whitelist.set(uid, { remark: "", username: "" });
      }
    }
    if (!this.save()) {
      throw new Error(
        `Failed to persist access control migration to ${this.path}`,
      );
    }
    console.info(
      `Imported ${allowFrom.size} allow_from entries to whitelist for channel ${channel}`,
    );
  }
}

const storesByWorkspace = new Map<string, AccessControlStore>();

export function accessControlStoreForWorkspace(
  workspaceDir: string,
): AccessControlStore {
  const abs = join(workspaceDir);
  let store = storesByWorkspace.get(abs);
  if (!store) {
    store = AccessControlStore.forWorkspace(abs);
    storesByWorkspace.set(abs, store);
  }
  return store;
}
