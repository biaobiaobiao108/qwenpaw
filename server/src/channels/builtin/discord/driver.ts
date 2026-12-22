// Discord ChannelDriver binding: descriptor config -> DiscordPlatform,
// and platform payloads -> ChannelInboundEvent (port of the mapping
// in discord/driver.py _message). The Python SharedResponseDriver
// response journal (routes/receipts/streaming cleanups) arrives with
// the agent runtime; this binding covers the platform contract.
import type {
  ChannelDriver,
  ChannelInboundEvent,
  ChannelState,
  OnMessage,
  OnState,
} from "../../protocol.ts";
import type { ContentPart } from "../../../channel-protocol/content-part.ts";
import { resolveSessionId } from "./formatting.ts";
import {
  DiscordPlatform,
  type DiscordInboundPayload,
  type DiscordPlatformConfig,
  type DiscordPlatformDeps,
} from "./platform.ts";

export type DiscordDriverConfig = DiscordPlatformConfig;
export type DiscordDriverDeps = DiscordPlatformDeps;

/** Build the final inbound event from a platform payload
 * (discord/driver.py `_message`). */
export function toInboundEvent(
  payload: DiscordInboundPayload,
): ChannelInboundEvent {
  const meta: Record<string, string> = {};
  for (const [key, value] of Object.entries(payload.meta)) {
    if (typeof value === "boolean") meta[key] = value ? "true" : "false";
    else if (value === null) meta[key] = "";
    else meta[key] = String(value);
  }
  const session = resolveSessionId(payload.acl_sender_id, payload.meta);
  meta.session_id = session;
  meta.user_id = payload.acl_sender_id;
  meta.debounce_key = session;
  return {
    event_id: payload.message_id,
    sender_id: payload.sender_id,
    acl_sender_id: payload.acl_sender_id,
    session_id: session,
    user_id: payload.acl_sender_id,
    content_parts: payload.content_parts,
    meta,
  };
}

export class DiscordDriver implements ChannelDriver {
  readonly key = "discord";
  private platform: DiscordPlatform | null = null;
  private onStateCb: OnState | undefined;
  private connected = false;

  private readonly config: DiscordDriverConfig;
  private readonly deps: DiscordDriverDeps;

  constructor(config: DiscordDriverConfig, deps: DiscordDriverDeps = {}) {
    this.config = config;
    this.deps = deps;
  }

  private readonly emitState = async (state: ChannelState): Promise<void> => {
    this.connected = state === "connected";
    await this.onStateCb?.(state === "connected" ? "connected" : state);
  };

  async start(onMessage: OnMessage, onState?: OnState): Promise<void> {
    this.onStateCb = onState;
    this.platform = new DiscordPlatform(
      this.config,
      async (payload) => {
        await onMessage(toInboundEvent(payload));
        return true;
      },
      this.emitState,
      this.deps,
    );
    await onState?.("connecting");
    try {
      await this.platform.start();
    } catch (exc) {
      await onState?.("failed");
      throw exc;
    }
  }

  async stop(): Promise<void> {
    await this.platform?.stop();
    this.platform = null;
    this.connected = false;
    await this.onStateCb?.("disconnected");
  }

  private requirePlatform(): DiscordPlatform {
    if (!this.platform || !this.connected) throw new Error("NOT_CONNECTED");
    return this.platform;
  }

  async sendParts(
    route: Record<string, string>,
    parts: ContentPart[],
  ): Promise<void> {
    await this.requirePlatform().sendParts(route, parts);
  }

  startTyping(handle: string, route: Record<string, string>): void {
    void this.platform?.startTyping(handle, route).catch(() => undefined);
  }

  async finishTyping(handle: string): Promise<void> {
    await this.platform?.stopTyping(handle);
  }

  static eventRoute(event: ChannelInboundEvent): Record<string, string> {
    return { ...event.meta };
  }
}
