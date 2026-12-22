// Port of app/console_push_store.py: bounded in-memory store for
// console channel push messages (cron text, task notifications).
// Messages older than 60s are dropped on read; at most 500 kept.
// Frontend dedupes by id and caps its seen set.

export interface PushMessage {
  id: string;
  text: string;
  sticky: boolean;
}

interface StoredPushMessage extends PushMessage {
  ts: number;
  session_id: string;
}

const MAX_AGE_SECONDS = 60;
const MAX_MESSAGES = 500;

export class ConsolePushStore {
  private list: StoredPushMessage[] = [];
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(
    opts: {
      now?: () => number;
      newId?: () => string;
    } = {},
  ) {
    this.now = opts.now ?? (() => Date.now() / 1000);
    this.newId = opts.newId ?? (() => crypto.randomUUID());
  }

  append(
    sessionId: string,
    text: string,
    opts: { sticky?: boolean } = {},
  ): void {
    if (!sessionId || !text) return;
    this.list.push({
      id: this.newId(),
      text,
      sticky: opts.sticky ?? false,
      ts: this.now(),
      session_id: sessionId,
    });
    if (this.list.length > MAX_MESSAGES) {
      this.list.sort((a, b) => a.ts - b.ts);
      this.list.splice(0, this.list.length - MAX_MESSAGES);
    }
  }

  take(sessionId: string): PushMessage[] {
    if (!sessionId) return [];
    this.pruneExpired(MAX_AGE_SECONDS);
    const out: StoredPushMessage[] = [];
    const remaining: StoredPushMessage[] = [];
    for (const msg of this.list) {
      if (msg.session_id === sessionId) out.push(msg);
      else remaining.push(msg);
    }
    this.list = remaining;
    return stripTs(out);
  }

  takeAll(): PushMessage[] {
    this.pruneExpired(MAX_AGE_SECONDS);
    const out = this.list;
    this.list = [];
    return stripTs(out);
  }

  getRecent(maxAgeSeconds: number = MAX_AGE_SECONDS): PushMessage[] {
    if (maxAgeSeconds < 0) {
      throw new RangeError("max_age_seconds must be non-negative");
    }
    this.pruneExpired(maxAgeSeconds);
    return stripTs(this.list);
  }

  clear(): void {
    this.list = [];
  }

  private pruneExpired(maxAgeSeconds: number): void {
    const cutoff = this.now() - maxAgeSeconds;
    this.list = this.list.filter((m) => m.ts >= cutoff);
  }
}

function stripTs(msgs: StoredPushMessage[]): PushMessage[] {
  return msgs.map((m) => ({
    id: m.id,
    text: m.text,
    sticky: Boolean(m.sticky),
  }));
}

/** Process-wide store mirroring the Python module-global list. */
export const consolePushStore = new ConsolePushStore();
