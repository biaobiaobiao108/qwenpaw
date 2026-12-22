// Port of app/replay_persistence.py. The Python ContextVar becomes
// an AsyncLocalStorage store so concurrent turns keep their own
// receipt.
import { AsyncLocalStorage } from "node:async_hooks";

export interface ReplayStoreLike {
  readReplayPage(args: {
    session_id: string;
    turn_id: string;
    through: number;
    after: number;
  }): Array<[number, string]>;
}

export class ReplayReceipt {
  readonly store: ReplayStoreLike;
  readonly session_id: string;
  readonly user_id: string;
  readonly channel: string;
  readonly turn_id: string;
  readonly message_id: string;
  readonly ordinal: number;
  readonly sequence: number;
  readonly committed: boolean;
  constructor(
    store: ReplayStoreLike,
    session_id: string,
    user_id: string,
    channel: string,
    turn_id: string,
    message_id: string,
    ordinal: number,
    sequence: number,
    committed = true,
  ) {
    this.store = store;
    this.session_id = session_id;
    this.user_id = user_id;
    this.channel = channel;
    this.turn_id = turn_id;
    this.message_id = message_id;
    this.ordinal = ordinal;
    this.sequence = sequence;
    this.committed = committed;
  }
  readPage(through: number, after: number): Array<[number, string]> {
    return this.store.readReplayPage({
      session_id: this.session_id,
      turn_id: this.turn_id,
      through,
      after,
    });
  }
}

interface ReceiptBox {
  current: ReplayReceipt | null;
}

const storage = new AsyncLocalStorage<ReceiptBox>();
let sharedBox: ReceiptBox | null = null;

function box(): ReceiptBox {
  const existing = storage.getStore();
  if (existing) return existing;
  if (sharedBox === null) sharedBox = { current: null };
  storage.enterWith(sharedBox);
  return sharedBox;
}

export function getReplayReceipt(): ReplayReceipt | null {
  return box().current;
}

// Mutating the box (instead of storage.enterWith) keeps writes made
// inside awaited recorder calls visible to the caller continuation,
// matching Python ContextVar.set in a single task. Concurrent turns
// must run inside runWithReplayReceipt to stay isolated.
export function setReplayReceipt(receipt: ReplayReceipt | null): void {
  box().current = receipt;
}
export function runWithReplayReceipt<T>(
  receipt: ReplayReceipt | null,
  fn: () => T,
): T {
  return storage.run({ current: receipt }, fn);
}

export class ReplayEvent extends String {
  readonly replay: string;
  constructor(wire: string, replay: string) {
    super(wire);
    this.replay = replay;
  }
}
