// QQ ChannelDriver binding: descriptor config -> QQPlatform,
// platform inbound values -> ChannelInboundEvent (port of the
// mapping in qq/driver.py `_message`/`_target`). Durable response
// routes, the native-plan journal, and admission acks arrive with
// the agent runtime; approval delivery completion is immediate.
import { randomUUID } from "node:crypto";
import type {
  ChannelDriver,
  ChannelInboundEvent,
  ChannelState,
  OnMessage,
  OnState,
} from "../../protocol.ts";
import type { ContentPart } from "../../../channel-protocol/content-part.ts";
import { QQDeliveryError } from "./errors.ts";
import {
  asBool,
  resolveSendPath,
  resolveSessionId,
  routeMetaFromHandle,
} from "./formatting.ts";
import {
  QQPlatform,
  type QqInboundValue,
  type QqPlatformConfig,
  type QqPlatformDeps,
} from "./platform.ts";

export interface QqDriverConfig extends QqPlatformConfig {
  streaming_enabled?: boolean | undefined;
}

export type QqDriverDeps = QqPlatformDeps;

function stringifyMeta(meta: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (typeof value === "string") out[key] = value;
    else if (typeof value === "boolean") out[key] = value ? "true" : "false";
    else if (value === null || value === undefined) out[key] = "";
    else if (typeof value === "object") out[key] = JSON.stringify(value);
    else out[key] = String(value);
  }
  return out;
}

export class QQDriver implements ChannelDriver {
  readonly key = "qq";
  private platform: QQPlatform | null = null;
  private onMessageCb: OnMessage | undefined;
  private onStateCb: OnState | undefined;
  private connected = false;
  private readonly identity = {
    instance_id: `qq-${randomUUID()}`,
    generation: 0,
  };
  /** Approval binding context by event_id (runtime consumption). */
  readonly approvals = new Map<
    string,
    { approval_binding_id: string; approval_actor_id: string }
  >();

  private readonly config: QqDriverConfig;
  private readonly deps: QqDriverDeps;

  constructor(config: QqDriverConfig, deps: QqDriverDeps = {}) {
    this.config = config;
    this.deps = deps;
  }

  private readonly emitState = async (state: ChannelState): Promise<void> => {
    this.connected = state === "connected";
    await this.onStateCb?.(state);
  };

  async start(onMessage: OnMessage, onState?: OnState): Promise<void> {
    this.onMessageCb = onMessage;
    this.onStateCb = onState;
    this.platform = new QQPlatform(
      this.config,
      (value) => this.message(value),
      this.emitState,
      this.deps,
    );
    this.platform.setIdentity(this.identity);
    await onState?.("connecting");
    try {
      await this.platform.start();
    } catch (exc) {
      this.connected = false;
      await onState?.("failed");
      this.platform = null;
      throw exc;
    }
  }

  async stop(): Promise<void> {
    await this.platform?.stop();
    this.platform = null;
    this.connected = false;
    await this.onStateCb?.("disconnected");
  }

  private requirePlatform(): QQPlatform {
    if (!this.platform || !this.connected) {
      throw new QQDeliveryError("NOT_CONNECTED");
    }
    return this.platform;
  }

  /** qq/driver.py `_target`: build the durable route from a handle
   * (session id) and meta. Throws on unknown/invalid targets. */
  static target(
    handle: string,
    meta: Record<string, string>,
  ): Record<string, string> {
    const session = handle;
    const user = handle;
    const route: Record<string, string> = {};
    for (const key of [
      "message_type",
      "sender_id",
      "group_openid",
      "channel_id",
      "guild_id",
      "message_id",
    ]) {
      route[key] = meta[key] ?? "";
    }
    const durable = routeMetaFromHandle(session);
    if (Object.keys(durable).length > 0) {
      Object.assign(route, durable);
    } else {
      route.message_type = route.message_type || "c2c";
      route.sender_id = route.sender_id || user;
    }
    resolveSendPath(
      route.message_type as string,
      route.sender_id,
      route.channel_id,
      route.group_openid,
      route.guild_id,
    );
    for (const key of ["sender_id", "group_openid", "channel_id", "guild_id"]) {
      if (route[key] === "unknown") {
        throw new Error("OUTBOUND_TARGET_UNKNOWN");
      }
    }
    route.session_id =
      meta.session_id ||
      (Object.keys(durable).length > 0
        ? session
        : resolveSessionId(route.sender_id as string, route));
    route.user_id = meta.user_id || (route.sender_id as string);
    route.is_group =
      route.message_type === "group" || route.message_type === "guild"
        ? "true"
        : "false";
    route.root_session_id = meta.root_session_id || route.session_id;
    if ("markdown_enabled" in meta) {
      route.markdown_enabled = meta.markdown_enabled as string;
    }
    return route;
  }

  private async message(value: QqInboundValue): Promise<boolean> {
    this.requirePlatform();
    const meta = stringifyMeta(value.meta);
    const route = QQDriver.target(value.session_id, {
      ...meta,
      session_id: value.session_id,
      user_id: value.user_id,
    });
    if (value.event_kind === "callback") {
      route.operator_display = String(value.meta.operator_display ?? "");
    }
    if (value.approval_binding_id) {
      route.approval_binding_id = value.approval_binding_id;
      route.approval_actor_id = value.approval_actor_id ?? "";
      this.approvals.set(value.event_id, {
        approval_binding_id: value.approval_binding_id,
        approval_actor_id: value.approval_actor_id ?? "",
      });
    }
    meta.session_id = value.session_id;
    meta.root_session_id = route.root_session_id ?? value.session_id;
    meta.user_id = value.user_id;
    meta.debounce_key =
      value.event_kind === "callback" ? value.event_id : value.session_id;
    if (!this.onMessageCb) throw new Error("driver not started");
    await this.onMessageCb({
      event_id: value.event_id,
      sender_id: value.sender_id,
      acl_sender_id: value.acl_sender_id,
      session_id: value.session_id,
      user_id: value.user_id,
      content_parts: value.content_parts,
      meta,
    });
    return true;
  }

  async sendParts(
    route: Record<string, string>,
    parts: ContentPart[],
  ): Promise<void> {
    const platform = this.requirePlatform();
    const session = route.session_id ?? "";
    const durable = QQDriver.target(session, route);
    if (route.approval_request_id) {
      const deliveryId = route.response_handle || randomUUID();
      await platform.sendApproval(
        durable,
        {
          approval: {
            request_id: route.approval_request_id,
            tool_name: route.approval_tool_name || "tool",
            severity: route.approval_severity || "medium",
          },
          content_parts: parts,
          to_handle: route.response_handle ?? "",
          delivery_id: deliveryId,
        },
        this.identity,
      );
      platform.completeCardDelivery(deliveryId, true);
      return;
    }
    await platform.sendParts(durable, parts, "content_parts");
  }

  static eventRoute(event: ChannelInboundEvent): Record<string, string> {
    return { ...event.meta };
  }

  /** Streaming helpers (runtime consumption, mirrors qq/driver.py
   * `_perform_stream` opening slice). */
  streamRoute(route: Record<string, string>): Record<string, string> {
    return QQDriver.target(route.session_id ?? "", route);
  }

  markdownEnabled(route: Record<string, string>): boolean {
    return asBool(
      route.markdown_enabled ?? this.config.markdown_enabled ?? true,
    );
  }
}
