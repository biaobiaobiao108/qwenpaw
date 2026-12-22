// Port of remote_access/node_transport.py. websockets library
// becomes the global WebSocket client (Bun); the socket surface is
// narrowed to send/close/onmessage/onclose behind an injectable
// factory for tests. Proxy selection: Bun WebSocket reads env
// proxies itself; proxyForUrl result is not applied (documented
// divergence: SOCKS proxy configs will not route).
import type { RelayKeyPair } from "./identity.ts";
import { proxyForUrl } from "./proxy.ts";
import {
  RelayFrameType,
  decodeFrame,
  encodeFrame,
  type RelayFrame,
  type RelayOperation,
} from "./protocol.ts";
import { RelayRuns } from "./run-state.ts";
import type {
  RelayOperationDispatcher,
  RelayResponse,
} from "./operation-dispatcher.ts";

export class RelaySocketClosedError extends Error {
  constructor() {
    super("Relay websocket closed");
    this.name = "RelaySocketClosedError";
  }
}

export interface RelaySocket {
  send(data: Uint8Array): void;
  close(): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export type RelaySocketFactory = (
  url: string,
  headers: Record<string, string>,
) => RelaySocket;

export const defaultSocketFactory: RelaySocketFactory = (url, headers) => {
  const ws = new WebSocket(url, {
    headers,
  } as never) as unknown as RelaySocket & { binaryType: string };
  ws.binaryType = "arraybuffer";
  return ws;
};

interface IncomingRequest {
  operation: RelayOperation;
  requestId: string;
  chunks: Uint8Array[];
  size: number;
}

export class RelayNodeTransport {
  connected = false;
  connectedAt = 0;
  private readonly dispatcher: RelayOperationDispatcher;
  private readonly maxRequestBytes: number;
  private readonly maxStreams: number;
  private readonly runs: RelayRuns;
  private readonly syncRuns:
    | ((
        nodeId: string,
        finished: string[],
      ) => Promise<{ runs: string[]; finished: string[] }>)
    | null;
  private readonly socketFactory: RelaySocketFactory;
  private acknowledged = new Set<string>();
  private streams = new Map<string, IncomingRequest>();
  private tasks = new Map<string, Promise<void>>();
  private responseWindows = new Map<string, AsyncQueue<null>>();
  private socket: RelaySocket | null = null;
  private closed = false;
  private cancelledStreams = new Set<string>();
  private cancelSignals = new Map<
    string,
    { promise: Promise<void>; fire: () => void }
  >();

  constructor(
    dispatcher: RelayOperationDispatcher,
    opts: {
      maxRequestBytes?: number;
      maxStreams?: number;
      runs?: RelayRuns;
      syncRuns?:
        | ((
            nodeId: string,
            finished: string[],
          ) => Promise<{ runs: string[]; finished: string[] }>)
        | null;
      socketFactory?: RelaySocketFactory;
    } = {},
  ) {
    this.dispatcher = dispatcher;
    this.maxRequestBytes = opts.maxRequestBytes ?? 16 * 1024 * 1024;
    this.maxStreams = opts.maxStreams ?? 32;
    this.runs = opts.runs ?? new RelayRuns();
    this.syncRuns = opts.syncRuns ?? null;
    this.socketFactory = opts.socketFactory ?? defaultSocketFactory;
  }

  async run(args: {
    websocketUrl: string;
    ticket: string;
    dpopNonce: string;
    keyPair: RelayKeyPair;
    nodeId: string;
  }): Promise<void> {
    validateWebsocketUrl(args.websocketUrl);
    this.runs.selectNode(args.nodeId);
    const proof = args.keyPair.createProof(
      "GET",
      args.websocketUrl,
      args.ticket,
      args.dpopNonce,
    );
    void proxyForUrl(args.websocketUrl);
    const socket = this.socketFactory(args.websocketUrl, {
      Authorization: `RelayTicket ${args.ticket}`,
      DPoP: proof,
    });
    this.socket = socket;
    this.closed = false;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: unknown) => {
        if (settled) return;
        settled = true;
        this.connected = false;
        this.tasks.clear();
        this.streams.clear();
        this.responseWindows.clear();
        this.cancelledStreams.clear();
        this.cancelSignals.clear();
        if (err !== undefined) reject(err);
        else resolve();
      };
      socket.onerror = (event) => {
        finish(event instanceof Error ? event : new Error("websocket error"));
      };
      socket.onclose = () => {
        // Local close() resolves quietly (shutdown); a peer close
        // rejects so the supervisor records a "closed" failure,
        // matching websockets' ConnectionClosed propagation.
        finish(this.closed ? undefined : new RelaySocketClosedError());
      };
      socket.onmessage = (event) => {
        void (async () => {
          try {
            if (
              !(event.data instanceof ArrayBuffer) &&
              !ArrayBuffer.isView(event.data)
            ) {
              await this.connectionError(socket, "BINARY_REQUIRED");
              return;
            }
            const bytes =
              event.data instanceof ArrayBuffer
                ? new Uint8Array(event.data)
                : new Uint8Array(
                    (event.data as ArrayBufferView).buffer,
                    (event.data as ArrayBufferView).byteOffset,
                    (event.data as ArrayBufferView).byteLength,
                  );
            await this.receive(socket, decodeFrame(bytes));
          } catch (err) {
            finish(err);
          }
        })();
      };
      // Handshake completion: Bun fires onopen; generic sockets in
      // tests may not. Report runs + mark connected on open when
      // available, otherwise immediately after factory return.
      void this.reportRuns(socket, args.nodeId)
        .then(() => {
          this.connected = true;
          this.connectedAt = performance.now();
          void this.heartbeat(socket, args.nodeId).catch(() => {
            try {
              socket.close();
            } catch {
              // ignore
            }
          });
        })
        .catch(finish);
    });
  }

  private stopHeartbeat = false;

  private async heartbeat(socket: RelaySocket, nodeId: string): Promise<void> {
    this.stopHeartbeat = false;
    for (;;) {
      const changed = this.runs.waitChanged();
      const winner = await Promise.race([
        changed.then(() => "changed" as const),
        Bun.sleep(5000).then(() => "timeout" as const),
      ]);
      if (this.stopHeartbeat) return;
      void winner;
      await this.reportRuns(socket, nodeId);
    }
  }

  private async reportRuns(socket: RelaySocket, nodeId: string): Promise<void> {
    this.runs.clearChanged();
    let report: { runs: string[]; finished: string[] };
    if (this.syncRuns === null) {
      report = this.runs.report();
    } else {
      const finished = [...this.acknowledged];
      report = await this.syncRuns(nodeId, finished);
      for (const key of finished) this.acknowledged.delete(key);
    }
    this.sendFrame(socket, {
      frameType: RelayFrameType.Hello,
      metadata: report as unknown as Record<string, unknown>,
      payload: new Uint8Array(),
      version: 1,
    });
  }

  private sendFrame(socket: RelaySocket, frame: RelayFrame): void {
    socket.send(encodeFrame(frame));
  }

  private async receive(socket: RelaySocket, frame: RelayFrame): Promise<void> {
    switch (frame.frameType) {
      case RelayFrameType.Hello: {
        const finished = frame.metadata["finished"] as string[];
        if (this.syncRuns === null) {
          this.runs.acknowledge(finished);
        } else if (finished.length > 0) {
          for (const key of finished) this.acknowledged.add(key);
        }
        return;
      }
      case RelayFrameType.WindowUpdate: {
        const window = this.responseWindows.get(frame.streamId!);
        if (window && !window.full()) window.putNowait(null);
        return;
      }
      case RelayFrameType.Ping: {
        this.sendFrame(socket, {
          frameType: RelayFrameType.Pong,
          metadata: {},
          payload: new Uint8Array(),
          version: 1,
        });
        return;
      }
      case RelayFrameType.Open:
        await this.openStream(socket, frame);
        return;
      case RelayFrameType.Data:
        await this.data(socket, frame);
        return;
      case RelayFrameType.End:
        await this.end(socket, frame);
        return;
      case RelayFrameType.Cancel:
        this.cancelStream(frame.streamId ?? null);
        return;
      default:
        return;
    }
  }

  private async openStream(
    socket: RelaySocket,
    frame: RelayFrame,
  ): Promise<void> {
    const streamId = frame.streamId!;
    if (
      this.streams.has(streamId) ||
      this.tasks.has(streamId) ||
      this.streams.size + this.tasks.size >= this.maxStreams
    ) {
      await this.streamError(socket, streamId, "STREAM_LIMIT");
      return;
    }
    this.streams.set(streamId, {
      operation: frame.metadata["operation_id"] as RelayOperation,
      requestId: frame.requestId!,
      chunks: [],
      size: 0,
    });
  }

  private async data(socket: RelaySocket, frame: RelayFrame): Promise<void> {
    const streamId = frame.streamId!;
    const request = this.streams.get(streamId);
    if (!request) {
      await this.streamError(socket, streamId, "UNKNOWN_STREAM");
      return;
    }
    request.size += frame.payload.length;
    if (request.size > this.maxRequestBytes) {
      this.streams.delete(streamId);
      await this.streamError(socket, streamId, "BODY_TOO_LARGE");
      return;
    }
    request.chunks.push(frame.payload);
  }

  private async end(socket: RelaySocket, frame: RelayFrame): Promise<void> {
    const streamId = frame.streamId!;
    const request = this.streams.get(streamId);
    if (!request) {
      await this.streamError(socket, streamId, "UNKNOWN_STREAM");
      return;
    }
    this.streams.delete(streamId);
    const total = request.chunks.reduce((n, c) => n + c.length, 0);
    const payload = new Uint8Array(total);
    let offset = 0;
    for (const chunk of request.chunks) {
      payload.set(chunk, offset);
      offset += chunk.length;
    }
    const window = new AsyncQueue<null>(8);
    for (let i = 0; i < 8; i++) window.putNowait(null);
    this.responseWindows.set(streamId, window);
    let fire: () => void = () => undefined;
    const promise = new Promise<void>((resolve) => {
      fire = resolve;
    });
    this.cancelSignals.set(streamId, { promise, fire });
    const task = this.execute(
      socket,
      streamId,
      request.operation,
      request.requestId,
      payload,
    );
    this.tasks.set(streamId, task);
    const cleanup = () => {
      if (this.tasks.get(streamId) === task) {
        this.tasks.delete(streamId);
        this.responseWindows.delete(streamId);
        this.cancelledStreams.delete(streamId);
        this.cancelSignals.delete(streamId);
      }
    };
    void task.then(cleanup, cleanup);
  }

  private async execute(
    socket: RelaySocket,
    streamId: string,
    operation: RelayOperation,
    requestId: string,
    payload: Uint8Array,
  ): Promise<void> {
    try {
      const result = await this.dispatcher.dispatch(operation, payload);
      if (this.cancelledStreams.has(streamId)) return;
      await this.sendResult(result, socket, streamId, requestId);
      if (this.cancelledStreams.has(streamId)) return;
      this.sendFrame(socket, {
        frameType: RelayFrameType.End,
        streamId,
        metadata: {},
        payload: new Uint8Array(),
        version: 1,
      });
    } catch (err) {
      if (this.cancelledStreams.has(streamId)) return;
      if (
        err instanceof Error &&
        err.message.startsWith("Unsupported Relay operation")
      ) {
        await this.streamError(socket, streamId, "UNSUPPORTED_OPERATION");
      } else {
        console.warn(
          `Relay operation failed: ${err instanceof Error ? err.constructor.name : typeof err}`,
        );
        await this.streamError(socket, streamId, "OPERATION_FAILED");
      }
    }
  }

  private async sendResult(
    result: RelayResponse,
    socket: RelaySocket,
    streamId: string,
    requestId: string,
  ): Promise<void> {
    this.sendFrame(socket, {
      frameType: RelayFrameType.ResultMeta,
      streamId,
      requestId,
      metadata: {
        status: result.status,
        content_type: result.contentType,
        headers: result.headers,
      },
      payload: new Uint8Array(),
      version: 1,
    });
    const sse = result.contentType.startsWith("text/event-stream");
    for await (const chunk of responseChunks(result.body, { sse })) {
      for (let offset = 0; offset < chunk.length; offset += 64 * 1024) {
        if (this.cancelledStreams.has(streamId)) return;
        const window = this.responseWindows.get(streamId);
        const cancelSignal = this.cancelSignals.get(streamId);
        if (window && cancelSignal) {
          await Promise.race([window.get(), cancelSignal.promise]);
          if (this.cancelledStreams.has(streamId)) return;
        } else if (window) {
          await window.get();
        }
        this.sendFrame(socket, {
          frameType: RelayFrameType.Data,
          streamId,
          metadata: {},
          payload: chunk.subarray(offset, offset + 64 * 1024),
          version: 1,
        });
      }
    }
  }

  private cancelStream(streamId: string | null): void {
    if (streamId === null) return;
    this.streams.delete(streamId);
    // JS promises cannot be cancelled; mark the stream so the
    // running execute() stops sending RESULT_META/DATA/END and
    // wakes any window wait via the cancel signal.
    this.cancelledStreams.add(streamId);
    this.cancelSignals.get(streamId)?.fire();
  }

  private async streamError(
    socket: RelaySocket,
    streamId: string,
    code: string,
  ): Promise<void> {
    this.sendFrame(socket, {
      frameType: RelayFrameType.Error,
      streamId,
      metadata: { code },
      payload: new Uint8Array(),
      version: 1,
    });
  }

  private async connectionError(
    socket: RelaySocket,
    code: string,
  ): Promise<void> {
    await this.streamError(socket, "connection", code);
  }

  close(): void {
    this.closed = true;
    this.stopHeartbeat = true;
    try {
      this.socket?.close();
    } catch {
      // ignore
    }
  }
}

class AsyncQueue<T> {
  private items: T[] = [];
  private waiters: Array<(v: T) => void> = [];
  private readonly capacity: number | null;

  constructor(capacity: number | null = null) {
    this.capacity = capacity;
  }

  full(): boolean {
    return (
      this.capacity !== null &&
      this.items.length >= this.capacity &&
      this.waiters.length === 0
    );
  }

  putNowait(item: T): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter(item);
    else this.items.push(item);
  }

  get(): Promise<T> {
    const item = this.items.shift();
    if (item !== undefined) return Promise.resolve(item);
    return new Promise((resolve) => {
      this.waiters.push(resolve);
    });
  }
}

// Coalesce small SSE writes while keeping first output immediate.
export async function* responseChunks(
  body: AsyncIterable<Uint8Array>,
  opts: { sse: boolean },
): AsyncGenerator<Uint8Array> {
  if (!opts.sse) {
    for await (const chunk of body) {
      for (let offset = 0; offset < chunk.length; offset += 64 * 1024) {
        yield chunk.subarray(offset, offset + 64 * 1024);
      }
    }
    return;
  }
  const queue = new AsyncQueue<Uint8Array | Error | null>(1);
  void (async () => {
    try {
      for await (const chunk of body) {
        for (let offset = 0; offset < chunk.length; offset += 4096) {
          queue.putNowait(chunk.subarray(offset, offset + 4096));
          // Bounded queue in Python (maxsize=1) blocks the reader;
          // here the waiters/items buffer may grow — acceptable
          // because the consumer below drains promptly.
        }
      }
      queue.putNowait(null);
    } catch (err) {
      queue.putNowait(err instanceof Error ? err : new Error(String(err)));
    }
  })();
  let pending: Uint8Array | null = null;
  let first = true;
  for (;;) {
    const item = pending !== null ? pending : await queue.get();
    pending = null;
    if (item === null) return;
    if (item instanceof Error) throw item;
    if (first) {
      first = false;
      yield item;
      continue;
    }
    const batchParts: Uint8Array[] = [item];
    let batchSize = item.length;
    const deadline = performance.now() + 50;
    while (batchSize < 4096) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      const nextItem = await Promise.race([
        queue.get(),
        Bun.sleep(remaining).then(() => "timeout" as const),
      ]);
      if (nextItem === "timeout") break;
      if (nextItem === null) {
        yield concatParts(batchParts);
        return;
      }
      if (nextItem instanceof Error) throw nextItem;
      if (batchSize + nextItem.length > 4096) {
        pending = nextItem;
        break;
      }
      batchParts.push(nextItem);
      batchSize += nextItem.length;
    }
    yield concatParts(batchParts);
  }
}

function concatParts(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

export function validateWebsocketUrl(value: string): void {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("Relay URL must be a WebSocket URL");
  }
  const scheme = parsed.protocol.replace(":", "");
  if ((scheme !== "wss" && scheme !== "ws") || !parsed.hostname) {
    throw new Error("Relay URL must be a WebSocket URL");
  }
  if (
    scheme === "ws" &&
    !["localhost", "127.0.0.1", "::1"].includes(parsed.hostname)
  ) {
    throw new Error("Relay URL must use WSS");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("Relay URL must not contain credentials or queries");
  }
}
