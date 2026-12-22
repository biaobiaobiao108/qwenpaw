// Shared console run hub: one producer run per chat feeds any number
// of SSE subscribers. The run continues after the HTTP client
// disconnects (Python TaskTracker semantics); reconnect attaches to
// the buffered replay plus the live tail, and a finished or missing
// run yields an immediately-terminated stream.
export interface ConsoleRun {
  chatId: string;
  buffer: string[];
  finished: boolean;
  aborted: boolean;
  subscribers: Set<() => void>;
  abortListeners: Set<() => void>;
}

export class ConsoleRunHub {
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
      finished: false,
      aborted: false,
      subscribers: new Set(),
      abortListeners: new Set(),
    };
    this.runs.set(chatId, run);
    return run;
  }

  emit(run: ConsoleRun, sse: string): void {
    run.buffer.push(sse);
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
    for (const notify of [...run.abortListeners]) notify();
    return true;
  }

  async *subscribe(run: ConsoleRun): AsyncGenerator<string> {
    let index = 0;
    for (;;) {
      if (index < run.buffer.length) {
        yield run.buffer[index] as string;
        index += 1;
        continue;
      }
      if (run.finished) return;
      await new Promise<void>((resolve) => {
        run.subscribers.add(resolve);
      });
    }
  }
}

export function sseResponse(
  body: AsyncIterable<string> | Iterable<string>,
  status = 200,
): Response {
  const encoder = new TextEncoder();
  const iterator =
    Symbol.asyncIterator in Object(body)
      ? (body as AsyncIterable<string>)[Symbol.asyncIterator]()
      : (body as Iterable<string>)[Symbol.iterator]();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await iterator.next();
      if (next.done) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(next.value));
    },
    async cancel() {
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
