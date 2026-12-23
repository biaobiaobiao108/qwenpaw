// One Bun WebSocket client owns the long connection; the platform
// supervises reconnect.
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, extname, join } from "node:path";
import type { ContentPart } from "../../../channel-protocol/content-part.ts";
import { foldProxyAuth, withProxyFetch } from "../../proxy.ts";
import { fileUrlToLocalPath } from "../../utils.ts";
import {
  buildStreamingCardJson,
  buildToolGuardApprovalCard,
  parseToolGuardActionValue,
} from "./card-templates.ts";
import {
  FEISHU_FILE_MAX_BYTES,
  FEISHU_NICKNAME_CACHE_MAX,
  FEISHU_PROCESSED_IDS_MAX,
  FEISHU_REASONING_PANEL_ELEMENT_ID,
  FEISHU_STALE_MSG_THRESHOLD_MS,
  FEISHU_STREAM_ELEMENT_ID,
  FEISHU_TOKEN_REFRESH_BEFORE_SECONDS,
  FEISHU_WS_BACKOFF_FACTOR,
  FEISHU_WS_INITIAL_RETRY_DELAY,
  FEISHU_WS_MAX_RETRY_DELAY,
  FEISHU_WS_RECV_TIMEOUT,
} from "./constants.ts";
import { FeishuDeliveryError } from "./errors.ts";
import {
  detectFileExt,
  extractInteractiveText,
  extractJsonKey,
  extractPostImageKeys,
  extractPostMediaFileKeys,
  extractPostText,
  hasBroadcastMention,
  normalizeFeishuMd,
  prepareFeishuText,
} from "./utils.ts";
import {
  FeishuWsClient,
  type FeishuSocketFactory,
  type FeishuWsConnection,
} from "./ws-client.ts";

export { FeishuDeliveryError } from "./errors.ts";

export interface FeishuPlatformConfig {
  app_id?: string | undefined;
  app_secret?: string | undefined;
  encrypt_key?: string | undefined;
  verification_token?: string | undefined;
  domain?: string | undefined;
  bot_prefix?: string | undefined;
  require_mention?: boolean | undefined;
  ignore_mention_all?: boolean | undefined;
  media_dir?: string | null | undefined;
  workspace_dir?: string | null | undefined;
  http_proxy?: string | undefined;
  http_proxy_auth?: string | undefined;
}

export interface FeishuPlatformDeps {
  fetchFn?: typeof fetch | undefined;
  socketFactory?: FeishuSocketFactory | undefined;
  pingIntervalMs?: number | undefined;
  reconnectDelayMs?: ((attempt: number) => number) | undefined;
  recvTimeoutMs?: number | undefined;
  healthCheckMs?: number | undefined;
  nowFn?: (() => number) | undefined;
}

export interface FeishuNativeMessage {
  event_id: string;
  message_id: string;
  chat_id: string;
  chat_type: string;
  message_type: string;
  content: string;
  sender_open_id: string;
  sender_name: string;
  thread_id: string;
  parent_id: string;
  direct_bot_mention: boolean;
  broadcast_mention: boolean;
  bot_mention_keys: string[];
  bot_mentioned?: boolean;
  content_parts?: ContentPart[];
}

export type FeishuNativeCard = Record<string, unknown> & {
  event_id: string;
  operator_open_id: string;
  action_value: Record<string, unknown>;
};

export type FeishuOnNativeMessage = (
  native: FeishuNativeMessage,
) => Promise<void>;
export type FeishuOnNativeCard = (native: FeishuNativeCard) => Promise<void>;
export type FeishuOnState = (state: string) => void | Promise<void>;

type JsonObj = Record<string, unknown>;

function asObj(v: unknown): JsonObj {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as JsonObj)
    : {};
}

function asStr(v: unknown): string {
  return typeof v === "string" ? v : v == null ? "" : String(v);
}

export function mediaBasename(path: string): string {
  let p = path;
  if (p.startsWith("file://")) {
    p = fileUrlToLocalPath(p) ?? p;
  }
  const windows =
    /^[A-Za-z]:/.test(p) ||
    p.startsWith("\\\\") ||
    p.startsWith("//") ||
    p.startsWith(".\\") ||
    p.startsWith("..\\");
  if (windows) {
    const parts = p.split(/[\\/]/);
    return parts[parts.length - 1] ?? "";
  }
  const parts = p.split("/");
  return parts[parts.length - 1] ?? "";
}

class FeishuApiError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

export class LarkOapiPlatform {
  private readonly config: FeishuPlatformConfig;
  private readonly fetchFn: typeof fetch;
  private readonly proxyUrl: string | undefined;
  private readonly socketFactory: FeishuSocketFactory | undefined;
  private readonly pingIntervalMs: number | undefined;
  private readonly reconnectDelayMs: (attempt: number) => number;
  private readonly recvTimeoutMs: number;
  private readonly healthCheckMs: number;
  private readonly nowFn: () => number;
  private readonly mediaDir: string;
  private readonly domain: string;

  private tokenCache: { value: string; expiresAtMs: number } | null = null;
  private botOpenId = "";
  private clockOffset = 0;
  private readonly processed = new Map<string, true>();
  private readonly nicknameCache = new Map<string, string>();
  private inboundChain: Promise<void> = Promise.resolve();
  private readonly inFlight = new Set<Promise<unknown>>();
  private generation = 0;
  private stopping = false;
  private stopResolve: () => void = () => undefined;
  private readonly stopSignal: Promise<void>;
  private connection: FeishuWsConnection | null = null;
  private supervisorPromise: Promise<void> | null = null;
  private healthTimer: ReturnType<typeof setInterval> | null = null;
  private lastReceiveAt = 0;
  private onStateCb: FeishuOnState | undefined;
  private onNativeMessage: FeishuOnNativeMessage | undefined;
  private onNativeCard: FeishuOnNativeCard | undefined;

  constructor(config: FeishuPlatformConfig, deps: FeishuPlatformDeps = {}) {
    this.config = config;
    this.proxyUrl = foldProxyAuth(config.http_proxy, config.http_proxy_auth);
    this.fetchFn = withProxyFetch(deps.fetchFn ?? fetch, this.proxyUrl);
    this.socketFactory = deps.socketFactory;
    this.pingIntervalMs = deps.pingIntervalMs;
    this.reconnectDelayMs =
      deps.reconnectDelayMs ??
      ((attempt: number) =>
        Math.min(
          FEISHU_WS_MAX_RETRY_DELAY,
          Math.max(
            FEISHU_WS_INITIAL_RETRY_DELAY,
            FEISHU_WS_INITIAL_RETRY_DELAY * FEISHU_WS_BACKOFF_FACTOR ** attempt,
          ),
        ) * 1000);
    this.recvTimeoutMs = deps.recvTimeoutMs ?? FEISHU_WS_RECV_TIMEOUT * 1000;
    this.healthCheckMs = deps.healthCheckMs ?? 30000;
    this.nowFn = deps.nowFn ?? Date.now;
    this.stopSignal = new Promise<void>((resolve) => {
      this.stopResolve = resolve;
    });
    if (config.media_dir) {
      this.mediaDir = config.media_dir;
    } else if (config.workspace_dir) {
      this.mediaDir = join(config.workspace_dir, "media");
    } else {
      this.mediaDir = join(".", "media");
    }
    const domain = String(config.domain ?? "feishu");
    this.domain = domain.startsWith("http")
      ? domain.replace(/\/+$/, "")
      : domain === "lark"
        ? "https://open.larksuite.com"
        : "https://open.feishu.cn";
  }

  // lifecycle

  async prepare(): Promise<void> {
    const appId = String(this.config.app_id ?? "");
    const appSecret = String(this.config.app_secret ?? "");
    if (!appId || !appSecret) {
      throw new Error("Feishu credentials are required");
    }
    mkdirSync(this.mediaDir, { recursive: true });
    const token = await this.tenantToken();
    if (!token) {
      throw new Error("Feishu credentials were rejected");
    }
  }

  async start(
    onMessage: FeishuOnNativeMessage,
    onCard: FeishuOnNativeCard,
    onState?: FeishuOnState,
  ): Promise<void> {
    this.onNativeMessage = onMessage;
    this.onNativeCard = onCard;
    this.onStateCb = onState;
    await this.prepare();
    this.botOpenId = await this.fetchBotOpenId();
    this.stopping = false;
    this.generation++;
    await onState?.("connecting");
    const generation = this.generation;
    await this.connectWithRetry(generation);
    if (this.stopping) throw new Error("Feishu platform is closing");
    this.startHealthTimer();
    this.supervisorPromise = this.supervise(generation);
  }

  private emitState(state: string): void {
    void Promise.resolve(this.onStateCb?.(state)).catch(() => undefined);
  }

  private async connectWithRetry(generation: number): Promise<void> {
    let attempt = 0;
    for (;;) {
      if (this.stopping || generation !== this.generation) {
        throw new Error("Feishu platform is closing");
      }
      try {
        const client = this.makeWsClient(generation);
        const connection = await client.connect();
        this.connection = connection;
        this.lastReceiveAt = this.nowFn();
        this.emitState("connected");
        return;
      } catch (exc) {
        if (this.stopping) throw exc;
        console.warn(
          `Feishu WebSocket connect failed (${exc instanceof Error ? exc.name : typeof exc}); retrying`,
        );
        await this.sleepInterruptible(this.reconnectDelayMs(attempt));
        attempt++;
      }
    }
  }

  private async supervise(generation: number): Promise<void> {
    let attempt = 0;
    while (!this.stopping && generation === this.generation) {
      const connection = this.connection;
      if (!connection) return;
      await connection.closed;
      if (this.stopping || generation !== this.generation) return;
      this.connection = null;
      this.emitState("disconnected");
      for (;;) {
        if (this.stopping || generation !== this.generation) return;
        await this.sleepInterruptible(this.reconnectDelayMs(attempt));
        if (this.stopping || generation !== this.generation) return;
        try {
          const client = this.makeWsClient(generation);
          const next = await client.connect();
          this.connection = next;
          this.lastReceiveAt = this.nowFn();
          attempt = 0;
          this.emitState("connected");
          break;
        } catch {
          attempt++;
        }
      }
    }
  }

  private startHealthTimer(): void {
    if (this.healthTimer) return;
    this.healthTimer = setInterval(() => {
      if (this.stopping || !this.connection) return;
      if (
        this.lastReceiveAt > 0 &&
        this.nowFn() - this.lastReceiveAt > this.recvTimeoutMs
      ) {
        console.warn("Feishu WebSocket was silent for too long");
        this.connection.stop();
      }
    }, this.healthCheckMs);
    this.healthTimer.unref?.();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.generation++;
    this.stopResolve();
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
    const connection = this.connection;
    this.connection = null;
    connection?.stop();
    if (this.supervisorPromise) {
      await Promise.race([
        this.supervisorPromise.catch(() => undefined),
        Bun.sleep(5000),
      ]);
      this.supervisorPromise = null;
    }
    if (this.inFlight.size > 0) {
      await Promise.race([
        Promise.allSettled([...this.inFlight]),
        Bun.sleep(5000),
      ]);
    }
  }

  private sleepInterruptible(ms: number): Promise<void> {
    return Promise.race([Bun.sleep(Math.max(0, ms)), this.stopSignal]).then(
      () => undefined,
    );
  }

  private track<T>(p: Promise<T>): Promise<T> {
    this.inFlight.add(p);
    const cleanup = (): void => {
      this.inFlight.delete(p);
    };
    void p.then(cleanup, cleanup);
    return p;
  }

  private makeWsClient(generation: number): FeishuWsClient {
    return new FeishuWsClient(
      {
        appId: String(this.config.app_id ?? ""),
        appSecret: String(this.config.app_secret ?? ""),
        domain: this.domain,
        encryptKey: String(this.config.encrypt_key ?? ""),
      },
      {
        fetchFn: this.fetchFn,
        proxyUrl: this.proxyUrl,
        ...(this.socketFactory ? { socketFactory: this.socketFactory } : {}),
        ...(this.pingIntervalMs !== undefined
          ? { pingIntervalMs: this.pingIntervalMs }
          : {}),
        onFrame: () => {
          this.lastReceiveAt = this.nowFn();
        },
        onMessageEvent: async (payload) => {
          if (this.stopping || generation !== this.generation) return undefined;
          if (!this.eventMatchesInstance(payload)) {
            console.warn("Feishu ignored event for a different app");
            return undefined;
          }
          if (this.eventIsStale(payload)) {
            console.debug("Feishu ignored stale message event");
            return undefined;
          }
          await this.dispatchNativeMessage(payload, generation);
          return undefined;
        },
        onCardEvent: async (payload) => {
          if (this.stopping || generation !== this.generation) {
            return {
              toast: {
                type: "info",
                content: "Approval action received; awaiting authorization.",
              },
            };
          }
          if (!this.eventMatchesInstance(payload)) {
            return undefined;
          }
          return this.handleCardPayload(payload, generation);
        },
      },
    );
  }

  private async handleCardPayload(
    payload: JsonObj,
    generation: number,
  ): Promise<unknown> {
    const native = this.nativeCard(payload);
    const parsed = parseToolGuardActionValue(native.action_value);
    if (parsed === null) return undefined;
    Object.assign(native, parsed);
    if (!this.stopping && generation === this.generation && this.onNativeCard) {
      const run = this.onNativeCard(native);
      this.track(run);
      await run;
    }
    return {
      toast: {
        type: "info",
        content: "Approval action received; awaiting authorization.",
      },
    };
  }

  // REST

  private async tenantToken(): Promise<string> {
    const now = this.nowFn();
    if (
      this.tokenCache &&
      this.tokenCache.expiresAtMs - now >
        FEISHU_TOKEN_REFRESH_BEFORE_SECONDS * 1000
    ) {
      return this.tokenCache.value;
    }
    const res = await this.fetchFn(
      `${this.domain}/open-apis/auth/v3/tenant_access_token/internal`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          app_id: String(this.config.app_id ?? ""),
          app_secret: String(this.config.app_secret ?? ""),
        }),
      },
    );
    const body = asObj((await res.json().catch(() => null)) as unknown);
    const token = asStr(body.tenant_access_token);
    if (typeof body.code === "number" && body.code !== 0) return "";
    if (!token) return "";
    const expireS = typeof body.expire === "number" ? body.expire : 7200;
    this.tokenCache = {
      value: token,
      expiresAtMs: now + expireS * 1000,
    };
    return token;
  }

  private async api(
    method: string,
    path: string,
    opts: {
      body?: JsonObj;
      form?: FormData;
      query?: Record<string, string>;
      raw?: boolean;
    } = {},
  ): Promise<{ code: number; data: JsonObj; httpStatus: number }> {
    const token = await this.tenantToken();
    if (!token)
      throw new FeishuApiError(-1, "Feishu credentials were rejected");
    const query = opts.query
      ? `?${new URLSearchParams(opts.query).toString()}`
      : "";
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
    };
    let body: string | FormData | undefined;
    if (opts.form) {
      body = opts.form;
    } else if (opts.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(opts.body);
    }
    const res = await this.fetchFn(`${this.domain}${path}${query}`, {
      method,
      headers,
      body,
    });
    if (opts.raw) {
      return {
        code: res.ok ? 0 : res.status,
        data: {},
        httpStatus: res.status,
      };
    }
    const parsed = asObj((await res.json().catch(() => null)) as unknown);
    const code = typeof parsed.code === "number" ? parsed.code : -1;
    return { code, data: asObj(parsed.data), httpStatus: res.status };
  }

  private async fetchBotOpenId(): Promise<string> {
    try {
      const token = await this.tenantToken();
      if (!token) return "";
      const res = await this.fetchFn(`${this.domain}/open-apis/bot/v3/info`, {
        headers: {
          Authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
      });
      const dateValue = res.headers.get("date");
      if (dateValue) {
        const serverMs = Date.parse(dateValue);
        if (!Number.isNaN(serverMs)) {
          this.clockOffset = serverMs - this.nowFn();
        }
      }
      const body = asObj((await res.json().catch(() => null)) as unknown);
      if (body.code !== 0) {
        console.warn(
          `Feishu bot identity lookup rejected: HTTP ${res.status}, code=${String(body.code ?? "")}`,
        );
        return "";
      }
      return asStr(asObj(body.bot).open_id);
    } catch (exc) {
      console.debug(
        `Feishu bot info lookup failed (${exc instanceof Error ? exc.name : typeof exc})`,
      );
      return "";
    }
  }

  private async fetchSenderName(openId: string): Promise<string> {
    const cached = this.nicknameCache.get(openId);
    if (cached !== undefined) {
      this.nicknameCache.delete(openId);
      this.nicknameCache.set(openId, cached);
      return cached;
    }
    try {
      const { code, data } = await this.api(
        "GET",
        `/open-apis/contact/v3/users/${encodeURIComponent(openId)}`,
        { query: { user_id_type: "open_id" } },
      );
      if (code !== 0) return "";
      const user = asObj(data.user);
      for (const field of ["name", "en_name", "nickname"] as const) {
        const value = user[field];
        if (typeof value === "string" && value.trim()) {
          const name = value.trim();
          this.nicknameCache.set(openId, name);
          while (this.nicknameCache.size > FEISHU_NICKNAME_CACHE_MAX) {
            const oldest = this.nicknameCache.keys().next().value as
              string | undefined;
            if (oldest === undefined) break;
            this.nicknameCache.delete(oldest);
          }
          return name;
        }
      }
    } catch (exc) {
      console.debug(
        `Feishu contact lookup failed (${exc instanceof Error ? exc.name : typeof exc})`,
      );
    }
    return "";
  }

  private async fetchQuotedMessage(
    parentId: string,
  ): Promise<[string, string] | null> {
    try {
      const { code, data } = await this.api(
        "GET",
        `/open-apis/im/v1/messages/${encodeURIComponent(parentId)}`,
        { query: { card_msg_content_type: "user_card_content" } },
      );
      if (code !== 0) return null;
      const items = Array.isArray(data.items) ? data.items : [];
      const first = items.length > 0 ? asObj(items[0]) : null;
      if (!first) return null;
      return [asStr(first.msg_type), asStr(asObj(first.body).content)];
    } catch {
      return null;
    }
  }

  private async downloadResource(
    messageId: string,
    resourceKey: string,
    resourceType: string,
    filename: string,
  ): Promise<string> {
    const token = await this.tenantToken();
    if (!token) throw new Error("Feishu media download failed");
    const res = await this.fetchFn(
      `${this.domain}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(resourceKey)}?type=${resourceType}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    if (!res.ok) {
      console.warn(
        `Feishu ${resourceType} download rejected: HTTP ${res.status}`,
      );
      throw new Error("Feishu media download failed");
    }
    const data = Buffer.from(await res.arrayBuffer());
    if (!data.length) {
      throw new Error("Feishu media download was empty");
    }
    let path: string;
    if (resourceType === "image") {
      const safeKey = resourceKey.replace(/[^\p{L}\p{N}\-_./]/gu, "") || "img";
      const extension = detectFileExt(data, "jpg");
      path = join(this.mediaDir, `${messageId}_${safeKey}.${extension}`);
    } else {
      let safeName = basename(filename) || "file.bin";
      if (safeName === "file.bin" || safeName === "video.mp4") {
        safeName = `file.${detectFileExt(data, "bin")}`;
      }
      path = join(this.mediaDir, `${messageId}_${safeName}`);
    }
    mkdirSync(this.mediaDir, { recursive: true });
    writeFileSync(path, data);
    return path;
  }

  private async readLocator(locator: string): Promise<Uint8Array> {
    if (locator.startsWith("data:") && locator.includes("base64,")) {
      try {
        return Buffer.from(
          locator.split("base64,").slice(1).join("base64,"),
          "base64",
        );
      } catch (exc) {
        console.warn(
          `Feishu media base64 decode failed (${exc instanceof Error ? exc.name : typeof exc})`,
        );
        throw new FeishuDeliveryError("INVALID_DATA_LOCATOR", {
          sideEffectPossible: false,
        });
      }
    }
    const localPath = fileUrlToLocalPath(locator);
    if (localPath !== null) {
      let isFile: boolean;
      try {
        isFile = existsSync(localPath) && statSync(localPath).isFile();
      } catch {
        isFile = false;
      }
      if (!isFile) {
        throw new FeishuDeliveryError("LOCAL_FILE_UNAVAILABLE", {
          sideEffectPossible: false,
        });
      }
      return readFileSync(localPath);
    }
    if (locator.startsWith("http://") || locator.startsWith("https://")) {
      const res = await this.fetchFn(locator);
      if (res.status >= 400) {
        throw new FeishuDeliveryError("REMOTE_MEDIA_UNAVAILABLE", {
          sideEffectPossible: false,
        });
      }
      return Buffer.from(await res.arrayBuffer());
    }
    throw new FeishuDeliveryError("UNSUPPORTED_MEDIA_LOCATOR", {
      sideEffectPossible: false,
    });
  }

  // inbound dispatch

  private eventMatchesInstance(payload: JsonObj): boolean {
    const appId = asStr(asObj(payload.header).app_id);
    const expected = String(this.config.app_id ?? "");
    return !appId || appId === expected;
  }

  private eventIsStale(payload: JsonObj): boolean {
    const createTime = asObj(payload.header).create_time;
    if (createTime === undefined || createTime === null || createTime === "") {
      return false;
    }
    const created = Number(createTime);
    if (Number.isNaN(created)) return false;
    return (
      this.nowFn() + this.clockOffset - created > FEISHU_STALE_MSG_THRESHOLD_MS
    );
  }

  private nativeMessage(payload: JsonObj): FeishuNativeMessage {
    const header = asObj(payload.header);
    const event = asObj(payload.event);
    const message = asObj(event.message);
    const sender = asObj(event.sender);
    const senderId = asObj(sender.sender_id);
    const mentions = Array.isArray(message.mentions) ? message.mentions : [];
    const mentionKeys: string[] = [];
    let directBotMention = false;
    let broadcastMention = false;
    for (const raw of mentions) {
      const mention = asObj(raw);
      const key = asStr(mention.key);
      const mentionId = asObj(mention.id);
      const openId = asStr(mentionId.open_id);
      if (
        key === "@_all" ||
        openId === "all" ||
        asStr(mentionId.user_id) === "all"
      ) {
        broadcastMention = true;
      }
      if (this.botOpenId && openId === this.botOpenId) {
        directBotMention = true;
        if (key) mentionKeys.push(key);
      }
    }
    const messageId = asStr(message.message_id);
    return {
      event_id: asStr(header.event_id) || messageId,
      message_id: messageId,
      chat_id: asStr(message.chat_id),
      chat_type: asStr(message.chat_type) || "p2p",
      message_type: asStr(message.message_type) || "text",
      content: asStr(message.content),
      sender_open_id: asStr(senderId.open_id),
      sender_name: asStr(sender.name) || asStr(sender.nickname),
      thread_id: asStr(message.thread_id),
      parent_id: asStr(message.parent_id),
      direct_bot_mention: directBotMention,
      broadcast_mention: broadcastMention,
      bot_mention_keys: mentionKeys,
    };
  }

  private nativeCard(payload: JsonObj): FeishuNativeCard {
    const header = asObj(payload.header);
    const event = asObj(payload.event);
    const action = asObj(event.action);
    const operator = asObj(event.operator);
    const actionValue = asObj(action.value);
    const actionName = asStr(actionValue.action);
    const requestId = asStr(actionValue.request_id);
    const operatorId = asStr(operator.open_id);
    const fallbackId = `card-${requestId}-${operatorId}-${actionName}`;
    return {
      event_id: asStr(header.event_id) || fallbackId,
      operator_open_id: operatorId,
      action_value: actionValue,
    };
  }

  private async dispatchNativeMessage(
    payload: JsonObj,
    generation: number,
  ): Promise<void> {
    const run = async (): Promise<void> => {
      if (this.stopping || generation !== this.generation) return;
      await this.dispatchNativeMessageSerial(payload);
    };
    const p = this.inboundChain.then(run, run);
    this.inboundChain = p.then(
      () => undefined,
      () => undefined,
    );
    this.track(p);
    await p;
  }

  private async dispatchNativeMessageSerial(payload: JsonObj): Promise<void> {
    const native = this.nativeMessage(payload);
    const messageId = native.message_id;
    if (!messageId) return;
    if (this.processed.has(messageId)) return;
    const senderId = native.sender_open_id;
    if (!senderId || senderId === this.botOpenId) return;
    const messageType = native.message_type;
    const content = native.content;
    const isGroup = native.chat_type === "group";
    const ignoreBroadcast = isGroup && this.config.ignore_mention_all === true;
    const directBotMention = native.direct_bot_mention;
    if (
      ignoreBroadcast &&
      !directBotMention &&
      (native.broadcast_mention || hasBroadcastMention(messageType, content))
    ) {
      return;
    }
    const botMentioned =
      directBotMention || (!ignoreBroadcast && content.includes("@_all"));
    if (isGroup && this.config.require_mention === true && !botMentioned) {
      return;
    }
    native.bot_mentioned = botMentioned;
    let senderName = native.sender_name;
    if (!senderName) senderName = await this.fetchSenderName(senderId);
    native.sender_name = senderName;

    const textParts: string[] = [];
    const contentParts: ContentPart[] = [];
    const parsed = await this.parseMessageContent(
      messageType,
      content,
      messageId,
    );
    let mainText = parsed.text;
    textParts.push(...parsed.hints);
    contentParts.push(...parsed.parts);
    if (messageType === "text" && mainText) {
      for (const key of native.bot_mention_keys) {
        mainText = mainText.split(key).join("");
      }
      mainText = mainText.trim() || null;
    }
    if (mainText) textParts.unshift(mainText);
    const parentId = native.parent_id;
    if (parentId) {
      await this.appendQuotedMessage(parentId, textParts, contentParts);
    }
    if (textParts.length === 0 && contentParts.length === 0) {
      textParts.push(`[${messageType}]`);
    }
    if (textParts.length > 0) {
      contentParts.unshift({ type: "text", text: textParts.join("\n") });
    }
    native.content_parts = contentParts;
    if (!this.onNativeMessage) return;
    await this.onNativeMessage(native);
    this.processed.set(messageId, true);
    while (this.processed.size > FEISHU_PROCESSED_IDS_MAX) {
      const oldest = this.processed.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.processed.delete(oldest);
    }
  }

  private async parseMessageContent(
    messageType: string,
    content: string,
    messageId: string,
  ): Promise<{
    text: string | null;
    hints: string[];
    parts: ContentPart[];
  }> {
    let text: string | null = null;
    const hints: string[] = [];
    const parts: ContentPart[] = [];
    if (messageType === "text") {
      text = extractJsonKey(content, "text");
    } else if (messageType === "post") {
      text = extractPostText(content);
      for (const imageKey of extractPostImageKeys(content)) {
        try {
          const locator = await this.downloadResource(
            messageId,
            imageKey,
            "image",
            "image.jpg",
          );
          parts.push({ type: "image", image_url: locator });
        } catch (exc) {
          console.warn(
            `Feishu image download failed (${exc instanceof Error ? exc.name : typeof exc})`,
          );
          hints.push("[image: download failed]");
        }
      }
      for (const fileKey of extractPostMediaFileKeys(content)) {
        try {
          const locator = await this.downloadResource(
            messageId,
            fileKey,
            "file",
            "file.bin",
          );
          parts.push({ type: "file", file_url: locator });
        } catch (exc) {
          console.warn(
            `Feishu file download failed (${exc instanceof Error ? exc.name : typeof exc})`,
          );
          hints.push("[media: download failed]");
        }
      }
    } else if (messageType === "interactive") {
      text = extractInteractiveText(content);
    } else if (messageType === "location") {
      const locName = extractJsonKey(
        content,
        "locationName",
        "name",
        "address",
        "fullAddress",
      );
      const lat = extractJsonKey(content, "latitude");
      const lng = extractJsonKey(content, "longitude");
      const bits: string[] = [];
      if (locName) bits.push(locName);
      if (lat !== null && lng !== null) bits.push(`(${lat},${lng})`);
      text = bits.length > 0 ? `[location] ${bits.join(" ")}` : null;
    } else if (
      messageType === "image" ||
      messageType === "file" ||
      messageType === "media" ||
      messageType === "audio"
    ) {
      const key = extractJsonKey(
        content,
        "image_key",
        "file_key",
        "imageKey",
        "fileKey",
      );
      if (!key) {
        return {
          text: null,
          hints: [`[${messageType}: missing key]`],
          parts: [],
        };
      }
      const filename =
        extractJsonKey(content, "file_name", "fileName") ??
        (
          {
            image: "image.jpg",
            media: "video.mp4",
            audio: "audio.opus",
          } as Record<string, string>
        )[messageType] ??
        "file.bin";
      const resourceType = messageType === "image" ? "image" : "file";
      let locator: string;
      try {
        locator = await this.downloadResource(
          messageId,
          key,
          resourceType,
          filename,
        );
      } catch (exc) {
        console.warn(
          `Feishu ${messageType} download failed (${exc instanceof Error ? exc.name : typeof exc})`,
        );
        const label = messageType === "media" ? "video" : messageType;
        return {
          text: null,
          hints: [`[${label}: download failed]`],
          parts: [],
        };
      }
      const contentType =
        (
          { image: "image", audio: "audio", media: "video" } as Record<
            string,
            string
          >
        )[messageType] ?? "file";
      if (contentType === "audio") {
        parts.push({
          type: "audio",
          data: locator,
          filename,
          format: extname(filename).replace(/^\./, "") || "opus",
        });
      } else if (contentType === "image") {
        parts.push({ type: "image", image_url: locator, filename });
      } else if (contentType === "video") {
        parts.push({ type: "video", video_url: locator, filename });
      } else {
        parts.push({ type: "file", file_url: locator, filename });
      }
    }
    if (text !== null) text = text.trim() || null;
    return { text, hints, parts };
  }

  private async appendQuotedMessage(
    parentId: string,
    textParts: string[],
    contentParts: ContentPart[],
  ): Promise<void> {
    const result = await this.fetchQuotedMessage(parentId);
    if (!result) return;
    const [messageType, content] = result;
    const parsed = await this.parseMessageContent(
      messageType,
      content,
      parentId,
    );
    const label =
      (
        {
          text: "message",
          post: "message",
          image: "image",
          file: "file",
          media: "video",
          audio: "audio",
          interactive: "interactive card",
        } as Record<string, string>
      )[messageType] ?? messageType;
    const quoted = parsed.text
      ? `[quoted ${label}: ${parsed.text}]`
      : `[quoted ${label}]`;
    textParts.unshift(quoted);
    for (const hint of [...parsed.hints].reverse()) {
      textParts.splice(1, 0, `[quoted ${hint.replace(/^\[|\]$/g, "")}]`);
    }
    contentParts.push(...parsed.parts);
  }

  // sends

  private requireOpen(): void {
    if (this.stopping) throw new Error("Feishu platform is closing");
  }

  async sendMessage(
    receiveIdType: string,
    receiveId: string,
    contentParts: readonly ContentPart[],
    opts: { replyMessageId?: string } = {},
  ): Promise<string> {
    this.requireOpen();
    const run = this.track(
      this.sendMessageInner(
        receiveIdType,
        receiveId,
        contentParts,
        opts.replyMessageId ?? "",
      ),
    );
    return run;
  }

  private async sendMessageInner(
    receiveIdType: string,
    receiveId: string,
    contentParts: readonly ContentPart[],
    replyMessageId: string,
  ): Promise<string> {
    const textParts: string[] = [];
    const mediaParts: ContentPart[] = [];
    for (const part of contentParts) {
      if (part.type === "text") textParts.push(part.text);
      else mediaParts.push(part);
    }
    const body = textParts.join("\n");
    const prefix = String(this.config.bot_prefix ?? "");
    let lastMessageId = "";
    let sideEffectPossible = false;
    try {
      if (body.trim()) {
        const ids = await this.sendText(
          receiveIdType,
          receiveId,
          prefix ? `${prefix}  ${body}` : body,
          replyMessageId,
        );
        if (ids.length > 0) {
          lastMessageId = ids[ids.length - 1] as string;
          sideEffectPossible = true;
        }
      }
      for (const part of mediaParts) {
        let messageId: string;
        if (part.type === "image") {
          messageId = await this.sendImagePart(
            receiveIdType,
            receiveId,
            part,
            replyMessageId,
          );
        } else {
          messageId = await this.sendFilePart(
            receiveIdType,
            receiveId,
            part,
            replyMessageId,
          );
        }
        lastMessageId = messageId;
        sideEffectPossible = true;
      }
    } catch (exc) {
      if (exc instanceof FeishuDeliveryError) {
        throw new FeishuDeliveryError(exc.reasonCode, {
          sideEffectPossible: sideEffectPossible || exc.sideEffectPossible,
          retryable: exc.retryable,
        });
      }
      throw exc;
    }
    if (!lastMessageId) {
      throw new FeishuDeliveryError("EMPTY_OUTBOUND_CONTENT", {
        sideEffectPossible: false,
      });
    }
    return lastMessageId;
  }

  async sendApproval(
    receiveIdType: string,
    receiveId: string,
    approval: { request_id?: string; tool_name?: string; severity?: string },
    fallbackText: string,
    opts: { sessionCtx?: JsonObj } = {},
  ): Promise<string> {
    this.requireOpen();
    return this.track(
      (async () => {
        const content = buildToolGuardApprovalCard({
          request_id: String(approval.request_id ?? ""),
          tool_name: String(approval.tool_name ?? "tool"),
          severity: String(approval.severity ?? "medium"),
          body_text: fallbackText,
          session_ctx: opts.sessionCtx ?? {
            chat_id: receiveIdType === "chat_id" ? receiveId : "",
            chat_type: receiveIdType === "chat_id" ? "group" : "p2p",
            receive_id: receiveId,
            receive_id_type: receiveIdType,
            is_group: receiveIdType === "chat_id",
          },
        });
        return this.createMessage(
          receiveIdType,
          receiveId,
          "interactive",
          content,
          "",
        );
      })(),
    );
  }

  private async sendText(
    receiveIdType: string,
    receiveId: string,
    body: string,
    replyMessageId: string,
  ): Promise<string[]> {
    const prepared = prepareFeishuText(body, {
      allowTableCard: !replyMessageId,
    });
    if (prepared.cards.length > 0) {
      const ids: string[] = [];
      try {
        for (const chunk of prepared.cards) {
          ids.push(
            await this.createMessage(
              receiveIdType,
              receiveId,
              "interactive",
              chunk,
              "",
            ),
          );
        }
      } catch (exc) {
        if (exc instanceof FeishuDeliveryError) {
          throw new FeishuDeliveryError(exc.reasonCode, {
            sideEffectPossible: ids.length > 0 || exc.sideEffectPossible,
            retryable: exc.retryable,
          });
        }
        throw exc;
      }
      return ids;
    }
    const post = {
      zh_cn: { content: [[{ tag: "md", text: prepared.text }]] },
    };
    return [
      await this.createMessage(
        receiveIdType,
        receiveId,
        "post",
        JSON.stringify(post),
        replyMessageId,
      ),
    ];
  }

  private async createMessage(
    receiveIdType: string,
    receiveId: string,
    messageType: string,
    content: string,
    replyMessageId: string,
  ): Promise<string> {
    const thread = Boolean(replyMessageId);
    let result: { code: number; data: JsonObj };
    try {
      if (replyMessageId) {
        result = await this.api(
          "POST",
          `/open-apis/im/v1/messages/${encodeURIComponent(replyMessageId)}/reply`,
          {
            body: {
              msg_type: messageType,
              content,
              reply_in_thread: true,
            },
          },
        );
      } else {
        result = await this.api(
          "POST",
          `/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(receiveIdType)}`,
          {
            body: {
              receive_id: receiveId,
              msg_type: messageType,
              content,
            },
          },
        );
      }
    } catch (exc) {
      console.warn(
        `Feishu ${messageType} send failed: thread=${thread} (${exc instanceof Error ? exc.name : typeof exc})`,
      );
      throw new FeishuDeliveryError("MESSAGE_RESULT_UNKNOWN", {
        sideEffectPossible: true,
      });
    }
    if (result.code !== 0) {
      console.warn(
        `Feishu ${messageType} send rejected: thread=${thread} code=${result.code}`,
      );
      throw new FeishuDeliveryError("MESSAGE_REJECTED", {
        sideEffectPossible: false,
        retryable: true,
      });
    }
    const messageId = asStr(result.data.message_id);
    if (!messageId) {
      throw new FeishuDeliveryError("MESSAGE_RESULT_UNKNOWN", {
        sideEffectPossible: true,
      });
    }
    return messageId;
  }

  private async sendImagePart(
    receiveIdType: string,
    receiveId: string,
    part: ContentPart,
    replyMessageId: string,
  ): Promise<string> {
    const locator = part.type === "image" ? part.image_url : "";
    const data = await this.readLocator(locator);
    const form = new FormData();
    form.append("image_type", "message");
    form.append("image", new File([new Uint8Array(data)], "image"));
    let result: { code: number; data: JsonObj };
    try {
      result = await this.api("POST", "/open-apis/im/v1/images", { form });
    } catch (exc) {
      console.warn(
        `Feishu image upload result unknown (${exc instanceof Error ? exc.name : typeof exc})`,
      );
      throw new FeishuDeliveryError("IMAGE_UPLOAD_UNKNOWN", {
        sideEffectPossible: true,
      });
    }
    const imageKey = result.code === 0 ? asStr(result.data.image_key) : "";
    if (!imageKey) {
      throw new FeishuDeliveryError("IMAGE_UPLOAD_FAILED", {
        sideEffectPossible: false,
      });
    }
    try {
      return await this.createMessage(
        receiveIdType,
        receiveId,
        "image",
        JSON.stringify({ image_key: imageKey }),
        replyMessageId,
      );
    } catch (exc) {
      if (exc instanceof FeishuDeliveryError) {
        throw new FeishuDeliveryError(exc.reasonCode, {
          sideEffectPossible: true,
          retryable: exc.retryable,
        });
      }
      throw exc;
    }
  }

  private static uploadFileName(part: ContentPart, locator: string): string {
    const explicit = (part as JsonObj).filename;
    if (typeof explicit === "string" && explicit.trim()) {
      const name = basename(explicit);
      if (name) return name;
    }
    const localPath = fileUrlToLocalPath(locator);
    if (localPath !== null) return mediaBasename(localPath) || "file.bin";
    if (locator.startsWith("http://") || locator.startsWith("https://")) {
      try {
        const pathname = new URL(locator).pathname;
        const raw = pathname.split("/").pop() ?? "";
        return decodeURIComponent(raw) || "file.bin";
      } catch {
        return "file.bin";
      }
    }
    return mediaBasename(locator) || "file.bin";
  }

  private async sendFilePart(
    receiveIdType: string,
    receiveId: string,
    part: ContentPart,
    replyMessageId: string,
  ): Promise<string> {
    const record = part as unknown as JsonObj;
    const locator = asStr(record.file_url || record.video_url || record.data);
    const data = await this.readLocator(locator);
    if (data.length > FEISHU_FILE_MAX_BYTES) {
      throw new FeishuDeliveryError("FILE_TOO_LARGE", {
        sideEffectPossible: false,
      });
    }
    const filename = LarkOapiPlatform.uploadFileName(part, locator);
    const suffix = extname(filename).toLowerCase().replace(/^\./, "");
    let fileType = "stream";
    if (["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx"].includes(suffix)) {
      fileType =
        ({ docx: "doc", xlsx: "xls", pptx: "ppt" } as Record<string, string>)[
          suffix
        ] ?? suffix;
    } else if (suffix === "ogg" || suffix === "opus") {
      fileType = "opus";
    }
    const form = new FormData();
    form.append("file_type", fileType);
    form.append("file_name", basename(filename));
    form.append(
      "file",
      new File([new Uint8Array(data)], basename(filename) || "file.bin"),
    );
    let result: { code: number; data: JsonObj };
    try {
      result = await this.api("POST", "/open-apis/im/v1/files", { form });
    } catch (exc) {
      console.warn(
        `Feishu file upload result unknown (${exc instanceof Error ? exc.name : typeof exc})`,
      );
      throw new FeishuDeliveryError("FILE_UPLOAD_UNKNOWN", {
        sideEffectPossible: true,
      });
    }
    const fileKey = result.code === 0 ? asStr(result.data.file_key) : "";
    if (!fileKey) {
      throw new FeishuDeliveryError("FILE_UPLOAD_FAILED", {
        sideEffectPossible: false,
      });
    }
    try {
      return await this.createMessage(
        receiveIdType,
        receiveId,
        fileType === "opus" ? "audio" : "file",
        JSON.stringify({ file_key: fileKey }),
        replyMessageId,
      );
    } catch (exc) {
      if (exc instanceof FeishuDeliveryError) {
        throw new FeishuDeliveryError(exc.reasonCode, {
          sideEffectPossible: true,
          retryable: exc.retryable,
        });
      }
      throw exc;
    }
  }

  async startStream(
    receiveIdType: string,
    receiveId: string,
    text: string,
    opts: { collapsible?: boolean } = {},
  ): Promise<{ card_id: string; message_id: string }> {
    this.requireOpen();
    return this.track(
      (async () => {
        const cardJson = buildStreamingCardJson(
          text || "...",
          opts.collapsible ?? false,
        );
        let result: { code: number; data: JsonObj };
        try {
          result = await this.api("POST", "/open-apis/cardkit/v1/cards", {
            body: { type: "card_json", data: JSON.stringify(cardJson) },
          });
        } catch (exc) {
          console.warn(
            `Feishu streaming card create result unknown (${exc instanceof Error ? exc.name : typeof exc})`,
          );
          throw new FeishuDeliveryError("STREAM_CREATE_UNKNOWN", {
            sideEffectPossible: true,
          });
        }
        const cardId = result.code === 0 ? asStr(result.data.card_id) : "";
        if (!cardId) {
          throw new FeishuDeliveryError("STREAM_CREATE_FAILED", {
            sideEffectPossible: false,
          });
        }
        try {
          const messageId = await this.createMessage(
            receiveIdType,
            receiveId,
            "interactive",
            JSON.stringify({ type: "card", data: { card_id: cardId } }),
            "",
          );
          return { card_id: cardId, message_id: messageId };
        } catch (exc) {
          if (exc instanceof FeishuDeliveryError) {
            throw new FeishuDeliveryError(exc.reasonCode, {
              sideEffectPossible: true,
              retryable: exc.retryable,
            });
          }
          throw exc;
        }
      })(),
    );
  }

  async updateStream(
    target: { card_id: string },
    text: string,
    sequence: number,
    opts: { final: boolean },
  ): Promise<boolean> {
    this.requireOpen();
    return this.track(
      (async () => {
        let result: { code: number; data: JsonObj };
        try {
          result = await this.api(
            "PUT",
            `/open-apis/cardkit/v1/cards/${encodeURIComponent(target.card_id)}/elements/${FEISHU_STREAM_ELEMENT_ID}/content`,
            {
              body: {
                content: opts.final ? normalizeFeishuMd(text) : text,
                sequence,
                uuid: randomUUID(),
              },
            },
          );
        } catch (exc) {
          console.warn(
            `Feishu streaming card update result unknown (${exc instanceof Error ? exc.name : typeof exc})`,
          );
          throw new FeishuDeliveryError("STREAM_UPDATE_UNKNOWN", {
            sideEffectPossible: true,
          });
        }
        const succeeded = result.code === 0;
        if (!succeeded || !opts.final) return succeeded;
        let preview = text.trim();
        if (preview.length > 80) preview = `${preview.slice(0, 77)}...`;
        const settings = JSON.stringify({
          config: {
            streaming_mode: false,
            summary: { content: preview || "completed" },
          },
        });
        let finalResult: { code: number; data: JsonObj };
        try {
          finalResult = await this.api(
            "PATCH",
            `/open-apis/cardkit/v1/cards/${encodeURIComponent(target.card_id)}/settings`,
            {
              body: {
                settings,
                sequence: sequence + 1,
                uuid: randomUUID(),
              },
            },
          );
        } catch (exc) {
          console.warn(
            `Feishu streaming card finalize result unknown (${exc instanceof Error ? exc.name : typeof exc})`,
          );
          throw new FeishuDeliveryError("STREAM_FINALIZE_UNKNOWN", {
            sideEffectPossible: true,
          });
        }
        if (finalResult.code !== 0) {
          throw new FeishuDeliveryError("STREAM_FINALIZE_PARTIAL", {
            sideEffectPossible: true,
          });
        }
        return true;
      })(),
    );
  }

  async collapseReasoningPanel(
    cardId: string,
    sequence: number,
  ): Promise<boolean> {
    if (this.stopping || !cardId) return false;
    try {
      const result = await this.api(
        "PATCH",
        `/open-apis/cardkit/v1/cards/${encodeURIComponent(cardId)}/elements/${FEISHU_REASONING_PANEL_ELEMENT_ID}`,
        {
          body: {
            partial_element: JSON.stringify({ expanded: false }),
            sequence,
            uuid: randomUUID(),
          },
        },
      );
      if (result.code !== 0) {
        console.warn(
          `Feishu collapse reasoning panel failed: code=${result.code}`,
        );
        return false;
      }
      return true;
    } catch (exc) {
      console.warn(
        `Feishu collapse reasoning panel failed (${exc instanceof Error ? exc.name : typeof exc})`,
      );
      return false;
    }
  }

  async addReaction(
    messageId: string,
    emojiType = "DONE",
  ): Promise<string | null> {
    if (!messageId || this.stopping) return null;
    try {
      const result = await this.api(
        "POST",
        `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`,
        { body: { reaction_type: { emoji_type: emojiType } } },
      );
      if (result.code !== 0) {
        console.warn(`Feishu reaction rejected: code=${result.code}`);
        return null;
      }
      const reactionId = result.data.reaction_id;
      return typeof reactionId === "string" && reactionId ? reactionId : null;
    } catch {
      return null;
    }
  }

  async removeReaction(
    messageId: string,
    reactionId: string,
  ): Promise<boolean> {
    if (!messageId || !reactionId || this.stopping) return false;
    try {
      const result = await this.api(
        "DELETE",
        `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(reactionId)}`,
      );
      if (result.code !== 0) {
        console.warn(`Feishu reaction removal rejected: code=${result.code}`);
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  mediaDirPath(): string {
    return this.mediaDir;
  }
}
