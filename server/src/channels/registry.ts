// Port of channels/catalog.py builtin rows + inprocess descriptor
// loading. Driver factories exist for all five builtin keys.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resourceRoot } from "../config/resource-root.ts";
import {
  channelConfigDefaults,
  parseChannelDescriptor,
  type ChannelDescriptor,
} from "../channel-protocol/descriptor.ts";
import { ChannelError, type ChannelDriver } from "./protocol.ts";
import { WeChatDriver } from "./builtin/wechat/driver.ts";
import { TelegramDriver } from "./builtin/telegram/driver.ts";
import { DiscordDriver } from "./builtin/discord/driver.ts";
import { FeishuDriver } from "./builtin/feishu/driver.ts";
import { QQDriver } from "./builtin/qq/driver.ts";

export const BUILTIN_CHANNEL_KEYS = [
  "telegram",
  "discord",
  "feishu",
  "qq",
  "wechat",
] as const;
export type BuiltinChannelKey = (typeof BUILTIN_CHANNEL_KEYS)[number];

const descriptorCache = new Map<string, ChannelDescriptor>();

export function loadBuiltinDescriptor(key: string): ChannelDescriptor {
  const cached = descriptorCache.get(key);
  if (cached) return cached;
  const path = join(resourceRoot(), "channels", "builtin", key, "channel.json");
  const descriptor = parseChannelDescriptor(
    JSON.parse(readFileSync(path, "utf8")) as unknown,
  );
  descriptorCache.set(key, descriptor);
  return descriptor;
}

export interface CatalogConfigField {
  name: string;
  label: string;
  type: string;
  json_type?: string;
  options?: string[];
  help?: string;
  placeholder?: string;
  required?: boolean;
  default?: unknown;
}

/** Adapt scalar schema fields to the Console's widgets (catalog.py). */
export function configFields(
  schema: ChannelDescriptor["config_schema"],
  names?: string[],
): CatalogConfigField[] {
  const properties = schema.properties;
  const requested = (names ?? Object.keys(properties)).filter(
    (name) => typeof name === "string" && name in properties,
  );
  const presentation =
    typeof schema["x-ui"] === "object" && schema["x-ui"] !== null
      ? (schema["x-ui"] as Record<string, unknown>)
      : {};
  const layout = Array.isArray(presentation.config_fields)
    ? (presentation.config_fields as Record<string, unknown>[])
    : [];
  const declared = new Map<string, Record<string, unknown>>();
  for (const item of layout) {
    if (
      typeof item === "object" &&
      item !== null &&
      typeof item.name === "string" &&
      requested.includes(item.name) &&
      !declared.has(item.name)
    ) {
      declared.set(item.name, item);
    }
  }
  const ordered = [
    ...declared.keys(),
    ...requested.filter((name) => !declared.has(name)),
  ];
  const result: CatalogConfigField[] = [];
  for (const name of ordered) {
    const field = properties[name] as Record<string, unknown>;
    const alternatives = Array.isArray(field.anyOf)
      ? (field.anyOf as Record<string, unknown>[])
      : [];
    const value = alternatives.find((item) => item.type !== "null") ?? field;
    let kind: unknown = value.type;
    if (Array.isArray(kind)) {
      const choices = kind.filter((item) => item !== "null");
      kind = choices.length === 1 ? choices[0] : undefined;
    }
    if (
      typeof kind !== "string" ||
      !["boolean", "integer", "number", "string", "object", "array"].includes(
        kind,
      )
    ) {
      continue;
    }
    const widgetByKind: Record<string, string> = {
      boolean: "switch",
      integer: "number",
      number: "number",
      object: "json",
      array: "json",
    };
    const row: CatalogConfigField = {
      name,
      label: typeof field.title === "string" ? field.title : name,
      type: widgetByKind[kind] ?? "text",
    };
    if (kind === "object" || kind === "array") {
      row.type = "json";
      row.json_type = kind;
    }
    if (kind !== "object" && kind !== "array" && Array.isArray(value.enum)) {
      row.type = "select";
      row.options = value.enum as string[];
    } else if (
      kind === "string" &&
      ["secret", "token", "password"].some((part) => name.includes(part))
    ) {
      row.type = "password";
    }
    const local =
      typeof field["x-ui"] === "object" && field["x-ui"] !== null
        ? (field["x-ui"] as Record<string, unknown>)
        : {};
    const ui = { ...(declared.get(name) ?? {}), ...local };
    for (const key of ["label", "help", "placeholder"] as const) {
      if (key in ui) {
        (row as unknown as Record<string, unknown>)[key] = structuredClone(
          ui[key],
        );
      }
    }
    if (
      kind === "string" &&
      !("enum" in value) &&
      typeof ui.type === "string" &&
      (ui.type === "text" || ui.type === "password")
    ) {
      row.type = ui.type;
    }
    if (typeof ui.required === "boolean") row.required = ui.required;
    const requiredList = Array.isArray(schema.required) ? schema.required : [];
    if (requiredList.includes(name)) row.required = true;
    if ("default" in field) row.default = field.default;
    result.push(row);
  }
  return result;
}

export interface BuiltinCatalogRow {
  label: string;
  description: string;
  plugin_id: string;
  owner: string;
  form_kind: string;
  process_mode: string;
  config_schema: ChannelDescriptor["config_schema"];
  config_fields: CatalogConfigField[];
  defaults: Record<string, unknown>;
  availability: string;
  global_enabled: boolean;
  icon: string;
  doc_url: string;
}

export function builtinCatalogRow(key: BuiltinChannelKey): BuiltinCatalogRow {
  const descriptor = loadBuiltinDescriptor(key);
  return {
    label: descriptor.label.en || key,
    description: "",
    plugin_id: key,
    owner: "builtin",
    form_kind: "schema",
    process_mode: "in_process",
    config_schema: descriptor.config_schema,
    config_fields: configFields(
      descriptor.config_schema,
      descriptor.config_fields,
    ),
    defaults: channelConfigDefaults(descriptor.config_schema),
    availability: "",
    global_enabled: true,
    icon: "",
    doc_url: "https://qwenpaw.agentscope.io/docs/channels",
  };
}

export function builtinChannelCatalog(): Record<string, BuiltinCatalogRow> {
  const rows: Record<string, BuiltinCatalogRow> = {};
  for (const key of BUILTIN_CHANNEL_KEYS) rows[key] = builtinCatalogRow(key);
  return rows;
}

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

export function createBuiltinDriver(
  key: string,
  config: Record<string, unknown>,
  deps: CreateDriverDeps = {},
): ChannelDriver {
  const str = (name: string): string | undefined => {
    const value = config[name];
    return typeof value === "string" && value ? value : undefined;
  };
  if (key === "wechat") {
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
