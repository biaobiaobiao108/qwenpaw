// Telegram ChannelDriver binding over TelegramChannel (platform.ts).
// Approval cards and streaming edits arrive with the agent runtime.
import type {
  ChannelDriver,
  ChannelInboundEvent,
  OnMessage,
  OnState,
} from "../../protocol.ts";
import { foldProxyAuth } from "../../proxy.ts";
import type { ContentPart } from "../../../channel-protocol/content-part.ts";
import { TelegramChannel, type TelegramPlatformConfig } from "./platform.ts";

export type TelegramDriverConfig = TelegramPlatformConfig;

export class TelegramDriver implements ChannelDriver {
  readonly key = "telegram";
  private channel: TelegramChannel | null = null;

  private readonly config: TelegramDriverConfig;
  private readonly fetchFn: typeof fetch;

  constructor(config: TelegramDriverConfig, fetchFn: typeof fetch = fetch) {
    this.config = config;
    this.fetchFn = fetchFn;
  }

  async start(onMessage: OnMessage, onState?: OnState): Promise<void> {
    this.channel = new TelegramChannel(this.config.bot_token, this.fetchFn, {
      ...(this.config.base_url ? { baseUrl: this.config.base_url } : {}),
      ...(this.config.media_dir ? { mediaDir: this.config.media_dir } : {}),
      ...(this.config.workspace_dir
        ? { workspaceDir: this.config.workspace_dir }
        : {}),
      proxyUrl: foldProxyAuth(
        this.config.http_proxy,
        this.config.http_proxy_auth,
      ),
    });
    await this.channel.start(onMessage, onState);
  }

  async stop(): Promise<void> {
    await this.channel?.stop();
    this.channel = null;
  }

  async sendParts(
    route: Record<string, string>,
    parts: ContentPart[],
  ): Promise<void> {
    if (!this.channel) throw new Error("NOT_CONNECTED");
    await this.channel.sendParts(route, parts);
  }

  startTyping(handle: string, route: Record<string, string>): void {
    this.channel?.startTyping(handle, route);
  }

  async finishTyping(handle: string): Promise<void> {
    await this.channel?.finishTyping(handle);
  }

  static eventRoute(event: ChannelInboundEvent): Record<string, string> {
    return { ...event.meta };
  }
}
