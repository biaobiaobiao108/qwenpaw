// Port of lark_oapi.ws.client.Client essentials: endpoint discovery
// (POST /callback/ws/endpoint), one long-connection lifecycle (ping
// loop, chunk combining, event/card dispatch with biz_rt response
// frames, CONTROL ping/pong handling). Reconnect supervision lives
// in the platform (Python: driver supervisor with auto_reconnect
// disabled in the SDK client).
import { createDecipheriv, createHash } from "node:crypto";
import {
  decodeFrame,
  encodeFrame,
  frameHeader,
  type FeishuFrame,
} from "./ws-frame.ts";

export interface FeishuSocket {
  send(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number }) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export type FeishuSocketFactory = (url: string) => FeishuSocket;

export interface FeishuClientConfigValues {
  pingIntervalS: number;
  reconnectCount: number;
  reconnectIntervalS: number;
  reconnectNonceS: number;
}

const DEFAULT_CONFIG: FeishuClientConfigValues = {
  pingIntervalS: 120,
  reconnectCount: -1,
  reconnectIntervalS: 120,
  reconnectNonceS: 30,
};

const KNOWN_EVENT_TYPES = new Set([
  "im.message.receive_v1",
  "card.action.trigger",
  "im.message.reaction_created_v1",
  "im.message.reaction_deleted_v1",
]);

type JsonObj = Record<string, unknown>;

function asObj(v: unknown): JsonObj {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as JsonObj)
    : {};
}

function decryptEventPayload(encryptB64: string, encryptKey: string): string {
  const key = createHash("sha256").update(encryptKey, "utf8").digest();
  const enc = Buffer.from(encryptB64, "base64");
  if (enc.length < 32 || enc.length % 16 !== 0) {
    throw new Error("invalid ciphertext length");
  }
  const iv = enc.subarray(0, 16);
  const decipher = createDecipheriv("aes-256-cbc", key, iv);
  const plain = Buffer.concat([
    decipher.update(enc.subarray(16)),
    decipher.final(),
  ]);
  return plain.toString("utf8");
}

async function socketDataToBytes(data: unknown): Promise<Uint8Array> {
  if (typeof data === "string") return new TextEncoder().encode(data);
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (typeof Blob !== "undefined" && data instanceof Blob) {
    return new Uint8Array(await data.arrayBuffer());
  }
  return new TextEncoder().encode(String(data));
}

export interface FeishuWsClientDeps {
  fetchFn?: typeof fetch | undefined;
  socketFactory?: FeishuSocketFactory | undefined;
  proxyUrl?: string | undefined;
  /** Milliseconds; overrides the server-provided ping interval. */
  pingIntervalMs?: number | undefined;
  onMessageEvent?: ((payload: JsonObj) => Promise<unknown>) | undefined;
  onCardEvent?: ((payload: JsonObj) => Promise<unknown>) | undefined;
  /** Called for every successfully decoded frame (health tracking). */
  onFrame?: (() => void) | undefined;
}

export interface FeishuWsClientConfig {
  appId: string;
  appSecret: string;
  domain: string;
  encryptKey?: string | undefined;
}

export class FeishuWsConnection {
  readonly closed: Promise<void>;
  private resolveClosed: () => void = () => undefined;
  private socket: FeishuSocket | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private serviceId = 0;
  private stopped = false;
  private readonly chunks = new Map<
    string,
    { parts: (Uint8Array | null)[]; expiresAt: number }
  >();

  private readonly client: FeishuWsClient;
  private readonly config: FeishuClientConfigValues;

  constructor(client: FeishuWsClient, config: FeishuClientConfigValues) {
    this.client = client;
    this.config = config;
    this.closed = new Promise<void>((resolve) => {
      this.resolveClosed = resolve;
    });
  }

  get connId(): string {
    return this.client.connId;
  }

  async start(): Promise<void> {
    const url = await this.client.fetchEndpointUrl();
    const parsed = new URL(url);
    const serviceId = Number(parsed.searchParams.get("service_id") ?? "");
    this.serviceId = Number.isFinite(serviceId) ? serviceId : 0;
    this.client.noteConnection(
      parsed.searchParams.get("device_id") ?? "",
      this.serviceId,
    );
    const factory = this.client.socketFactory;
    const socket = factory(url);
    this.socket = socket;
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve();
      socket.onerror = (event) => {
        if (!this.stopped)
          reject(new Error(`websocket error: ${String(event)}`));
      };
      socket.onclose = (event) => {
        this.finish();
        reject(new Error(`websocket closed before open: ${event.code}`));
      };
      socket.onmessage = (event) => {
        void this.handleMessage(event.data);
      };
    });
    if (this.stopped) {
      socket.close();
      throw new Error("connection stopped");
    }
    const intervalMs =
      this.client.pingIntervalMs ?? this.config.pingIntervalS * 1000;
    this.pingTimer = setInterval(() => {
      this.sendPing();
    }, intervalMs);
    this.pingTimer.unref?.();
    this.sendPing();
  }

  stop(): void {
    this.stopped = true;
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    try {
      this.socket?.close();
    } catch {
      // Already closed.
    }
    this.finish();
  }

  private finish(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.resolveClosed();
  }

  private sendPing(): void {
    if (this.stopped || !this.socket) return;
    const bytes = encodeFrame({
      seqId: 0n,
      logId: 0n,
      service: this.serviceId,
      method: 0,
      headers: [{ key: "type", value: "ping" }],
    });
    try {
      this.socket.send(bytes);
    } catch {
      // Socket closing; close handler drives reconnect.
    }
  }

  private async handleMessage(data: unknown): Promise<void> {
    let bytes: Uint8Array;
    try {
      bytes = await socketDataToBytes(data);
    } catch {
      return;
    }
    let frame: FeishuFrame;
    try {
      frame = decodeFrame(bytes);
    } catch (exc) {
      console.warn(
        `Feishu WS frame decode failed (${exc instanceof Error ? exc.name : typeof exc})`,
      );
      return;
    }
    this.client.onFrame?.();
    try {
      if (frame.method === 0) {
        this.handleControl(frame);
      } else if (frame.method === 1) {
        await this.handleData(frame);
      }
    } catch (exc) {
      console.warn(
        `Feishu WS message handling failed (${exc instanceof Error ? exc.name : typeof exc})`,
      );
    }
  }

  private handleControl(frame: FeishuFrame): void {
    let type: string;
    try {
      type = frameHeader(frame, "type");
    } catch {
      return;
    }
    if (type === "ping") return;
    if (type === "pong") {
      if (!frame.payload || frame.payload.length === 0) return;
      try {
        const conf = asObj(
          JSON.parse(new TextDecoder().decode(frame.payload)) as unknown,
        );
        this.client.applyConfig(conf);
      } catch {
        // Malformed config payload ignored (SDK logs and continues).
      }
    }
  }

  private combine(
    messageId: string,
    sum: number,
    seq: number,
    chunk: Uint8Array,
  ): Uint8Array | null {
    const now = Date.now();
    let entry = this.chunks.get(messageId);
    if (entry && entry.expiresAt <= now) {
      this.chunks.delete(messageId);
      entry = undefined;
    }
    if (!entry) {
      const parts: (Uint8Array | null)[] = Array.from(
        { length: sum },
        () => null,
      );
      parts[seq] = chunk;
      this.chunks.set(messageId, { parts, expiresAt: now + 5000 });
      return null;
    }
    entry.parts[seq] = chunk;
    entry.expiresAt = now + 5000;
    if (entry.parts.some((p) => p === null)) return null;
    this.chunks.delete(messageId);
    const total = entry.parts.reduce((n, p) => n + (p?.length ?? 0), 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const part of entry.parts) {
      if (!part) continue;
      out.set(part, off);
      off += part.length;
    }
    return out;
  }

  private parsePayload(bytes: Uint8Array): JsonObj {
    let text = new TextDecoder().decode(bytes);
    let parsed: unknown = JSON.parse(text);
    const encrypt = asObj(parsed).encrypt;
    if (typeof encrypt === "string" && encrypt && this.client.encryptKey) {
      text = decryptEventPayload(encrypt, this.client.encryptKey);
      parsed = JSON.parse(text);
    }
    return asObj(parsed);
  }

  private async handleData(frame: FeishuFrame): Promise<void> {
    const start = Date.now();
    let code = 200;
    let result: unknown;
    try {
      const type = frameHeader(frame, "type");
      if (type === "card") return;
      if (type !== "event") return;
      let payloadBytes = frame.payload ?? new Uint8Array();
      const sum = Number(frameHeader(frame, "sum"));
      if (sum > 1) {
        const combined = this.combine(
          frameHeader(frame, "message_id"),
          sum,
          Number(frameHeader(frame, "seq")),
          payloadBytes,
        );
        if (combined === null) return;
        payloadBytes = combined;
      }
      const payload = this.parsePayload(payloadBytes);
      const header = asObj(payload.header);
      const eventType = String(header.event_type ?? "");
      if (!KNOWN_EVENT_TYPES.has(eventType)) {
        throw new Error(`processor not found, type: ${eventType}`);
      }
      if (eventType === "im.message.receive_v1") {
        result = await this.client.onMessageEvent?.(payload);
      } else if (eventType === "card.action.trigger") {
        result = await this.client.onCardEvent?.(payload);
      }
      // Reaction events are registered no-ops (platform connect parity).
    } catch (exc) {
      console.warn(
        `Feishu WS data frame failed (${exc instanceof Error ? exc.name : typeof exc})`,
      );
      code = 500;
      result = undefined;
    }
    const response: JsonObj = { code };
    if (result !== undefined && result !== null) {
      response.data = Buffer.from(JSON.stringify(result), "utf8").toString(
        "base64",
      );
    }
    const out: FeishuFrame = {
      ...frame,
      headers: [
        ...frame.headers,
        { key: "biz_rt", value: String(Date.now() - start) },
      ],
      payload: new TextEncoder().encode(JSON.stringify(response)),
    };
    try {
      this.socket?.send(encodeFrame(out));
    } catch {
      // Socket closing.
    }
  }
}

export class FeishuWsClient {
  readonly fetchFn: typeof fetch;
  readonly socketFactory: FeishuSocketFactory;
  readonly pingIntervalMs: number | undefined;
  readonly onMessageEvent: ((payload: JsonObj) => Promise<unknown>) | undefined;
  readonly onCardEvent: ((payload: JsonObj) => Promise<unknown>) | undefined;
  readonly onFrame: (() => void) | undefined;
  readonly encryptKey: string;
  connId = "";
  private serviceId = 0;
  private configValues: FeishuClientConfigValues = { ...DEFAULT_CONFIG };

  private readonly appId: string;
  private readonly appSecret: string;
  private readonly domain: string;

  constructor(config: FeishuWsClientConfig, deps: FeishuWsClientDeps = {}) {
    this.appId = config.appId;
    this.appSecret = config.appSecret;
    this.domain = config.domain;
    this.encryptKey = config.encryptKey ?? "";
    this.fetchFn = deps.fetchFn ?? fetch;
    this.onMessageEvent = deps.onMessageEvent;
    this.onCardEvent = deps.onCardEvent;
    this.onFrame = deps.onFrame;
    this.pingIntervalMs = deps.pingIntervalMs;
    this.socketFactory =
      deps.socketFactory ??
      ((url: string): FeishuSocket => {
        const ws = new (
          WebSocket as unknown as new (
            u: string,
            o?: Bun.WebSocketOptions,
          ) => WebSocket
        )(
          url,
          deps.proxyUrl ? { proxy: deps.proxyUrl } : undefined,
        ) as unknown as FeishuSocket & {
          binaryType?: string;
        };
        try {
          ws.binaryType = "arraybuffer";
        } catch {
          // Readonly in some runtimes; data normalization still applies.
        }
        return ws;
      });
  }

  noteConnection(connId: string, serviceId: number): void {
    this.connId = connId;
    this.serviceId = serviceId;
  }

  get serviceIdValue(): number {
    return this.serviceId;
  }

  applyConfig(conf: JsonObj): void {
    const num = (key: string, cur: number): number => {
      const v = conf[key];
      return typeof v === "number" ? v : cur;
    };
    this.configValues = {
      pingIntervalS: num("PingInterval", this.configValues.pingIntervalS),
      reconnectCount: num("ReconnectCount", this.configValues.reconnectCount),
      reconnectIntervalS: num(
        "ReconnectInterval",
        this.configValues.reconnectIntervalS,
      ),
      reconnectNonceS: num("ReconnectNonce", this.configValues.reconnectNonceS),
    };
  }

  async fetchEndpointUrl(): Promise<string> {
    if (!this.appId || !this.appSecret) {
      throw new Error("app_id and app_secret are required");
    }
    const url = `${this.domain.replace(/\/+$/, "")}/callback/ws/endpoint`;
    const res = await this.fetchFn(url, {
      method: "POST",
      headers: { "content-type": "application/json", locale: "zh" },
      body: JSON.stringify({ AppID: this.appId, AppSecret: this.appSecret }),
    });
    const body = asObj((await res.json().catch(() => null)) as unknown);
    if (!res.ok) {
      throw new Error(
        `system busy: endpoint HTTP ${res.status} ${String(body.msg ?? "")}`,
      );
    }
    const code = typeof body.code === "number" ? body.code : -1;
    if (code !== 0) {
      throw new Error(
        `endpoint rejected: code=${code} ${String(body.msg ?? "")}`,
      );
    }
    const data = asObj(body.data);
    if (typeof data.ClientConfig === "object" && data.ClientConfig !== null) {
      this.applyConfig(asObj(data.ClientConfig));
    }
    const wsUrl = String(data.URL ?? "");
    if (!wsUrl) throw new Error("endpoint returned no URL");
    return wsUrl;
  }

  async connect(): Promise<FeishuWsConnection> {
    const connection = new FeishuWsConnection(this, {
      ...this.configValues,
    });
    await connection.start();
    return connection;
  }
}
