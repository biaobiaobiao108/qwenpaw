// Port of channels/unified_queue_manager.py: per-(channel, session,
// priority) FIFO queues with on-demand consumers, batch draining,
// admission guards with capacity timeouts, idle cleanup, and
// metrics. The consumer handler receives drained batches (the
// Python manager's consumer does the same get+drain loop).

export interface EnqueueResult {
  accepted: boolean;
  reasonCode?: string | undefined;
  retryable: boolean;
}

export type QueueConsumer<T> = (
  batch: T[],
  channelId: string,
  sessionId: string,
  priorityLevel: number,
) => Promise<void>;

interface QueueState<T> {
  items: T[];
  unfinished: number;
  processedCount: number;
  createdAt: number;
  lastActivity: number;
  consumerPromise: Promise<void>;
  consumerDone: boolean;
  cancelled: boolean;
  signalResolve: (() => void) | null;
  signalPromise: Promise<void>;
  waiters: Set<() => void>;
}

const keyOf = (
  channelId: string,
  sessionId: string,
  priority: number,
): string => JSON.stringify([channelId, sessionId, priority]);

export class UnifiedQueueManager<T> {
  private readonly consumerFn: QueueConsumer<T>;
  private readonly maxsize: number;
  private readonly idleTimeoutMs: number;
  private readonly cleanupIntervalMs: number;
  private readonly queues = new Map<string, QueueState<T>>();
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private closed = false;

  constructor(
    consumerFn: QueueConsumer<T>,
    opts: {
      queueMaxsize?: number;
      idleTimeoutMs?: number;
      cleanupIntervalMs?: number;
    } = {},
  ) {
    this.consumerFn = consumerFn;
    this.maxsize = opts.queueMaxsize ?? 1000;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? 600000;
    this.cleanupIntervalMs = opts.cleanupIntervalMs ?? 60000;
  }

  private newSignal(state: QueueState<T>): void {
    state.signalPromise = new Promise<void>((resolve) => {
      state.signalResolve = resolve;
    });
  }

  private wakeState(state: QueueState<T>): void {
    const resolve = state.signalResolve;
    this.newSignal(state);
    resolve?.();
    for (const wake of [...state.waiters]) wake();
  }

  private getOrCreateState(
    channelId: string,
    sessionId: string,
    priority: number,
  ): QueueState<T> | null {
    if (this.closed) return null;
    const key = keyOf(channelId, sessionId, priority);
    const existing = this.queues.get(key);
    if (existing) return existing;
    const state: QueueState<T> = {
      items: [],
      unfinished: 0,
      processedCount: 0,
      createdAt: Date.now(),
      lastActivity: Date.now(),
      consumerPromise: Promise.resolve(),
      consumerDone: false,
      cancelled: false,
      signalResolve: null,
      signalPromise: Promise.resolve(),
      waiters: new Set(),
    };
    this.newSignal(state);
    this.queues.set(key, state);
    state.consumerPromise = this.runConsumer(
      state,
      channelId,
      sessionId,
      priority,
    );
    return state;
  }

  private async runConsumer(
    state: QueueState<T>,
    channelId: string,
    sessionId: string,
    priority: number,
  ): Promise<void> {
    try {
      while (!state.cancelled && !this.closed) {
        if (state.items.length === 0) {
          await state.signalPromise;
          continue;
        }
        const batch = state.items.splice(0, state.items.length);
        try {
          await this.consumerFn(batch, channelId, sessionId, priority);
        } catch (exc) {
          console.error(
            `Channel queue consumer failed: channel=${channelId} priority=${priority} (${exc instanceof Error ? exc.name : typeof exc})`,
          );
        } finally {
          state.unfinished = Math.max(0, state.unfinished - batch.length);
          if (!state.cancelled) {
            state.processedCount += batch.length;
            state.lastActivity = Date.now();
          }
          this.wakeState(state);
        }
      }
    } finally {
      state.consumerDone = true;
      const key = keyOf(channelId, sessionId, priority);
      if (this.queues.get(key) === state && state.unfinished === 0) {
        this.queues.delete(key);
      }
      this.wakeState(state);
    }
  }

  async admit(
    channelId: string,
    sessionId: string,
    priorityLevel: number,
    payload: T,
    opts: {
      timeoutMs?: number;
      admissionGuard?: (() => EnqueueResult | null) | undefined;
    } = {},
  ): Promise<EnqueueResult> {
    const timeoutMs = opts.timeoutMs ?? 30000;
    const guard = opts.admissionGuard;
    const key = keyOf(channelId, sessionId, priorityLevel);
    let state: QueueState<T> | null = null;
    const rejected = (): EnqueueResult | null => {
      if (this.closed) {
        return { accepted: false, reasonCode: "QUEUE_CLOSED", retryable: true };
      }
      if (
        state !== null &&
        (this.queues.get(key) !== state ||
          state.consumerDone ||
          state.cancelled)
      ) {
        return {
          accepted: false,
          reasonCode: "QUEUE_UNAVAILABLE",
          retryable: true,
        };
      }
      return guard ? guard() : null;
    };
    const deadline = Date.now() + timeoutMs;
    try {
      const initial = rejected();
      if (initial) return initial;
      state = this.getOrCreateState(channelId, sessionId, priorityLevel);
      if (state === null) {
        return { accepted: false, reasonCode: "QUEUE_CLOSED", retryable: true };
      }
      const current = state;
      for (;;) {
        const rejection = rejected();
        if (rejection) return rejection;
        const full = this.maxsize > 0 && current.items.length >= this.maxsize;
        if (!full) {
          current.items.push(payload);
          current.unfinished++;
          current.lastActivity = Date.now();
          this.wakeState(current);
          return { accepted: true, retryable: false };
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await new Promise<void>((resolve) => {
          const wake = (): void => {
            current.waiters.delete(wake);
            resolve();
          };
          current.waiters.add(wake);
          setTimeout(wake, Math.min(remaining, 60000)).unref?.();
        });
      }
    } catch {
      // Fall through to timeout result below.
    }
    const rejection = rejected();
    if (rejection) return rejection;
    return {
      accepted: false,
      reasonCode: "QUEUE_CAPACITY_TIMEOUT",
      retryable: true,
    };
  }

  async enqueue(
    channelId: string,
    sessionId: string,
    priorityLevel: number,
    payload: T,
  ): Promise<void> {
    const result = await this.admit(
      channelId,
      sessionId,
      priorityLevel,
      payload,
    );
    if (!result.accepted) {
      if (result.reasonCode === "QUEUE_CAPACITY_TIMEOUT") {
        const err = new Error("queue capacity timeout");
        err.name = "TimeoutError";
        throw err;
      }
      throw new Error(result.reasonCode ?? "QUEUE_REJECTED");
    }
  }

  wakeAdmissions(): void {
    for (const state of this.queues.values()) this.wakeState(state);
  }

  startCleanupLoop(): void {
    if (this.cleanupTimer) return;
    this.running = true;
    this.cleanupTimer = setInterval(() => {
      void this.cleanupIdleQueues();
    }, this.cleanupIntervalMs);
    this.cleanupTimer.unref?.();
  }

  private async cleanupIdleQueues(): Promise<void> {
    if (!this.running) return;
    const now = Date.now();
    for (const [key, state] of [...this.queues.entries()]) {
      if (state.unfinished > 0) continue;
      if (now - state.lastActivity <= this.idleTimeoutMs) continue;
      if (this.queues.get(key) !== state) continue;
      if (state.unfinished > 0) continue;
      if (Date.now() - state.lastActivity <= this.idleTimeoutMs) continue;
      this.queues.delete(key);
      state.cancelled = true;
      this.wakeState(state);
      await state.consumerPromise.catch(() => undefined);
    }
  }

  async clearQueue(
    channelId: string,
    sessionId: string,
    priorityLevel: number,
  ): Promise<number> {
    const state = this.queues.get(keyOf(channelId, sessionId, priorityLevel));
    if (!state) return 0;
    const cleared = state.items.length;
    state.unfinished = Math.max(0, state.unfinished - cleared);
    state.items = [];
    this.wakeState(state);
    return cleared;
  }

  hasPendingForChannel(channelId: string): boolean {
    for (const [key, state] of this.queues.entries()) {
      const parsed = JSON.parse(key) as [string, string, number];
      if (parsed[0] === channelId && state.unfinished > 0) return true;
    }
    return false;
  }

  incrementProcessed(
    channelId: string,
    sessionId: string,
    priorityLevel: number,
    count = 1,
  ): void {
    const state = this.queues.get(keyOf(channelId, sessionId, priorityLevel));
    if (state) {
      state.processedCount += count;
      state.lastActivity = Date.now();
    }
  }

  async drain(
    channelId: string | null = null,
    opts: { timeoutMs?: number } = {},
  ): Promise<boolean> {
    const timeoutMs = opts.timeoutMs ?? 5000;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      let pending = 0;
      for (const [key, state] of this.queues.entries()) {
        if (channelId !== null) {
          const parsed = JSON.parse(key) as [string, string, number];
          if (parsed[0] !== channelId) continue;
        }
        pending += state.unfinished;
      }
      if (pending === 0) return true;
      if (Date.now() >= deadline) {
        console.warn(
          `Channel queue drain timeout: channel=${channelId} pending=${pending}`,
        );
        return false;
      }
      await Bun.sleep(5);
    }
  }

  async cancelChannel(
    channelId: string,
    opts: { graceTimeoutMs?: number } = {},
  ): Promise<[number, boolean]> {
    const graceMs = opts.graceTimeoutMs ?? 3000;
    let interrupted = 0;
    const matched: [string, QueueState<T>][] = [];
    for (const [key, state] of [...this.queues.entries()]) {
      const parsed = JSON.parse(key) as [string, string, number];
      if (parsed[0] !== channelId) continue;
      matched.push([key, state]);
      interrupted += state.items.length;
      state.unfinished = Math.max(0, state.unfinished - state.items.length);
      state.items = [];
      interrupted += state.unfinished;
      state.cancelled = true;
      this.wakeState(state);
    }
    let allSettled = true;
    if (matched.length > 0) {
      const settled = await Promise.race([
        Promise.allSettled(matched.map(([, s]) => s.consumerPromise)).then(
          () => true,
        ),
        Bun.sleep(Math.max(0, graceMs)).then(() => false),
      ]);
      allSettled = settled;
    }
    for (const [key, state] of matched) {
      if (!state.consumerDone) {
        allSettled = false;
        continue;
      }
      state.items = [];
      state.unfinished = 0;
      if (this.queues.get(key) === state) this.queues.delete(key);
      this.wakeState(state);
    }
    return [interrupted, allSettled];
  }

  async stopAll(): Promise<void> {
    this.closed = true;
    this.running = false;
    this.wakeAdmissions();
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    const states = [...this.queues.values()];
    for (const state of states) {
      state.cancelled = true;
      this.wakeState(state);
    }
    if (states.length > 0) {
      await Promise.race([
        Promise.allSettled(states.map((s) => s.consumerPromise)),
        Bun.sleep(5000),
      ]);
    }
    for (const [key, state] of [...this.queues.entries()]) {
      if (!state.consumerDone) continue;
      state.items = [];
      state.unfinished = 0;
      this.queues.delete(key);
      this.wakeState(state);
    }
    if (this.queues.size > 0) {
      throw new Error(
        `Queue shutdown incomplete; retained ${this.queues.size} queue owner(s) for retry`,
      );
    }
  }

  getMetrics(): {
    total_queues: number;
    queues: {
      channel_id: string;
      session_id: string;
      priority_level: number;
      qsize: number;
      processed_count: number;
      age_seconds: number;
      idle_seconds: number;
    }[];
  } {
    const now = Date.now();
    const queues = [];
    for (const [key, state] of this.queues.entries()) {
      const [channelId, sessionId, priority] = JSON.parse(key) as [
        string,
        string,
        number,
      ];
      queues.push({
        channel_id: channelId,
        session_id: sessionId,
        priority_level: priority,
        qsize: state.items.length,
        processed_count: state.processedCount,
        age_seconds: (now - state.createdAt) / 1000,
        idle_seconds: (now - state.lastActivity) / 1000,
      });
    }
    return { total_queues: queues.length, queues };
  }

  isClosed(): boolean {
    return this.closed;
  }
}
