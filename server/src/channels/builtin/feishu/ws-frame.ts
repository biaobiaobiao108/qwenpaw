// Minimal protobuf codec for the Lark long-connection Frame message
// (lark_oapi.ws.pb.pbbp2_pb2.Frame):
//   1 SeqID int64, 2 LogID int64, 3 service int32, 4 method int32,
//   5 headers repeated Header{1 key string, 2 value string},
//   6 payload_encoding string, 7 payload_type string, 8 payload bytes,
//   9 LogIDNew string.
// Only the fields the gateway protocol uses are materialized; unknown
// fields are skipped on decode (the response frame is rebuilt from
// the decoded fields, mirroring the SDK mutating its Frame object).

export interface FeishuFrameHeader {
  key: string;
  value: string;
}

export interface FeishuFrame {
  seqId: bigint;
  logId: bigint;
  service: number;
  method: number;
  headers: FeishuFrameHeader[];
  payloadEncoding?: string;
  payloadType?: string;
  payload?: Uint8Array;
  logIdNew?: string;
}

function encodeVarint(value: bigint): Uint8Array {
  const out: number[] = [];
  let v = value;
  do {
    let byte = Number(v & 0x7fn);
    v >>= 7n;
    if (v !== 0n) byte |= 0x80;
    out.push(byte);
  } while (v !== 0n);
  return new Uint8Array(out);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function lenField(field: number, data: Uint8Array): Uint8Array {
  return concat([
    encodeVarint(BigInt(field << 3) | 2n),
    encodeVarint(BigInt(data.length)),
    data,
  ]);
}

function varintField(field: number, value: bigint): Uint8Array {
  return concat([encodeVarint(BigInt(field << 3)), encodeVarint(value)]);
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function encodeFrame(frame: FeishuFrame): Uint8Array {
  const parts: Uint8Array[] = [];
  if (frame.seqId !== 0n) parts.push(varintField(1, frame.seqId));
  if (frame.logId !== 0n) parts.push(varintField(2, frame.logId));
  if (frame.service !== 0) parts.push(varintField(3, BigInt(frame.service)));
  parts.push(varintField(4, BigInt(frame.method)));
  for (const h of frame.headers) {
    const headerBytes = concat([
      lenField(1, encoder.encode(h.key)),
      lenField(2, encoder.encode(h.value)),
    ]);
    parts.push(lenField(5, headerBytes));
  }
  if (frame.payloadEncoding) {
    parts.push(lenField(6, encoder.encode(frame.payloadEncoding)));
  }
  if (frame.payloadType) {
    parts.push(lenField(7, encoder.encode(frame.payloadType)));
  }
  if (frame.payload) parts.push(lenField(8, frame.payload));
  if (frame.logIdNew) parts.push(lenField(9, encoder.encode(frame.logIdNew)));
  return concat(parts);
}

interface ReaderState {
  pos: number;
}

function readVarint(bytes: Uint8Array, state: ReaderState): bigint {
  let result = 0n;
  let shift = 0n;
  for (;;) {
    if (state.pos >= bytes.length) throw new Error("truncated varint");
    const byte = bytes[state.pos++] as number;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return result;
    shift += 7n;
    if (shift > 70n) throw new Error("varint too long");
  }
}

function readLenBytes(bytes: Uint8Array, state: ReaderState): Uint8Array {
  const len = Number(readVarint(bytes, state));
  if (state.pos + len > bytes.length) throw new Error("truncated field");
  const out = bytes.slice(state.pos, state.pos + len);
  state.pos += len;
  return out;
}

function skipField(bytes: Uint8Array, state: ReaderState, wire: number): void {
  if (wire === 0) {
    readVarint(bytes, state);
  } else if (wire === 2) {
    readLenBytes(bytes, state);
  } else if (wire === 5) {
    state.pos += 4;
  } else if (wire === 1) {
    state.pos += 8;
  } else {
    throw new Error(`unsupported wire type ${wire}`);
  }
  if (state.pos > bytes.length) throw new Error("truncated field");
}

function decodeHeader(bytes: Uint8Array): FeishuFrameHeader {
  const state: ReaderState = { pos: 0 };
  let key = "";
  let value = "";
  while (state.pos < bytes.length) {
    const tag = readVarint(bytes, state);
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (field === 1 && wire === 2)
      key = decoder.decode(readLenBytes(bytes, state));
    else if (field === 2 && wire === 2)
      value = decoder.decode(readLenBytes(bytes, state));
    else skipField(bytes, state, wire);
  }
  return { key, value };
}

export function decodeFrame(bytes: Uint8Array): FeishuFrame {
  const frame: FeishuFrame = {
    seqId: 0n,
    logId: 0n,
    service: 0,
    method: 0,
    headers: [],
  };
  const state: ReaderState = { pos: 0 };
  while (state.pos < bytes.length) {
    const tag = readVarint(bytes, state);
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (
      wire === 0 &&
      (field === 1 || field === 2 || field === 3 || field === 4)
    ) {
      const v = readVarint(bytes, state);
      if (field === 1) frame.seqId = v;
      else if (field === 2) frame.logId = v;
      else if (field === 3) frame.service = Number(v);
      else frame.method = Number(v);
    } else if (wire === 2) {
      const data = readLenBytes(bytes, state);
      if (field === 5) frame.headers.push(decodeHeader(data));
      else if (field === 6) frame.payloadEncoding = decoder.decode(data);
      else if (field === 7) frame.payloadType = decoder.decode(data);
      else if (field === 8) frame.payload = data;
      else if (field === 9) frame.logIdNew = decoder.decode(data);
    } else {
      skipField(bytes, state, wire);
    }
  }
  return frame;
}

export function frameHeader(frame: FeishuFrame, key: string): string {
  for (const h of frame.headers) {
    if (h.key === key) return h.value;
  }
  throw new Error(`header not found: ${key}`);
}
