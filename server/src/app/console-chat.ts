// Shared console run hub: one producer run per chat feeds any number
// of SSE subscribers. The run continues after the HTTP client
// disconnects (Python TaskTracker semantics); reconnect attaches to
// the buffered replay plus the live tail, and a finished or missing
// run yields an immediately-terminated stream.
export interface ConsoleRun {
  chatId: string;
  buffer: string[];
  offset: number;
  bytes: number;
  finished: boolean;
  aborted: boolean;
  subscribers: Set<() => void>;
  controller: AbortController;
}

export class ConsoleRunHub {
  constructor(private readonly replayBytes = 8 * 1024 * 1024) {}
  private runs = new Map<string, ConsoleRun>();

  get(chatId: string): ConsoleRun | undefined {
    return this.runs.get(chatId);
  }

  isRunning(chatId: string): boolean {
    const run = this.runs.get(chatId);
    return run !== undefined && !run.finished;
  }

  start(chatId: string): ConsoleRun {
    const run: ConsoleRun = {
      chatId,
      buffer: [],
      offset: 0,
      bytes: 0,
      finished: false,
      aborted: false,
      subscribers: new Set(),
      controller: new AbortController(),
    };
    this.runs.set(chatId, run);
    return run;
  }

  emit(run: ConsoleRun, sse: string): void {
    const bytes = Buffer.byteLength(sse);
    // Evict whole windows, never silently replay a truncated prefix.
    // Keep even a large individual frame intact for live consumers.
    if (run.bytes + bytes > this.replayBytes || run.buffer.length >= 32768) {
      run.offset += run.buffer.length;
      run.buffer = [];
      run.bytes = 0;
    }
    run.buffer.push(sse);
    run.bytes += bytes;
    for (const notify of [...run.subscribers]) notify();
  }

  finish(run: ConsoleRun): void {
    run.finished = true;
    for (const notify of [...run.subscribers]) notify();
    if (this.runs.get(run.chatId) === run) this.runs.delete(run.chatId);
  }

  stop(chatId: string): boolean {
    const run = this.runs.get(chatId);
    if (!run || run.finished) return false;
    run.aborted = true;
    run.controller.abort();
    return true;
  }

  response(run: ConsoleRun, materialized = false): Response {
    const subscription = new AbortController();
    return sseResponse(
      this.subscribe(
        run,
        subscription.signal,
        materialized ? run.offset + run.buffer.length : null,
      ),
      200,
      () => subscription.abort(),
    );
  }

  async *subscribe(
    run: ConsoleRun,
    signal?: AbortSignal,
    replayEnd: number | null = null,
  ): AsyncGenerator<string> {
    let index = 0;
    while (!signal?.aborted) {
      if (index < run.offset) {
        if (replayEnd !== null && index === 0)
          yield 'data: {"type": "replay_end"}\n\n';
        yield 'data: {"type": "reconnect_required"}\n\n';
        return;
      }
      if (index === replayEnd) {
        replayEnd = null;
        yield 'data: {"type": "replay_end"}\n\n';
        continue;
      }
      if (index < run.offset + run.buffer.length) {
        yield run.buffer[index - run.offset] as string;
        index += 1;
        continue;
      }
      if (run.finished) return;
      await new Promise<void>((resolve) => {
        const wake = () => {
          run.subscribers.delete(wake);
          signal?.removeEventListener("abort", wake);
          resolve();
        };
        run.subscribers.add(wake);
        signal?.addEventListener("abort", wake, { once: true });
      });
    }
  }
}

export function sseResponse(
  body: AsyncIterable<string> | Iterable<string>,
  status = 200,
  onCancel?: () => void,
): Response {
  const encoder = new TextEncoder();
  const iterator =
    Symbol.asyncIterator in Object(body)
      ? (body as AsyncIterable<string>)[Symbol.asyncIterator]()
      : (body as Iterable<string>)[Symbol.iterator]();
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await iterator.next();
      if (cancelled) return;
      if (next.done) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(next.value));
    },
    async cancel() {
      cancelled = true;
      onCancel?.();
      await iterator.return?.();
    },
  });
  return new Response(stream, {
    status,
    headers: {
      "content-type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
