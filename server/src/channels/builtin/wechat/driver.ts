// WeChat ChannelDriver binding: descriptor config -> WeChatPlatform.
// The Python SharedResponseDriver response journal (routes/receipts/
// cleanups) arrives with the agent runtime; this binding covers the
// platform contract (inbound events, typing, part sends).
import type {
  ChannelDriver,
  ChannelInboundEvent,
  ChannelState,
  OnMessage,
  OnState,
} from "../../protocol.ts";
import type { ContentPart } from "../../../channel-protocol/content-part.ts";
import { WeChatPlatform } from "./platform.ts";

export interface WeChatDriverConfig {
  workspace_dir: string;
  media_dir?: string;
  bot_token?: string;
  bot_token_file?: string;
  base_url?: string;
}

export class WeChatDriver implements ChannelDriver {
  readonly key = "wechat";
  private platform: WeChatPlatform | null = null;
  private onStateCb: OnState | undefined;

  private readonly config: WeChatDriverConfig;

  constructor(config: WeChatDriverConfig) {
    this.config = config;
  }

  private readonly emitState = async (state: ChannelState): Promise<void> => {
    await this.onStateCb?.(state === "connected" ? "connected" : state);
  };

  async start(onMessage: OnMessage, onState?: OnState): Promise<void> {
    this.onStateCb = onState;
    this.platform = new WeChatPlatform(this.config, onMessage, this.emitState);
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
    await this.onStateCb?.("disconnected");
  }

  private requirePlatform(): WeChatPlatform {
    if (!this.platform) throw new Error("NOT_CONNECTED");
    return this.platform;
  }

  async sendParts(
    route: Record<string, string>,
    parts: ContentPart[],
  ): Promise<void> {
    await this.requirePlatform().sendParts(route, parts);
  }

  startTyping(handle: string, route: Record<string, string>): void {
    this.platform?.startTyping(handle, route);
  }

  async finishTyping(handle: string): Promise<void> {
    await this.platform?.finishResponse(handle);
  }

  static eventRoute(event: ChannelInboundEvent): Record<string, string> {
    return { ...event.meta };
  }
}
