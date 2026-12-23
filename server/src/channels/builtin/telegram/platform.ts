// Telegram platform over the Bot API with fetch (long polling).
// Interactive approval cards, streaming edits, and poll-reconnect
// planning arrive with the agent runtime; this layer
// covers inbound normalize (text/photo/document/video/audio with
// getFile downloads), HTML sending with plain-text fallback, media
// sends, and UTF-16-safe chunking.
import { setTimeout as delay } from "node:timers/promises";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import {
  validateContentPart,
  type ContentPart,
} from "../../../channel-protocol/content-part.ts";
import type {
  ChannelInboundEvent,
  OnMessage,
  OnState,
} from "../../protocol.ts";
import { ChannelDeliveryError } from "../../protocol.ts";
import { fileUrlToLocalPath, materializeDataUrl } from "../../utils.ts";
import { markdownToTelegramHtml, stripMarkdown } from "./format-html.ts";

export interface TelegramPhotoSize {
  file_id: string;
  file_unique_id?: string;
  width?: number;
  height?: number;
  file_size?: number;
}

export interface TelegramMediaFile {
  file_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

export interface TelegramMessage {
  message_id: number;
  chat: { id: number; type: string; is_forum?: boolean };
  from?: { id: number; first_name?: string; username?: string };
  text?: string;
  caption?: string;
  photo?: TelegramPhotoSize[];
  document?: TelegramMediaFile;
  video?: TelegramMediaFile;
  audio?: TelegramMediaFile;
  voice?: TelegramMediaFile;
  is_topic_message?: boolean;
  message_thread_id?: number;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
  callback_query?: {
    id: string;
    message?: { chat: { id: number } };
    data?: string;
  };
}

export interface InboundNormalized {
  channel_key: "telegram";
  conversation_id: string;
  sender_id: string;
  content_parts: ContentPart[];
  raw: TelegramUpdate;
}

export function messageMeta(update: TelegramUpdate): Record<string, string> {
  const message = update.message ?? update.edited_message;
  if (!message) return {};
  const chatId = String(message.chat.id);
  const userId = String(message.from?.id ?? "");
  const chatType = message.chat.type;
  const isTopic = Boolean(message.is_topic_message);
  let threadId = message.message_thread_id ?? null;
  const isGeneralTopic =
    chatType === "supergroup" &&
    threadId === 1 &&
    (isTopic || Boolean(message.chat.is_forum));
  if (isGeneralTopic) threadId = null;
  return {
    chat_id: chatId,
    user_id: userId,
    username: message.from?.username ?? "",
    message_id: String(message.message_id),
    chat_type: chatType,
    is_group: ["group", "supergroup", "channel"].includes(chatType)
      ? "true"
      : "false",
    is_topic_message: isTopic ? "true" : "false",
    message_thread_id: threadId === null ? "" : String(threadId),
  };
}

export function telegramSessionId(meta: Record<string, string>): string {
  const base = `telegram:${meta.chat_id}`;
  const thread = Number.parseInt(meta.message_thread_id ?? "", 10);
  if (
    meta.chat_type === "supergroup" &&
    meta.is_topic_message === "true" &&
    thread > 1
  ) {
    return `${base}:${thread}`;
  }
  return base;
}

export function normalizeUpdate(
  update: TelegramUpdate,
): InboundNormalized | null {
  const message = update.message;
  if (!message?.text) return null;
  const part = validateContentPart({ type: "text", text: message.text });
  return {
    channel_key: "telegram",
    conversation_id: String(message.chat.id),
    sender_id: String(message.from?.id ?? "unknown"),
    content_parts: [part],
    raw: update,
  };
}

/** UTF-16 code-unit length (Telegram's 4096 limit is in UTF-16 units). */
export function utf16Units(text: string): number {
  let units = 0;
  for (const ch of text) units += ch.length;
  return units;
}

/** Split text so each chunk fits maxUnits UTF-16 units, preferring
 * newline boundaries and never splitting a surrogate pair. */
export function chunkTextByUtf16(text: string, maxUnits = 4096): string[] {
  if (utf16Units(text) <= maxUnits) return [text];
  const chunks: string[] = [];
  let current = "";
  let currentUnits = 0;
  const flush = () => {
    if (current) chunks.push(current);
    current = "";
    currentUnits = 0;
  };
  for (const line of text.split("\n")) {
    const lineUnits = utf16Units(line) + 1;
    if (lineUnits > maxUnits) {
      flush();
      let piece = "";
      let pieceUnits = 0;
      for (const ch of line) {
        if (pieceUnits + ch.length > maxUnits) {
          chunks.push(piece);
          piece = "";
          pieceUnits = 0;
        }
        piece += ch;
        pieceUnits += ch.length;
      }
      if (piece) chunks.push(piece);
      continue;
    }
    if (current && currentUnits + lineUnits > maxUnits) flush();
    current += `${line}\n`;
    currentUnits += lineUnits;
  }
  flush();
  return chunks.map((c) => c.replace(/\n+$/, "")).filter((c) => c.length > 0);
}

export interface TelegramPlatformOpts {
  fetchFn?: typeof fetch;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface TelegramPlatformConfig {
  bot_token: string;
  base_url?: string;
  media_dir?: string;
  workspace_dir?: string;
  http_proxy?: string;
  http_proxy_auth?: string;
}

type JsonObj = Record<string, unknown>;

export class TelegramChannel {
  private readonly token: string;
  private readonly fetchFn: typeof fetch;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly baseUrl: string;
  private readonly mediaDir: string | null;
  private readonly roots: string[];
  private readonly proxyUrl: string | undefined;
  private offset = 0;
  private abort: AbortController | null = null;
  private pollPromise: Promise<void> | null = null;
  private readonly typingTasks = new Map<
    string,
    {
      timer: ReturnType<typeof setInterval>;
      chatId: string;
      abort: AbortController;
      pending: Promise<void> | null;
    }
  >();

  constructor(
    token: string,
    fetchFn: typeof fetch = fetch,
    opts: {
      baseUrl?: string;
      mediaDir?: string;
      workspaceDir?: string;
      proxyUrl?: string;
      sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
    } = {},
  ) {
    this.token = token;
    this.fetchFn = fetchFn;
    this.proxyUrl = opts.proxyUrl;
    this.sleep =
      opts.sleep ?? ((ms, signal) => delay(ms, undefined, { signal }));
    this.baseUrl = (opts.baseUrl ?? "https://api.telegram.org").replace(
      /\/+$/,
      "",
    );
    this.mediaDir = opts.mediaDir ?? null;
    this.roots = [
      ...(opts.mediaDir ? [resolve(opts.mediaDir)] : []),
      ...(opts.workspaceDir ? [resolve(opts.workspaceDir)] : []),
    ];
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

  private async call(
    method: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const res = await this.fetchWithProxy(
      `${this.baseUrl}/bot${this.token}/${method}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal,
      },
    );
    const json = (await res.json().catch(() => ({}))) as JsonObj;
    if (!res.ok || json.ok === false) {
      const description = String(json.description ?? `HTTP ${res.status}`);
      throw Object.assign(
        new Error(`telegram ${method} failed: ${description}`),
        {
          status: res.status,
          description,
        },
      );
    }
    return json.result;
  }

  async pollOnce(
    timeoutSeconds = 30,
    signal?: AbortSignal,
  ): Promise<InboundNormalized[]> {
    const result = (await this.call(
      "getUpdates",
      {
        offset: this.offset,
        timeout: timeoutSeconds,
        allowed_updates: ["message"],
      },
      signal,
    )) as TelegramUpdate[];
    const out: InboundNormalized[] = [];
    for (const update of result) {
      signal?.throwIfAborted();
      this.offset = Math.max(this.offset, update.update_id + 1);
      const normalized = await this.normalizeWithMedia(update, signal);
      if (normalized) out.push(normalized);
    }
    return out;
  }

  /** Text-only synchronous normalize kept for compatibility callers. */
  normalizeTextUpdate(update: TelegramUpdate): InboundNormalized | null {
    return normalizeUpdate(update);
  }

  private async downloadFile(
    fileId: string,
    filenameHint: string,
    signal?: AbortSignal,
  ): Promise<string | null> {
    if (!this.mediaDir) return null;
    try {
      const fileInfo = (await this.call(
        "getFile",
        {
          file_id: fileId,
        },
        signal,
      )) as JsonObj;
      const filePath = String(fileInfo.file_path ?? "");
      if (!filePath) return null;
      const url = `${this.baseUrl}/file/bot${this.token}/${filePath}`;
      const response = await this.fetchWithProxy(url, { signal });
      if (!response.ok) return null;
      const bytes = Buffer.from(await response.arrayBuffer());
      mkdirSync(this.mediaDir, { recursive: true });
      const safeName =
        basename(filenameHint).replace(/[^A-Za-z0-9._-]/g, "") || "media";
      const path = join(
        this.mediaDir,
        `telegram_${Date.now().toString(36)}_${safeName}`,
      );
      writeFileSync(path, bytes);
      return path;
    } catch {
      signal?.throwIfAborted();
      return null;
    }
  }

  private pathToFileUrl(path: string): string {
    return `file://${resolve(path)}`;
  }

  async normalizeWithMedia(
    update: TelegramUpdate,
    signal?: AbortSignal,
  ): Promise<InboundNormalized | null> {
    const message = update.message ?? update.edited_message;
    if (!message) return null;
    const parts: ContentPart[] = [];
    const rawText = (message.text ?? message.caption ?? "").trim();
    if (rawText) {
      parts.push(validateContentPart({ type: "text", text: rawText }));
    }
    if (message.photo && message.photo.length > 0) {
      const largest = message.photo[
        message.photo.length - 1
      ] as TelegramPhotoSize;
      const local = await this.downloadFile(
        largest.file_id,
        "photo.jpg",
        signal,
      );
      if (local) {
        parts.push(
          validateContentPart({
            type: "image",
            image_url: this.pathToFileUrl(local),
          }),
        );
      }
    }
    const mediaSpecs: {
      obj: TelegramMediaFile | undefined;
      type: "file" | "video" | "audio";
      locator: string;
      fallbackName: string;
    }[] = [
      {
        obj: message.document,
        type: "file",
        locator: "file_url",
        fallbackName: "document",
      },
      {
        obj: message.video,
        type: "video",
        locator: "video_url",
        fallbackName: "video.mp4",
      },
      {
        obj: message.audio,
        type: "audio",
        locator: "data",
        fallbackName: "audio.mp3",
      },
      {
        obj: message.voice,
        type: "audio",
        locator: "data",
        fallbackName: "voice.ogg",
      },
    ];
    for (const spec of mediaSpecs) {
      const mediaObj = spec.obj;
      if (!mediaObj?.file_id) continue;
      const local = await this.downloadFile(
        mediaObj.file_id,
        mediaObj.file_name ?? spec.fallbackName,
        signal,
      );
      if (!local) continue;
      const part: Record<string, unknown> = {
        type: spec.type,
        [spec.locator]:
          spec.type === "audio" ? local : this.pathToFileUrl(local),
      };
      if (mediaObj.file_name) part.filename = mediaObj.file_name;
      if (mediaObj.mime_type) part.mime_type = mediaObj.mime_type;
      parts.push(validateContentPart(part));
    }
    if (parts.length === 0) return null;
    return {
      channel_key: "telegram",
      conversation_id: String(message.chat.id),
      sender_id: String(message.from?.id ?? "unknown"),
      content_parts: parts,
      raw: update,
    };
  }

  toInboundEvent(normalized: InboundNormalized): ChannelInboundEvent {
    const meta = messageMeta(normalized.raw);
    const sessionId = telegramSessionId(meta);
    const senderId = normalized.sender_id;
    return {
      event_id: createHash("sha256")
        .update(
          `${meta.chat_id}:${meta.message_id}:${normalized.raw.update_id}`,
        )
        .digest("hex"),
      sender_id: senderId,
      acl_sender_id: senderId,
      session_id: sessionId,
      user_id: senderId,
      content_parts: normalized.content_parts,
      meta: {
        telegram_chat_id: meta.chat_id ?? "",
        telegram_user_id: meta.user_id ?? "",
        telegram_username: meta.username ?? "",
        telegram_message_id: meta.message_id ?? "",
        telegram_chat_type: meta.chat_type ?? "",
        telegram_is_group: meta.is_group ?? "",
        telegram_session_id: sessionId,
      },
    };
  }

  async start(onMessage: OnMessage, onState?: OnState): Promise<void> {
    this.abort = new AbortController();
    const signal = this.abort.signal;
    await onState?.("connected");
    this.pollPromise = (async () => {
      let failures = 0;
      while (!signal.aborted) {
        try {
          const updates = await this.pollOnce(30, signal);
          failures = 0;
          for (const normalized of updates) {
            if (signal.aborted) return;
            try {
              await onMessage(this.toInboundEvent(normalized));
            } catch (exc) {
              console.warn(
                `Telegram inbound handler failed (${exc instanceof Error ? exc.name : typeof exc})`,
              );
            }
          }
        } catch (exc) {
          if (signal.aborted) return;
          const delay = Math.min(1000 * 2 ** Math.min(failures, 5), 30_000);
          console.warn(
            `Telegram polling failed (${exc instanceof Error ? exc.name : typeof exc}); retrying in ${delay}ms`,
          );
          failures++;
          try {
            await this.sleep(delay, signal);
          } catch (error) {
            if (signal.aborted) return;
            throw error;
          }
        }
      }
    })();
  }

  async stop(): Promise<void> {
    for (const state of this.typingTasks.values()) {
      clearInterval(state.timer);
      state.abort.abort();
    }
    this.typingTasks.clear();
    this.abort?.abort();
    try {
      await this.pollPromise;
    } finally {
      this.pollPromise = null;
      this.abort = null;
    }
  }

  async sendText(chatId: string | number, text: string): Promise<void> {
    await this.call("sendMessage", { chat_id: chatId, text });
  }

  // Telegram typing status expires after ~5s, so refresh on a 4s beat.
  startTyping(handle: string, route: Record<string, string>): void {
    if (this.typingTasks.has(handle)) return;
    const chatId =
      route.telegram_chat_id ??
      route.chat_id ??
      route.session_id?.replace(/^telegram:/, "");
    if (!chatId) return;
    const state = {
      timer: null as unknown as ReturnType<typeof setInterval>,
      chatId,
      abort: new AbortController(),
      pending: null as Promise<void> | null,
    };
    this.typingTasks.set(handle, state);
    const beat = () => {
      state.pending = this.call(
        "sendChatAction",
        {
          chat_id: chatId,
          action: "typing",
        },
        state.abort.signal,
      ).then(
        () => undefined,
        () => undefined,
      );
    };
    beat();
    state.timer = setInterval(beat, 4000);
    state.timer.unref?.();
  }

  async finishTyping(handle: string): Promise<void> {
    const state = this.typingTasks.get(handle);
    if (!state) return;
    clearInterval(state.timer);
    this.typingTasks.delete(handle);
    state.abort.abort();
    await state.pending?.catch(() => undefined);
  }

  private async sendTextHtml(chatId: string, text: string): Promise<void> {
    const html = markdownToTelegramHtml(text);
    for (const chunk of chunkTextByUtf16(html)) {
      try {
        await this.call("sendMessage", {
          chat_id: chatId,
          text: chunk,
          parse_mode: "HTML",
        });
      } catch (exc) {
        const status = (exc as { status?: number }).status;
        if (status !== 400) throw exc;
        await this.call("sendMessage", {
          chat_id: chatId,
          text: chunkTextByUtf16(stripMarkdown(text)).join("\n").slice(0, 4000),
        });
      }
    }
  }

  private resolveLocalPath(value: string): string {
    const materialized = materializeDataUrl(
      value,
      this.mediaDir ?? resolve(".", "media"),
    );
    if (materialized === null) {
      throw new ChannelDeliveryError("MEDIA_PATH_INVALID");
    }
    try {
      const localPath =
        fileUrlToLocalPath(materialized.path) ?? materialized.path;
      const path = resolve(localPath);
      const inside =
        this.roots.length === 0 ||
        this.roots.some((root) => path === root || path.startsWith(root + sep));
      let isFile = false;
      try {
        isFile = statSync(path).isFile();
      } catch {
        isFile = false;
      }
      if (!inside || !isFile) {
        throw new ChannelDeliveryError("MEDIA_PATH_INVALID");
      }
      return path;
    } finally {
      materialized.cleanup();
    }
  }

  private async sendMedia(
    method: string,
    chatId: string,
    part: ContentPart,
  ): Promise<void> {
    const locator =
      part.type === "audio"
        ? part.data
        : String((part as unknown as JsonObj)[`${part.type}_url`] ?? "");
    const path = this.resolveLocalPath(locator);
    const data = readFileSync(path);
    const form = new FormData();
    form.append("chat_id", chatId);
    form.append(
      "document",
      new Blob([new Uint8Array(data)]),
      (part as { filename?: string }).filename ?? basename(path),
    );
    const res = await this.fetchWithProxy(
      `${this.baseUrl}/bot${this.token}/${method}`,
      {
        method: "POST",
        body: form,
      },
    );
    if (!res.ok) {
      throw new ChannelDeliveryError("PLATFORM_SEND_FAILED", {
        sideEffectPossible: true,
      });
    }
  }

  async sendParts(
    route: Record<string, string>,
    parts: ContentPart[],
  ): Promise<void> {
    const chatId =
      route.telegram_chat_id ??
      route.chat_id ??
      route.session_id?.replace(/^telegram:/, "");
    if (!chatId) {
      throw new ChannelDeliveryError("OUTBOUND_TARGET_UNKNOWN");
    }
    let sent = false;
    try {
      for (const rawPart of parts) {
        const part = rawPart as unknown as JsonObj;
        const partType = String(part.type ?? "");
        if (partType === "text") {
          await this.sendTextHtml(chatId, String(part.text ?? ""));
          sent = true;
        } else if (partType === "refusal") {
          await this.sendTextHtml(chatId, String(part.refusal ?? ""));
          sent = true;
        } else if (partType === "image") {
          await this.sendMedia("sendPhoto", chatId, rawPart);
          sent = true;
        } else if (partType === "video") {
          await this.sendMedia("sendVideo", chatId, rawPart);
          sent = true;
        } else if (partType === "audio") {
          await this.sendMedia("sendAudio", chatId, rawPart);
          sent = true;
        } else if (partType === "file") {
          await this.sendMedia("sendDocument", chatId, rawPart);
          sent = true;
        } else {
          throw new ChannelDeliveryError("CONTENT_UNSUPPORTED", {
            sideEffectPossible: sent,
          });
        }
      }
    } catch (exc) {
      if (exc instanceof ChannelDeliveryError) {
        exc.sideEffectPossible = exc.sideEffectPossible || sent;
        throw exc;
      }
      throw new ChannelDeliveryError("PLATFORM_RESULT_UNKNOWN", {
        sideEffectPossible: true,
      });
    }
    if (!sent) throw new ChannelDeliveryError("CONTENT_EMPTY");
  }
}
