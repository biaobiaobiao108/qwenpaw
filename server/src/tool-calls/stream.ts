// Port of tool_calls/_stream.py: fan-out notifier for live tool
// output subscribers. Python asyncio.Queue becomes a small async
// queue with a sentinel close.
import type { ContentBlock } from "../agentscope/message.ts";

export type ToolStreamChunk = ContentBlock[];

const SENTINEL = Symbol("tool-stream-sentinel");

class AsyncQueue<T> {
  private items: T[] = [];
  private waiters: Array<(v: T) => void> = [];

  put(item: T): void {
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter(item);
    } else {
      this.items.push(item);
    }
  }

  get(): Promise<T> {
    const item = this.items.shift();
    if (item !== undefined) return Promise.resolve(item);
    return new Promise((resolve) => {
      this.waiters.push(resolve);
    });
  }
}

export class ToolStream {
  readonly toolCallId: string;
  readonly sessionId: string;
  private subscribers: Array<AsyncQueue<ToolStreamChunk | typeof SENTINEL>> =
    [];
  private closed = false;

  constructor(args: { toolCallId: string; sessionId: string }) {
    this.toolCallId = args.toolCallId;
    this.sessionId = args.sessionId;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  addSubscriber(queue: AsyncQueue<ToolStreamChunk | typeof SENTINEL>): void {
    this.subscribers = [...this.subscribers, queue];
  }

  removeSubscriber(queue: AsyncQueue<ToolStreamChunk | typeof SENTINEL>): void {
    this.subscribers = this.subscribers.filter((q) => q !== queue);
  }

  async append(chunk: ToolStreamChunk): Promise<void> {
    if (this.closed) return;
    for (const queue of this.subscribers) {
      queue.put(chunk);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const queue of this.subscribers) {
      queue.put(SENTINEL);
    }
  }

  async *subscribe(): AsyncGenerator<ToolStreamChunk> {
    const queue = new AsyncQueue<ToolStreamChunk | typeof SENTINEL>();
    this.addSubscriber(queue);
    if (this.closed) queue.put(SENTINEL);
    try {
      for (;;) {
        const item = await queue.get();
        if (item === SENTINEL) return;
        yield item;
      }
    } finally {
      this.removeSubscriber(queue);
    }
  }
}
