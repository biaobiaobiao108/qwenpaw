// Port of app/mail/processing_guard.py: durable mailbox-scoped
// consent and circuit breaker for automatic mail work. State is
// held in memory after first load; _persist writes atomically and
// a write failure installs a state_error pause (never silently
// reopens processing), matching Python.
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

export const BATCH_CONFIRM_THRESHOLD = 50;
export const CONSECUTIVE_FAILURE_LIMIT = 3;

export type PauseReason = "batch" | "failures" | "state_error";

export interface GuardBatch {
  uidvalidity: number | null;
  uids: number[];
}

export interface GuardPauseRecord {
  pause_id: string;
  reason: PauseReason;
  count: number;
  notified: boolean;
  source: string;
  batch: GuardBatch | null;
}

export interface GuardState {
  mailbox_fingerprint: string;
  failures: number;
  approved: Record<string, GuardBatch>;
  pause: GuardPauseRecord | null;
}

export interface PublicPause {
  pause_id: string;
  reason: PauseReason;
  count: number;
  notified: boolean;
}

function newPause(
  reason: PauseReason,
  count: number,
  extra: { source?: string; batch?: GuardBatch | null } = {},
): GuardPauseRecord {
  return {
    pause_id: randomUUID().replace(/-/g, ""),
    reason,
    count,
    notified: false,
    source: extra.source ?? "",
    batch: extra.batch ?? null,
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseBatch(raw: unknown): GuardBatch | null {
  if (!isRecord(raw)) return null;
  const uidvalidity = raw["uidvalidity"];
  const uids = raw["uids"];
  if (!Array.isArray(uids)) return null;
  return {
    uidvalidity:
      typeof uidvalidity === "number" && Number.isFinite(uidvalidity)
        ? uidvalidity
        : null,
    uids: uids.filter((u): u is number => typeof u === "number"),
  };
}

function parsePause(raw: unknown): GuardPauseRecord | null {
  if (!isRecord(raw)) return null;
  const reason = raw["reason"];
  if (reason !== "batch" && reason !== "failures" && reason !== "state_error") {
    return null;
  }
  return {
    pause_id:
      typeof raw["pause_id"] === "string"
        ? raw["pause_id"]
        : randomUUID().replace(/-/g, ""),
    reason,
    count: typeof raw["count"] === "number" ? raw["count"] : 0,
    notified: raw["notified"] === true,
    source: typeof raw["source"] === "string" ? raw["source"] : "",
    batch: parseBatch(raw["batch"]),
  };
}

function statesEqual(a: GuardState, b: GuardState): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function cloneState(s: GuardState): GuardState {
  return JSON.parse(JSON.stringify(s)) as GuardState;
}

export class MailProcessingGuard {
  private readonly path: string;
  private readonly fingerprint: string;
  private state: GuardState | null = null;

  constructor(path: string, mailboxFingerprint: string) {
    this.path = path;
    this.fingerprint = mailboxFingerprint;
  }

  private load(): GuardState {
    if (this.state !== null) return this.state;
    const state: GuardState = {
      mailbox_fingerprint: this.fingerprint,
      failures: 0,
      approved: {},
      pause: null,
    };
    try {
      if (!existsSync(this.path)) {
        this.state = state;
        return state;
      }
      const raw = JSON.parse(readFileSync(this.path, "utf8")) as unknown;
      if (!isRecord(raw))
        throw new ValueError("mail guard state must be an object");
      if (raw["mailbox_fingerprint"] === this.fingerprint) {
        if (!("failures" in raw) || !("approved" in raw) || !("pause" in raw)) {
          throw new ValueError("mail guard state is incomplete");
        }
        state.failures =
          typeof raw["failures"] === "number" ? raw["failures"] : 0;
        if (isRecord(raw["approved"])) {
          for (const [k, v] of Object.entries(raw["approved"])) {
            const batch = parseBatch(v);
            if (batch) state.approved[k] = batch;
          }
        }
        state.pause = parsePause(raw["pause"]);
      } else if (typeof raw["mailbox_fingerprint"] !== "string") {
        throw new ValueError("mail guard state has no mailbox identity");
      }
    } catch (err) {
      if (err instanceof SyntaxError || err instanceof ValueError) {
        // Corruption must not silently reopen automatic processing.
        state.pause = newPause("state_error", 0);
      } else {
        throw err;
      }
    }
    this.state = state;
    return state;
  }

  private persist(candidate: GuardState): void {
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      const tmp = `${this.path}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify(candidate, null, 2), "utf8");
      renameSync(tmp, this.path);
    } catch (err) {
      const state = this.load();
      if (state.pause === null) state.pause = newPause("state_error", 0);
      throw err;
    }
    this.state = candidate;
  }

  getPause(): PublicPause | null {
    const pause = this.load().pause;
    if (pause === null) return null;
    return {
      pause_id: pause.pause_id,
      reason: pause.reason,
      count: pause.count,
      notified: pause.notified,
    };
  }

  checkBatch(
    source: string,
    uids: number[],
    uidvalidity: number | null,
  ): boolean {
    const state = this.load();
    if (state.pause !== null) return false;
    const current = new Set(uids);
    const batch = state.approved[source];
    const approved =
      batch !== undefined && batch.uidvalidity === uidvalidity
        ? new Set(batch.uids.filter((u) => current.has(u)))
        : new Set<number>();
    const unapproved = [...current]
      .filter((u) => !approved.has(u))
      .sort((a, b) => a - b);
    const candidate = cloneState(state);
    if (approved.size > 0) {
      candidate.approved[source] = {
        uidvalidity,
        uids: [...approved].sort((a, b) => a - b),
      };
    } else {
      delete candidate.approved[source];
    }
    if (unapproved.length > BATCH_CONFIRM_THRESHOLD) {
      candidate.pause = newPause("batch", unapproved.length, {
        source,
        batch: { uidvalidity, uids: unapproved },
      });
    }
    if (!statesEqual(candidate, state)) this.persist(candidate);
    return candidate.pause === null;
  }

  recordResult(succeeded: boolean): void {
    const state = this.load();
    const candidate = cloneState(state);
    candidate.failures = succeeded ? 0 : state.failures + 1;
    if (
      candidate.failures >= CONSECUTIVE_FAILURE_LIMIT &&
      candidate.pause === null
    ) {
      candidate.pause = newPause("failures", candidate.failures);
    }
    if (!statesEqual(candidate, state)) this.persist(candidate);
  }

  resume(pauseId: string): boolean {
    const state = this.load();
    const pause = state.pause;
    if (pause === null || pause.pause_id !== pauseId) return false;
    const candidate = cloneState(state);
    if (pause.reason === "batch" && pause.batch !== null) {
      const previous = state.approved[pause.source];
      const uids = new Set(pause.batch.uids);
      if (
        previous !== undefined &&
        previous.uidvalidity === pause.batch.uidvalidity
      ) {
        for (const u of previous.uids) uids.add(u);
      }
      candidate.approved[pause.source] = {
        uidvalidity: pause.batch.uidvalidity,
        uids: [...uids].sort((a, b) => a - b),
      };
    }
    if (pause.reason !== "batch") candidate.failures = 0;
    candidate.pause = null;
    this.persist(candidate);
    return true;
  }

  markNotified(pauseId: string): void {
    const state = this.load();
    const pause = state.pause;
    if (pause === null || pause.pause_id !== pauseId || pause.notified) return;
    const candidate = cloneState(state);
    candidate.pause!.notified = true;
    this.persist(candidate);
  }
}

class ValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValueError";
  }
}
