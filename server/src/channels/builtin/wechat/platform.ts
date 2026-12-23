// Owned iLink clients and polling tasks. Async tasks become a Bun
// polling loop with an AbortController; token/context persistence keeps the
// same file names and formats.
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import type { ContentPart } from "../../../channel-protocol/content-part.ts";
import { foldProxyAuth } from "../../proxy.ts";
import type {
  ChannelInboundEvent,
  OnMessage,
  OnState,
} from "../../protocol.ts";
import {
  fileUrlToLocalPath,
  materializeDataUrl,
  splitText,
} from "../../utils.ts";
import { DEFAULT_BASE_URL, ILinkClient, responseCodes } from "./client.ts";
import { WeChatDeliveryError } from "./errors.ts";
import { WeChatMessageParser } from "./messages.ts";

export interface WeChatPlatformConfig {
  workspace_dir: string;
  media_dir?: string;
  bot_token?: string;
  bot_token_file?: string;
  base_url?: string;
  http_proxy?: string;
  http_proxy_auth?: string;
}

type JsonObj = Record<string, unknown>;

function atomicWriteText(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text, "utf8");
  renameSync(tmp, path);
}

export class WeChatPlatform {
  private readonly config: WeChatPlatformConfig;
  private readonly onMessage: OnMessage;
  private readonly onState: OnState;
  private readonly onAuthRequired:
    ((scanUrl: string) => void | Promise<void>) | undefined;
  private readonly mediaDir: string;
  private readonly roots: string[];
  private readonly tokenFile: string;
  private readonly contextFile: string;
  private contexts = new Map<string, string>();
  private readonly processed = new Map<string, true>();
  private textSeen = new Map<string, number>();
  private readonly parser: WeChatMessageParser;
  private client: ILinkClient | null = null;
  private pollClient: ILinkClient | null = null;
  private pollAbort: AbortController | null = null;
  private pollPromise: Promise<void> | null = null;
  private stopping = false;
  private readonly typing = new Map<string, string>();
  private readonly typingUsers = new Map<
    string,
    {
      handles: Set<string>;
      ticket: string;
      started: boolean;
      task: Promise<void> | null;
      abort: AbortController | null;
    }
  >();
  private readonly tickets = new Map<
    string,
    { ticket: string; expiresAt: number }
  >();

  constructor(
    config: WeChatPlatformConfig,
    onMessage: OnMessage,
    onState: OnState,
    opts: {
      onAuthRequired?: (scanUrl: string) => void | Promise<void>;
      clientFactory?: (token: string, baseUrl: string) => ILinkClient;
    } = {},
  ) {
    this.config = config;
    this.onMessage = onMessage;
    this.onState = onState;
    this.onAuthRequired = opts.onAuthRequired;
    const workspace = resolve(config.workspace_dir);
    this.mediaDir = resolve(config.media_dir ?? join(workspace, "media"));
    this.roots = [safeRealpath(this.mediaDir), safeRealpath(workspace)];
    const stateDir = join(workspace, "wechat");
    this.tokenFile = resolve(
      config.bot_token_file ?? join(stateDir, "wechat_bot_token"),
    );
    this.contextFile = join(stateDir, "wechat_context_tokens.json");
    this.parser = new WeChatMessageParser(this.mediaDir);
    this.clientFactory =
      opts.clientFactory ??
      ((token, baseUrl) =>
        new ILinkClient(token, baseUrl, {
          proxyUrl: foldProxyAuth(config.http_proxy, config.http_proxy_auth),
        }));
  }

  private readonly clientFactory: (
    token: string,
    baseUrl: string,
  ) => ILinkClient;

  contextToken(user: string): string {
    return this.contexts.get(user) ?? "";
  }

  private loadContexts(): void {
    if (!existsSync(this.contextFile)) return;
    try {
      const data = JSON.parse(
        readFileSync(this.contextFile, "utf8"),
      ) as unknown;
      if (typeof data === "object" && data !== null && !Array.isArray(data)) {
        this.contexts = new Map(
          Object.entries(data as Record<string, unknown>).filter(
            (entry): entry is [string, string] =>
              typeof entry[0] === "string" && typeof entry[1] === "string",
          ),
        );
      }
    } catch {
      console.warn("WeChat context cache unreadable (parse error)");
    }
  }

  private saveContexts(): void {
    try {
      mkdirSync(join(this.contextFile, ".."), { recursive: true });
      writeFileSync(
        this.contextFile,
        JSON.stringify(Object.fromEntries(this.contexts)),
        "utf8",
      );
    } catch {
      console.warn("WeChat context cache could not be saved");
    }
  }

  async start(): Promise<void> {
    this.stopping = false;
    let token = this.config.bot_token ?? "";
    if (!token) {
      try {
        token = readFileSync(this.tokenFile, "utf8").trim();
      } catch {
        token = "";
      }
    }
    this.loadContexts();
    this.client = this.clientFactory(
      token,
      this.config.base_url || DEFAULT_BASE_URL,
    );
    this.client.start();
    try {
      if (!token) {
        const data = await this.client.getBotQrcode();
        const code = String(data.qrcode ?? "");
        if (!code) throw new Error("QRCODE_UNAVAILABLE");
        let scanUrl = String(data.qrcode_img_content ?? "");
        if (!scanUrl.startsWith("http")) {
          scanUrl = `https://liteapp.weixin.qq.com/q/7GiQu1?qrcode=${code}&bot_type=3`;
        }
        await this.onAuthRequired?.(scanUrl);
        const login = await this.client.waitForLogin(code);
        token = login.token;
        if (!token) throw new Error("QRCODE_CREDENTIALS_MISSING");
        this.client.botToken = token;
        this.client.baseUrl = (login.baseUrl || this.client.baseUrl).replace(
          /\/+$/,
          "",
        );
        try {
          mkdirSync(join(this.tokenFile, ".."), { recursive: true });
          atomicWriteText(this.tokenFile, token);
        } catch {
          console.warn("WeChat token could not be saved");
        }
      }
      this.pollClient = this.clientFactory(token, this.client.baseUrl);
      this.pollClient.start();
      await this.onState("connected");
      this.pollAbort = new AbortController();
      this.pollPromise = this.poll(this.pollAbort.signal).catch(
        () => undefined,
      );
    } catch (exc) {
      await this.closeClients();
      throw exc;
    }
  }

  private async closeClients(): Promise<void> {
    for (const client of [this.pollClient, this.client]) {
      client?.stop();
    }
    this.pollClient = null;
    this.client = null;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.pollAbort?.abort();
    if (this.pollPromise) {
      await this.pollPromise.catch(() => undefined);
      this.pollPromise = null;
    }
    for (const handle of [...this.typing.keys()]) {
      await this.finishResponse(handle);
    }
    await this.closeClients();
  }

  private sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolvePromise, rejectPromise) => {
      if (signal.aborted) {
        rejectPromise(new Error("aborted"));
        return;
      }
      const timer = setTimeout(resolvePromise, ms);
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          rejectPromise(new Error("aborted"));
        },
        { once: true },
      );
    });
  }

  private async poll(signal: AbortSignal): Promise<void> {
    let cursor = "";
    let failures = 0;
    const client = this.pollClient as ILinkClient;
    while (!this.stopping && !signal.aborted) {
      try {
        const data = await client.getUpdates(cursor);
        failures = 0;
        if (
          data.get_updates_buf !== undefined &&
          data.get_updates_buf !== null
        ) {
          cursor = String(data.get_updates_buf);
        }
        const messages = (
          Array.isArray(data.msgs) ? data.msgs : []
        ) as JsonObj[];
        const { ret, errcode } = responseCodes(data);
        if (
          (ret !== null && ret !== 0 && ret !== -1) ||
          (errcode !== null && errcode !== 0)
        ) {
          console.warn(
            `WeChat getupdates failed: ret=${ret} errcode=${errcode}`,
          );
        }
        for (const message of messages) {
          if (this.stopping) return;
          try {
            await this.handleMessage(message);
          } catch (exc) {
            console.warn(
              `WeChat inbound message failed (${exc instanceof Error ? exc.name : typeof exc})`,
            );
          }
        }
        const retValue = typeof data.ret === "number" ? data.ret : -1;
        if (retValue !== 0 && retValue !== -1 && messages.length === 0) {
          await this.sleepWithAbort(3000, signal).catch(() => undefined);
        }
      } catch (exc) {
        if (signal.aborted || this.stopping) return;
        const delay = Math.min(5 * 2 ** Math.min(failures, 5), 120) * 1000;
        console.warn(
          `WeChat polling failed (${exc instanceof Error ? exc.name : typeof exc}: ${exc instanceof Error ? exc.message : String(exc)}); retrying in ${delay / 1000}s`,
        );
        await this.sleepWithAbort(delay, signal).catch(() => undefined);
        failures++;
      }
    }
  }

  private async handleMessage(message: JsonObj): Promise<void> {
    if (message.message_type !== 1) return;
    const sender = String(message.from_user_id ?? "");
    const context = String(message.context_token ?? "");
    const nativeId = context || `${sender}_${String(message.msg_id ?? "")}`;
    if (!sender) return;
    if (this.processed.has(nativeId)) return;
    this.processed.set(nativeId, true);
    while (this.processed.size > 2000) {
      const oldest = this.processed.keys().next().value as string;
      this.processed.delete(oldest);
    }
    const items = Array.isArray(message.item_list)
      ? (message.item_list as JsonObj[])
      : [];
    const text = items
      .filter((part) => part.type === 1)
      .map((part) =>
        String((part.text_item as JsonObj | undefined)?.text ?? ""),
      )
      .join("")
      .trim();
    const now = Date.now() / 1000;
    this.textSeen = new Map(
      [...this.textSeen.entries()].filter(([, expiry]) => expiry > now),
    );
    if (text) {
      const textKey = `${sender}:${createHash("md5").update(text).digest("hex").slice(0, 16)}`;
      if (this.textSeen.has(textKey)) return;
      this.textSeen.set(textKey, now + 30);
    }
    const pollClient = this.pollClient as ILinkClient;
    const parts = await this.parser.parse(message, pollClient);
    if (parts.length === 0) return;
    const group = String(message.group_id ?? "");
    if (context) {
      this.contexts.set(sender, context);
      this.saveContexts();
    }
    const session = group ? `wechat:group:${group}` : `wechat:${sender}`;
    const event: ChannelInboundEvent = {
      event_id: createHash("sha256").update(nativeId).digest("hex"),
      sender_id: sender,
      acl_sender_id: sender,
      session_id: session,
      user_id: group ? session : sender,
      content_parts: parts,
      meta: {
        wechat_from_user_id: sender,
        wechat_to_user_id: String(message.to_user_id ?? ""),
        wechat_context_token: context,
        wechat_group_id: group,
        is_group: group ? "true" : "false",
      },
    };
    await this.onMessage(event);
  }

  startTyping(handle: string, route: Record<string, string>): void {
    const user = route.wechat_from_user_id ?? "";
    const context = route.wechat_context_token ?? "";
    if (this.typing.has(handle) || !user || !context || this.stopping) return;
    this.typing.set(handle, user);
    let entry = this.typingUsers.get(user);
    if (!entry) {
      const abort = new AbortController();
      entry = {
        handles: new Set(),
        ticket: "",
        started: false,
        task: null,
        abort,
      };
      entry.task = this.typeLoop(user, context, abort.signal).catch(
        () => undefined,
      );
      this.typingUsers.set(user, entry);
    }
    entry.handles.add(handle);
  }

  private async typeLoop(
    user: string,
    context: string,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      let ticket = "";
      const cached = this.tickets.get(user);
      if (cached && cached.expiresAt > Date.now() / 1000) {
        ticket = cached.ticket;
      } else if (this.client) {
        const data = await this.client.getConfig(user, context, signal);
        ticket = String(data.typing_ticket ?? "").trim();
        const { ret, errcode } = responseCodes(data);
        const rejected =
          (ret !== null && ret !== 0) || (errcode !== null && errcode !== 0);
        if (rejected || !ticket) {
          console.warn(
            `WeChat getconfig response: ret=${ret} errcode=${errcode} has_ticket=${ticket !== ""}`,
          );
        } else {
          console.info(
            `WeChat getconfig response: ret=${ret} errcode=${errcode} has_ticket=true`,
          );
        }
        if (ticket) {
          this.tickets.set(user, {
            ticket,
            expiresAt: Date.now() / 1000 + 86400,
          });
        }
      }
      // The turn may have ended while getconfig was in flight; drop the
      // ticket instead of sending a stop for a start that never happened.
      if (signal.aborted) return;
      const entry = this.typingUsers.get(user);
      if (entry) entry.ticket = ticket;
      if (!ticket || !this.client) return;
      let first = true;
      while (!this.stopping && !signal.aborted) {
        if (first) {
          const current = this.typingUsers.get(user);
          if (current) current.started = true;
          first = false;
        }
        await this.client.sendTyping(user, ticket, 1, signal);
        await this.sleepWithAbort(5000, signal).catch(() => undefined);
      }
    } catch (exc) {
      if (!signal.aborted) {
        console.warn(
          `WeChat typing indicator failed (${exc instanceof Error ? exc.name : typeof exc})`,
        );
      }
    }
  }

  async finishResponse(handle: string): Promise<void> {
    const user = this.typing.get(handle);
    if (!user) return;
    const entry = this.typingUsers.get(user);
    if (entry) {
      if (entry.handles.size === 1 && entry.handles.has(handle)) {
        entry.abort?.abort();
        await entry.task?.catch(() => undefined);
        if (entry.ticket && entry.started && this.client) {
          await this.client
            .sendTyping(user, entry.ticket, 2)
            .catch(() => undefined);
        }
        this.typingUsers.delete(user);
      } else {
        entry.handles.delete(handle);
      }
    }
    this.typing.delete(handle);
  }

  private resolveLocalMedia(
    value: string,
    filenameHint?: string,
  ): { path: string; filename: string; cleanup: () => void } {
    const materialized = materializeDataUrl(value, this.mediaDir, {
      ...(filenameHint ? { filenameHint } : {}),
    });
    if (materialized === null) {
      throw new WeChatDeliveryError("MEDIA_PATH_INVALID");
    }
    const localPath =
      fileUrlToLocalPath(materialized.path) ?? materialized.path;
    const path = resolve(localPath);
    const real = safeRealpath(path);
    const inside = this.roots.some(
      (root) => real === root || real.startsWith(root + sep),
    );
    let isFile: boolean;
    try {
      isFile = statSync(real).isFile();
    } catch {
      isFile = false;
    }
    if (!inside || !isFile) {
      materialized.cleanup();
      console.warn("WeChat local media file unavailable");
      throw new WeChatDeliveryError("MEDIA_PATH_INVALID");
    }
    return {
      path: real,
      filename: materialized.filename || basename(real),
      cleanup: materialized.cleanup,
    };
  }

  async sendParts(
    route: Record<string, string>,
    parts: ContentPart[],
  ): Promise<void> {
    const user = route.wechat_from_user_id ?? "";
    const context = route.wechat_context_token || this.contextToken(user);
    if (!user || !context) {
      throw new WeChatDeliveryError("CONTEXT_TOKEN_MISSING");
    }
    const client = this.client as ILinkClient;
    let sent = false;
    const fail = (code: string, retryable = false): never => {
      throw new WeChatDeliveryError(code, {
        sideEffectPossible: sent,
        retryable,
      });
    };
    try {
      const textTypes = new Set(["text", "refusal"]);
      const ordered = [
        ...parts.filter((p) => !textTypes.has(p.type)),
        ...parts.filter((p) => textTypes.has(p.type)),
      ];
      for (const rawPart of ordered) {
        const part = rawPart as unknown as JsonObj;
        const kind = String(part.type ?? "");
        if (kind === "text" || kind === "refusal") {
          const text =
            kind === "text"
              ? String(part.text ?? "")
              : ((part.refusal as string | undefined) ?? "");
          for (const chunk of splitText(text)) {
            let response: JsonObj;
            try {
              response = await client.sendText(user, chunk, context);
            } catch (exc) {
              if (exc instanceof TypeError) {
                fail("PLATFORM_CONNECT_FAILED");
              }
              throw exc;
            }
            this.checkResult(response, () => sent, kind);
            sent = true;
          }
        } else if (
          kind === "image" ||
          kind === "file" ||
          kind === "video" ||
          kind === "audio"
        ) {
          const value =
            kind === "audio"
              ? String(part.data ?? "")
              : String(part[`${kind}_url`] ?? "");
          if (!value) {
            fail("MEDIA_PATH_INVALID");
          }
          if (kind === "audio" && value.startsWith("data:")) {
            fail("MEDIA_UNSUPPORTED");
          }
          const resolved = this.resolveLocalMedia(
            value,
            part.filename as string | undefined,
          );
          try {
            const data = readFileSync(resolved.path);
            let response: JsonObj;
            if (kind === "image") {
              response = await client.sendImage(user, data, context);
            } else if (kind === "video") {
              response = await client.sendVideo(user, data, context);
            } else {
              response = await client.sendFile(
                user,
                data,
                resolved.filename,
                context,
              );
            }
            this.checkResult(response, () => sent, kind);
            sent = true;
          } finally {
            resolved.cleanup();
          }
        } else {
          fail("CONTENT_UNSUPPORTED");
        }
      }
    } catch (exc) {
      if (exc instanceof WeChatDeliveryError) {
        exc.sideEffectPossible = exc.sideEffectPossible || sent;
        throw exc;
      }
      throw new WeChatDeliveryError("PLATFORM_RESULT_UNKNOWN", {
        sideEffectPossible: true,
      });
    }
    if (!sent) {
      throw new WeChatDeliveryError("CONTENT_EMPTY");
    }
  }

  private checkResult(
    response: JsonObj,
    sentFlag: () => boolean,
    kind = "message",
  ): void {
    const failWith = (code: string): never => {
      throw new WeChatDeliveryError(code, {
        sideEffectPossible:
          code === "PLATFORM_RESULT_UNKNOWN" ? true : sentFlag(),
      });
    };
    const hasStatus = "ret" in response || "errcode" in response;
    if (!hasStatus) {
      if (response.message_id) return;
      console.warn(`WeChat ${kind} send response missing status`);
      failWith("PLATFORM_RESULT_UNKNOWN");
    }
    for (const key of ["ret", "errcode"] as const) {
      if (key in response && typeof response[key] !== "number") {
        failWith("PLATFORM_RESULT_UNKNOWN");
      }
    }
    const { ret, errcode } = responseCodes(response);
    if ((ret !== null && ret !== 0) || (errcode !== null && errcode !== 0)) {
      console.warn(`WeChat ${kind} send failed: ret=${ret} errcode=${errcode}`);
    }
    if (ret === -2) {
      failWith("CONTEXT_TOKEN_INVALID");
    }
    if (
      (response.ret !== 0 && response.ret !== undefined) ||
      (response.errcode !== 0 && response.errcode !== undefined)
    ) {
      failWith("PLATFORM_SEND_FAILED");
    }
  }
}

function safeRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}
