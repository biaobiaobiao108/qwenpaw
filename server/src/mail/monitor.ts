// Port of app/mail/monitor.py MailMonitorService + wake path.
// Python runs the IMAP loop on a worker thread and bridges async
// work through the event loop; TS is async-native, so the loop is
// a single promise chain with an epoch-based stop (no threads,
// no submission futures). IDLE waits use the mail package's
// idleWait; servers without IDLE degrade to NOOP polling, and
// three consecutive IDLE failures degrade to polling permanently
// for this run, matching Python.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ImapConnection } from "qwenpawmail-mcp/src/imap-connection.ts";
import {
  checkResponse,
  moveMessageOnConnection,
} from "qwenpawmail-mcp/src/imap-ops.ts";
import {
  providerForEmail,
  providerForImapHost,
  FULL_CAPS,
  type ProviderCapabilities,
} from "qwenpawmail-mcp/src/providers.ts";
import { encodeFolder } from "qwenpawmail-mcp/src/utf7.ts";
import type { MailAccessControlStore } from "./mail-access-control-store.ts";
import { MailProcessingGuard } from "./processing-guard.ts";
import {
  authenticatedSenderFromHeaders,
  buildWakePrompt,
  buildWakeTrace,
  extractBodyPreview,
  finalTextFromDelta,
  headersFromRaw,
  mailLoginAddress,
  matchRules,
  replayUid,
  resolveAclSender,
  resolveIdleTimeout,
  resolveImapHost,
  shouldWakeAgent,
  truncateText,
  WAKE_BODY_MAX_CHARS,
  BODY_FETCH_MAX_BYTES,
  NETEASE_DOMAINS,
  NETEASE_PROVIDERS,
  type MailCredential,
  type PushConfig,
  type WakeDeltaMessage,
} from "./monitor-core.ts";

const BACKOFF_INITIAL_SECONDS = 2.0;
const BACKOFF_MAX_SECONDS = 60.0;
const MAX_IDLE_FAILURES = 3;
const MAX_DELIVERY_FAILURES = 100;
const WAKE_TIMEOUT_SECONDS = 600;
const IDLE_COMMAND_ARGS =
  '("name" "qwenpawmail-mcp" "version" "0.1.0" "vendor" "qwenpaw")';

export interface MailMonitorDeps {
  agentId: string;
  workspaceDir: string;
  credential: MailCredential;
  push: PushConfig;
  aclStore: MailAccessControlStore;
  appendInboxEvent(args: {
    eventType: string;
    status: string;
    severity?: string;
    title: string;
    body: string;
    payload?: Record<string, unknown>;
  }): Promise<unknown>;
  streamQuery(req: Record<string, unknown>): AsyncIterable<unknown>;
  readSessionDelta(): Promise<WakeDeltaMessage[]>;
  deactivateF1ForSession?: ((sessionId: string) => void) | undefined;
  connectFactory?: (host: string, port: number) => Promise<ImapConnection>;
}

export interface DeliveryFailure {
  uid: number;
  sender: string;
  subject: string;
  date: string;
  attempts: number;
  error: string;
  updated_at: number;
  notified: boolean;
}

interface Envelope {
  sender: string;
  returnPath: string;
  authenticatedSender: string;
  subject: string;
  date: string;
}

class MailProcessingPaused extends Error {
  constructor() {
    super("mail processing paused");
    this.name = "MailProcessingPaused";
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_resolve, reject) => {
      setTimeout(
        () =>
          reject(Object.assign(new Error("timeout"), { name: "TimeoutError" })),
        ms,
      );
    }),
  ]);
}

export class MailMonitorService {
  readonly agentId: string;
  readonly emailAddress: string;
  readonly host: string | null;
  readonly domain: string;
  readonly provider: string;
  readonly idleTimeoutSeconds: number;
  private readonly deps: MailMonitorDeps;
  private readonly aclStore: MailAccessControlStore;
  private readonly moveCapabilities: ProviderCapabilities;
  private readonly mailboxFingerprint: string;
  private readonly stateDir: string;
  private readonly statePath: string;
  private readonly guard: MailProcessingGuard;
  private lastUid: number | null = null;
  private storedUidvalidity: number | null = null;
  private currentUidvalidity: number | null = null;
  private storedFingerprint: string | null = null;
  private deliveryFailures = new Map<number, DeliveryFailure>();
  private epoch = 0;
  private loopPromise: Promise<void> | null = null;
  private replayPromise: Promise<void> | null = null;
  private replayGeneration = 0;
  private wakeChain: Promise<unknown> = Promise.resolve();
  private activeConn: ImapConnection | null = null;
  private resumeRequested = false;
  private startedFlag = false;

  constructor(deps: MailMonitorDeps) {
    this.deps = deps;
    this.agentId = deps.agentId;
    this.aclStore = deps.aclStore;
    const cred = deps.credential;
    this.emailAddress = mailLoginAddress(cred.name, cred.domain);
    this.domain = (cred.domain || "").trim().toLowerCase();
    this.provider = (cred.provider || "").trim().toLowerCase();
    this.host = resolveImapHost(this.domain, this.provider);
    const profile =
      providerForEmail(this.emailAddress) ??
      providerForImapHost(this.host ?? "");
    this.moveCapabilities = profile?.capabilities ?? FULL_CAPS;
    const mailboxKey = `${this.emailAddress.trim().toLowerCase()}\0${(this.host ?? "").toLowerCase()}`;
    this.mailboxFingerprint = createHash("sha256")
      .update(mailboxKey, "utf8")
      .digest("hex");
    this.idleTimeoutSeconds = resolveIdleTimeout(this.domain, this.provider);
    this.stateDir = join(deps.workspaceDir, "mail_state");
    this.statePath = join(this.stateDir, "monitor.json");
    this.guard = new MailProcessingGuard(
      join(this.stateDir, "processing_guard.json"),
      this.mailboxFingerprint,
    );
  }

  get push(): PushConfig {
    return this.deps.push;
  }

  get running(): boolean {
    return this.loopPromise !== null;
  }

  async start(): Promise<void> {
    if (this.push.mode === "off") return;
    if (this.host === null) {
      console.warn(
        `mail monitor for agent ${this.agentId} skipped: unsupported mail domain '${this.domain}'`,
      );
      return;
    }
    if (!this.deps.credential.authCode) {
      console.info(
        `mail monitor for agent ${this.agentId} skipped: no auth_code`,
      );
      return;
    }
    if (this.loopPromise !== null) return;
    this.loadState();
    this.epoch += 1;
    this.startedFlag = true;
    const epoch = this.epoch;
    const loop = this.runWorker(epoch);
    this.loopPromise = loop;
    const clear = () => {
      if (this.loopPromise === loop) this.loopPromise = null;
    };
    void loop.then(clear, clear);
    this.scheduleApprovedReplay();
    console.info(
      `mail monitor started for agent ${this.agentId} (${this.emailAddress}, mode=${this.push.mode})`,
    );
  }

  async stop(): Promise<void> {
    this.epoch += 1;
    this.startedFlag = false;
    this.resumeRequested = true;
    const conn = this.activeConn;
    if (conn) {
      try {
        conn.destroy();
      } catch {
        // socket already gone
      }
    }
    const loop = this.loopPromise;
    const replay = this.replayPromise;
    this.loopPromise = null;
    this.replayPromise = null;
    const pending = [loop, replay].filter((p) => p !== null);
    if (pending.length > 0) {
      await Promise.race([Promise.allSettled(pending), Bun.sleep(15000)]);
    }
  }

  private loadState(): void {
    let data: unknown;
    try {
      data = JSON.parse(readFileSync(this.statePath, "utf8")) as unknown;
    } catch {
      return;
    }
    if (!isRecord(data)) return;
    const fingerprint = data["mailbox_fingerprint"];
    if (typeof fingerprint === "string" && fingerprint) {
      this.storedFingerprint = fingerprint;
      if (fingerprint !== this.mailboxFingerprint) {
        console.info(
          `mailbox changed for agent ${this.agentId}; resetting UID baseline`,
        );
        return;
      }
    }
    if (typeof data["last_uid"] === "number") {
      this.lastUid = data["last_uid"];
    }
    if (typeof data["uidvalidity"] === "number") {
      this.storedUidvalidity = data["uidvalidity"];
    }
    const failures = data["delivery_failures"];
    if (Array.isArray(failures)) {
      for (const raw of failures.slice(-MAX_DELIVERY_FAILURES)) {
        if (!isRecord(raw)) continue;
        const uid = Number(raw["uid"] ?? 0);
        if (Number.isFinite(uid) && uid > 0) {
          this.deliveryFailures.set(uid, {
            uid,
            sender: String(raw["sender"] ?? ""),
            subject: String(raw["subject"] ?? ""),
            date: String(raw["date"] ?? ""),
            attempts: typeof raw["attempts"] === "number" ? raw["attempts"] : 0,
            error: String(raw["error"] ?? ""),
            updated_at:
              typeof raw["updated_at"] === "number" ? raw["updated_at"] : 0,
            notified: raw["notified"] === true,
          });
        }
      }
    }
  }

  private saveState(): boolean {
    const payload: Record<string, unknown> = {
      last_uid: this.lastUid,
      uidvalidity: this.currentUidvalidity,
      mailbox_fingerprint: this.mailboxFingerprint,
    };
    if (this.deliveryFailures.size > 0) {
      payload["delivery_failures"] = [...this.deliveryFailures.values()].sort(
        (a, b) => a.uid - b.uid,
      );
    }
    try {
      mkdirSync(dirname(this.statePath), { recursive: true });
      const tmp = `${this.statePath}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify(payload, null, 2), "utf8");
      renameSync(tmp, this.statePath);
      return true;
    } catch (err) {
      console.warn(
        `mail monitor could not persist state to ${this.statePath}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  private commitLastUid(uid: number): void {
    const previous = this.lastUid;
    this.lastUid = uid;
    if (this.saveState()) {
      if (previous === null && uid === 0) {
        console.info(
          `mail monitor established empty INBOX baseline for agent ${this.agentId} (UIDVALIDITY ${this.currentUidvalidity})`,
        );
      }
      return;
    }
    this.lastUid = previous;
    throw new Error(`could not persist mail monitor watermark ${uid}`);
  }

  private resetUidBaseline(uid: number): void {
    const previousUid = this.lastUid;
    const previousFailures = this.deliveryFailures;
    this.lastUid = uid;
    this.deliveryFailures = new Map();
    if (this.saveState()) return;
    this.lastUid = previousUid;
    this.deliveryFailures = previousFailures;
    throw new Error(`could not persist reset mail UID baseline ${uid}`);
  }

  private recordDeliveryFailure(
    uid: number,
    envelope: Partial<Envelope>,
    err: unknown,
    advanceWatermark: boolean,
  ): void {
    const previousUid = this.lastUid;
    const previous = this.deliveryFailures.get(uid) ?? null;
    const attempts = (previous?.attempts ?? 0) + 1;
    this.deliveryFailures.set(uid, {
      uid,
      sender: envelope.sender ?? "",
      subject: envelope.subject ?? "",
      date: envelope.date ?? "",
      attempts,
      error: String(err instanceof Error ? err : String(err)).slice(0, 500),
      updated_at: Date.now() / 1000,
      notified: previous?.notified ?? false,
    });
    if (advanceWatermark) this.lastUid = uid;
    if (this.deliveryFailures.size > MAX_DELIVERY_FAILURES) {
      this.lastUid = previousUid;
      if (previous === null) this.deliveryFailures.delete(uid);
      else this.deliveryFailures.set(uid, previous);
      throw new Error("mail delivery retry queue is full");
    }
    if (this.saveState()) return;
    this.lastUid = previousUid;
    if (previous === null) this.deliveryFailures.delete(uid);
    else this.deliveryFailures.set(uid, previous);
    throw new Error(`could not persist retry state for mail uid ${uid}`);
  }

  private clearDeliveryFailure(uid: number): void {
    const previous = this.deliveryFailures.get(uid) ?? null;
    if (previous === null) return;
    this.deliveryFailures.delete(uid);
    if (this.saveState()) return;
    this.deliveryFailures.set(uid, previous);
    throw new Error(`could not acknowledge retried mail uid ${uid}`);
  }

  private async sleepMs(ms: number, epoch: number): Promise<void> {
    const deadline = Date.now() + ms;
    while (this.epoch === epoch) {
      if (this.resumeRequested) {
        this.resumeRequested = false;
        return;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      await Bun.sleep(Math.min(remaining, 200));
    }
  }

  private async connect(): Promise<ImapConnection> {
    if (this.host === null) {
      throw new Error(`no IMAP host for domain '${this.domain}'`);
    }
    const factory =
      this.deps.connectFactory ??
      (async (host: string, port: number) => {
        const conn = new ImapConnection(host, port, { secure: true });
        await conn.connect();
        return conn;
      });
    const conn = await factory(this.host, 993);
    this.activeConn = conn;
    try {
      await conn.login(this.emailAddress, this.deps.credential.authCode);
      if (
        NETEASE_DOMAINS.has(this.domain) ||
        NETEASE_PROVIDERS.has(this.provider)
      ) {
        await conn.sendId(IDLE_COMMAND_ARGS);
      }
      const selected = await this.selectFolder(conn, "INBOX");
      this.currentUidvalidity = selected.uidvalidity;
      this.reconcileUidvalidity();
    } catch (err) {
      await this.closeConn(conn);
      throw err;
    }
    return conn;
  }

  private async closeConn(conn: ImapConnection | null): Promise<void> {
    if (conn === null) return;
    if (this.activeConn === conn) this.activeConn = null;
    try {
      await conn.logout();
    } catch {
      conn.destroy();
    }
  }

  private async selectFolder(
    conn: ImapConnection,
    folder: string,
  ): Promise<{ exists: number; uidvalidity: number | null }> {
    const result = await conn.select(encodeFolder(folder), false);
    checkResponse(result, `SELECT '${folder}'`);
    return {
      exists: result.exists ?? 0,
      uidvalidity: result.uidvalidity,
    };
  }

  private reconcileUidvalidity(): void {
    const legacyState = this.storedFingerprint === null;
    if (this.lastUid !== null) {
      const stored = this.storedUidvalidity;
      const current = this.currentUidvalidity;
      if (stored === null || current === null || stored !== current) {
        console.warn(
          `mail monitor UIDVALIDITY changed for agent ${this.agentId} (${stored} -> ${current}); resetting UID baseline`,
        );
        this.lastUid = null;
        this.deliveryFailures.clear();
      }
    }
    this.storedUidvalidity = this.currentUidvalidity;
    this.storedFingerprint = this.mailboxFingerprint;
    if (legacyState && this.lastUid !== null && !this.saveState()) {
      throw new Error("could not persist mail monitor mailbox identity");
    }
  }

  private async supportsIdle(conn: ImapConnection): Promise<boolean> {
    const result = await conn.capability();
    const text = [result.text, ...result.untagged].join(" ");
    return /(^|\s)IDLE(\s|$)/i.test(text);
  }

  private async runWorker(epoch: number): Promise<void> {
    let backoff = BACKOFF_INITIAL_SECONDS;
    let failures = 0;
    while (this.epoch === epoch) {
      let conn: ImapConnection | null = null;
      try {
        conn = await this.connect();
        if (!(await this.supportsIdle(conn))) {
          console.info(
            `mail server ${this.host} does not advertise IMAP IDLE; polling every ${this.push.pollIntervalSeconds}s for agent ${this.agentId}`,
          );
          await this.pollLoop(epoch, conn);
          return;
        }
        await this.checkNewMessages(conn, epoch);
        while (this.epoch === epoch) {
          const gotExists = await conn.idleWait(
            this.idleTimeoutSeconds * 1000,
            () => this.epoch !== epoch || this.resumeRequested,
          );
          failures = 0;
          backoff = BACKOFF_INITIAL_SECONDS;
          if (this.epoch !== epoch) break;
          if (gotExists) {
            console.debug(
              `mail monitor IDLE got EXISTS for agent ${this.agentId}`,
            );
          }
          await this.checkNewMessages(conn, epoch);
        }
      } catch (err) {
        if (this.epoch !== epoch) break;
        failures += 1;
        console.warn(
          `mail monitor IDLE loop error for agent ${this.agentId} (failure ${failures}/${MAX_IDLE_FAILURES}): ${err instanceof Error ? err.message : String(err)}`,
        );
        if (failures >= MAX_IDLE_FAILURES) {
          await this.closeConn(conn);
          conn = null;
          console.warn(
            `mail monitor for agent ${this.agentId} degrading to polling every ${this.push.pollIntervalSeconds}s`,
          );
          await this.pollLoop(epoch, null);
          return;
        }
        await this.sleepMs(backoff * 1000, epoch);
        backoff = Math.min(backoff * 2, BACKOFF_MAX_SECONDS);
      } finally {
        await this.closeConn(conn);
      }
    }
    console.info(`mail monitor stopped for agent ${this.agentId}`);
  }

  private async pollLoop(
    epoch: number,
    connArg: ImapConnection | null,
  ): Promise<void> {
    const interval = Math.max(
      Math.trunc(this.push.pollIntervalSeconds || 120),
      10,
    );
    const retryCap = Math.min(interval, BACKOFF_MAX_SECONDS);
    let retryDelay = Math.min(BACKOFF_INITIAL_SECONDS, retryCap);
    let conn = connArg;
    while (this.epoch === epoch) {
      let delay = interval;
      try {
        if (conn === null) conn = await this.connect();
        await conn.execute("NOOP");
        await this.checkNewMessages(conn, epoch);
        retryDelay = Math.min(BACKOFF_INITIAL_SECONDS, retryCap);
      } catch (err) {
        if (this.epoch !== epoch) break;
        const isAbort =
          err instanceof Error &&
          (err.name === "MailError" ||
            /closed|timed out|ECONNRESET|EPIPE|socket/i.test(err.message));
        if (isAbort) {
          delay = retryDelay;
          retryDelay = Math.min(retryDelay * 2, retryCap);
        } else {
          retryDelay = Math.min(BACKOFF_INITIAL_SECONDS, retryCap);
        }
        console.warn(
          `mail monitor poll error for agent ${this.agentId}; retrying in ${delay}s: ${err instanceof Error ? err.message : String(err)}`,
        );
        await this.closeConn(conn);
        conn = null;
      }
      await this.sleepMs(delay * 1000, epoch);
    }
    await this.closeConn(conn);
    console.info(`mail monitor stopped for agent ${this.agentId}`);
  }

  private async searchUids(conn: ImapConnection): Promise<number[]> {
    const result = await conn.uid("SEARCH", "ALL");
    if (result.typ.toUpperCase() !== "OK") {
      throw new Error(`UID SEARCH failed: ${result.typ} ${result.text}`);
    }
    return result.searchUids
      .map((s) => Number.parseInt(s, 10))
      .filter((n) => Number.isFinite(n));
  }

  private async fetchEnvelope(
    conn: ImapConnection,
    uid: number,
  ): Promise<Envelope> {
    const result = await conn.uid(
      "FETCH",
      String(uid),
      "(BODY.PEEK[HEADER.FIELDS (FROM RETURN-PATH AUTHENTICATION-RESULTS RECEIVED-SPF RECEIVED X-CM-TRANSID MESSAGE-ID X-QQ-MID SUBJECT DATE)])",
    );
    if (result.typ.toUpperCase() !== "OK") {
      throw new Error(`UID FETCH ${uid} failed: ${result.typ} ${result.text}`);
    }
    const item = result.fetchItems[0] ?? null;
    const raw = item?.literal ?? Buffer.alloc(0);
    const headers = headersFromRaw(raw);
    const sender = headers.get("From");
    return {
      sender,
      returnPath: headers.get("Return-Path"),
      authenticatedSender: authenticatedSenderFromHeaders({
        headers,
        sender,
        imapHost: this.host ?? "",
        domain: this.domain,
        provider: this.provider,
      }),
      subject: headers.get("Subject"),
      date: headers.get("Date"),
    };
  }

  private async fetchBodyPreview(
    conn: ImapConnection,
    uid: number,
  ): Promise<string> {
    try {
      const result = await conn.uid(
        "FETCH",
        String(uid),
        `(BODY.PEEK[]<0.${BODY_FETCH_MAX_BYTES}>)`,
      );
      if (result.typ.toUpperCase() !== "OK") return "";
      const item = result.fetchItems[0] ?? null;
      if (item?.literal === null || item === null) return "";
      return extractBodyPreview(item.literal);
    } catch (err) {
      console.debug(
        `mail monitor body preview fetch failed (agent ${this.agentId}, uid ${uid}): ${err instanceof Error ? err.message : String(err)}`,
      );
      return "";
    }
  }

  private async establishUidBaseline(uids: number[]): Promise<boolean> {
    if (uids.length === 0) {
      if (this.deliveryFailures.size > 0) {
        await this.retryDeliveryFailures(new Set<number>());
        if (this.deliveryFailures.size > 0) return true;
      }
      if (this.lastUid !== null && this.lastUid !== 0) {
        console.warn(
          `mail monitor watermark ${this.lastUid} is ahead of an empty mailbox for agent ${this.agentId}; resetting UID baseline`,
        );
        this.resetUidBaseline(0);
      } else if (this.lastUid === null) {
        this.commitLastUid(0);
      }
      return true;
    }
    if (this.lastUid === null) {
      this.commitLastUid(Math.max(...uids));
      return true;
    }
    const newest = Math.max(...uids);
    if (this.lastUid > newest) {
      console.warn(
        `mail monitor watermark ${this.lastUid} is ahead of mailbox maximum ${newest} for agent ${this.agentId}; resetting UID baseline`,
      );
      this.resetUidBaseline(newest);
      return true;
    }
    return false;
  }

  private isConnectionError(err: unknown): boolean {
    return (
      err instanceof Error &&
      (err.name === "MailError" ||
        /closed|timed out|ECONNRESET|EPIPE|socket|disconnect/i.test(
          err.message,
        ))
    );
  }

  private async checkNewMessages(
    conn: ImapConnection,
    epoch: number,
  ): Promise<void> {
    this.resumeRequested = false;
    const uids = await this.searchUids(conn);
    if (await this.establishUidBaseline(uids)) return;
    const lastUid = this.lastUid;
    if (lastUid === null) return;
    const newUids = uids.filter((u) => u > lastUid).sort((a, b) => a - b);
    if (
      this.push.mode === "agent_all" ||
      this.push.mode === "rules_then_agent"
    ) {
      const pending = new Set<number>(newUids);
      for (const uid of this.deliveryFailures.keys()) {
        if (uids.includes(uid)) pending.add(uid);
      }
      const pendingSorted = [...pending].sort((a, b) => a - b);
      if (
        !this.guard.checkBatch("scan", pendingSorted, this.currentUidvalidity)
      ) {
        await this.notifyProcessingPause();
        return;
      }
    }
    await this.retryDeliveryFailures(new Set(uids));
    for (const uid of newUids) {
      if (this.epoch !== epoch) return;
      let envelope: Partial<Envelope> = {};
      try {
        envelope = await this.fetchEnvelope(conn, uid);
        await this.processNewEmail(conn, uid, envelope as Envelope);
      } catch (err) {
        if (err instanceof MailProcessingPaused) return;
        if (this.isConnectionError(err)) throw err;
        console.error(
          `mail monitor failed to process uid ${uid} for agent ${this.agentId}: ${err instanceof Error ? err.message : String(err)}`,
        );
        this.recordDeliveryFailure(uid, envelope, err, true);
        await this.submitDeliveryFailureEvent(uid);
        continue;
      }
      this.commitLastUid(uid);
    }
  }

  private async retryDeliveryFailures(
    availableUids: Set<number>,
  ): Promise<void> {
    for (const uid of [...this.deliveryFailures.keys()].sort((a, b) => a - b)) {
      if (!this.deliveryFailures.has(uid)) continue;
      if (!availableUids.has(uid)) {
        if (await this.submitMissingRetryEvent(uid)) {
          this.clearDeliveryFailure(uid);
        }
        continue;
      }
      let envelope: Partial<Envelope> = {};
      try {
        const conn = this.activeConn;
        if (conn === null) return;
        envelope = await this.fetchEnvelope(conn, uid);
        await this.processNewEmail(conn, uid, envelope as Envelope);
      } catch (err) {
        if (err instanceof MailProcessingPaused) return;
        if (this.isConnectionError(err)) throw err;
        console.error(
          `mail monitor retry failed for uid ${uid} (agent ${this.agentId}): ${err instanceof Error ? err.message : String(err)}`,
        );
        this.recordDeliveryFailure(uid, envelope, err, false);
        await this.submitDeliveryFailureEvent(uid);
        continue;
      }
      this.clearDeliveryFailure(uid);
    }
  }

  private async submitDeliveryFailureEvent(uid: number): Promise<boolean> {
    const failure = this.deliveryFailures.get(uid);
    if (failure === undefined) return false;
    if (failure.notified) return true;
    const submitted = await this.appendEvent({
      eventType: "delivery_failed",
      status: "error",
      severity: "error",
      title: `Mail handling queued for retry: ${failure.subject}`,
      body: `UID ${uid} could not be processed and will be retried. Error: ${failure.error}`,
      payload: {
        uid,
        folder: "INBOX",
        from: failure.sender,
        subject: failure.subject,
        date: failure.date,
        delivery_status: "retryable",
        attempts: failure.attempts,
      },
    });
    if (submitted) {
      failure.notified = true;
      if (!this.saveState()) failure.notified = false;
    }
    return submitted;
  }

  private async submitMissingRetryEvent(uid: number): Promise<boolean> {
    const failure = this.deliveryFailures.get(uid);
    if (failure === undefined) return false;
    return this.appendEvent({
      eventType: "delivery_failed",
      status: "error",
      severity: "error",
      title: `Mail handling failed: ${failure.subject}`,
      body: `UID ${uid} is no longer present in INBOX and cannot be retried automatically.`,
      payload: {
        uid,
        folder: "INBOX",
        from: failure.sender,
        subject: failure.subject,
        date: failure.date,
        delivery_status: "failed",
        attempts: failure.attempts,
      },
    });
  }

  private async appendEvent(args: {
    eventType: string;
    status: string;
    severity?: string;
    title: string;
    body: string;
    payload?: Record<string, unknown>;
  }): Promise<boolean> {
    try {
      await this.deps.appendInboxEvent(args);
      return true;
    } catch (err) {
      console.warn(
        `mail monitor inbox event failed (agent ${this.agentId}): ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  private async processNewEmail(
    conn: ImapConnection,
    uid: number,
    envelope: Envelope,
  ): Promise<void> {
    if (this.guard.getPause() !== null) {
      throw new MailProcessingPaused();
    }
    const sender = envelope.sender;
    const subject = envelope.subject;
    const date = envelope.date;
    const bodyPreview = await this.fetchBodyPreview(conn, uid);
    if (this.push.accessControlEnabled) {
      const resolved = resolveAclSender(sender, envelope.authenticatedSender);
      let senderEmail = resolved.senderEmail;
      const transportBacked = resolved.transportBacked;
      if (!transportBacked) {
        senderEmail = `unverified-${uid}@invalid.local`;
      }
      const aclResult = transportBacked
        ? this.aclStore.checkSender(this.agentId, senderEmail)
        : "unknown";
      if (aclResult === "deny") {
        try {
          await conn.uid("STORE", String(uid), "+FLAGS", "(\\Seen)");
        } catch {
          // best effort
        }
        console.debug(
          `mail ACL denied sender ${senderEmail} for agent ${this.agentId} (uid ${uid})`,
        );
        return;
      }
      if (aclResult === "unknown") {
        this.aclStore.addPending(this.agentId, senderEmail, {
          displayName: sender,
          subject,
          bodyPreview,
          uid,
          date,
        });
        await this.appendEvent({
          eventType: "new_email",
          status: "success",
          severity: "warning",
          title: `[Approval Required] ${subject || "(no subject)"}`,
          body: `From: ${sender}\n(Sender approval is pending; the email has not been processed.)`,
          payload: {
            uid,
            folder: "INBOX",
            from: sender,
            subject,
            date,
            body_preview: bodyPreview,
            acl_status: "pending",
            acl_sender_address: senderEmail.toLowerCase().trim(),
          },
        });
        return;
      }
      if (aclResult === "pending") {
        this.aclStore.addPending(this.agentId, senderEmail, {
          displayName: sender,
          subject,
          bodyPreview,
          uid,
          date,
        });
        console.debug(
          `mail ACL sender ${senderEmail} still pending for agent ${this.agentId} (uid ${uid}); skipped`,
        );
        return;
      }
    }
    const matched = matchRules(this.push.rules, sender, subject, bodyPreview);
    const appliedActions: string[] = [];
    const failedActions: string[] = [];
    const actionResults: Array<Record<string, unknown>> = [];
    let wakeParam = "";
    for (const rule of matched) {
      try {
        let result: Record<string, unknown> = {};
        if (rule.action === "mark_read") {
          const storeResult = await conn.uid(
            "STORE",
            String(uid),
            "+FLAGS",
            "(\\Seen)",
          );
          checkResponse(storeResult, "STORE \\Seen");
          result = { marked: "read", uid: String(uid) };
        } else if (rule.action === "move") {
          result = await moveMessageOnConnection(conn, {
            sourceFolder: "INBOX",
            uid: String(uid),
            targetFolder: rule.param.trim(),
            capabilities: this.moveCapabilities,
            selectFolder: async (c, folder) => {
              const selected = await this.selectFolder(c, folder);
              return {
                typ: "OK",
                text: "",
                untagged: [],
                searchUids: [],
                fetchItems: [],
                exists: selected.exists,
                uidvalidity: selected.uidvalidity,
              };
            },
            providerName: this.provider || this.domain,
          });
        } else if (rule.action === "notify") {
          const persisted = await this.appendEvent({
            eventType: "new_email",
            status: "success",
            severity: "warning",
            title: `[rule notify] ${subject || "(no subject)"}`,
            body: `Rule matched (${rule.field} contains '${rule.contains}'). From: ${sender}`,
            payload: {
              uid,
              folder: "INBOX",
              from: sender,
              subject,
              date,
              rule_action: "notify",
              body_preview: bodyPreview,
            },
          });
          if (!persisted) {
            throw new Error("could not persist rule notification event");
          }
          result = { notified: true };
        } else if (rule.action === "wake_agent") {
          if (rule.param) wakeParam = rule.param;
          result = { wake_scheduled: true };
        }
        appliedActions.push(rule.action);
        actionResults.push({
          action: rule.action,
          status: "success",
          result,
        });
      } catch (err) {
        if (this.isConnectionError(err)) throw err;
        console.error(
          `mail monitor rule action ${rule.action} failed (agent ${this.agentId}, uid ${uid}): ${err instanceof Error ? err.message : String(err)}`,
        );
        failedActions.push(rule.action);
        actionResults.push({ action: rule.action, status: "error" });
      }
    }
    const eventPersisted = await this.appendEvent({
      eventType: "new_email",
      status: failedActions.length > 0 ? "error" : "success",
      severity: failedActions.length > 0 ? "warning" : "info",
      title: `New email: ${subject || "(no subject)"}`,
      body: `From: ${sender}\nDate: ${date}`,
      payload: {
        uid,
        folder: "INBOX",
        from: sender,
        subject,
        date,
        matched_actions: appliedActions,
        failed_actions: failedActions,
        action_results: actionResults,
        mode: this.push.mode,
        body_preview: bodyPreview,
      },
    });
    if (!eventPersisted) {
      throw new Error(`could not persist inbox event for mail uid ${uid}`);
    }
    if (shouldWakeAgent(this.push.mode, matched)) {
      const wakeResult = await this.runWakeAdmitted({
        uid,
        sender,
        subject,
        date,
        param: wakeParam,
      });
      if (wakeResult === null) {
        await this.appendEvent({
          eventType: "auto_handled",
          status: "error",
          severity: "error",
          title: `Mail auto-handling could not start: ${subject}`,
          body: "The agent wake bridge stopped before completion.",
          payload: {
            uid,
            folder: "INBOX",
            from: sender,
            subject,
            date,
            mode: this.push.mode,
          },
        });
      }
    }
  }

  private async runWakeAdmitted(args: {
    uid: number;
    sender: string;
    subject: string;
    date: string;
    param: string;
  }): Promise<boolean | null> {
    try {
      const result = await withTimeout(
        this.serializedWake(() =>
          this.wakeAgentLocked({ ...args, admitted: true }),
        ),
        (WAKE_TIMEOUT_SECONDS + 30) * 1000,
      );
      return result !== false;
    } catch (err) {
      if (err instanceof Error && err.name === "TimeoutError") return null;
      throw err;
    }
  }

  private serializedWake<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.wakeChain.then(fn, fn);
    this.wakeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async wakeAgentForMail(args: {
    uid: number;
    sender: string;
    subject: string;
    date: string;
    param: string;
    reportFailure?: boolean;
    retryOnFailure?: boolean;
    admitted?: boolean;
  }): Promise<boolean | null> {
    const run = () => this.wakeAgentLocked(args);
    return this.serializedWake(run);
  }

  private async wakeAgentLocked(args: {
    uid: number;
    sender: string;
    subject: string;
    date: string;
    param: string;
    reportFailure?: boolean;
    retryOnFailure?: boolean;
    admitted?: boolean;
  }): Promise<boolean | null> {
    if (!args.admitted && this.guard.getPause() !== null) {
      await this.notifyProcessingPause();
      return null;
    }
    const reportFailure = args.reportFailure ?? true;
    const retryOnFailure = args.retryOnFailure ?? false;
    const prompt = buildWakePrompt({
      sender: args.sender,
      subject: args.subject,
      date: args.date,
      uid: args.uid,
      folder: "INBOX",
      param: args.param,
    });
    const req: Record<string, unknown> = {
      input: [{ role: "user", content: [{ type: "text", text: prompt }] }],
      session_id: "main",
      user_id: "main",
      channel: "console",
      request_context: { source: "mail_monitor" },
    };
    const payload: Record<string, unknown> = {
      uid: args.uid,
      folder: "INBOX",
      from: args.sender,
      subject: args.subject,
      date: args.date,
      mode: this.push.mode,
      param: args.param,
    };
    let baselineCount: number;
    try {
      baselineCount = (await this.deps.readSessionDelta()).length;
    } catch {
      baselineCount = 0;
    }
    let succeeded: boolean;
    try {
      await withTimeout(
        (async () => {
          for await (const _item of this.deps.streamQuery(req)) {
            // drain the run to completion
          }
        })(),
        WAKE_TIMEOUT_SECONDS * 1000,
      );
      succeeded = true;
    } catch (err) {
      const timedOut = err instanceof Error && err.name === "TimeoutError";
      console.error(
        `mail monitor agent wake failed (agent ${this.agentId}, uid ${args.uid}): ${err instanceof Error ? err.message : String(err)}`,
      );
      if (reportFailure) {
        if (retryOnFailure) payload["delivery_status"] = "retryable";
        await this.appendEvent({
          eventType: "auto_handled",
          status: "error",
          severity: "error",
          title: timedOut
            ? retryOnFailure
              ? `Mail auto-handling delayed: ${args.subject}`
              : `Mail auto-handling timed out: ${args.subject}`
            : retryOnFailure
              ? `Mail auto-handling delayed: ${args.subject}`
              : `Mail auto-handling failed: ${args.subject}`,
          body: timedOut
            ? retryOnFailure
              ? `Agent run timed out after ${WAKE_TIMEOUT_SECONDS}s. The approved email remains queued and will retry automatically.`
              : `Agent run timed out after ${WAKE_TIMEOUT_SECONDS}s.`
            : retryOnFailure
              ? `${err instanceof Error ? err.message : String(err)}\nThe approved email remains queued and will retry automatically unless mail processing is paused.`
              : String(err),
          payload,
        });
      }
      succeeded = false;
    } finally {
      try {
        this.deps.deactivateF1ForSession?.("main");
      } catch {
        // F1 registry seam is best-effort.
      }
    }
    if (!succeeded) {
      try {
        this.guard.recordResult(false);
      } catch (err) {
        console.error(
          `could not persist mail wake safety state: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      await this.notifyProcessingPause();
      return false;
    }
    let delta: WakeDeltaMessage[];
    try {
      const all = await this.deps.readSessionDelta();
      delta = all.slice(Math.max(baselineCount, 0));
    } catch {
      delta = [];
    }
    const body = truncateText(
      finalTextFromDelta(delta) ??
        `Agent processed new email from ${args.sender}.`,
      WAKE_BODY_MAX_CHARS,
    );
    payload["trace"] = buildWakeTrace(delta);
    await this.appendEvent({
      eventType: "auto_handled",
      status: "success",
      severity: "info",
      title: `Mail auto-handled: ${args.subject || "(no subject)"}`,
      body,
      payload,
    });
    try {
      this.guard.recordResult(true);
    } catch (err) {
      console.error(
        `could not persist mail wake safety state: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    await this.notifyProcessingPause();
    return true;
  }

  getProcessingPause(): Record<string, unknown> | null {
    const pause = this.guard.getPause();
    return pause === null ? null : { ...pause };
  }

  async resumeProcessing(pauseId: string): Promise<boolean> {
    if (!this.startedFlag) return false;
    const resumed = this.guard.resume(pauseId);
    if (!resumed) return false;
    this.resumeRequested = true;
    this.scheduleApprovedReplay();
    return true;
  }

  private noticeChain: Promise<unknown> = Promise.resolve();

  async notifyProcessingPause(): Promise<void> {
    const run = async () => {
      const pause = this.guard.getPause();
      if (pause === null || pause.notified) return;
      const persisted = await this.appendEvent({
        eventType: "processing_paused",
        status: "error",
        severity: "warning",
        title: "Mail processing paused — confirmation required",
        body:
          (pause.reason === "batch"
            ? `${pause.count} emails require batch confirmation. `
            : "Mail processing was paused for safety. ") +
          "Open Inbox to review and resume. Pending mail is retained; an already-started message may finish.",
        payload: { ...pause },
      });
      if (persisted) {
        try {
          this.guard.markNotified(pause.pause_id);
        } catch (err) {
          console.error(
            `could not report mail processing pause: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    };
    const chained = this.noticeChain.then(run, run);
    this.noticeChain = chained.then(
      () => undefined,
      () => undefined,
    );
    return chained.then(
      () => undefined,
      () => undefined,
    );
  }

  scheduleApprovedReplay(): boolean {
    if (!this.startedFlag) return false;
    this.replayGeneration += 1;
    if (this.replayPromise === null) {
      const drain = this.drainApprovedReplay();
      this.replayPromise = drain;
      const clear = () => {
        if (this.replayPromise === drain) this.replayPromise = null;
      };
      void drain.then(clear, clear);
    }
    return true;
  }

  private async replayApprovedMessage(
    entry: Record<string, unknown>,
    message: Record<string, unknown>,
    attempts: Map<string, number>,
  ): Promise<boolean | null> {
    const uid = replayUid(message);
    if (uid === 0) return false;
    const senderAddress = String(entry["sender_address"] ?? "");
    const identity = `${senderAddress}\0${uid}`;
    let succeeded: boolean | null;
    try {
      succeeded = await this.serializedWake(() =>
        this.wakeAgentLocked({
          uid,
          sender: String(
            message["display_name"] ?? entry["display_name"] ?? senderAddress,
          ),
          subject: String(message["subject"] ?? ""),
          date: String(message["date"] ?? ""),
          param: "",
          reportFailure: !attempts.has(identity),
          retryOnFailure: true,
        }),
      );
    } catch (err) {
      console.error(
        `approved mail replay failed unexpectedly (agent ${this.agentId}, uid ${uid}): ${err instanceof Error ? err.message : String(err)}`,
      );
      return true;
    }
    if (succeeded === null) return null;
    if (!succeeded) {
      attempts.set(identity, (attempts.get(identity) ?? 0) + 1);
      return true;
    }
    attempts.delete(identity);
    this.aclStore.ackApprovedReplayMessages(this.agentId, senderAddress, [uid]);
    return false;
  }

  private async drainApprovedReplay(): Promise<void> {
    const attempts = new Map<string, number>();
    let retryDelay = BACKOFF_INITIAL_SECONDS;
    let generation = this.replayGeneration;
    const startEpoch = this.epoch;
    try {
      while (this.epoch === startEpoch) {
        generation = this.replayGeneration;
        let retryPending = false;
        const entries = this.aclStore.getApprovedReplay(this.agentId);
        const messages: Array<{
          entry: Record<string, unknown>;
          message: Record<string, unknown>;
        }> = [];
        for (const entry of entries) {
          const list = entry["messages"];
          if (!Array.isArray(list)) continue;
          for (const m of list) {
            if (isRecord(m)) messages.push({ entry, message: m });
          }
        }
        const uids = messages
          .map((x) => replayUid(x.message))
          .filter((u) => u > 0);
        if (
          !this.guard.checkBatch(
            "replay",
            uids,
            this.currentUidvalidity ?? this.storedUidvalidity,
          )
        ) {
          await this.notifyProcessingPause();
          return;
        }
        for (const { entry, message } of messages) {
          const needsRetry = await this.replayApprovedMessage(
            entry,
            message,
            attempts,
          );
          if (needsRetry === null) return;
          retryPending = needsRetry || retryPending;
        }
        if (retryPending) {
          if (this.guard.getPause() !== null) return;
          if (generation !== this.replayGeneration) {
            retryDelay = BACKOFF_INITIAL_SECONDS;
            continue;
          }
          await Bun.sleep(retryDelay * 1000);
          if (this.epoch !== startEpoch) return;
          retryDelay = Math.min(retryDelay * 2, BACKOFF_MAX_SECONDS);
          continue;
        }
        if (generation === this.replayGeneration) break;
        retryDelay = BACKOFF_INITIAL_SECONDS;
      }
    } finally {
      if (this.replayPromise !== null) this.replayPromise = null;
      if (generation !== this.replayGeneration && this.epoch === startEpoch) {
        this.scheduleApprovedReplay();
      }
    }
  }
}

export function mailMonitorEligible(args: {
  backend: string;
  isNewAccount: boolean;
  credentialName: string;
  authCode: string;
  pushMode: string;
}): boolean {
  if (args.backend !== "qwenpaw") return false;
  if (args.pushMode === "off") return false;
  if (args.isNewAccount) return false;
  if (!args.credentialName || !args.authCode) return false;
  return true;
}
