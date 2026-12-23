// Feishu ChannelDriver binding: descriptor config -> LarkOapiPlatform,
// native messages/cards -> ChannelInboundEvent. Receive-id aliases
// persist to the legacy workspace file.
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  ChannelDriver,
  ChannelInboundEvent,
  ChannelState,
  OnMessage,
  OnState,
} from "../../protocol.ts";
import type { ContentPart } from "../../../channel-protocol/content-part.ts";
import { FeishuDeliveryError } from "./errors.ts";
import {
  LarkOapiPlatform,
  type FeishuNativeCard,
  type FeishuNativeMessage,
  type FeishuPlatformConfig,
  type FeishuPlatformDeps,
} from "./platform.ts";
import { senderDisplayString, shortSessionIdFromFullId } from "./utils.ts";

export interface FeishuDriverConfig extends FeishuPlatformConfig {
  share_session_in_group?: boolean | undefined;
  group_disabled?: boolean | undefined;
  dm_disabled?: boolean | undefined;
  streaming_enabled?: boolean | undefined;
  auto_collapse_thinking?: boolean | undefined;
}

export type FeishuDriverDeps = FeishuPlatformDeps;

const MAX_RECEIVE_IDS = 256;

export class FeishuDriver implements ChannelDriver {
  readonly key = "feishu";
  private platform: LarkOapiPlatform | null = null;
  private onMessageCb: OnMessage | undefined;
  private onStateCb: OnState | undefined;
  private connected = false;
  private readonly receiveIds = new Map<string, [string, string]>();
  private receiveFile: string | null = null;
  private readonly typingByHandle = new Map<
    string,
    { messageId: string; reaction: Promise<string | null> | null }
  >();

  private readonly config: FeishuDriverConfig;
  private readonly deps: FeishuDriverDeps;

  constructor(config: FeishuDriverConfig, deps: FeishuDriverDeps = {}) {
    this.config = config;
    this.deps = deps;
  }

  private readonly emitState = async (rawState: string): Promise<void> => {
    const state = rawState as ChannelState;
    if (state === "connected") this.connected = true;
    else if (state === "disconnected" || state === "failed") {
      this.connected = false;
    }
    await this.onStateCb?.(state);
  };

  async start(onMessage: OnMessage, onState?: OnState): Promise<void> {
    this.onMessageCb = onMessage;
    this.onStateCb = onState;
    const workspace = this.config.workspace_dir ?? ".";
    this.receiveFile = join(workspace, "feishu_receive_ids.json");
    this.loadLegacyTargets(this.receiveFile);
    // bot_prefix is stripped from the platform config; the
    // send path applies it from route/config instead (see sendParts).
    this.platform = new LarkOapiPlatform(
      { ...this.config, bot_prefix: "" },
      this.deps,
    );
    await onState?.("connecting");
    try {
      await this.platform.start(
        (native) => this.message(native),
        (native) => this.card(native),
        this.emitState,
      );
    } catch (exc) {
      this.connected = false;
      await onState?.("failed");
      this.platform = null;
      throw exc;
    }
  }

  async stop(): Promise<void> {
    const pending = [...this.typingByHandle.values()];
    this.typingByHandle.clear();
    for (const entry of pending) {
      const reactionId = await this.settleReaction(entry.reaction);
      if (reactionId) {
        await this.removeReactionBounded(entry.messageId, reactionId);
      }
    }
    await this.platform?.stop();
    this.platform = null;
    this.connected = false;
    await this.onStateCb?.("disconnected");
  }

  private loadLegacyTargets(path: string): void {
    try {
      if (!existsSync(path)) return;
      if (statSync(path).size > 256 * 1024) {
        console.warn("Feishu receive cache load failed (capacity)");
        return;
      }
      const data = JSON.parse(readFileSync(path, "utf8")) as unknown;
      if (typeof data !== "object" || data === null || Array.isArray(data)) {
        return;
      }
      for (const [key, pair] of Object.entries(data)) {
        if (Array.isArray(pair) && pair.length >= 2) {
          let first = String(pair[0]);
          let second = String(pair[1]);
          if (second === "open_id" || second === "chat_id") {
            [first, second] = [second, first];
          }
          if ((first === "open_id" || first === "chat_id") && second) {
            this.receiveIds.set(key, [first, second]);
          }
        }
      }
      while (this.receiveIds.size > MAX_RECEIVE_IDS) {
        const oldest = this.receiveIds.keys().next().value as
          string | undefined;
        if (oldest === undefined) break;
        this.receiveIds.delete(oldest);
      }
    } catch (exc) {
      console.warn(
        `Feishu receive cache load failed (${exc instanceof Error ? exc.name : typeof exc})`,
      );
    }
  }

  private persistReceiveIds(): void {
    if (!this.receiveFile) return;
    try {
      writeFileSync(
        this.receiveFile,
        JSON.stringify(Object.fromEntries(this.receiveIds)),
        "utf8",
      );
    } catch (exc) {
      console.warn(
        `Feishu receive cache save failed (${exc instanceof Error ? exc.name : typeof exc})`,
      );
    }
  }

  private sessionFor(sender: string, meta: Record<string, string>): string {
    const chat = meta.feishu_chat_id ?? "";
    if (meta.feishu_chat_type === "group" && chat) {
      const appId = String(this.config.app_id ?? "");
      return `${appId.slice(-4)}_${shortSessionIdFromFullId(chat)}`;
    }
    return shortSessionIdFromFullId(sender || chat);
  }

  private targetFromMeta(
    meta: Record<string, string>,
  ): [string, string] | null {
    if (meta.feishu_receive_id) {
      return [meta.feishu_receive_id_type || "open_id", meta.feishu_receive_id];
    }
    const session = meta.session_id ?? "";
    if (session) {
      const hit = this.receiveIds.get(session);
      if (hit) return hit;
    }
    const sender = meta.feishu_sender_id ?? meta.user_id ?? "";
    if (sender) {
      return [sender.startsWith("oc_") ? "chat_id" : "open_id", sender];
    }
    const chat = meta.feishu_chat_id ?? "";
    if (chat) return ["chat_id", chat];
    return null;
  }

  private rememberTarget(
    meta: Record<string, string>,
    actor: string,
  ): [string, string] | null {
    const target = this.targetFromMeta(meta);
    if (!target) return null;
    for (const alias of [
      meta.session_id ?? "",
      actor,
      meta.feishu_chat_id ?? "",
    ]) {
      if (alias) this.receiveIds.set(alias, target);
    }
    while (this.receiveIds.size > MAX_RECEIVE_IDS) {
      const oldest = this.receiveIds.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.receiveIds.delete(oldest);
    }
    this.persistReceiveIds();
    return target;
  }

  private async emit(event: ChannelInboundEvent): Promise<void> {
    if (!this.onMessageCb) throw new Error("driver not started");
    await this.onMessageCb(event);
  }

  private async message(native: FeishuNativeMessage): Promise<void> {
    const sender = native.sender_open_id;
    const chat = native.chat_id;
    const messageId = native.message_id;
    const eventId = native.event_id || messageId;
    const parts = native.content_parts ?? [];
    if (!sender || !chat || !eventId || parts.length === 0) {
      throw new Error("EVENT_INVALID");
    }
    const group = native.chat_type === "group";
    const thread = native.thread_id;
    const meta: Record<string, string> = {
      feishu_message_id: messageId,
      feishu_chat_id: chat,
      feishu_chat_type: group ? "group" : "p2p",
      feishu_sender_id: sender,
      feishu_receive_id: group ? chat : sender,
      feishu_receive_id_type: group ? "chat_id" : "open_id",
      is_group: group ? "true" : "false",
      user_name: native.sender_name,
      bot_mentioned: native.bot_mentioned ? "true" : "false",
      feishu_thread_id: thread,
    };
    if (thread) {
      meta.feishu_sender_id = `thread:${shortSessionIdFromFullId(thread)}`;
    } else if (group && this.config.share_session_in_group === true) {
      meta.feishu_sender_id = "group";
    }
    const session = this.sessionFor(sender, meta);
    meta.session_id = session;
    meta.user_id = meta.feishu_sender_id as string;
    if (group ? this.config.group_disabled : this.config.dm_disabled) {
      return;
    }
    meta.debounce_key =
      session + (group && meta.user_id !== "group" ? `:${meta.user_id}` : "");
    this.rememberTarget(meta, sender);
    await this.emit({
      event_id: eventId,
      sender_id: senderDisplayString(meta.user_name ?? "", sender),
      acl_sender_id: sender,
      session_id: session,
      user_id: meta.user_id,
      content_parts: parts,
      meta,
    });
  }

  // Reaction requests have no transport timeout; a hung request must
  // not block the turn (or shutdown) forever, so stop waiting after
  // 3s and leave the reaction to expire on the server side.
  private async settleReaction(
    reaction: Promise<string | null> | null,
  ): Promise<string | null> {
    if (!reaction) return null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<null>((resolvePromise) => {
      timer = setTimeout(() => resolvePromise(null), 3000);
      timer.unref?.();
    });
    try {
      return await Promise.race([reaction.catch(() => null), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async removeReactionBounded(
    messageId: string,
    reactionId: string,
  ): Promise<void> {
    const removal = this.platform
      ?.removeReaction(messageId, reactionId)
      .catch(() => false);
    if (!removal) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<void>((resolvePromise) => {
      timer = setTimeout(resolvePromise, 3000);
      timer.unref?.();
    });
    try {
      await Promise.race([removal, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // Feishu has no typing status; the Typing reaction on the user's
  // message is the equivalent. Added when the turn starts, removed
  // when it finishes.
  startTyping(handle: string, route: Record<string, string>): void {
    const messageId = route.feishu_message_id ?? "";
    if (!messageId || !this.platform) return;
    if (this.typingByHandle.has(handle)) return;
    this.typingByHandle.set(handle, {
      messageId,
      reaction: this.platform.addReaction(messageId, "Typing"),
    });
  }

  async finishTyping(handle: string): Promise<void> {
    const entry = this.typingByHandle.get(handle);
    if (!entry) return;
    this.typingByHandle.delete(handle);
    const reactionId = await this.settleReaction(entry.reaction);
    if (reactionId) {
      await this.removeReactionBounded(entry.messageId, reactionId);
    }
  }

  private async card(native: FeishuNativeCard): Promise<void> {
    const action = String(native.action ?? "");
    const operator = String(native.operator_open_id ?? "");
    const requestId = String(native.request_id ?? "");
    if (
      (action !== "approve" && action !== "deny") ||
      !operator ||
      !requestId
    ) {
      return;
    }
    const ctx =
      typeof native.session_ctx === "object" &&
      native.session_ctx !== null &&
      !Array.isArray(native.session_ctx)
        ? (native.session_ctx as Record<string, unknown>)
        : {};
    const ctxStr = (key: string): string => {
      const v = ctx[key];
      return v == null ? "" : String(v);
    };
    const meta: Record<string, string> = {
      feishu_chat_id: ctxStr("chat_id"),
      feishu_chat_type: ctxStr("chat_type"),
      feishu_receive_id: ctxStr("receive_id"),
      feishu_receive_id_type: ctxStr("receive_id_type"),
      feishu_thread_id: ctxStr("thread_id"),
      feishu_message_id: ctxStr("message_id"),
      feishu_sender_id: operator,
      is_group: ctx.is_group === true ? "true" : "false",
      from_card_action: "true",
      has_bot_command: "true",
      user_id: operator,
    };
    const session =
      ctxStr("session_id") ||
      this.sessionFor(ctxStr("sender_id") || operator, meta);
    meta.session_id = session;
    const eventId =
      String(native.event_id ?? "") ||
      `card-${requestId}-${operator}-${action}`;
    meta.debounce_key =
      meta.is_group === "true" && operator !== "group"
        ? `${session}:${operator}`
        : session;
    this.rememberTarget(meta, operator);
    await this.emit({
      event_id: eventId,
      sender_id: operator,
      acl_sender_id: operator,
      session_id: session,
      user_id: operator,
      content_parts: [
        { type: "text", text: `/approval ${action} ${requestId}` },
      ],
      meta,
    });
  }

  private requirePlatform(): LarkOapiPlatform {
    if (!this.platform || !this.connected) {
      throw new FeishuDeliveryError("NOT_CONNECTED", {
        sideEffectPossible: false,
      });
    }
    return this.platform;
  }

  async sendParts(
    route: Record<string, string>,
    parts: ContentPart[],
  ): Promise<void> {
    const platform = this.requirePlatform();
    const target = this.targetFromMeta(route);
    if (!target) {
      throw new FeishuDeliveryError("OUTBOUND_TARGET_UNKNOWN", {
        sideEffectPossible: false,
      });
    }
    const texts: string[] = [];
    const media: ContentPart[] = [];
    for (const part of parts) {
      if (part.type === "text") {
        if (part.text) texts.push(part.text);
      } else {
        media.push(part);
      }
    }
    const body = texts.join("\n");
    const [receiveIdType, receiveId] = target;
    if (route.approval_request_id) {
      const sessionCtx: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(route)) {
        if (key.startsWith("feishu_")) {
          sessionCtx[key.slice("feishu_".length)] = value;
        }
      }
      sessionCtx.session_id = route.session_id ?? "";
      sessionCtx.is_group = route.is_group === "true";
      await platform.sendApproval(
        receiveIdType,
        receiveId,
        {
          request_id: route.approval_request_id,
          tool_name: route.approval_tool_name || "tool",
          severity: route.approval_severity || "medium",
        },
        body.trim(),
        { sessionCtx },
      );
      return;
    }
    const prefix = route.bot_prefix || String(this.config.bot_prefix ?? "");
    const replyMessageId = route.feishu_thread_id
      ? (route.feishu_message_id ?? "")
      : "";
    const outgoing: ContentPart[] = [
      ...(body
        ? [
            {
              type: "text" as const,
              text: prefix ? `${prefix}  ${body}` : body,
            },
          ]
        : []),
      ...media,
    ];
    await platform.sendMessage(receiveIdType, receiveId, outgoing, {
      replyMessageId,
    });
  }

  static eventRoute(event: ChannelInboundEvent): Record<string, string> {
    return { ...event.meta };
  }
}

export type { FeishuNativeCard };
