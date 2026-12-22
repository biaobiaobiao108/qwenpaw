// Port of qq/formatting.py: route resolution, session ids, and the
// URL-sanitizing text fallbacks for QQ's plain/markdown modes.
import { QQApiError } from "./errors.ts";

const URL_PATTERN = /https?:\/\/[^\s]+|www\.[^\s]+/gi;
const BARE_DOMAIN_PATTERN =
  /https?:\/\/[^\s]+|www\.[^\s]+|\b[\w][\w.-]*\.(?:com|cn|org|net|edu|gov|io|co|cc|tv|me|info|biz|app|dev|top|xyz|site|vip|shop|tech|club|pro|live|mobi|asia|wiki)(?:\.[a-z]{2,3})?\b(?:\/[^\s]*)?/gi;

export const IMAGE_TAG_PATTERN = /\[Image: (https?:\/\/[^\]]+)\]/gi;

const MEDIA_PATH_PREFIX: Record<string, string> = {
  c2c: "/v2/users",
  group: "/v2/groups",
};

export function sanitizeQqText(text: string): [string, boolean] {
  if (!text) return ["", false];
  let changed = false;
  const sanitized = text.replace(URL_PATTERN, () => {
    changed = true;
    return "[链接已省略]";
  });
  return [sanitized, changed];
}

export function aggressiveSanitizeQqText(text: string): [string, boolean] {
  if (!text) return ["", false];
  let changed = false;
  const sanitized = text.replace(BARE_DOMAIN_PATTERN, () => {
    changed = true;
    return "[链接已省略]";
  });
  return [sanitized, changed];
}

function payloadText(data: unknown): string {
  try {
    return JSON.stringify(data).toLowerCase();
  } catch {
    return String(data).toLowerCase();
  }
}

export function isUrlContentError(exc: unknown): boolean {
  if (!(exc instanceof QQApiError)) return false;
  const text = payloadText(exc.data);
  return (
    text.includes("304003") ||
    text.includes("40034028") ||
    text.includes("不允许包含url")
  );
}

export function shouldPlaintextFallbackFromMarkdown(exc: unknown): boolean {
  if (!(exc instanceof QQApiError)) return false;
  if (exc.status < 400 || exc.status >= 500) return false;
  const text = payloadText(exc.data);
  return (
    text.includes("markdown") ||
    text.includes("msg_type") ||
    text.includes("msg type") ||
    text.includes("message type") ||
    text.includes("50056") ||
    text.includes("不允许发送原生 markdown") ||
    text.includes("40034012")
  );
}

export function asBool(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
  }
  return Boolean(value);
}

export function mediaPath(
  messageType: string,
  openid: string,
  suffix: string,
): string | null {
  const prefix = MEDIA_PATH_PREFIX[messageType];
  if (!prefix) return null;
  return `${prefix}/${openid}/${suffix}`;
}

export function resolveSendPath(
  messageType: string,
  senderId: string | null | undefined,
  channelId: string | null | undefined,
  groupOpenid: string | null | undefined,
  guildId?: string | null,
): [string, boolean, string] {
  if (messageType === "dm") {
    if (!guildId) throw new Error("QQ guild DM route requires guild_id");
    return [`/dms/${guildId}/messages`, false, ""];
  }
  if (messageType === "group") {
    if (!groupOpenid) throw new Error("QQ group route requires group_openid");
    return [`/v2/groups/${groupOpenid}/messages`, true, "group"];
  }
  if (messageType === "guild") {
    if (!channelId) throw new Error("QQ guild route requires channel_id");
    return [`/channels/${channelId}/messages`, false, ""];
  }
  if (messageType === "c2c") {
    if (!senderId) throw new Error("QQ C2C route requires user_openid");
    return [`/v2/users/${senderId}/messages`, true, "c2c"];
  }
  throw new Error(`Unsupported QQ message_type: ${messageType}`);
}

export function resolveSessionId(
  senderId: string,
  channelMeta: Record<string, unknown> | null = null,
): string {
  const meta = channelMeta ?? {};
  const messageType = String(meta.message_type ?? "c2c");
  if (messageType === "group") {
    return `qq:group:${String(meta.group_openid ?? "unknown")}`;
  }
  if (messageType === "guild") {
    return `qq:guild:${String(meta.channel_id ?? "unknown")}`;
  }
  if (messageType === "dm") {
    return `qq:dm:${String(meta.guild_id ?? "unknown")}`;
  }
  return `qq:c2c:${senderId || "unknown"}`;
}

export interface QqHandleRoute {
  message_type: string;
  sender_id?: string;
  group_openid?: string;
  channel_id?: string;
  guild_id?: string;
}

export function routeMetaFromHandle(
  toHandle: string,
): QqHandleRoute | Record<string, never> {
  const handle = (toHandle ?? "").trim();
  const routes: [string, string, keyof QqHandleRoute][] = [
    ["qq:c2c:", "c2c", "sender_id"],
    ["qq:group:", "group", "group_openid"],
    ["qq:guild:", "guild", "channel_id"],
    ["qq:dm:", "dm", "guild_id"],
    ["qq:", "c2c", "sender_id"],
    ["group:", "group", "group_openid"],
    ["channel:", "guild", "channel_id"],
  ];
  for (const [prefix, messageType, targetKey] of routes) {
    if (handle.startsWith(prefix)) {
      const target = handle.slice(prefix.length);
      if (target === "unknown") return { message_type: messageType };
      return {
        message_type: messageType,
        [targetKey]: target,
      } as QqHandleRoute;
    }
  }
  return {};
}

type JsonObj = Record<string, unknown>;

export function findQuotedElement(d: JsonObj): JsonObj | null {
  const msgElements = d.msg_elements;
  if (!Array.isArray(msgElements) || msgElements.length === 0) return null;
  const sceneExtRaw = d.message_scene;
  const sceneExt =
    typeof sceneExtRaw === "object" && sceneExtRaw !== null
      ? ((sceneExtRaw as JsonObj).ext as unknown)
      : undefined;
  let refIdx = "";
  let ownIdx = "";
  if (Array.isArray(sceneExt)) {
    for (const entry of sceneExt) {
      if (typeof entry === "string") {
        if (entry.startsWith("ref_msg_idx=")) {
          refIdx = entry.slice("ref_msg_idx=".length);
        } else if (entry.startsWith("msg_idx=")) {
          ownIdx = entry.slice("msg_idx=".length);
        }
      }
    }
  }
  if (!refIdx) return null;
  const isObj = (v: unknown): v is JsonObj =>
    typeof v === "object" && v !== null && !Array.isArray(v);
  for (const elem of msgElements) {
    if (isObj(elem) && elem.msg_idx === refIdx) return elem;
  }
  for (const elem of msgElements) {
    if (!isObj(elem)) continue;
    const elemIdx = elem.msg_idx ?? "";
    if (elemIdx && elemIdx !== ownIdx) return elem;
  }
  return null;
}
