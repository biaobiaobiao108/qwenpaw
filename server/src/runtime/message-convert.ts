// Port of runtime/message_convert.py plus the load-bearing helper
// from _compat/message.py (_ensure_url_scheme). AgentScope Msg is
// the TS type in agentscope/message.ts.
import { resolve } from "node:path";
import { msgText, type ContentBlock, type Msg } from "../agentscope/message.ts";

export const EXTERNAL_USER_QUERY_MESSAGE_TAG = "external_user_query";
export const MESSAGE_TAG_KEY = "qwenpaw_tag";
export const USER_CONTENT_KEY = "qwenpaw_original_user_content";

export function ensureUrlScheme(url: string): string {
  // Prepend file:// for absolute local paths; unquote first so
  // percent-encoded names resolve to the real file on disk.
  const isUnc = url.startsWith("\\\\");
  const isDrive =
    url.length >= 3 && url[1] === ":" && (url[2] === "/" || url[2] === "\\");
  if (!url.startsWith("/") && !url.startsWith("~") && !isDrive && !isUnc) {
    return url;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(url);
  } catch {
    decoded = url;
  }
  let resolved: string;
  if (isUnc) {
    resolved = decoded;
  } else if (isDrive) {
    resolved = decoded;
  } else {
    resolved = resolve(decoded.replace(/^~/, process.env.HOME ?? "~"));
  }
  resolved = resolved.replace(/\\/g, "/").replace(/#/g, "%23");
  if (resolved.startsWith("//")) {
    return `file://${resolved.replace(/^\/+/, "")}`;
  }
  if (!resolved.startsWith("/")) resolved = `/${resolved}`;
  return `file://${resolved}`;
}

export interface RequestContentPart {
  type?: string | { value: string };
  text?: string | null;
  image_url?: string | null;
  audio_url?: string | null;
  video_url?: string | null;
  data?: string | null;
  url?: string | null;
  file_url?: string | null;
  file_name?: string | null;
  [key: string]: unknown;
}

function dumpPart(part: RequestContentPart): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(part)) {
    if (value === undefined || value === null) continue;
    out[key] =
      typeof value === "object" && value !== null && "value" in value
        ? (value as { value: unknown }).value
        : value;
  }
  return out;
}

export function requestMessageMetadata(
  role: string,
  metadata: Record<string, unknown> | null | undefined,
  content: RequestContentPart[],
  defaultTag: string = EXTERNAL_USER_QUERY_MESSAGE_TAG,
): Record<string, unknown> {
  if (role !== "user") return {};
  const result: Record<string, unknown> = { ...(metadata ?? {}) };
  // Never trust a client-supplied transcript override.
  delete result[USER_CONTENT_KEY];
  delete result["qwenpaw_turn_state"];
  const hasFile = content.some(
    (part) => enumStr(part.type) === "file" && Boolean(part.file_url),
  );
  if (hasFile) {
    result[USER_CONTENT_KEY] = content.map(dumpPart);
  }
  result[MESSAGE_TAG_KEY] = defaultTag;
  return result;
}

export function mediaTypeToBlockType(
  mediaType: string | null | undefined,
): string {
  if (!mediaType) return "data";
  const major = mediaType.split("/", 1)[0];
  if (major === "image" || major === "video" || major === "audio") {
    return major;
  }
  return "data";
}

export function getLastUserText(
  msgs: Array<Msg & { getTextContent?: () => string | null }>,
): string | null {
  if (msgs.length === 0) return null;
  const last = msgs[msgs.length - 1] as
    (Msg & { getTextContent?: () => string | null }) | undefined;
  if (last && typeof last.getTextContent === "function") {
    return last.getTextContent();
  }
  if (last) {
    const text = msgText(last as Msg);
    return text ? text : null;
  }
  return null;
}

function enumStr(value: unknown): string {
  if (typeof value === "object" && value !== null && "value" in value) {
    return String((value as { value: unknown }).value ?? "");
  }
  return String(value ?? "");
}

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".avi": "video/x-msvideo",
  ".mkv": "video/x-matroska",
};

export function guessMimeType(urlPath: string): string | null {
  const dot = urlPath.lastIndexOf(".");
  if (dot < 0) return null;
  const ext = urlPath.slice(dot).toLowerCase();
  return MIME_BY_EXT[ext] ?? null;
}

const MEDIA_TYPES: Record<string, string> = {
  image: "image",
  audio: "audio",
  video: "video",
};

export interface RequestMessageLike {
  id?: string;
  role?: unknown;
  content?: RequestContentPart[] | null;
  metadata?: Record<string, unknown> | null;
}

export function requestInputToMsgs(
  inputList: RequestMessageLike[],
  defaultTag: string = EXTERNAL_USER_QUERY_MESSAGE_TAG,
): Msg[] {
  const out: Msg[] = [];
  for (const m of inputList) {
    let role = enumStr(m.role) || "user";
    if (role === "tool") role = "assistant";
    const content = m.content ?? [];
    const blocks: ContentBlock[] = [];
    for (const c of content) {
      const ctype = enumStr(c.type);
      if (ctype === "text") {
        const text = c.text ?? "";
        if (text) blocks.push({ type: "text", text });
      } else if (ctype in MEDIA_TYPES) {
        const mediaKind = MEDIA_TYPES[ctype] as string;
        const url =
          c.image_url ??
          c.audio_url ??
          c.video_url ??
          (ctype === "audio" ? c.data : undefined) ??
          c.url;
        if (url) {
          const ensured = ensureUrlScheme(String(url));
          let urlPath: string;
          try {
            urlPath = new URL(ensured).pathname;
          } catch {
            urlPath = ensured;
          }
          const guessed = guessMimeType(urlPath);
          const mediaType =
            guessed !== null && guessed.startsWith(`${mediaKind}/`)
              ? guessed
              : `${mediaKind}/${ctype === "image" ? "jpeg" : "mpeg"}`;
          blocks.push({
            type: mediaKind as "image" | "audio" | "video",
            source: { type: "url", url: ensured, media_type: mediaType },
          } as ContentBlock);
        }
      } else if (ctype === "file") {
        const url = c.file_url ?? c.url;
        if (url) {
          const block: Record<string, unknown> = {
            type: "file",
            source: {
              type: "url",
              url: ensureUrlScheme(String(url)),
              media_type: "application/octet-stream",
            },
          };
          if (c.file_name) block["filename"] = c.file_name;
          blocks.push(block as unknown as ContentBlock);
        }
      }
    }
    if (blocks.length === 0) continue;
    out.push({
      id: m.id ?? `msg-${crypto.randomUUID()}`,
      role: role as Msg["role"],
      content: blocks,
      name: role,
      metadata: requestMessageMetadata(
        role,
        m.metadata ?? null,
        content,
        defaultTag,
      ),
    } as Msg);
  }
  return out;
}
