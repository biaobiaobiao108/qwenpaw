// Port of qq/platform.py QQPlatform: native QQ HTTP API (access
// token, message/media sends with plaintext fallbacks) and the
// official gateway WebSocket loop (identify/resume, heartbeat,
// replay dedupe, interaction callbacks). The Python delivery-plan
// journal (_NativePlan/_plan ContextVar) is not ported; the
// effected-to-side-effect upgrade is approximated by "any successful
// chunk/media already sent" in sendParts.
import { randomUUID } from "node:crypto";
import type { ContentPart } from "../../../channel-protocol/content-part.ts";
import type { ChannelState } from "../../protocol.ts";
import { foldProxyAuth, withProxyFetch } from "../../proxy.ts";
import { splitText } from "../../utils.ts";
import {
  CardCache,
  buildApprovalKeyboard,
  buildResolvedText,
  parseInteractionEvent,
  type ApprovalCardBinding,
} from "./cards/tool-guard.ts";
import { QQApiError, QQDeliveryError } from "./errors.ts";
import {
  IMAGE_TAG_PATTERN,
  aggressiveSanitizeQqText,
  asBool,
  findQuotedElement,
  isUrlContentError,
  resolveSendPath,
  resolveSessionId,
  sanitizeQqText,
  shouldPlaintextFallbackFromMarkdown,
} from "./formatting.ts";
import { QQMedia, type QqRawResponse } from "./media.ts";

export { QQApiError, QQDeliveryError } from "./errors.ts";

type JsonObj = Record<string, unknown>;

const OP_DISPATCH = 0;
const OP_HEARTBEAT = 1;
const OP_IDENTIFY = 2;
const OP_RESUME = 6;
const OP_RECONNECT = 7;
const OP_INVALID_SESSION = 9;
const OP_HELLO = 10;
const OP_HEARTBEAT_ACK = 11;
const INTENT_PUBLIC_GUILD_MESSAGES = 1 << 30;
const INTENT_DIRECT_MESSAGE = 1 << 12;
const INTENT_GROUP_AND_C2C = 1 << 25;
const INTENT_GUILD_MEMBERS = 1 << 1;
const INTENT_INTERACTION = 1 << 26;
const RECONNECT_DELAYS = [1, 2, 5, 10, 30, 60];
const RATE_LIMIT_DELAY = 60;
const QUICK_DISCONNECT_THRESHOLD = 5;
const MAX_QUICK_DISCONNECT_COUNT = 3;
const DEFAULT_API_BASE = "https://api.sgroup.qq.com";
const TOKEN_URL = "https://bots.qq.com/app/getAppAccessToken";
const IP_WHITELIST_ERROR_CODES = new Set([11298, 40023002]);

const MESSAGE_EVENT_SPECS: Record<string, [string, string[], string[]]> = {
  C2C_MESSAGE_CREATE: ["c2c", ["user_openid", "id"], []],
  GROUP_AT_MESSAGE_CREATE: ["group", ["member_openid", "id"], ["group_openid"]],
  GROUP_MESSAGE_CREATE: ["group", ["member_openid", "id"], ["group_openid"]],
  AT_MESSAGE_CREATE: ["guild", ["id", "username"], ["channel_id", "guild_id"]],
  DIRECT_MESSAGE_CREATE: ["dm", ["id", "username"], ["channel_id", "guild_id"]],
};

export interface QqGatewaySocket {
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number }) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export type QqGatewaySocketFactory = (url: string) => QqGatewaySocket;

export interface QqPlatformConfig {
  app_id?: string | undefined;
  client_secret?: string | undefined;
  bot_prefix?: string | undefined;
  ack_message?: string | undefined;
  markdown_enabled?: boolean | undefined;
  max_reconnect_attempts?: number | undefined;
  media_dir?: string | null | undefined;
  workspace_dir?: string | null | undefined;
  http_proxy?: string | undefined;
  http_proxy_auth?: string | undefined;
}

export interface QqPlatformDeps {
  fetchFn?: typeof fetch | undefined;
  socketFactory?: QqGatewaySocketFactory | undefined;
  apiBase?: string | undefined;
  tokenUrl?: string | undefined;
  /** Seconds clock (defaults to Date.now()/1000). */
  nowFn?: (() => number) | undefined;
  reconnectDelayMs?: ((attempt: number) => number) | undefined;
}

export interface QqInboundValue {
  event_id: string;
  event_kind: string;
  sender_id: string;
  acl_sender_id: string;
  user_id: string;
  session_id: string;
  meta: Record<string, unknown>;
  content_parts: ContentPart[];
  approval_binding_id?: string;
  approval_actor_id?: string;
}

export type QqOnEvent = (value: QqInboundValue) => Promise<boolean>;
export type QqOnState = (state: ChannelState) => void | Promise<void>;

export interface QqIdentity {
  instance_id: string;
  generation: number;
}

interface WsState {
  sessionId: string | null;
  lastSeq: number | null;
  reconnectAttempts: number;
  lastConnectTime: number;
  quickDisconnectCount: number;
  identifyFailCount: number;
  shouldRefreshToken: boolean;
}

function asObj(v: unknown): JsonObj {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as JsonObj)
    : {};
}

function asStr(v: unknown): string {
  return typeof v === "string" ? v : v == null ? "" : String(v);
}

function getApiBase(depsBase?: string): string {
  return (depsBase ?? process.env.QQ_API_BASE ?? DEFAULT_API_BASE).replace(
    /\/+$/,
    "",
  );
}

function getTokenUrl(depsUrl?: string): string {
  return depsUrl ?? process.env.QQ_TOKEN_URL ?? TOKEN_URL;
}

function logApiFailure(operation: string, status: number, data: unknown): void {
  const fields = asObj(data);
  const code = typeof fields.code === "number" ? fields.code : null;
  const errCode = typeof fields.err_code === "number" ? fields.err_code : null;
  const message = fields.message;
  let ipRejected = false;
  if (code !== null && IP_WHITELIST_ERROR_CODES.has(code)) ipRejected = true;
  if (errCode !== null && IP_WHITELIST_ERROR_CODES.has(errCode)) {
    ipRejected = true;
  }
  if (typeof message === "string") {
    ipRejected =
      ipRejected ||
      message
        .split(/\s+/)
        .join("")
        .toUpperCase()
        .includes("接口访问源IP不在白名单");
  }
  const hint = ipRejected
    ? " 接口访问源 IP 不在 QQ 开放平台白名单，请检查公网出口 IP。"
    : "";
  const trace = fields.trace_id;
  const traceHint =
    typeof trace === "string" && /^[0-9a-fA-F]{32}$/.test(trace)
      ? `, trace_id=${trace}`
      : "";
  console.warn(
    `QQ ${operation} failed: HTTP ${status}, code=${code}, err_code=${errCode}${traceHint}.${hint}`,
  );
}

class SequenceRegistry {
  private readonly seqs = new Map<string, number>();

  next(key: string): number {
    let value = (this.seqs.get(key) ?? 0) + 1;
    this.seqs.set(key, value);
    if (this.seqs.size > 1000) {
      let removed = 0;
      for (const old of this.seqs.keys()) {
        if (removed >= 500) break;
        this.seqs.delete(old);
        removed++;
      }
      value = this.seqs.get(key) ?? value;
    }
    return value;
  }
}

export class QQPlatform {
  readonly media: QQMedia;
  private readonly config: QqPlatformConfig;
  private readonly onEvent: QqOnEvent;
  private readonly onState: QqOnState;
  private readonly fetchFn: typeof fetch;
  private readonly socketFactory: QqGatewaySocketFactory;
  private readonly depsApiBase: string | undefined;
  private readonly depsTokenUrl: string | undefined;
  private readonly nowFn: () => number;
  private readonly reconnectDelayMsOverride:
    ((attempt: number) => number) | undefined;

  private stopping = false;
  private epoch = 0;
  private readonly state: WsState = {
    sessionId: null,
    lastSeq: null,
    reconnectAttempts: 0,
    lastConnectTime: 0,
    quickDisconnectCount: 0,
    identifyFailCount: 0,
    shouldRefreshToken: false,
  };
  private socket: QqGatewaySocket | null = null;
  private supervisorPromise: Promise<void> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private tokenCache: { token: string; expiresAt: number } | null = null;
  private readonly seenEventIds: string[] = [];
  private readonly sequences = new SequenceRegistry();
  private readonly cards = new CardCache();
  private readonly stagedCards = new Map<string, ApprovalCardBinding>();
  private identity: QqIdentity | null = null;
  private readonly ackTasks = new Set<Promise<void>>();
  private stopResolve: () => void = () => undefined;
  private readonly stopSignal: Promise<void>;

  constructor(
    config: QqPlatformConfig,
    onEvent: QqOnEvent,
    onState: QqOnState,
    deps: QqPlatformDeps = {},
  ) {
    this.config = config;
    this.onEvent = onEvent;
    this.onState = onState;
    const proxyUrl = foldProxyAuth(config.http_proxy, config.http_proxy_auth);
    this.fetchFn = withProxyFetch(deps.fetchFn ?? fetch, proxyUrl);
    this.socketFactory =
      deps.socketFactory ??
      ((url: string): QqGatewaySocket =>
        new (
          WebSocket as unknown as new (
            u: string,
            o?: Bun.WebSocketOptions,
          ) => WebSocket
        )(
          url,
          proxyUrl ? { proxy: proxyUrl } : undefined,
        ) as unknown as QqGatewaySocket);
    this.depsApiBase = deps.apiBase;
    this.depsTokenUrl = deps.tokenUrl;
    this.nowFn = deps.nowFn ?? (() => Date.now() / 1000);
    this.reconnectDelayMsOverride = deps.reconnectDelayMs;
    this.stopSignal = new Promise<void>((resolve) => {
      this.stopResolve = resolve;
    });
    this.media = new QQMedia(this, config);
  }

  setIdentity(identity: QqIdentity): void {
    this.identity = identity;
  }

  // ---------- lifecycle ----------

  async start(): Promise<void> {
    if (!this.config.app_id || !this.config.client_secret) {
      throw new Error("QQ_CREDENTIALS_REQUIRED");
    }
    this.stopping = false;
    this.supervisorPromise = this.runGatewayLoop();
    this.supervisorPromise.catch(() => undefined);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.epoch++;
    this.stopResolve();
    this.clearHeartbeat();
    const socket = this.socket;
    this.socket = null;
    try {
      socket?.close();
    } catch {
      // Already closed.
    }
    if (this.supervisorPromise) {
      const settled = await Promise.race([
        this.supervisorPromise.then(
          () => true,
          () => true,
        ),
        Bun.sleep(16000).then(() => false),
      ]);
      this.supervisorPromise = null;
      if (!settled) throw new Error("QQ_THREAD_STOP_INCOMPLETE");
    }
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private sleepInterruptible(ms: number): Promise<void> {
    return Promise.race([Bun.sleep(Math.max(0, ms)), this.stopSignal]).then(
      () => undefined,
    );
  }

  private emitState(state: ChannelState): void {
    void Promise.resolve(this.onState(state)).catch(() => undefined);
  }

  private async runGatewayLoop(): Promise<void> {
    try {
      while (!this.stopping) {
        const cont = await this.connectOnce();
        if (!cont) break;
      }
    } finally {
      if (!this.stopping) this.emitState("failed");
    }
  }

  private computeReconnectDelaySec(): number {
    const state = this.state;
    const elapsed = state.lastConnectTime
      ? this.nowFn() - state.lastConnectTime
      : null;
    if (elapsed !== null && elapsed < QUICK_DISCONNECT_THRESHOLD) {
      state.quickDisconnectCount++;
      if (state.quickDisconnectCount >= MAX_QUICK_DISCONNECT_COUNT) {
        console.warn("QQ gateway disconnected repeatedly; backing off");
        state.sessionId = null;
        state.lastSeq = null;
        state.shouldRefreshToken = true;
        state.quickDisconnectCount = 0;
        state.reconnectAttempts = Math.min(
          state.reconnectAttempts,
          RECONNECT_DELAYS.length - 1,
        );
        return RATE_LIMIT_DELAY;
      }
    } else {
      state.quickDisconnectCount = 0;
    }
    return RECONNECT_DELAYS[
      Math.min(state.reconnectAttempts, RECONNECT_DELAYS.length - 1)
    ] as number;
  }

  private async waitAndCheckReconnect(delaySec?: number): Promise<boolean> {
    if (this.stopping) return false;
    const state = this.state;
    const delay =
      delaySec ??
      (RECONNECT_DELAYS[
        Math.min(state.reconnectAttempts, RECONNECT_DELAYS.length - 1)
      ] as number);
    state.reconnectAttempts++;
    const maximum = this.config.max_reconnect_attempts ?? 100;
    if (maximum !== -1 && state.reconnectAttempts >= maximum) {
      console.error(`QQ max reconnect attempts reached (${maximum})`);
      return false;
    }
    const delayMs = this.reconnectDelayMsOverride
      ? this.reconnectDelayMsOverride(state.reconnectAttempts)
      : delay * 1000;
    console.info(
      `QQ reconnecting in ${delayMs / 1000}s, attempt ${state.reconnectAttempts}`,
    );
    await this.sleepInterruptible(delayMs);
    return !this.stopping;
  }

  private async connectOnce(): Promise<boolean> {
    if (this.stopping) return false;
    this.clearHeartbeat();
    if (this.state.shouldRefreshToken) {
      this.tokenCache = null;
      this.state.shouldRefreshToken = false;
    }
    let token: string;
    let url: string;
    try {
      token = await this.getAccessToken();
      const res = await this.request(
        "GET",
        `${getApiBase(this.depsApiBase)}/gateway`,
        {
          headers: {
            Authorization: `QQBot ${token}`,
            "content-type": "application/json",
          },
        },
      );
      let data: unknown = null;
      try {
        data = JSON.parse(res.data.toString("utf8")) as unknown;
      } catch {
        data = {};
      }
      const record = asObj(data);
      url = asStr(record.url);
      if (res.status < 200 || res.status >= 300 || !url) {
        throw new QQApiError({ path: "/gateway", status: res.status, data });
      }
    } catch (exc) {
      if (exc instanceof QQApiError) {
        logApiFailure(
          exc.path === "/gateway" ? "gateway lookup" : "access token request",
          exc.status,
          exc.data,
        );
      } else {
        console.warn(
          `QQ gateway connection failed (${exc instanceof Error ? exc.name : typeof exc})`,
        );
      }
      return this.waitAndCheckReconnect();
    }

    this.epoch++;
    const epoch = this.epoch;
    const socket = this.socketFactory(url);
    this.socket = socket;
    let opened = false;
    let resolveClosed: () => void = () => undefined;
    const closedPromise = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    let receiveChain: Promise<void> = Promise.resolve();
    let breakRequested = false;
    const requestBreak = (): void => {
      breakRequested = true;
      try {
        socket.close();
      } catch {
        // Already closed.
      }
      resolveClosed();
    };
    socket.onopen = () => {
      opened = true;
    };
    socket.onerror = () => {
      if (!opened) resolveClosed();
      else requestBreak();
    };
    socket.onclose = () => {
      resolveClosed();
    };
    socket.onmessage = (event) => {
      if (!opened || this.stopping) return;
      const raw =
        typeof event.data === "string" ? event.data : String(event.data);
      receiveChain = receiveChain
        .then(async () => {
          if (breakRequested || this.stopping) return;
          let payload: JsonObj;
          try {
            payload = asObj(JSON.parse(raw) as unknown);
          } catch {
            return;
          }
          try {
            const outcome = await this.handleGatewayPayload(
              payload,
              socket,
              token,
              epoch,
              (intervalMs) => this.startHeartbeat(socket, intervalMs),
            );
            if (outcome === "break") requestBreak();
          } catch (exc) {
            console.warn(
              `QQ gateway receive failed (${exc instanceof Error ? exc.name : typeof exc})`,
            );
            requestBreak();
          }
        })
        .catch(() => undefined);
    };
    await closedPromise;
    this.clearHeartbeat();
    if (this.socket === socket) this.socket = null;
    try {
      socket.close();
    } catch {
      // Already closed.
    }
    if (!this.stopping) {
      this.emitState("disconnected");
      return this.waitAndCheckReconnect(this.computeReconnectDelaySec());
    }
    return false;
  }

  private startHeartbeat(socket: QqGatewaySocket, intervalMs: number): void {
    if (!(intervalMs > 0)) throw new Error("INVALID_HEARTBEAT_INTERVAL");
    this.clearHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.stopping || this.socket !== socket) return;
      try {
        socket.send(
          JSON.stringify({ op: OP_HEARTBEAT, d: this.state.lastSeq }),
        );
      } catch (exc) {
        console.warn(
          `QQ heartbeat send failed (${exc instanceof Error ? exc.name : typeof exc})`,
        );
      }
    }, intervalMs);
    this.heartbeatTimer.unref?.();
  }

  private checkEpoch(epoch: number): void {
    if (this.stopping || epoch !== this.epoch) {
      throw new Error("STALE_CONNECTION_CALLBACK");
    }
  }

  private async handleGatewayPayload(
    payload: JsonObj,
    socket: QqGatewaySocket,
    token: string,
    epoch: number,
    startHeartbeat: (intervalMs: number) => void,
  ): Promise<"break" | null> {
    this.checkEpoch(epoch);
    const op = typeof payload.op === "number" ? payload.op : -1;
    const data = asObj(payload.d);
    const seq = typeof payload.s === "number" ? payload.s : null;
    const eventType = asStr(payload.t);
    const state = this.state;
    if (
      op === OP_DISPATCH &&
      seq !== null &&
      state.lastSeq !== null &&
      seq <= state.lastSeq
    ) {
      return null;
    }
    if (op === OP_HELLO) {
      if (state.sessionId && state.lastSeq !== null) {
        socket.send(
          JSON.stringify({
            op: OP_RESUME,
            d: {
              token: `QQBot ${token}`,
              session_id: state.sessionId,
              seq: state.lastSeq,
            },
          }),
        );
      } else {
        state.lastSeq = null;
        let intents =
          INTENT_PUBLIC_GUILD_MESSAGES |
          INTENT_GUILD_MEMBERS |
          INTENT_INTERACTION;
        if (state.identifyFailCount < 3) {
          intents |= INTENT_DIRECT_MESSAGE | INTENT_GROUP_AND_C2C;
        }
        socket.send(
          JSON.stringify({
            op: OP_IDENTIFY,
            d: { token: `QQBot ${token}`, intents, shard: [0, 1] },
          }),
        );
      }
      const intervalRaw = data.heartbeat_interval;
      startHeartbeat(typeof intervalRaw === "number" ? intervalRaw : 45000);
      return null;
    }
    if (op === OP_DISPATCH) {
      let accepted = true;
      if (eventType === "READY" || eventType === "RESUMED") {
        if (eventType === "READY")
          state.sessionId = asStr(data.session_id) || null;
        state.identifyFailCount = 0;
        state.reconnectAttempts = 0;
        state.lastConnectTime = this.nowFn();
        this.emitState("connected");
        console.info(`QQ gateway event ${eventType}`);
      } else if (eventType === "INTERACTION_CREATE") {
        const ident = data.id;
        const eventId = ident
          ? `interaction:${String(ident)}`
          : seq !== null
            ? `interaction-seq:${String(state.sessionId)}:${seq}`
            : `interaction:${randomUUID().replace(/-/g, "")}`;
        if (!this.seenEventIds.includes(eventId)) {
          accepted = await this.handleInteraction({
            ...data,
            _qq_event_id: eventId,
          });
          if (accepted) this.rememberEvent(eventId);
        }
      } else if (eventType in MESSAGE_EVENT_SPECS) {
        accepted = await this.message(
          eventType,
          { ...data, _qq_seq: seq },
          epoch,
        );
      }
      this.checkEpoch(epoch);
      if (!accepted) {
        console.warn("QQ gateway event admission failed; reconnecting");
        return "break";
      }
      if (seq !== null) state.lastSeq = seq;
      return null;
    }
    if (op === OP_HEARTBEAT_ACK) return null;
    if (op === OP_RECONNECT) return "break";
    if (op === OP_INVALID_SESSION) {
      if (payload.d !== true) {
        state.sessionId = null;
        state.lastSeq = null;
        state.identifyFailCount++;
        state.shouldRefreshToken = true;
      }
      return "break";
    }
    return null;
  }

  private rememberEvent(eventId: string): void {
    this.seenEventIds.push(eventId);
    while (this.seenEventIds.length > 256) this.seenEventIds.shift();
  }

  // ---------- HTTP ----------

  async request(
    method: string,
    url: string,
    opts: {
      headers?: Record<string, string>;
      json?: JsonObj;
      form?: FormData;
    } = {},
  ): Promise<QqRawResponse> {
    if (this.stopping) throw new QQDeliveryError("NOT_CONNECTED");
    try {
      const headers: Record<string, string> = { ...(opts.headers ?? {}) };
      let body: string | FormData | undefined;
      if (opts.form) {
        body = opts.form;
      } else if (opts.json !== undefined) {
        headers["content-type"] = "application/json";
        body = JSON.stringify(opts.json);
      }
      const res = await this.fetchFn(url, { method, headers, body });
      return {
        status: res.status,
        data: Buffer.from(await res.arrayBuffer()),
      };
    } catch (exc) {
      if (exc instanceof QQDeliveryError) throw exc;
      console.debug(
        `QQ ${method} transport failed (${exc instanceof Error ? exc.name : typeof exc})`,
      );
      throw new QQDeliveryError("PLATFORM_RESULT_UNKNOWN", {
        sideEffectPossible: true,
      });
    }
  }

  private cachedToken(): string | null {
    const cached = this.tokenCache;
    return cached && this.nowFn() < cached.expiresAt - 300
      ? cached.token
      : null;
  }

  private saveToken(data: JsonObj): string {
    const token = data.access_token;
    if (typeof token !== "string" || !token) {
      throw new QQDeliveryError("QQ_TOKEN_INVALID");
    }
    const expires = Number(data.expires_in ?? 7200) || 7200;
    this.tokenCache = { token, expiresAt: this.nowFn() + expires };
    return token;
  }

  async getAccessToken(): Promise<string> {
    const cached = this.cachedToken();
    if (cached) return cached;
    const res = await this.request("POST", getTokenUrl(this.depsTokenUrl), {
      json: {
        appId: String(this.config.app_id ?? ""),
        clientSecret: String(this.config.client_secret ?? ""),
      },
    });
    let data: unknown;
    try {
      data = JSON.parse(res.data.toString("utf8")) as unknown;
    } catch {
      data = {};
    }
    if (res.status >= 400) {
      logApiFailure("access token request", res.status, data);
      throw new QQDeliveryError("QQ_TOKEN_REJECTED");
    }
    try {
      return this.saveToken(asObj(data));
    } catch (exc) {
      logApiFailure("access token result", res.status, data);
      if (exc instanceof QQDeliveryError) throw exc;
      throw new QQDeliveryError("QQ_TOKEN_INVALID");
    }
  }

  async apiRequest(
    method: string,
    path: string,
    body?: JsonObj | null,
    opts: { form?: FormData } = {},
  ): Promise<JsonObj> {
    const token = await this.getAccessToken();
    const res = await this.request(
      method,
      `${getApiBase(this.depsApiBase)}${path}`,
      {
        headers: { Authorization: `QQBot ${token}` },
        ...(body !== null && body !== undefined ? { json: body } : {}),
        ...(opts.form ? { form: opts.form } : {}),
      },
    );
    const text = res.data.toString("utf8");
    let data: unknown = {};
    if (text.trim()) {
      try {
        data = JSON.parse(text) as unknown;
      } catch {
        data = {};
      }
    }
    if (res.status >= 400) {
      logApiFailure(`API ${method}`, res.status, data);
      throw new QQApiError({ path, status: res.status, data });
    }
    if (
      text.trim() &&
      (typeof data !== "object" || data === null || Array.isArray(data))
    ) {
      throw new QQDeliveryError("PLATFORM_RESULT_UNKNOWN", {
        sideEffectPossible: true,
      });
    }
    const record = asObj(data);
    const badCode = ["code", "err_code"].some(
      (f) => typeof record[f] === "number" && record[f] !== 0,
    );
    if (badCode) logApiFailure(`API ${method}`, res.status, record);
    return record;
  }

  nextSeq(
    route: Record<string, string>,
    msgId: string | null,
    fallback: string,
  ): number {
    const key = msgId
      ? ["reply", msgId]
      : [
          "proactive",
          route.message_type ?? "",
          route.sender_id ?? "",
          route.group_openid ?? "",
          route.channel_id ?? "",
          route.guild_id ?? "",
          route.response_handle ?? "",
          fallback,
        ];
    return this.sequences.next(JSON.stringify(key));
  }

  // ---------- inbound messages ----------

  private async message(
    eventType: string,
    rawData: JsonObj,
    epoch: number,
  ): Promise<boolean> {
    this.checkEpoch(epoch);
    const data: JsonObj = { ...rawData };
    const sequence = data._qq_seq;
    delete data._qq_seq;
    const spec = MESSAGE_EVENT_SPECS[eventType] as [string, string[], string[]];
    const [kind, senderKeys, extraKeys] = spec;
    const text = asStr(data.content).trim();
    const attachments = Array.isArray(data.attachments) ? data.attachments : [];
    const botPrefix = this.config.bot_prefix ?? "";
    if (
      (!text && attachments.length === 0) ||
      (botPrefix && text.startsWith(botPrefix))
    ) {
      return true;
    }
    const author = asObj(data.author);
    let actor = "";
    for (const key of senderKeys) {
      if (author[key]) {
        actor = String(author[key]);
        break;
      }
    }
    if (!actor) return true;
    const msgId = asStr(data.id);
    const eventId = msgId
      ? `message:${msgId}`
      : sequence !== null && sequence !== undefined
        ? `sequence:${String(this.state.sessionId)}:${String(sequence)}`
        : `message:${randomUUID().replace(/-/g, "")}`;
    if (this.seenEventIds.includes(eventId)) return true;
    const mentions = Array.isArray(data.mentions) ? data.mentions : [];
    const selfMentions = mentions.filter(
      (m) => eventType === "GROUP_MESSAGE_CREATE" && asObj(m).is_you === true,
    );
    const meta: Record<string, unknown> = {
      message_type: kind,
      message_id: msgId,
      sender_id: actor,
      user_name: asStr(author.username),
      is_group: kind === "group" || kind === "guild",
      bot_mentioned:
        eventType === "GROUP_AT_MESSAGE_CREATE" ||
        eventType === "AT_MESSAGE_CREATE" ||
        selfMentions.length > 0,
      incoming_raw: data,
      attachments,
    };
    for (const key of extraKeys) meta[key] = asStr(data[key]);
    let cleanedText = text;
    for (const raw of selfMentions) {
      const mention = asObj(raw);
      const openid = mention.member_openid ?? mention.id;
      if (openid) {
        cleanedText = cleanedText
          .split(`<@${String(openid)}>`)
          .join("")
          .trim();
      }
    }
    const parts: ContentPart[] = [];
    const texts: string[] = [];
    const quoted = findQuotedElement(data);
    if (quoted) {
      const quotedText = asStr(quoted.content).trim();
      const quotedAttachments = Array.isArray(quoted.attachments)
        ? quoted.attachments
        : [];
      if (quotedText) texts.unshift(`[quoted message: ${quotedText}]`);
      if (quotedAttachments.length > 0) {
        const quotedMedia =
          await this.media.parseAttachments(quotedAttachments);
        if (quotedMedia.length > 0) {
          parts.push(...quotedMedia);
        } else {
          texts.unshift("[quoted media: download failed]");
        }
      }
      if (!quotedText && quotedAttachments.length === 0) {
        texts.unshift("[quoted message]");
      }
    }
    if (cleanedText) texts.push(cleanedText);
    const body = texts.join("\n").trim();
    if (body) parts.unshift({ type: "text", text: body });
    parts.push(...(await this.media.parseAttachments(attachments)));
    if (parts.length === 0) return true;
    this.checkEpoch(epoch);
    const session = resolveSessionId(actor, meta);
    const accepted = await this.onEvent({
      event_id: eventId,
      event_kind: "message",
      sender_id: actor,
      acl_sender_id: actor,
      user_id: actor,
      session_id: session,
      meta,
      content_parts: parts,
    });
    this.checkEpoch(epoch);
    if (accepted) {
      this.rememberEvent(eventId);
      const ackMessage = this.config.ack_message ?? "";
      if (ackMessage) {
        if (this.ackTasks.size >= 256) {
          await Promise.race(
            [...this.ackTasks].map((p) => p.catch(() => undefined)),
          );
        }
        this.checkEpoch(epoch);
        const route: Record<string, string> = {};
        for (const [k, v] of Object.entries(meta)) {
          if (typeof v === "string") route[k] = v;
          else if (typeof v === "boolean") route[k] = v ? "true" : "false";
        }
        route.session_id = session;
        route.response_handle = session;
        const task = this.ackMessage(route, epoch).catch((exc) => {
          console.debug(
            `QQ message ACK failed (${exc instanceof Error ? exc.name : typeof exc})`,
          );
        });
        this.ackTasks.add(task);
        void task.then(() => {
          this.ackTasks.delete(task);
        });
      }
    }
    return accepted;
  }

  private async ackMessage(
    route: Record<string, string>,
    epoch: number,
  ): Promise<void> {
    this.checkEpoch(epoch);
    await this.dispatchText(
      route,
      String(this.config.ack_message ?? ""),
      false,
    );
  }

  // ---------- card interactions ----------

  private operatorOf(event: JsonObj): string {
    const data = asObj(event.data);
    const resolved = asObj(data.resolved);
    return asStr(
      event.group_member_openid || event.user_openid || resolved.user_id || "",
    );
  }

  private async ackInteraction(interactionId: string, code = 0): Promise<void> {
    if (!interactionId) return;
    try {
      await this.apiRequest("PUT", `/interactions/${interactionId}`, { code });
    } catch {
      console.debug(`QQ card ACK failed: code=${code}`);
    }
  }

  private nativeCallbackRoute(
    event: JsonObj,
    actor: string,
  ): Record<string, string> {
    let kind: string;
    if (event.group_openid) kind = "group";
    else if (event.guild_id) {
      kind = event.chat_type === 2 || event.chat_type === "dm" ? "dm" : "guild";
    } else kind = "c2c";
    const route: Record<string, string> = {
      message_type: kind,
      sender_id: actor,
    };
    for (const key of ["group_openid", "channel_id", "guild_id"]) {
      if (event[key]) route[key] = String(event[key]);
    }
    resolveSendPath(
      kind,
      actor,
      route.channel_id,
      route.group_openid,
      route.guild_id,
    );
    route.session_id = resolveSessionId(actor, route);
    route.root_session_id = route.session_id;
    return route;
  }

  private async handleInteraction(event: JsonObj): Promise<boolean> {
    const parsed = parseInteractionEvent(event);
    if (parsed === null) return true;
    return this.handleApproval(event, parsed);
  }

  private async handleApproval(
    event: JsonObj,
    parsed: {
      action: string;
      request_id: string;
      tool_name: string;
      severity: string;
      session_ctx: JsonObj;
    },
  ): Promise<boolean> {
    const actor = this.operatorOf(event);
    if (!actor) {
      console.warn("QQ card action rejected: operator is missing");
      await this.ackInteraction(asStr(event.id), 4);
      return false;
    }
    const nonce = asStr(parsed.session_ctx.bid);
    const binding = nonce ? this.cards.bindings.get(nonce) : undefined;
    let valid =
      binding !== undefined &&
      this.identity !== null &&
      binding.request_id === parsed.request_id &&
      binding.instance_id === this.identity.instance_id &&
      binding.generation === this.identity.generation;
    let route: Record<string, string> | undefined;
    if (valid && binding) {
      route = Object.fromEntries(binding.route);
      const resolved = asObj(asObj(event.data).resolved);
      for (const source of [event, asObj(event.data), resolved]) {
        for (const key of ["group_openid", "channel_id", "guild_id"]) {
          if (source[key] && String(source[key]) !== route[key]) {
            valid = false;
          }
        }
        const nativeMid = source.message_id;
        if (nativeMid && String(nativeMid) !== binding.message_id) {
          valid = false;
        }
      }
    }
    if (valid && nonce && this.cards.hasProcessed(nonce)) {
      await this.ackInteraction(asStr(event.id), 3);
      return true;
    }
    await this.ackInteraction(asStr(event.id), 0);
    if (!valid) {
      try {
        route = this.nativeCallbackRoute(event, actor);
      } catch {
        console.warn("QQ card action has no route");
        return false;
      }
    }
    const resolvedRoute = route as Record<string, string>;
    const meta: Record<string, unknown> = {
      ...resolvedRoute,
      is_group:
        resolvedRoute.message_type === "group" ||
        resolvedRoute.message_type === "guild",
      bot_mentioned: true,
      has_bot_command: true,
      operator_display: actor.slice(-6),
    };
    const value: QqInboundValue = {
      event_id:
        asStr(event._qq_event_id) ||
        `interaction:${asStr(event.id) || randomUUID().replace(/-/g, "")}`,
      event_kind: "callback",
      sender_id: actor,
      acl_sender_id: actor,
      user_id: actor,
      session_id: resolvedRoute.session_id ?? "",
      meta,
      content_parts: [
        {
          type: "text",
          text: `/approval ${parsed.action} ${parsed.request_id}`,
        },
      ],
    };
    if (valid) {
      value.approval_binding_id = nonce;
      value.approval_actor_id = actor;
    }
    let accepted: boolean;
    try {
      accepted = await this.onEvent(value);
    } catch (exc) {
      console.warn(
        `QQ card callback admission failed (${exc instanceof Error ? exc.name : typeof exc})`,
      );
      throw exc;
    }
    console.info(
      `QQ card action ${parsed.action}: bound=${valid} admitted=${accepted}`,
    );
    return accepted;
  }

  // ---------- sends ----------

  private async dispatchText(
    route: Record<string, string>,
    text: string,
    markdown: boolean,
  ): Promise<JsonObj> {
    const [path, useSeq, key] = resolveSendPath(
      route.message_type ?? "",
      route.sender_id,
      route.channel_id,
      route.group_openid,
      route.guild_id,
    );
    const body: JsonObj = markdown
      ? { markdown: { content: text } }
      : { content: text };
    const msgId = route.message_id || "";
    if (useSeq) {
      body.msg_type = markdown ? 2 : 0;
      body.msg_seq = this.nextSeq(route, msgId || null, key);
    }
    if (msgId) body.msg_id = msgId;
    return this.apiRequest("POST", path, body);
  }

  private async sendTextWithFallback(
    route: Record<string, string>,
    text: string,
    markdown: boolean,
  ): Promise<JsonObj> {
    try {
      return await this.dispatchText(route, text, markdown);
    } catch (caught) {
      if (caught instanceof QQApiError) {
        let exc: QQApiError = caught;
        if (exc.sideEffectPossible) throw exc;
        if (markdown && !shouldPlaintextFallbackFromMarkdown(exc)) {
          throw exc;
        }
        if (markdown) {
          const [plain] = sanitizeQqText(text);
          try {
            return await this.dispatchText(route, plain, false);
          } catch (second) {
            if (!(second instanceof QQApiError)) throw second;
            exc = second;
          }
        }
        if (exc.status >= 400 && exc.status < 500 && isUrlContentError(exc)) {
          const [plain] = aggressiveSanitizeQqText(text);
          return this.dispatchText(route, plain, false);
        }
        throw exc;
      }
      throw caught;
    }
  }

  private static streamPath(route: Record<string, string>): string | null {
    if (route.message_type !== "c2c") return null;
    const senderId = String(route.sender_id ?? "");
    return senderId ? `/v2/users/${senderId}/stream_messages` : null;
  }

  private static streamBody(
    text: string,
    inputState: number,
    index: number,
    markdown: boolean,
    msgId = "",
    msgSeq: number | null = null,
    streamMsgId = "",
  ): JsonObj {
    const body: JsonObj = {
      input_mode: "replace",
      input_state: inputState,
      index,
      content_type: markdown ? "markdown" : "text",
      content_raw: text,
    };
    if (msgId) body.msg_id = msgId;
    if (msgSeq !== null) body.msg_seq = msgSeq;
    if (streamMsgId) body.stream_msg_id = streamMsgId;
    return body;
  }

  async startStream(
    route: Record<string, string>,
    text: string,
    markdown = true,
  ): Promise<Record<string, string>> {
    const path = QQPlatform.streamPath(route);
    if (path === null) {
      throw new QQDeliveryError("STREAM_ROUTE_UNSUPPORTED", {
        sideEffectPossible: false,
      });
    }
    const msgId = String(route.message_id ?? "");
    const msgSeq = this.nextSeq(route, msgId || null, path);
    const body = QQPlatform.streamBody(text, 1, 0, markdown, msgId, msgSeq);
    const data = await this.apiRequest("POST", path, body);
    const streamMsgId = asStr(data.id);
    if (!streamMsgId) {
      throw new QQDeliveryError("PLATFORM_RESULT_UNKNOWN", {
        sideEffectPossible: true,
      });
    }
    return {
      stream_msg_id: streamMsgId,
      path,
      msg_id: msgId,
      msg_seq: String(msgSeq),
      index: "0",
      text,
    };
  }

  async updateStream(
    route: Record<string, string>,
    resource: Record<string, string>,
    text: string,
    opts: { index: number; markdown?: boolean; final?: boolean },
  ): Promise<void> {
    const path =
      String(resource.path ?? "") || QQPlatform.streamPath(route) || "";
    const streamMsgId = String(resource.stream_msg_id ?? "");
    if (!path || !streamMsgId) {
      throw new QQDeliveryError("OUTBOUND_TARGET_UNKNOWN", {
        sideEffectPossible: false,
      });
    }
    const msgSeq = Number(resource.msg_seq ?? 0) || null;
    const body = QQPlatform.streamBody(
      text,
      opts.final ? 10 : 1,
      opts.index,
      opts.markdown ?? true,
      String(resource.msg_id ?? ""),
      msgSeq,
      streamMsgId,
    );
    await this.apiRequest("POST", path, body);
  }

  async sendParts(
    route: Record<string, string>,
    parts: readonly ContentPart[],
    source = "content_parts",
  ): Promise<{ message_ids: string; message_type: string }> {
    const texts: string[] = [];
    const media: ContentPart[] = [];
    for (const part of parts) {
      const record = part as unknown as JsonObj;
      const type = String(record.type ?? "");
      if (type === "text" || type === "refusal") {
        const value = asStr(record.text) || asStr(record.refusal);
        if (value) texts.push(value);
      } else if (["image", "audio", "video", "file"].includes(type)) {
        media.push(part);
      } else {
        throw new QQDeliveryError("CONTENT_TYPE_UNSUPPORTED");
      }
    }
    const markdown = asBool(
      route.markdown_enabled ?? this.config.markdown_enabled ?? true,
    );
    let body = texts.join("\n").trim();
    const inline: string[] = [];
    if (source === "direct") {
      if (!markdown) {
        const [sanitized, changed] = sanitizeQqText(body);
        body = sanitized;
        if (changed) console.debug("QQ adjusted links for plain text");
      }
      const tagRe = new RegExp(IMAGE_TAG_PATTERN.source, "gi");
      for (const match of body.matchAll(tagRe)) {
        inline.push(match[1] as string);
      }
      body = body.replace(tagRe, "").trim();
    }
    const ids: string[] = [];
    let sent = false;
    const appendId = (value: JsonObj): void => {
      if (value.id !== undefined && value.id !== null) {
        ids.push(String(value.id));
      }
    };
    try {
      for (const chunk of body ? splitText(body) : []) {
        appendId(await this.sendTextWithFallback(route, chunk, markdown));
        sent = true;
      }
      for (const url of inline) {
        if (route.message_type !== "c2c" && route.message_type !== "group") {
          throw new QQDeliveryError("MEDIA_TYPE_UNSUPPORTED");
        }
        appendId(
          await this.media.send(
            route,
            { type: "image", image_url: url },
            { reply: !sent, inline: true },
          ),
        );
      }
      for (const part of media) {
        appendId(
          await this.media.send(route, part, {
            reply: source !== "media" && !sent,
          }),
        );
        sent = true;
      }
    } catch (exc) {
      if (
        exc instanceof QQDeliveryError &&
        ids.length > 0 &&
        !exc.sideEffectPossible
      ) {
        throw new QQDeliveryError(exc.reasonCode, {
          sideEffectPossible: true,
          retryable: exc.retryable,
        });
      }
      throw exc;
    }
    return {
      message_ids: JSON.stringify(ids),
      message_type: route.message_type ?? "",
    };
  }

  async sendApproval(
    route: Record<string, string>,
    params: {
      approval: {
        request_id: string;
        tool_name: string;
        severity: { value: string } | string;
      };
      content_parts: readonly ContentPart[];
      to_handle: string;
      delivery_id: string;
    },
    identity: QqIdentity,
  ): Promise<{ message_ids: string; message_type: string }> {
    const approval = params.approval;
    const nonce = randomUUID().replace(/-/g, "");
    this.identity = identity;
    const severity =
      typeof approval.severity === "string"
        ? approval.severity
        : approval.severity.value;
    const keyboard = buildApprovalKeyboard({
      request_id: approval.request_id,
      tool_name: approval.tool_name,
      severity,
      session_ctx: { bid: nonce },
    });
    const bodyText = params.content_parts
      .filter((p) => p.type === "text")
      .map((p) => (p.type === "text" ? p.text : ""))
      .join("");
    const [path, useSeq, fallback] = resolveSendPath(
      route.message_type ?? "",
      route.sender_id,
      route.channel_id,
      route.group_openid,
      route.guild_id,
    );
    const body: JsonObj = {
      markdown: { content: bodyText || "🛡️ Tool Approval Required" },
      keyboard,
      msg_type: 2,
    };
    const msgId = route.message_id || "";
    if (useSeq) body.msg_seq = this.nextSeq(route, msgId || null, fallback);
    if (msgId) body.msg_id = msgId;
    const value = await this.apiRequest("POST", path, body);
    const nativeId = value.id;
    if (
      (typeof nativeId !== "string" && typeof nativeId !== "number") ||
      typeof nativeId === "boolean" ||
      !String(nativeId)
    ) {
      console.warn("QQ approval card send returned no receipt");
      throw new QQDeliveryError("APPROVAL_SOURCE_UNKNOWN", {
        sideEffectPossible: true,
      });
    }
    const binding: ApprovalCardBinding = {
      nonce,
      request_id: approval.request_id,
      tool_name: approval.tool_name,
      message_id: String(nativeId),
      route: Object.entries(route).sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      ) as [string, string][],
      source_response_handle: params.to_handle,
      source_delivery_id: params.delivery_id,
      instance_id: identity.instance_id,
      generation: identity.generation,
    };
    this.stagedCards.set(params.delivery_id, binding);
    console.info("QQ approval card accepted by platform");
    return {
      message_ids: JSON.stringify([String(nativeId)]),
      message_type: route.message_type ?? "",
    };
  }

  completeCardDelivery(deliveryId: string, acknowledged: boolean): void {
    const binding = this.stagedCards.get(deliveryId);
    if (binding) {
      this.stagedCards.delete(deliveryId);
      if (acknowledged) this.cards.register(binding);
    }
  }

  async resolveApproval(
    route: Record<string, string>,
    params: {
      approval_resolution: {
        request_id: string;
        actor_user_id: string;
        outcome: { value: string } | string;
        tool_name: string;
      };
      content_parts: readonly ContentPart[];
      to_handle: string;
      instance_id: string;
      generation: number;
    },
  ): Promise<{ message_ids: string; message_type: string }> {
    const result = params.approval_resolution;
    const nonce = route.approval_binding_id ?? "";
    const binding = nonce ? this.cards.bindings.get(nonce) : undefined;
    const outcome =
      typeof result.outcome === "string"
        ? result.outcome
        : result.outcome.value;
    let valid =
      binding !== undefined &&
      binding.request_id === result.request_id &&
      result.actor_user_id === (route.approval_actor_id ?? "") &&
      binding.instance_id === params.instance_id &&
      binding.generation === params.generation;
    let source: Record<string, string> = {};
    if (valid && binding) {
      source = Object.fromEntries(binding.route);
      valid = [
        "message_type",
        "group_openid",
        "channel_id",
        "guild_id",
        "session_id",
        "root_session_id",
      ].every((k) => (source[k] ?? "") === (route[k] ?? ""));
    }
    if (!valid || (outcome !== "approved" && outcome !== "denied")) {
      return this.sendParts(route, params.content_parts, "direct");
    }
    const action = outcome === "approved" ? "approve" : "deny";
    if (this.cards.markProcessed(nonce, action)) {
      return this.sendParts(route, params.content_parts, "direct");
    }
    const text = buildResolvedText(
      result.tool_name,
      action,
      route.operator_display || result.actor_user_id.slice(-6),
    );
    try {
      const reply = await this.sendParts(
        { ...source, response_handle: params.to_handle },
        [{ type: "text", text }],
        "direct",
      );
      return reply;
    } catch (exc) {
      if (exc instanceof QQDeliveryError) {
        console.warn(
          `QQ approval result reply failed: reason=${exc.reasonCode}`,
        );
      }
      throw exc;
    }
  }
}
