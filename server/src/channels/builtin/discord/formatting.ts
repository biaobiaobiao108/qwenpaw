// Port of discord/formatting.py: pure routing, attachment
// classification, and code-fence-aware text chunking for Discord's
// 2000-character message limit.

const FENCE_RE = /^(`{3,}|~{3,})/;

const MIME_BY_EXTENSION: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".opus": "audio/opus",
};

export interface AttachmentLike {
  content_type?: string | null;
  filename?: string;
}

/** Classify a Discord attachment as image/video/audio/file.
 * Priority: attachment content_type > filename MIME guess > file. */
export function classifyAttachment(attachment: AttachmentLike): string {
  let mime = (attachment.content_type ?? "").toLowerCase();
  if (!mime && attachment.filename) {
    const dot = attachment.filename.lastIndexOf(".");
    const ext = dot >= 0 ? attachment.filename.slice(dot).toLowerCase() : "";
    mime = MIME_BY_EXTENSION[ext] ?? "";
  }
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  return "file";
}

/** Split text into chunks that fit Discord's message limit. Splits at
 * newline boundaries; a chunk ending inside an open code fence gets a
 * closing fence appended and the next chunk a matching opener. */
export function chunkText(text: string, maxLen = 2000): string[] {
  if (text.length <= maxLen) return [text];
  const closingFence = "\n```";
  const chunks: string[] = [];
  let current: string[] = [];
  let currentLen = 0;
  let fenceOpen = "";

  const flush = (): void => {
    let body = current.join("");
    if (body.endsWith("\n")) body = body.slice(0, -1);
    current = [];
    currentLen = 0;
    if (fenceOpen) {
      body += closingFence;
      const reopener = `${fenceOpen}\n`;
      current.push(reopener);
      currentLen = reopener.length;
    }
    chunks.push(body);
  };

  for (let rawLine of text.split("\n")) {
    const stripped = rawLine.trim();
    let nextFenceOpen = fenceOpen;
    if (FENCE_RE.test(stripped)) {
      nextFenceOpen = fenceOpen ? "" : stripped;
    }
    const lineLen = Math.max(1, rawLine.length);
    const reserved = nextFenceOpen ? closingFence.length : 0;
    if (current.length > 0 && currentLen + lineLen + reserved > maxLen) {
      flush();
    }
    const available = maxLen - currentLen - reserved;
    if (rawLine.length > available) {
      if (current.length > 0 && fenceOpen && nextFenceOpen && available > 0) {
        // Only the reopened fence is buffered here.
        let start = 0;
        while (rawLine.length - start > available) {
          const end = start + available;
          current.push(rawLine.slice(start, end));
          flush();
          start = end;
        }
        rawLine = rawLine.slice(start);
      } else {
        // Hard-split plain text or a fence that cannot fit.
        current = [];
        currentLen = 0;
        for (let s = 0; s < rawLine.length; s += maxLen) {
          chunks.push(rawLine.slice(s, s + maxLen));
        }
        fenceOpen = nextFenceOpen;
        continue;
      }
    }
    fenceOpen = nextFenceOpen;
    const lineWithNl = `${rawLine}\n`;
    current.push(lineWithNl);
    currentLen += lineWithNl.length;
  }
  if (current.length > 0) {
    chunks.push(current.join("").replace(/\n+$/, ""));
  }
  return chunks.filter((c) => c.trim());
}

/** Parse a handle `discord:ch:<channel_id>` / `discord:dm:<user_id>`
 * into a send route. */
export function routeFromHandle(
  toHandle: string,
): { channel_id: string } | { user_id: string } | Record<string, never> {
  const parts = (toHandle ?? "").split(":");
  if (parts.length >= 3 && parts[0] === "discord") {
    const kind = parts[1] as string;
    const ident = parts[2] as string;
    if (kind === "ch") return { channel_id: ident };
    if (kind === "dm") return { user_id: ident };
  }
  return {};
}

export interface SessionMetaLike {
  user_id?: string | null | undefined;
  channel_id?: string | null | undefined;
  is_dm?: string | boolean | null | undefined;
}

/** Session id for a Discord inbound event. */
export function resolveSessionId(
  senderId: string,
  meta: SessionMetaLike = {},
): string {
  const userId =
    typeof meta.user_id === "string" && meta.user_id ? meta.user_id : senderId;
  if (meta.is_dm === true || meta.is_dm === "true" || !meta.channel_id) {
    return `discord:dm:${userId}`;
  }
  return `discord:ch:${meta.channel_id}`;
}

export function buildStreamDisplayText(
  streamType: string,
  text: string,
  prefix = "",
): string {
  let out = text;
  if (streamType === "reasoning" && out) out = `💭 ${out}`;
  return prefix && out ? `${prefix}  ${out}` : out;
}
