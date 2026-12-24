// Built-in channel driver factory. Each driver module (and its platform
// graph) is imported dynamically so a deployment that enables one channel
// never loads the other four at server startup.
import { ChannelError, type ChannelDriver } from "./protocol.ts";

export interface CreateDriverDeps {
  fetchFn?: typeof fetch;
  discordSocketFactory?: (
    url: string,
  ) => import("./builtin/discord/platform.ts").GatewaySocket;
  feishuSocketFactory?: (
    url: string,
  ) => import("./builtin/feishu/ws-client.ts").FeishuSocket;
  qqSocketFactory?: (
    url: string,
  ) => import("./builtin/qq/platform.ts").QqGatewaySocket;
}

export async function createBuiltinDriver(
  key: string,
  config: Record<string, unknown>,
  deps: CreateDriverDeps = {},
): Promise<ChannelDriver> {
  const str = (name: string): string | undefined => {
    const value = config[name];
    return typeof value === "string" && value ? value : undefined;
  };
  if (key === "wechat") {
    const { WeChatDriver } = await import("./builtin/wechat/driver.ts");
    const workspaceDir = str("workspace_dir") ?? ".";
    const mediaDir = str("media_dir");
    const botToken = str("bot_token");
    const botTokenFile = str("bot_token_file");
    const baseUrl = str("base_url");
    return new WeChatDriver({
      workspace_dir: workspaceDir,
      ...(mediaDir ? { media_dir: mediaDir } : {}),
      ...(botToken ? { bot_token: botToken } : {}),
      ...(botTokenFile ? { bot_token_file: botTokenFile } : {}),
      ...(baseUrl ? { base_url: baseUrl } : {}),
      ...(str("http_proxy") ? { http_proxy: str("http_proxy") } : {}),
      ...(str("http_proxy_auth")
        ? { http_proxy_auth: str("http_proxy_auth") }
        : {}),
    });
  }
  if (key === "telegram") {
    const { TelegramDriver } = await import("./builtin/telegram/driver.ts");
    const baseUrl = str("base_url");
    const mediaDir = str("media_dir");
    const workspaceDir = str("workspace_dir");
    return new TelegramDriver(
      {
        bot_token: str("bot_token") ?? "",
        ...(baseUrl ? { base_url: baseUrl } : {}),
        ...(mediaDir ? { media_dir: mediaDir } : {}),
        ...(workspaceDir ? { workspace_dir: workspaceDir } : {}),
        ...(str("http_proxy") ? { http_proxy: str("http_proxy") } : {}),
        ...(str("http_proxy_auth")
          ? { http_proxy_auth: str("http_proxy_auth") }
          : {}),
      },
      deps.fetchFn ?? fetch,
    );
  }
  if (key === "discord") {
    const { DiscordDriver } = await import("./builtin/discord/driver.ts");
    const mediaDir = str("media_dir");
    const workspaceDir = str("workspace_dir");
    const proxy = str("http_proxy");
    const proxyAuth = str("http_proxy_auth");
    return new DiscordDriver(
      {
        bot_token: str("bot_token"),
        accept_bot_messages: config.accept_bot_messages === true,
        streaming_enabled: config.streaming_enabled === true,
        ...(proxy ? { http_proxy: proxy } : {}),
        ...(proxyAuth ? { http_proxy_auth: proxyAuth } : {}),
        ...(mediaDir ? { media_dir: mediaDir } : {}),
        ...(workspaceDir ? { workspace_dir: workspaceDir } : {}),
      },
      {
        ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
        ...(deps.discordSocketFactory
          ? { socketFactory: deps.discordSocketFactory }
          : {}),
      },
    );
  }
  if (key === "feishu") {
    const { FeishuDriver } = await import("./builtin/feishu/driver.ts");
    const mediaDir = str("media_dir");
    const workspaceDir = str("workspace_dir");
    const domain = str("domain");
    return new FeishuDriver(
      {
        app_id: str("app_id"),
        app_secret: str("app_secret"),
        encrypt_key: str("encrypt_key"),
        verification_token: str("verification_token"),
        bot_prefix: str("bot_prefix"),
        require_mention: config.require_mention === true,
        ignore_mention_all: config.ignore_mention_all === true,
        share_session_in_group: config.share_session_in_group === true,
        group_disabled: config.group_disabled === true,
        dm_disabled: config.dm_disabled === true,
        streaming_enabled: config.streaming_enabled === true,
        auto_collapse_thinking: config.auto_collapse_thinking === true,
        ...(domain ? { domain } : {}),
        ...(mediaDir ? { media_dir: mediaDir } : {}),
        ...(workspaceDir ? { workspace_dir: workspaceDir } : {}),
        ...(str("http_proxy") ? { http_proxy: str("http_proxy") } : {}),
        ...(str("http_proxy_auth")
          ? { http_proxy_auth: str("http_proxy_auth") }
          : {}),
      },
      {
        ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
        ...(deps.feishuSocketFactory
          ? { socketFactory: deps.feishuSocketFactory }
          : {}),
      },
    );
  }
  if (key === "qq") {
    const { QQDriver } = await import("./builtin/qq/driver.ts");
    const mediaDir = str("media_dir");
    const workspaceDir = str("workspace_dir");
    const botPrefix = str("bot_prefix");
    const ackMessage = str("ack_message");
    return new QQDriver(
      {
        app_id: str("app_id"),
        client_secret: str("client_secret"),
        markdown_enabled:
          typeof config.markdown_enabled === "boolean"
            ? config.markdown_enabled
            : undefined,
        streaming_enabled: config.streaming_enabled === true,
        max_reconnect_attempts:
          typeof config.max_reconnect_attempts === "number"
            ? config.max_reconnect_attempts
            : undefined,
        ...(botPrefix ? { bot_prefix: botPrefix } : {}),
        ...(ackMessage ? { ack_message: ackMessage } : {}),
        ...(mediaDir ? { media_dir: mediaDir } : {}),
        ...(workspaceDir ? { workspace_dir: workspaceDir } : {}),
        ...(str("http_proxy") ? { http_proxy: str("http_proxy") } : {}),
        ...(str("http_proxy_auth")
          ? { http_proxy_auth: str("http_proxy_auth") }
          : {}),
      },
      {
        ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
        ...(deps.qqSocketFactory
          ? { socketFactory: deps.qqSocketFactory }
          : {}),
      },
    );
  }
  throw new ChannelError(key, `Channel driver '${key}' is not implemented yet`);
}
