import { describe, expect, test } from "bun:test";
import { RelayKeyPair } from "./identity.ts";
import { RelayNodeTransport, type RelaySocket } from "./node-transport.ts";
import {
  RelayOperationDispatcher,
  type RelayResponse,
} from "./operation-dispatcher.ts";
import {
  RelayFrameType,
  decodeFrame,
  encodeFrame,
  type RelayFrame,
} from "./protocol.ts";

class FakeSocket implements RelaySocket {
  sent: Uint8Array[] = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  closedLocally = false;

  send(data: Uint8Array): void {
    this.sent.push(new Uint8Array(data));
  }

  close(): void {
    this.closedLocally = true;
    this.onclose?.();
  }

  receive(frame: RelayFrame): void {
    this.onmessage?.({ data: encodeFrame(frame) });
  }

  frames(): RelayFrame[] {
    return this.sent.map((bytes) => decodeFrame(bytes));
  }
}

async function waitFor(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (cond()) return;
    await Bun.sleep(5);
  }
  throw new Error("waitFor timed out");
}

function echoDispatcher(): RelayOperationDispatcher {
  return new RelayOperationDispatcher(
    new Map([
      [
        "console.request",
        async (payload: Uint8Array): Promise<RelayResponse> => ({
          status: 200,
          contentType: "application/octet-stream",
          headers: {},
          body: (async function* () {
            yield payload;
          })(),
        }),
      ],
    ]),
  );
}

async function startTransport(
  dispatcher: RelayOperationDispatcher,
  opts: { maxStreams?: number; maxRequestBytes?: number } = {},
) {
  const socket = new FakeSocket();
  const transport = new RelayNodeTransport(dispatcher, {
    ...opts,
    socketFactory: () => socket,
  });
  const runPromise = transport.run({
    websocketUrl: "wss://relay.example.com/ws",
    ticket: "ticket",
    dpopNonce: "nonce",
    keyPair: RelayKeyPair.generate(),
    nodeId: "node-1",
  });
  void runPromise.catch(() => undefined);
  await waitFor(() => socket.frames().length >= 1);
  return { socket, transport, runPromise };
}

function openFrame(streamId: string): RelayFrame {
  return {
    frameType: RelayFrameType.Open,
    streamId,
    requestId: `req-${streamId}`,
    metadata: { operation_id: "console.request", schema_version: 1 },
    payload: new Uint8Array(),
    version: 1,
  };
}

describe("RelayNodeTransport", () => {
  test("sends HELLO report first", async () => {
    const { socket, transport } = await startTransport(echoDispatcher());
    const first = socket.frames()[0]!;
    expect(first.frameType).toBe(RelayFrameType.Hello);
    transport.close();
    await Bun.sleep(10);
  });

  test("OPEN/DATA/END echoes payload through RESULT_META/DATA/END", async () => {
    const { socket, transport } = await startTransport(echoDispatcher());
    socket.receive(openFrame("s1"));
    socket.receive({
      frameType: RelayFrameType.Data,
      streamId: "s1",
      metadata: {},
      payload: new TextEncoder().encode("ping-body"),
      version: 1,
    });
    socket.receive({
      frameType: RelayFrameType.End,
      streamId: "s1",
      metadata: {},
      payload: new Uint8Array(),
      version: 1,
    });
    await waitFor(() =>
      socket.frames().some((f) => f.frameType === RelayFrameType.End),
    );
    const frames = socket.frames();
    const meta = frames.find((f) => f.frameType === RelayFrameType.ResultMeta)!;
    expect(meta.metadata["status"]).toBe(200);
    const data = frames.find((f) => f.frameType === RelayFrameType.Data)!;
    expect(new TextDecoder().decode(data.payload)).toBe("ping-body");
    transport.close();
  });

  test("PING answers PONG", async () => {
    const { socket, transport } = await startTransport(echoDispatcher());
    socket.receive({
      frameType: RelayFrameType.Ping,
      metadata: {},
      payload: new Uint8Array(),
      version: 1,
    });
    await waitFor(() =>
      socket.frames().some((f) => f.frameType === RelayFrameType.Pong),
    );
    transport.close();
  });

  test("duplicate OPEN gets STREAM_LIMIT", async () => {
    const { socket, transport } = await startTransport(echoDispatcher());
    socket.receive(openFrame("s1"));
    socket.receive(openFrame("s1"));
    await waitFor(() =>
      socket
        .frames()
        .some(
          (f) =>
            f.frameType === RelayFrameType.Error &&
            f.metadata["code"] === "STREAM_LIMIT",
        ),
    );
    transport.close();
  });

  test("oversized DATA gets BODY_TOO_LARGE", async () => {
    const { socket, transport } = await startTransport(echoDispatcher(), {
      maxRequestBytes: 4,
    });
    socket.receive(openFrame("s1"));
    socket.receive({
      frameType: RelayFrameType.Data,
      streamId: "s1",
      metadata: {},
      payload: new Uint8Array(5),
      version: 1,
    });
    await waitFor(() =>
      socket
        .frames()
        .some(
          (f) =>
            f.frameType === RelayFrameType.Error &&
            f.metadata["code"] === "BODY_TOO_LARGE",
        ),
    );
    transport.close();
  });

  test("unsupported operation gets UNSUPPORTED_OPERATION", async () => {
    const { socket, transport } = await startTransport(
      new RelayOperationDispatcher(new Map()),
    );
    socket.receive(openFrame("s1"));
    socket.receive({
      frameType: RelayFrameType.End,
      streamId: "s1",
      metadata: {},
      payload: new Uint8Array(),
      version: 1,
    });
    await waitFor(() =>
      socket
        .frames()
        .some(
          (f) =>
            f.frameType === RelayFrameType.Error &&
            f.metadata["code"] === "UNSUPPORTED_OPERATION",
        ),
    );
    transport.close();
  });

  test("CANCEL stops result frames", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const dispatcher = new RelayOperationDispatcher(
      new Map([
        [
          "console.request",
          async (): Promise<RelayResponse> => {
            await gate;
            return {
              status: 200,
              contentType: "application/octet-stream",
              headers: {},
              body: (async function* () {
                yield new TextEncoder().encode("late");
              })(),
            };
          },
        ],
      ]),
    );
    const { socket, transport } = await startTransport(dispatcher);
    socket.receive(openFrame("s1"));
    socket.receive({
      frameType: RelayFrameType.End,
      streamId: "s1",
      metadata: {},
      payload: new Uint8Array(),
      version: 1,
    });
    await Bun.sleep(20);
    socket.receive({
      frameType: RelayFrameType.Cancel,
      streamId: "s1",
      metadata: {},
      payload: new Uint8Array(),
      version: 1,
    });
    release();
    await Bun.sleep(30);
    const frames = socket.frames();
    expect(frames.some((f) => f.frameType === RelayFrameType.ResultMeta)).toBe(
      false,
    );
    expect(frames.some((f) => f.frameType === RelayFrameType.End)).toBe(false);
    transport.close();
  });
});
