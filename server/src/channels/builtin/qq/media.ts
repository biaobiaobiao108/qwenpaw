// Port of qq/media.py: native media upload paths for QQ (rich media
// for c2c/group, multipart file_image for guild/dm), attachment
// download, and confined local-file reads.
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import type { ContentPart } from "../../../channel-protocol/content-part.ts";
import { fileUrlToLocalPath } from "../../utils.ts";
import { QQDeliveryError } from "./errors.ts";
import { mediaPath, resolveSendPath } from "./formatting.ts";

type JsonObj = Record<string, unknown>;

export interface QqRawResponse {
  status: number;
  data: Buffer;
}

export interface QqMediaPlatform {
  request(
    method: string,
    url: string,
    opts?: {
      headers?: Record<string, string>;
      json?: JsonObj;
      form?: FormData;
    },
  ): Promise<QqRawResponse>;
  apiRequest(
    method: string,
    path: string,
    body?: JsonObj | null,
    opts?: { form?: FormData },
  ): Promise<JsonObj>;
  nextSeq(
    route: Record<string, string>,
    msgId: string | null,
    fallback: string,
  ): number;
}

const EXT_TYPE_MAP: Record<string, string> = {};
for (const ext of [".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp"]) {
  EXT_TYPE_MAP[ext] = "image";
}
for (const ext of [".mp4", ".avi", ".mov", ".mkv", ".webm", ".mpeg"]) {
  EXT_TYPE_MAP[ext] = "video";
}
for (const ext of [".mp3", ".wav", ".ogg", ".m4a", ".aac", ".wma"]) {
  EXT_TYPE_MAP[ext] = "audio";
}

function resolveAttachmentType(kind: string, fileName: string): string {
  if (!kind) {
    return EXT_TYPE_MAP[extname(fileName).toLowerCase()] ?? "file";
  }
  if (kind === "voice") return "audio";
  if (["image", "video", "audio", "file"].includes(kind)) return kind;
  const mime = kind.split(";")[0]?.trim().toLowerCase() ?? "";
  for (const prefix of ["image/", "video/", "audio/"]) {
    if (mime.startsWith(prefix)) return prefix.slice(0, -1);
  }
  return "file";
}

function contentTypeToMediaType(
  contentType: string,
  sourcePath = "",
): number | null {
  if (
    sourcePath &&
    [".amr", ".silk", ".slk"].includes(extname(sourcePath).toLowerCase())
  ) {
    return 3;
  }
  const map: Record<string, number> = {
    image: 1,
    video: 2,
    audio: 4,
    file: 4,
  };
  return map[contentType] ?? null;
}

function partValue(part: ContentPart, key: string): string {
  const v = (part as unknown as JsonObj)[key];
  return typeof v === "string" ? v : v == null ? "" : String(v);
}

function resolveMediaUrlAndPath(
  part: ContentPart,
): [string | null, string | null] {
  const kind = part.type;
  const key = kind === "audio" ? "data" : `${kind}_url`;
  const raw = partValue(part, key);
  if (!["image", "video", "audio", "file"].includes(kind) || !raw) {
    return [null, null];
  }
  if (raw.startsWith("file://")) {
    const local = fileUrlToLocalPath(raw) ?? raw;
    return [null, isFile(local) ? local : null];
  }
  if (raw.startsWith("http://") || raw.startsWith("https://")) {
    return [raw, null];
  }
  return isFile(raw) ? [null, raw] : [raw, null];
}

function isFile(p: string): boolean {
  try {
    return existsSync(p) && statSync(p).isFile();
  } catch {
    return false;
  }
}

function makeContentPart(
  resolvedType: string,
  localPath: string,
  fileName: string,
): ContentPart | null {
  if (resolvedType === "audio") {
    return { type: "audio", data: localPath };
  }
  if (resolvedType === "image") {
    return { type: "image", image_url: localPath };
  }
  if (resolvedType === "video") {
    return { type: "video", video_url: localPath };
  }
  if (resolvedType === "file") {
    return { type: "file", file_url: localPath, filename: fileName };
  }
  return null;
}

const DATA_URL_MAX_BYTES = 50 * 1024 * 1024;
const SUFFIX_BY_MIME: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/ogg": ".ogg",
  "video/mp4": ".mp4",
  "audio/mp4": ".m4a",
  "application/pdf": ".pdf",
  "text/plain": ".txt",
};

/** parse_data_url port: strict base64 data URL -> bytes + suffix. */
export function parseDataUrlBytes(value: string): {
  data: Buffer;
  suffix: string;
} {
  if (!value.startsWith("data:")) {
    throw new Error("data URL is missing a payload");
  }
  const comma = value.indexOf(",");
  if (comma === -1) throw new Error("data URL is missing a payload");
  const headerParts = value
    .slice(5, comma)
    .split(";")
    .map((p) => p.trim().toLowerCase());
  const mediaType = headerParts[0] || "application/octet-stream";
  if (!headerParts.slice(1).includes("base64")) {
    throw new Error("data URL is not Base64 encoded");
  }
  const compact = value.slice(comma + 1).replace(/\s+/g, "");
  if (!compact) throw new Error("data URL has an empty Base64 payload");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact) || compact.length % 4 !== 0) {
    throw new Error("data URL contains invalid Base64");
  }
  let estimated = Math.floor((compact.length * 3) / 4);
  if (compact.endsWith("=")) estimated -= 1;
  if (compact.endsWith("==")) estimated -= 1;
  if (estimated > DATA_URL_MAX_BYTES) {
    throw new Error("data URL exceeds the size limit");
  }
  const data = Buffer.from(compact, "base64");
  if (data.length > DATA_URL_MAX_BYTES) {
    throw new Error("data URL exceeds the size limit");
  }
  return { data, suffix: SUFFIX_BY_MIME[mediaType] ?? ".bin" };
}

function expandUser(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return join(homedir(), p.slice(2));
  }
  return p;
}

/** Resolve symlinks for the existing prefix (Path.resolve parity). */
function resolveReal(p: string): string {
  const abs = resolve(expandUser(p));
  try {
    return realpathSync(abs);
  } catch {
    const parent = dirname(abs);
    if (parent === abs) return abs;
    return join(resolveReal(parent), basename(abs));
  }
}

export class QQMedia {
  private readonly platform: QqMediaPlatform;
  private readonly directory: string;
  private readonly root: string;

  constructor(
    platform: QqMediaPlatform,
    config: {
      media_dir?: string | null | undefined;
      workspace_dir?: string | null | undefined;
    },
  ) {
    this.platform = platform;
    const workspace = config.workspace_dir || undefined;
    const working =
      workspace ?? process.env.QWENPAW_WORKING_DIR ?? process.cwd();
    const fallback = workspace
      ? join(working, "media")
      : join(working, "media", "qq");
    this.directory = resolveReal(config.media_dir || fallback);
    this.root = workspace ? resolveReal(workspace) : this.directory;
  }

  mediaDir(): string {
    return this.directory;
  }

  private safePath(value: string, exists = true): string {
    const path = resolveReal(value);
    if (!(path === this.root || path.startsWith(this.root + sep))) {
      throw new QQDeliveryError("MEDIA_PATH_UNAUTHORIZED");
    }
    if (exists && !isFile(path)) {
      throw new QQDeliveryError("MEDIA_FILE_NOT_FOUND");
    }
    return path;
  }

  private readFile(value: string): Buffer {
    const path = this.safePath(value);
    // Refuse a replaced final symlink (O_NOFOLLOW); intermediate
    // components are containment-checked by safePath's realpath.
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    const fd = openSync(path, flags);
    try {
      const st = lstatSync(path);
      if (!st.isFile()) throw new Error("not a regular file");
      return readFileSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  private async download(
    url: string,
    filename: string,
  ): Promise<string | null> {
    const name = filename ? basename(filename.replace(/\\/g, "/")) : "";
    if (!name || name === "." || name === "..") {
      return null;
    }
    try {
      const directory = this.safePath(this.directory, false);
      mkdirSync(directory, { recursive: true });
      const target = join(directory, name);
      this.safePath(target, false);
      const res = await this.platform.request("GET", url);
      if (res.status !== 200) {
        console.warn(`QQ attachment download failed: HTTP ${res.status}`);
        return null;
      }
      this.safePath(directory, false);
      this.safePath(target, false);
      const temporary = join(
        directory,
        `.qq-download-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e9)}`,
      );
      try {
        writeFileSync(temporary, res.data);
        renameSync(temporary, target);
      } finally {
        try {
          unlinkSync(temporary);
        } catch {
          // Renamed or never written.
        }
      }
      return target;
    } catch (exc) {
      console.warn(
        `QQ attachment download failed (${exc instanceof Error ? exc.name : typeof exc})`,
      );
      return null;
    }
  }

  async parseAttachments(attachments: unknown): Promise<ContentPart[]> {
    const parts: ContentPart[] = [];
    if (!Array.isArray(attachments)) return parts;
    for (const raw of attachments) {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        continue;
      }
      const attachment = raw as JsonObj;
      let url = typeof attachment.url === "string" ? attachment.url : "";
      let filename =
        typeof attachment.filename === "string" ? attachment.filename : "";
      const kind =
        typeof attachment.content_type === "string"
          ? attachment.content_type
          : typeof attachment.type === "string"
            ? attachment.type
            : "";
      const voice =
        kind === "voice" ||
        [".amr", ".silk", ".slk"].includes(extname(filename).toLowerCase());
      if (voice && attachment.asr_refer_text) {
        parts.push({ type: "text", text: String(attachment.asr_refer_text) });
        continue;
      }
      if (voice && attachment.voice_wav_url) {
        url = String(attachment.voice_wav_url);
        const idx = filename.lastIndexOf(".");
        filename = `${idx >= 0 ? filename.slice(0, idx) : filename}.wav`;
      }
      if (!url) continue;
      const path = await this.download(url, filename);
      if (path) {
        const part = makeContentPart(
          resolveAttachmentType(kind, filename),
          path,
          filename,
        );
        if (part) parts.push(part);
      }
    }
    return parts;
  }

  async send(
    route: Record<string, string>,
    part: ContentPart,
    opts: { reply?: boolean; inline?: boolean } = {},
  ): Promise<JsonObj> {
    const kind = part.type;
    if (!["image", "video", "audio", "file"].includes(kind)) {
      throw new QQDeliveryError("MEDIA_TYPE_UNSUPPORTED");
    }
    const [rawUrl, rawLocal] = resolveMediaUrlAndPath(part);
    if (!rawUrl && !rawLocal) {
      throw new QQDeliveryError("MEDIA_FILE_NOT_FOUND");
    }
    const url = rawUrl;
    let local = rawLocal ? this.safePath(rawLocal) : null;
    if (url && !url.startsWith("data:")) {
      let parsed: URL | null;
      try {
        parsed = new URL(url);
      } catch {
        parsed = null;
      }
      if (
        !parsed ||
        !["http:", "https:"].includes(parsed.protocol) ||
        !parsed.host
      ) {
        throw new QQDeliveryError("MEDIA_FILE_NOT_FOUND");
      }
    }
    const messageType = route.message_type ?? "";
    const msgId = opts.reply ? (route.message_id ?? null) : null;
    if (messageType === "c2c" || messageType === "group") {
      return this.sendRich(
        route,
        kind,
        url,
        local,
        msgId,
        opts.inline ?? false,
      );
    }
    if (
      (messageType !== "guild" && messageType !== "dm") ||
      (kind !== "image" && kind !== "video")
    ) {
      throw new QQDeliveryError("MEDIA_TYPE_UNSUPPORTED");
    }
    const [path] = resolveSendPath(
      messageType,
      route.sender_id,
      route.channel_id,
      route.group_openid,
      route.guild_id,
    );
    if (url && !url.startsWith("data:")) {
      const body: JsonObj = { image: url };
      if (msgId) body.msg_id = msgId;
      const result = await this.platform.apiRequest("POST", path, body);
      return result;
    }
    let temporary: string | null = null;
    try {
      let filename: string;
      if (url) {
        const parsed = parseDataUrlBytes(url);
        const directory = this.safePath(this.directory, false);
        mkdirSync(directory, { recursive: true });
        temporary = join(
          directory,
          `qq-media-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e9)}${parsed.suffix}`,
        );
        writeFileSync(temporary, parsed.data);
        local = temporary;
        filename = `image${parsed.suffix}`;
      } else {
        filename = basename(local as string);
      }
      const content = this.readFile(local as string);
      const form = new FormData();
      if (msgId) form.append("msg_id", msgId);
      form.append("file_image", new File([new Uint8Array(content)], filename));
      const result = await this.platform.apiRequest("POST", path, null, {
        form,
      });
      return result;
    } catch (exc) {
      if (exc instanceof QQDeliveryError) throw exc;
      throw new QQDeliveryError("MEDIA_DATA_INVALID");
    } finally {
      if (temporary) {
        try {
          unlinkSync(temporary);
        } catch {
          // Already removed.
        }
      }
    }
  }

  private async sendRich(
    route: Record<string, string>,
    kind: string,
    url: string | null,
    local: string | null,
    msgId: string | null,
    inline: boolean,
  ): Promise<JsonObj> {
    const mediaType = contentTypeToMediaType(kind, url || local || "");
    const messageType = route.message_type ?? "";
    if (messageType === "group" && mediaType === 4) {
      throw new QQDeliveryError("MEDIA_TYPE_UNSUPPORTED");
    }
    const target = messageType === "c2c" ? route.sender_id : route.group_openid;
    if (!target || target === "unknown") {
      throw new QQDeliveryError("OUTBOUND_TARGET_UNKNOWN");
    }
    const body: JsonObj = { file_type: mediaType, srv_send_msg: false };
    let filename: string;
    try {
      if (local) {
        const content = this.readFile(local);
        filename = basename(local);
        body.file_data = content.toString("base64");
        body.file_name = filename;
      } else if (url && url.startsWith("data:")) {
        const parsed = parseDataUrlBytes(url);
        filename = `file${parsed.suffix}`;
        body.file_data = parsed.data.toString("base64");
        body.file_name = filename;
      } else {
        filename = basename((url ?? "").split("?")[0] ?? "");
        body.url = url;
      }
    } catch (exc) {
      if (exc instanceof QQDeliveryError) throw exc;
      throw new QQDeliveryError("MEDIA_DATA_INVALID");
    }
    let uploaded: JsonObj;
    try {
      const uploadPath = mediaPath(messageType, target, "files");
      uploaded = await this.platform.apiRequest(
        "POST",
        uploadPath as string,
        body,
      );
    } catch (exc) {
      if (exc instanceof QQDeliveryError) {
        console.warn(`QQ ${kind} upload failed: reason=${exc.reasonCode}`);
      }
      throw exc;
    }
    const fileInfo = uploaded.file_info;
    if (typeof fileInfo !== "string" || !fileInfo) {
      throw new QQDeliveryError("MEDIA_UPLOAD_INVALID_RECEIPT", {
        sideEffectPossible: true,
      });
    }
    const outgoing: JsonObj = {
      msg_type: 7,
      media: { file_info: fileInfo },
      msg_seq: this.platform.nextSeq(route, msgId, `${messageType}_media`),
    };
    if (filename && !inline) outgoing.content = filename;
    if (msgId) outgoing.msg_id = msgId;
    const sendPath = mediaPath(messageType, target, "messages");
    const result = await this.platform.apiRequest(
      "POST",
      sendPath as string,
      outgoing,
    );
    return result;
  }
}
