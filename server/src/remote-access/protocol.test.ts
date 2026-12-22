import { describe, expect, test } from "bun:test";
import {
  RelayFrameError,
  RelayFrameType,
  decodeFrame,
  encodeFrame,
  validateFrame,
  type RelayFrame,
} from "./protocol.ts";

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

describe("encodeFrame matches Python bytes", () => {
  test("OPEN frame with metadata and payload", () => {
    const frame: RelayFrame = {
      frameType: RelayFrameType.Open,
      streamId: "s1",
      requestId: "r1",
      metadata: { operation_id: "console.request", schema_version: 1 },
      payload: new TextEncoder().encode("hello-pay"),
      version: 1,
    };
    expect(hex(encodeFrame(frame))).toBe(
      "000000797b226d65746164617461223a7b226f7065726174696f6e5f6964223a22636f6e736f6c652e72657175657374222c22736368656d615f76657273696f6e223a317d2c22726571756573745f6964223a227231222c2273747265616d5f6964223a227331222c2274797065223a226f70656e222c2276223a317d68656c6c6f2d706179",
    );
  });

  test("HELLO frame", () => {
    const frame: RelayFrame = {
      frameType: RelayFrameType.Hello,
      metadata: { runs: ["a"], finished: [] },
      payload: new Uint8Array(),
      version: 1,
    };
    expect(hex(encodeFrame(frame))).toBe(
      "0000003e7b226d65746164617461223a7b2266696e6973686564223a5b5d2c2272756e73223a5b2261225d7d2c2274797065223a2268656c6c6f222c2276223a317d",
    );
  });

  test("PING frame has no metadata key", () => {
    const frame: RelayFrame = {
      frameType: RelayFrameType.Ping,
      metadata: {},
      payload: new Uint8Array(),
      version: 1,
    };
    expect(hex(encodeFrame(frame))).toBe(
      "000000157b2274797065223a2270696e67222c2276223a317d",
    );
  });

  test("decode round-trips the Python OPEN bytes", () => {
    const raw = Buffer.from(
      "000000797b226d65746164617461223a7b226f7065726174696f6e5f6964223a22636f6e736f6c652e72657175657374222c22736368656d615f76657273696f6e223a317d2c22726571756573745f6964223a227231222c2273747265616d5f6964223a227331222c2274797065223a226f70656e222c2276223a317d68656c6c6f2d706179",
      "hex",
    );
    const frame = decodeFrame(new Uint8Array(raw));
    expect(frame.frameType).toBe("open");
    expect(frame.streamId).toBe("s1");
    expect(frame.requestId).toBe("r1");
    expect(frame.metadata["operation_id"]).toBe("console.request");
    expect(new TextDecoder().decode(frame.payload)).toBe("hello-pay");
  });
});

describe("validateFrame", () => {
  test("rejects unsupported version", () => {
    expect(() =>
      validateFrame({
        frameType: RelayFrameType.Ping,
        metadata: {},
        payload: new Uint8Array(),
        version: 2,
      }),
    ).toThrow("Unsupported Relay protocol version: 2");
  });

  test("stream-required frames need stream_id", () => {
    expect(() =>
      validateFrame({
        frameType: RelayFrameType.Data,
        metadata: {},
        payload: new Uint8Array([1]),
        version: 1,
      }),
    ).toThrow("data frame requires stream_id");
  });

  test("OPEN needs request_id, supported operation, schema_version", () => {
    const base: RelayFrame = {
      frameType: RelayFrameType.Open,
      streamId: "s1",
      metadata: { operation_id: "console.request", schema_version: 1 },
      payload: new Uint8Array(),
      version: 1,
    };
    expect(() => validateFrame(base)).toThrow("Open frame requires request_id");
    expect(() =>
      validateFrame({
        ...base,
        requestId: "r",
        metadata: { operation_id: "nope", schema_version: 1 },
      }),
    ).toThrow("operation_id is unsupported");
    expect(() =>
      validateFrame({
        ...base,
        requestId: "r",
        metadata: { operation_id: "console.request", schema_version: 0 },
      }),
    ).toThrow("schema_version is invalid");
  });

  test("SESSION_EVENT needs metadata fields and sequence", () => {
    expect(() =>
      validateFrame({
        frameType: RelayFrameType.SessionEvent,
        metadata: { session_id: "s" },
        payload: new Uint8Array(),
        version: 1,
      }),
    ).toThrow(RelayFrameError);
  });

  test("EVENT_ACK needs session_id and sequence", () => {
    expect(() =>
      validateFrame({
        frameType: RelayFrameType.EventAck,
        metadata: {},
        payload: new Uint8Array(),
        version: 1,
        sequence: 3,
      }),
    ).toThrow("Event acknowledgement requires session_id and sequence");
  });

  test("negative sequence rejected", () => {
    expect(() =>
      validateFrame({
        frameType: RelayFrameType.Ping,
        metadata: {},
        payload: new Uint8Array(),
        version: 1,
        sequence: -1,
      }),
    ).toThrow("Frame sequence must be non-negative");
  });
});

describe("decodeFrame errors", () => {
  test("too short", () => {
    expect(() => decodeFrame(new Uint8Array([0, 1]))).toThrow(RelayFrameError);
  });

  test("unknown type", () => {
    const header = new TextEncoder().encode('{"type":"bogus","v":1}');
    const raw = new Uint8Array(4 + header.length);
    new DataView(raw.buffer).setUint32(0, header.length, false);
    raw.set(header, 4);
    expect(() => decodeFrame(raw)).toThrow("type is unsupported");
  });
});
