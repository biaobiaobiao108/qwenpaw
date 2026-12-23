// Discord Gateway over a native WebSocket, inbound parsing, and REST message
// effects. discord.py is replaced by direct Gateway/REST calls with the same
// delivery error mapping (4xx rejected, 5xx/network result-unknown).
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, extname, join, resolve, sep } from "node:path";
import type { ContentPart } from "../../../channel-protocol/content-part.ts";
import type { OnState } from "../../protocol.ts";
import { foldProxyAuth } from "../../proxy.ts";
import { fileUrlToLocalPath, materializeDataUrl } from "../../utils.ts";
import { DiscordDeliveryError } from "./errors.ts";
import { chunkText, classifyAttachment } from "./formatting.ts";

export { DiscordDeliveryError } from "./errors.ts";
export {
  buildStreamDisplayText,
  chunkText as discordChunkText,
} from "./formatting.ts";

// discord.py Intents.default() with message_content, dm_messages,
// messages and guilds enabled (verified against discord.py).
const DISCORD_INTENTS = 53608189;
const API_BASE = "https://discord.com/api/v10";
const GATEWAY_URL = "wss://gateway.discord.gg/?v=10&encoding=json";
// MessageFlags.HAS_THREAD bit.
const FLAG_HAS_THREAD = 32;
const MAX_PROCESSED = 500;
const MAX_EVENT_TASKS = 500;

export interface DiscordPlatformConfig {
  bot_token?: string | undefined;
  accept_bot_messages?: boolean | undefined;
  http_proxy?: string | null | undefined;
  http_proxy_auth?: string | null | undefined;
  streaming_enabled?: boolean | undefined;
  media_dir?: string | null | undefined;
  workspace_dir?: string | null | undefined;
}

/** Minimal WebSocket surface the gateway loop needs; the Bun native
 * WebSocket satisfies it, tests inject an in-process fake. */
export interface GatewaySocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number }) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export type GatewaySocketFactory = (url: string) => GatewaySocket;

export interface DiscordPlatformDeps {
  fetchFn?: typeof fetch | undefined;
  socketFactory?: GatewaySocketFactory | undefined;
  heartbeatJitter?: (() => number) | undefined;
  reconnectDelayMs?: ((attempt: number) => number) | undefined;
  typingIntervalMs?: number | undefined;
}

export interface DiscordInboundMeta {
  user_id: string;
  channel_id: string;
  guild_id: string | null;
  message_id: string;
  is_dm: boolean;
  is_group: boolean;
  bot_mentioned: boolean;
  is_thread?: boolean | undefined;
  thread_id?: string | undefined;
  parent_channel_id?: string | null | undefined;
}

export interface DiscordInboundPayload {
  message_id: string;
  sender_id: string;
  acl_sender_id: string;
  content_parts: ContentPart[];
  meta: DiscordInboundMeta;
}

export type DiscordOnEvent = (
  payload: DiscordInboundPayload,
) => Promise<boolean>;

type JsonObj = Record<string, unknown>;

function asObj(v: unknown): JsonObj {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as JsonObj)
    : {};
}

function asStr(v: unknown): string {
  return typeof v === "string" ? v : v == null ? "" : String(v);
}

export { foldProxyAuth } from "../../proxy.ts";

function partField(part: ContentPart, field: string): string {
  const v = (part as unknown as JsonObj)[field];
  return typeof v === "string" ? v : "";
}

export class DiscordPlatform {
  private readonly config: DiscordPlatformConfig;
  private readonly onEvent: DiscordOnEvent;
  private readonly onState: OnState;
  private readonly fetchFn: typeof fetch;
  private readonly socketFactory: GatewaySocketFactory;
  private readonly heartbeatJitter: () => number;
  private readonly reconnectDelayMs: (attempt: number) => number;
  private readonly typingIntervalMs: number;
  private readonly mediaDir: string;
  private readonly proxyUrl: string | undefined;

  private socket: GatewaySocket | null = null;
  private heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatAcked = true;
  private seq: number | null = null;
  private sessionId: string | null = null;
  private resumeGatewayUrl: string | null = null;
  private botId = "";
  private reconnectAttempts = 0;
  private epoch = 0;
  private stopping = false;
  connected = false;
  private eventTasks = 0;
  private readonly processed = new Map<string, true>();
  private readonly recentThreadStarts = new Map<string, string>();
  private readonly threadParents = new Map<string, string>();
  private readonly threadChannels = new Set<string>();
  private readonly messageLocks = new Map<
    string,
    { tail: Promise<void>; count: number }
  >();
  private readonly typingTasks = new Map<
    string,
    {
      timer: ReturnType<typeof setInterval> | null;
      pending: Promise<void> | null;
      channelId: string;
      abort: AbortController;
    }
  >();
  private readonly dmChannels = new Map<string, string>();

  constructor(
    config: DiscordPlatformConfig,
    onEvent: DiscordOnEvent,
    onState: OnState,
    deps: DiscordPlatformDeps = {},
  ) {
    this.config = config;
    this.onEvent = onEvent;
    this.onState = onState;
    this.fetchFn = deps.fetchFn ?? fetch;
    this.heartbeatJitter = deps.heartbeatJitter ?? Math.random;
    this.reconnectDelayMs =
      deps.reconnectDelayMs ??
      ((attempt: number) =>
        Math.min(1000 * 2 ** attempt, 30000) + Math.floor(Math.random() * 250));
    this.typingIntervalMs = deps.typingIntervalMs ?? 5000;
    this.proxyUrl = foldProxyAuth(config.http_proxy, config.http_proxy_auth);
    const proxy = this.proxyUrl;
    this.socketFactory =
      deps.socketFactory ??
      ((url: string): GatewaySocket => {
        // Bun's WebSocket accepts an init object with a proxy URL.
        const Ctor = WebSocket as unknown as new (
          u: string,
          o?: unknown,
        ) => GatewaySocket;
        return proxy ? new Ctor(url, { proxy }) : new Ctor(url);
      });
    if (config.media_dir) {
      this.mediaDir = config.media_dir;
    } else if (config.workspace_dir) {
      this.mediaDir = join(config.workspace_dir, "media");
    } else {
      this.mediaDir = join(".", "media");
    }
  }

  async start(): Promise<void> {
    if (!this.config.bot_token) {
      throw new Error("DISCORD_TOKEN_REQUIRED");
    }
    mkdirSync(this.mediaDir, { recursive: true });
    this.stopping = false;
    try {
      this.connect(this.gatewayUrl());
    } catch (exc) {
      console.warn(
        `Discord Gateway failed (${exc instanceof Error ? exc.name : typeof exc})`,
      );
      if (!this.stopping) {
        this.connected = false;
        this.epoch++;
        await this.onState("failed");
      }
    }
  }

  private gatewayUrl(): string {
    const base = this.resumeGatewayUrl ?? GATEWAY_URL;
    return base.includes("?") ? base : `${base}?v=10&encoding=json`;
  }

  private connect(url: string): void {
    const socket = this.socketFactory(url);
    this.socket = socket;
    socket.onopen = () => undefined;
    socket.onmessage = (event) => {
      this.onGatewayMessage(event.data);
    };
    socket.onerror = () => {
      console.warn("Discord Gateway transport error");
    };
    socket.onclose = () => {
      this.onGatewayClose(socket);
    };
  }

  private onGatewayClose(socket: GatewaySocket): void {
    if (this.socket === socket) this.socket = null;
    this.clearHeartbeat();
    if (this.stopping) return;
    const wasConnected = this.connected;
    this.connected = false;
    this.epoch++;
    if (wasConnected) {
      console.warn("Discord Gateway disconnected");
    }
    void Promise.resolve(this.onState("disconnected")).catch(() => undefined);
    const delay = this.reconnectDelayMs(this.reconnectAttempts);
    this.reconnectAttempts++;
    this.reconnectTimer = setTimeout(() => {
      if (this.stopping) return;
      try {
        this.connect(this.gatewayUrl());
      } catch {
        this.onGatewayClose(this.socket as GatewaySocket);
      }
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private scheduleHeartbeat(intervalMs: number): void {
    this.clearHeartbeat();
    const tick = (): void => {
      if (this.stopping || !this.socket) return;
      if (!this.heartbeatAcked) {
        // Missed ACK: the connection is a zombie; close to resume.
        this.socket.close(4000, "heartbeat missed");
        return;
      }
      this.heartbeatAcked = false;
      this.sendGateway({ op: 1, d: this.seq });
      this.heartbeatTimer = setTimeout(tick, intervalMs);
      this.heartbeatTimer.unref?.();
    };
    const first = intervalMs * this.heartbeatJitter();
    this.heartbeatTimer = setTimeout(tick, first);
    this.heartbeatTimer.unref?.();
  }

  private sendGateway(payload: JsonObj): void {
    try {
      this.socket?.send(JSON.stringify(payload));
    } catch {
      // Socket already closing; onclose drives reconnect.
    }
  }

  private onGatewayMessage(data: unknown): void {
    let parsed: JsonObj;
    try {
      parsed = asObj(JSON.parse(String(data)));
    } catch {
      return;
    }
    const op = typeof parsed.op === "number" ? parsed.op : -1;
    const d = asObj(parsed.d);
    if (typeof parsed.s === "number") this.seq = parsed.s;
    switch (op) {
      case 0: {
        const t = asStr(parsed.t);
        if (t === "READY") {
          void this.markConnected(d, "ready");
        } else if (t === "RESUMED") {
          void this.markConnected(d, "session resumed");
        } else if (t === "MESSAGE_CREATE") {
          void this.callback((epoch) => this.onMessage(d, epoch));
        } else if (t === "THREAD_CREATE") {
          void this.callback((epoch) => this.onThreadCreate(d, epoch));
        }
        break;
      }
      case 1:
        this.sendGateway({ op: 1, d: this.seq });
        break;
      case 7:
        this.socket?.close(4000, "reconnect requested");
        break;
      case 9: {
        // Invalid session: d=true allows resume, false requires Identify.
        if (parsed.d !== true) {
          this.sessionId = null;
          this.seq = null;
          this.resumeGatewayUrl = null;
        }
        this.socket?.close(4000, "invalid session");
        break;
      }
      case 10: {
        const interval =
          typeof d.heartbeat_interval === "number"
            ? d.heartbeat_interval
            : 41250;
        this.scheduleHeartbeat(interval);
        if (this.sessionId !== null && this.seq !== null) {
          this.sendGateway({
            op: 6,
            d: {
              token: this.config.bot_token ?? "",
              session_id: this.sessionId,
              seq: this.seq,
            },
          });
        } else {
          this.sendGateway({
            op: 2,
            d: {
              token: this.config.bot_token ?? "",
              intents: DISCORD_INTENTS,
              properties: {
                $os: process.platform,
                $browser: "qwenpaw-bun",
                $device: "qwenpaw-bun",
              },
            },
          });
        }
        break;
      }
      case 11:
        this.heartbeatAcked = true;
        break;
      default:
        break;
    }
  }

  private async markConnected(d: JsonObj, event: string): Promise<void> {
    if (this.stopping) return;
    const user = asObj(d.user);
    if (typeof user.id === "string" && user.id) this.botId = user.id;
    if (typeof d.session_id === "string") this.sessionId = d.session_id;
    if (typeof d.resume_gateway_url === "string") {
      this.resumeGatewayUrl = d.resume_gateway_url;
    }
    this.connected = true;
    this.reconnectAttempts = 0;
    console.info(`Discord Gateway ${event}`);
    await this.onState("connected");
  }

  private current(epoch: number): boolean {
    return !this.stopping && this.connected && epoch === this.epoch;
  }

  private async callback(
    handler: (epoch: number) => Promise<void>,
  ): Promise<void> {
    if (
      this.stopping ||
      !this.connected ||
      this.eventTasks >= MAX_EVENT_TASKS
    ) {
      return;
    }
    const epoch = this.epoch;
    this.eventTasks++;
    try {
      await handler(epoch);
    } catch (exc) {
      console.warn(
        `Discord inbound handler failed (${exc instanceof Error ? exc.name : typeof exc})`,
      );
    } finally {
      this.eventTasks--;
    }
  }

  private async withMessageLock<T>(
    messageId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    let entry = this.messageLocks.get(messageId);
    if (!entry) {
      entry = { tail: Promise.resolve(), count: 0 };
      this.messageLocks.set(messageId, entry);
    }
    entry.count++;
    const prev = entry.tail;
    let release: () => void = () => undefined;
    entry.tail = new Promise<void>((res) => {
      release = res;
    });
    try {
      await prev;
      return await fn();
    } finally {
      release();
      entry.count--;
      if (entry.count === 0 && this.messageLocks.get(messageId) === entry) {
        this.messageLocks.delete(messageId);
      }
    }
  }

  private async onMessage(d: JsonObj, epoch: number): Promise<void> {
    const msgId = asStr(d.id);
    await this.withMessageLock(msgId, async () => {
      if (!this.current(epoch)) return;
      const author = asObj(d.author);
      const authorId = asStr(author.id);
      if (this.botId && authorId === this.botId) return;
      if (author.bot === true && !this.config.accept_bot_messages) return;
      if (this.processed.has(msgId)) return;
      let text = asStr(d.content).trim();
      let mentioned = d.mention_everyone === true;
      const mentions = Array.isArray(d.mentions) ? d.mentions : [];
      const botMentioned = this.botId
        ? mentions.some((m) => asStr(asObj(m).id) === this.botId)
        : false;
      if (this.botId && botMentioned) {
        mentioned = true;
        text = text.replace(new RegExp(`<@!?${this.botId}>`, "g"), "").trim();
      }
      const guildIdRaw = d.guild_id;
      const group = typeof guildIdRaw === "string" && guildIdRaw !== "";
      if (!mentioned && group && this.botId) {
        const member = asObj(d.member);
        const memberRoles = Array.isArray(member.roles) ? member.roles : [];
        const roleMentions = Array.isArray(d.role_mentions)
          ? d.role_mentions
          : [];
        const memberRoleSet = new Set(memberRoles.map((r) => asStr(r)));
        const matches = roleMentions
          .map((r) => asStr(r))
          .filter((r) => memberRoleSet.has(r));
        if (matches.length > 0) {
          mentioned = true;
          for (const roleId of matches) {
            text = text.replace(new RegExp(`<@&${roleId}>`, "g"), "").trim();
          }
        }
      }
      const parts: ContentPart[] = [];
      if (text) parts.push({ type: "text", text });
      const attachments = Array.isArray(d.attachments) ? d.attachments : [];
      for (const raw of attachments) {
        const att = asObj(raw);
        const local = await this.downloadAttachment(att);
        if (!local) continue;
        const kind = classifyAttachment({
          content_type:
            typeof att.content_type === "string" ? att.content_type : null,
          filename: asStr(att.filename),
        });
        if (kind === "audio") {
          parts.push({ type: "audio", data: local });
        } else if (kind === "image") {
          parts.push({ type: "image", image_url: local });
        } else if (kind === "video") {
          parts.push({ type: "video", video_url: local });
        } else {
          parts.push({ type: "file", file_url: local });
        }
      }
      const channelId = asStr(d.channel_id);
      const threadObj = d.thread;
      const threadIdFromMsg =
        typeof threadObj === "object" && threadObj !== null
          ? asStr(asObj(threadObj).id)
          : "";
      const isThread =
        this.threadChannels.has(channelId) || threadIdFromMsg !== "";
      const flags = typeof d.flags === "number" ? d.flags : 0;
      const race =
        group &&
        !isThread &&
        !threadIdFromMsg &&
        (flags & FLAG_HAS_THREAD) !== 0
          ? (this.recentThreadStarts.get(msgId) ?? "")
          : "";
      const resolvedChannelId = isThread
        ? channelId
        : threadIdFromMsg || race || channelId;
      const meta: DiscordInboundMeta = {
        user_id: authorId,
        channel_id: resolvedChannelId,
        guild_id: group ? asStr(guildIdRaw) : null,
        message_id: msgId,
        is_dm: !group,
        is_group: group,
        bot_mentioned: mentioned,
      };
      if (isThread || threadIdFromMsg || race) {
        meta.is_thread = true;
        meta.thread_id = resolvedChannelId;
        meta.parent_channel_id = isThread
          ? (this.threadParents.get(channelId) ??
            (threadIdFromMsg
              ? asStr(asObj(threadObj).parent_id) || null
              : null))
          : channelId;
      }
      if (!this.current(epoch)) return;
      let accepted: boolean;
      try {
        accepted = await this.onEvent({
          message_id: msgId,
          sender_id: asStr(author.username) || authorId,
          acl_sender_id: authorId,
          content_parts: parts,
          meta,
        });
      } catch (exc) {
        console.warn(
          `Discord inbound admission failed (${exc instanceof Error ? exc.name : typeof exc})`,
        );
        return;
      }
      if (accepted && this.current(epoch)) {
        this.processed.set(msgId, true);
        while (this.processed.size > MAX_PROCESSED) {
          const oldest = this.processed.keys().next().value as
            string | undefined;
          if (oldest === undefined) break;
          this.processed.delete(oldest);
        }
      } else if (!accepted) {
        console.warn("Discord inbound event admission failed");
      }
    });
  }

  private async onThreadCreate(d: JsonObj, epoch: number): Promise<void> {
    const threadId = asStr(d.id);
    if (!threadId) return;
    this.threadChannels.add(threadId);
    const parentId = asStr(d.parent_id);
    if (parentId) this.threadParents.set(threadId, parentId);
    const starter = asStr(d.starter_message_id);
    if (!starter || !this.current(epoch)) return;
    this.recentThreadStarts.set(starter, threadId);
    while (this.recentThreadStarts.size > MAX_PROCESSED) {
      const oldest = this.recentThreadStarts.keys().next().value as
        string | undefined;
      if (oldest === undefined) break;
      this.recentThreadStarts.delete(oldest);
    }
    const timer = setTimeout(() => {
      if (
        this.current(epoch) &&
        this.recentThreadStarts.get(starter) === threadId
      ) {
        this.recentThreadStarts.delete(starter);
      }
    }, 30000);
    timer.unref?.();
  }

  private async downloadAttachment(att: JsonObj): Promise<string | null> {
    const url = asStr(att.url);
    if (!url) return null;
    const safe =
      asStr(att.filename).replace(/[^\p{L}\p{N}\-_./]/gu, "") || "file";
    const path = join(this.mediaDir, `${asStr(att.id)}_${safe}`);
    try {
      const res = await this.fetchWithProxy(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const bytes = Buffer.from(await res.arrayBuffer());
      mkdirSync(this.mediaDir, { recursive: true });
      writeFileSync(path, bytes);
      return path;
    } catch (exc) {
      try {
        unlinkSync(path);
      } catch {
        // Never written.
      }
      console.warn(
        `Discord inbound attachment download failed (${exc instanceof Error ? exc.name : typeof exc})`,
      );
      return null;
    }
  }

  private fetchWithProxy(url: string, init?: RequestInit): Promise<Response> {
    if (this.proxyUrl) {
      return this.fetchFn(url, {
        ...(init ?? {}),
        proxy: this.proxyUrl,
      } as RequestInit);
    }
    return this.fetchFn(url, init);
  }

  private authHeaders(): Record<string, string> {
    return { Authorization: `Bot ${this.config.bot_token ?? ""}` };
  }

  /** REST request: 4xx rejected (429 retryable), 5xx and transport
   * failures result-unknown. */
  private async request(
    path: string,
    init: RequestInit,
    operation = "send message",
  ): Promise<JsonObj> {
    let res: Response;
    try {
      res = await this.fetchWithProxy(`${API_BASE}${path}`, {
        ...init,
        headers: { ...this.authHeaders(), ...(init.headers ?? {}) },
      });
    } catch (exc) {
      console.warn(
        `Discord ${operation} failed (${exc instanceof Error ? exc.name : typeof exc})`,
      );
      throw new DiscordDeliveryError("DISCORD_RESULT_UNKNOWN", {
        sideEffectPossible: true,
      });
    }
    if (res.status >= 400) {
      const rejected = res.status < 500;
      console.warn(`Discord ${operation} failed: HTTP ${res.status}`);
      throw new DiscordDeliveryError(
        rejected ? "DISCORD_REJECTED" : "DISCORD_RESULT_UNKNOWN",
        {
          sideEffectPossible: !rejected,
          retryable: res.status === 429,
        },
      );
    }
    if (res.status === 204) return {};
    try {
      return asObj(await res.json());
    } catch {
      return {};
    }
  }

  async resolveTarget(route: Record<string, string>): Promise<{ id: string }> {
    if (route.channel_id) {
      return { id: route.channel_id };
    }
    if (route.user_id) {
      const cached = this.dmChannels.get(route.user_id);
      if (cached) return { id: cached };
      const dm = await this.request(
        `/users/${route.user_id}/channels`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ recipient_id: route.user_id }),
        },
        "create DM channel",
      );
      const id = asStr(dm.id);
      if (!id) {
        throw new DiscordDeliveryError("DISCORD_RESULT_UNKNOWN", {
          sideEffectPossible: true,
        });
      }
      this.dmChannels.set(route.user_id, id);
      return { id };
    }
    console.warn("Discord outbound destination unavailable");
    throw new DiscordDeliveryError("OUTBOUND_TARGET_UNKNOWN");
  }

  private requireEffect(): void {
    if (this.stopping || !this.connected) {
      throw new DiscordDeliveryError("NOT_CONNECTED");
    }
  }

  private receipt(message: JsonObj): string {
    const id = asStr(message.id);
    if (!id) {
      throw new DiscordDeliveryError("DISCORD_RESULT_UNKNOWN", {
        sideEffectPossible: true,
      });
    }
    return id;
  }

  async sendParts(
    route: Record<string, string>,
    parts: ContentPart[],
  ): Promise<{ channel_id: string; message_id: string }> {
    this.requireEffect();
    const target = await this.resolveTarget(route);
    const sent: string[] = [];
    try {
      const texts: string[] = [];
      const media: ContentPart[] = [];
      for (const part of parts) {
        if (
          part.type === "image" ||
          part.type === "video" ||
          part.type === "audio" ||
          part.type === "file"
        ) {
          media.push(part);
        } else {
          texts.push(partField(part, "text") || partField(part, "refusal"));
        }
      }
      const text = texts.join("\n");
      if (text) {
        for (const chunk of chunkText(text)) {
          const msg = await this.request(
            `/channels/${target.id}/messages`,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ content: chunk }),
            },
            "send message",
          );
          sent.push(this.receipt(msg));
        }
      }
      for (const part of media) {
        const msg = await this.sendMedia(target.id, part);
        if (msg) sent.push(this.receipt(msg));
      }
    } catch (exc) {
      if (
        exc instanceof DiscordDeliveryError &&
        sent.length > 0 &&
        !exc.sideEffectPossible
      ) {
        throw new DiscordDeliveryError(exc.reasonCode, {
          sideEffectPossible: true,
          retryable: exc.retryable,
        });
      }
      throw exc;
    }
    return {
      channel_id: target.id,
      message_id: sent.join(","),
    };
  }

  private authorizePath(path: string): void {
    const roots = [resolve(this.mediaDir)];
    if (this.config.workspace_dir) {
      roots.push(resolve(this.config.workspace_dir));
    }
    const target = resolve(path);
    const ok = roots.some(
      (root) => target === root || target.startsWith(root + sep),
    );
    if (!ok) {
      throw new DiscordDeliveryError("MEDIA_PATH_UNAUTHORIZED");
    }
  }

  private async sendFile(
    channelId: string,
    path: string,
    filename?: string,
  ): Promise<JsonObj> {
    const bytes = readFileSync(path);
    const form = new FormData();
    form.append("payload_json", JSON.stringify({}));
    form.append(
      "files[0]",
      new File([new Uint8Array(bytes)], filename ?? basename(path)),
    );
    return this.request(
      `/channels/${channelId}/messages`,
      { method: "POST", body: form },
      "send attachment",
    );
  }

  private async sendMedia(
    channelId: string,
    part: ContentPart,
  ): Promise<JsonObj | null> {
    const url =
      partField(part, "image_url") ||
      partField(part, "video_url") ||
      partField(part, "data") ||
      partField(part, "file_url");
    if (!url) return null;
    if (url.startsWith("data:")) {
      const media = materializeDataUrl(url, this.mediaDir, {
        filenameHint: partField(part, "filename") || "image",
      });
      if (!media) return null;
      try {
        return await this.sendFile(channelId, media.path, media.filename);
      } finally {
        media.cleanup();
      }
    }
    if (url.startsWith("file://")) {
      const local = fileUrlToLocalPath(url);
      if (!local) {
        console.warn("Discord rejected invalid file URL");
        return null;
      }
      this.authorizePath(local);
      return this.sendFile(channelId, local);
    }
    if (url.startsWith("http://") || url.startsWith("https://")) {
      let data: Buffer;
      try {
        const res = await this.fetchWithProxy(url);
        if (res.status !== 200) {
          console.warn(
            `Discord outbound media download failed: HTTP ${res.status}`,
          );
          return null;
        }
        data = Buffer.from(await res.arrayBuffer());
      } catch {
        return null;
      }
      let suffix: string;
      try {
        suffix = extname(new URL(url).pathname);
      } catch {
        suffix = "";
      }
      if (!/^\.[A-Za-z0-9]{1,10}$/.test(suffix)) suffix = "";
      const path = join(this.mediaDir, `outbound-${randomUUID()}${suffix}`);
      writeFileSync(path, data);
      try {
        const name = suffix
          ? `file${suffix}`
          : basename(new URL(url).pathname) || "file";
        return await this.sendFile(channelId, path, name);
      } finally {
        try {
          unlinkSync(path);
        } catch {
          // Already removed.
        }
      }
    }
    return null;
  }

  async startStream(
    route: Record<string, string>,
    text: string,
  ): Promise<{ channel_id: string; message_id: string }> {
    this.requireEffect();
    const target = await this.resolveTarget(route);
    const msg = await this.request(
      `/channels/${target.id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: text }),
      },
      "stream start",
    );
    return { channel_id: target.id, message_id: this.receipt(msg) };
  }

  async updateStream(
    resource: Record<string, string>,
    text: string,
    final = false,
  ): Promise<{ channel_id: string; message_id: string }> {
    this.requireEffect();
    const target = await this.resolveTarget(resource);
    const messageId = resource.message_id ?? "";
    if (final && text.length > 2000) {
      await this.request(
        `/channels/${target.id}/messages/${messageId}`,
        { method: "DELETE" },
        "stream final replace",
      );
      try {
        const replacement: Record<string, string> = resource.replacement_user_id
          ? { user_id: resource.replacement_user_id }
          : resource;
        return await this.sendParts(replacement, [{ type: "text", text }]);
      } catch (exc) {
        if (exc instanceof DiscordDeliveryError) {
          throw new DiscordDeliveryError(exc.reasonCode, {
            sideEffectPossible: true,
            retryable: exc.retryable,
          });
        }
        throw exc;
      }
    }
    let display = text;
    if (!final && display.length > 2000) {
      display = `...${display.slice(-1996)}`;
    }
    await this.request(
      `/channels/${target.id}/messages/${messageId}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: display }),
      },
      final ? "stream end" : "stream delta",
    );
    return { channel_id: resource.channel_id ?? "", message_id: messageId };
  }

  async startTyping(
    handle: string,
    route: Record<string, string>,
  ): Promise<void> {
    if (this.typingTasks.has(handle)) return;
    const target = await this.resolveTarget(
      route.typing_channel_id ? { channel_id: route.typing_channel_id } : route,
    );
    if (this.typingTasks.has(handle)) return;
    const state: {
      timer: ReturnType<typeof setInterval> | null;
      pending: Promise<void> | null;
      channelId: string;
      abort: AbortController;
    } = {
      timer: null,
      pending: null,
      channelId: target.id,
      abort: new AbortController(),
    };
    // Register before the first beat completes so a turn that ends
    // during it can still stop the task.
    this.typingTasks.set(handle, state);
    const beat = async (): Promise<void> => {
      await this.request(
        `/channels/${target.id}/typing`,
        { method: "POST", signal: state.abort.signal },
        "typing",
      );
    };
    state.pending = beat();
    try {
      await state.pending;
    } catch (exc) {
      if (state.abort.signal.aborted) return;
      if (this.typingTasks.get(handle) === state) {
        this.typingTasks.delete(handle);
      }
      throw exc;
    }
    if (this.typingTasks.get(handle) !== state) return;
    state.timer = setInterval(() => {
      state.pending = beat().catch(() => undefined);
    }, this.typingIntervalMs);
    state.timer.unref?.();
  }

  async stopTyping(handle: string): Promise<void> {
    const state = this.typingTasks.get(handle);
    if (!state) return;
    if (state.timer) clearInterval(state.timer);
    this.typingTasks.delete(handle);
    state.abort.abort();
    await state.pending?.catch(() => undefined);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.connected = false;
    this.epoch++;
    this.clearHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const handle of [...this.typingTasks.keys()]) {
      await this.stopTyping(handle).catch(() => undefined);
    }
    const socket = this.socket;
    this.socket = null;
    try {
      socket?.close();
    } catch {
      // Already closed.
    }
    this.recentThreadStarts.clear();
    this.seq = null;
    this.sessionId = null;
  }

  mediaDirPath(): string {
    return this.mediaDir;
  }
}
