// Port of agents/utils/message_processing.py (media block
// processing) and the download helpers in file_handling.py.
// Remote downloads use fetch instead of Python's curl/wget
// subprocess; the empty-file and magic-suffix rules are kept.
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import type { ContentBlock, Msg } from "../../agentscope/message.ts";
import { fileUrlToLocalPath } from "../../channels/utils.ts";
import { pythonResolve } from "../../services/project-directory.ts";
import { freezeLocalImages } from "./image-freezing.ts";

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

export class EmptyLocalFileError extends Error {
  readonly code = "FILE_EMPTY";
  constructor(path: string, message?: string) {
    super(message ?? `Local file is empty: ${path}`);
    this.name = "EmptyLocalFileError";
  }
}

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
}

export async function downloadFileFromBase64(args: {
  data: string;
  filename?: string | null;
  downloadDir: string;
}): Promise<string> {
  const content = Buffer.from(args.data, "base64");
  const hash = createHash("md5").update(content).digest("hex");
  ensureDir(args.downloadDir);
  const filename = args.filename || `file_${hash}`;
  const localPath = join(args.downloadDir, filename);
  writeFileSync(localPath, content, { mode: 0o644 });
  return localPath;
}

const MAGIC_SUFFIX: Array<[Buffer, string]> = [
  [Buffer.from("%PDF"), ".pdf"],
  [Buffer.from([0x50, 0x4b, 0x03, 0x04]), ".zip"],
  [Buffer.from([0x50, 0x4b, 0x05, 0x06]), ".zip"],
  [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ".png"],
  [Buffer.from([0xff, 0xd8, 0xff]), ".jpg"],
  [Buffer.from("GIF87a"), ".gif"],
  [Buffer.from("GIF89a"), ".gif"],
  [Buffer.from([0xd0, 0xcf, 0x11, 0xe0]), ".doc"],
  [Buffer.from("RIFF"), ".webp"],
];

function guessSuffixFromContent(data: Buffer): string | null {
  const head = data.subarray(0, 32);
  for (const [magic, suffix] of MAGIC_SUFFIX) {
    if (
      head.length >= magic.length &&
      head.subarray(0, magic.length).equals(magic)
    ) {
      return suffix;
    }
  }
  return null;
}

const CONTENT_TYPE_SUFFIX: Record<string, string> = {
  "application/pdf": ".pdf",
  "application/zip": ".zip",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "application/msword": ".doc",
};

// file_handling._resolve_local_path: file:// URLs and plain
// existing paths resolve locally; anything else is remote (null).
export function resolveLocalPath(url: string): string | null {
  let parsed!: URL | null;
  try {
    parsed = new URL(url);
  } catch {
    parsed = null;
  }
  if (parsed && parsed.protocol === "file:") {
    const localPath = fileUrlToLocalPath(url);
    if (!localPath) return null;
    if (!existsSync(localPath)) {
      throw new Error(`Local file not found: ${localPath}`);
    }
    const info = statSync(localPath);
    if (info.isFile() && info.size === 0) {
      throw new EmptyLocalFileError(localPath);
    }
    return pythonResolve(localPath);
  }
  if (
    !parsed ||
    (parsed.protocol !== "http:" && parsed.protocol !== "https:")
  ) {
    // Plain path (no scheme): Python accepts existing paths.
    const expanded = url.startsWith("~/")
      ? join(process.env.HOME ?? "", url.slice(2))
      : url === "~"
        ? (process.env.HOME ?? "")
        : url;
    if (existsSync(expanded)) {
      const info = statSync(expanded);
      if (info.isFile() && info.size === 0) {
        throw new EmptyLocalFileError(expanded);
      }
      return pythonResolve(expanded);
    }
  }
  return null;
}

export async function downloadFileFromUrl(args: {
  url: string;
  filename?: string | null;
  downloadDir: string;
  fetchFn?: typeof fetch;
}): Promise<string> {
  const local = resolveLocalPath(args.url);
  if (local !== null) return local;
  ensureDir(args.downloadDir);
  let filename = args.filename || null;
  if (!filename) {
    let urlFilename!: string;
    try {
      urlFilename = basename(new URL(args.url).pathname);
    } catch {
      urlFilename = basename(args.url);
    }
    filename =
      urlFilename || `file_${createHash("md5").update(args.url).digest("hex")}`;
  }
  const fetchFn = args.fetchFn ?? fetch;
  const res = await fetchFn(args.url);
  if (!res.ok) {
    throw new Error(
      `Failed to download file from URL ${args.url}: HTTP ${res.status}`,
    );
  }
  const data = Buffer.from(await res.arrayBuffer());
  if (data.length === 0) {
    throw new EmptyLocalFileError(args.url, "Downloaded file is empty");
  }
  let localPath = join(args.downloadDir, filename);
  if (extname(filename) === ".file") {
    const contentType =
      (res.headers.get("content-type") ?? "").split(";")[0] ??
      "".trim().toLowerCase();
    const realSuffix =
      CONTENT_TYPE_SUFFIX[contentType] ?? guessSuffixFromContent(data);
    if (realSuffix) {
      localPath = join(
        args.downloadDir,
        `${filename.slice(0, -".file".length)}${realSuffix}`,
      );
    }
  }
  const created = !existsSync(localPath);
  writeFileSync(localPath, data, { mode: created ? 0o644 : undefined });
  return pythonResolve(localPath);
}

export function mediaTypeFromPath(path: string): string {
  const ext = extname(path).toLowerCase();
  const map: Record<string, string> = {
    ".amr": "audio/amr",
    ".wav": "audio/wav",
    ".mp3": "audio/mp3",
    ".opus": "audio/opus",
    ".ogg": "audio/ogg",
    ".flac": "audio/flac",
    ".m4a": "audio/mp4",
    ".aac": "audio/aac",
  };
  return map[ext] ?? "audio/octet-stream";
}

const FORMATTER_SUPPORTED_AUDIO_EXTS = new Set([".wav", ".mp3"]);
const AMR_EXTENSIONS = new Set([".amr", ".amr-wb"]);
const AMR_FFMPEG_PROBE_PARAMS = [
  "-analyzeduration",
  "200M",
  "-probesize",
  "200M",
];

export async function convertAudioToWavDefault(
  srcPath: string,
): Promise<string | null> {
  const ext = extname(srcPath).toLowerCase();
  if (FORMATTER_SUPPORTED_AUDIO_EXTS.has(ext)) return null;
  const ffmpeg = Bun.which("ffmpeg");
  if (!ffmpeg) {
    console.warn(
      `ffmpeg not found; cannot convert ${ext} audio to wav. Install ffmpeg to enable audio format conversion.`,
    );
    return null;
  }
  const srcDir = dirname(srcPath) || ".";
  const dstPath = join(srcDir, `${randomUUID()}.wav`);
  const amrExtra = AMR_EXTENSIONS.has(ext) ? AMR_FFMPEG_PROBE_PARAMS : [];
  const proc = Bun.spawn(
    [
      ffmpeg,
      "-y",
      "-loglevel",
      "error",
      ...amrExtra,
      "-i",
      srcPath,
      "-acodec",
      "pcm_s16le",
      "-ar",
      "16000",
      "-ac",
      "1",
      dstPath,
    ],
    { stdout: "ignore", stderr: "pipe" },
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolveTimeout) => {
    timer = setTimeout(() => {
      proc.kill();
      resolveTimeout("timeout");
    }, 30_000);
  });
  const exited = await Promise.race([
    proc.exited.then((code) => ({ code })),
    timeout.then(() => "timeout" as const),
  ]);
  if (timer) clearTimeout(timer);
  if (exited === "timeout" || exited.code !== 0) {
    const stderr =
      exited !== "timeout"
        ? await new Response(proc.stderr).text().catch(() => "")
        : "";
    console.warn(
      `Audio conversion failed for ${srcPath}: ffmpeg stderr: ${stderr}`,
    );
    try {
      unlinkSync(dstPath);
    } catch {
      // best effort
    }
    return null;
  }
  console.debug(`Converted audio ${srcPath} -> ${dstPath}`);
  return dstPath;
}

const MAX_PROMPT_FILENAME_LENGTH = 200;

function isPrintableChar(ch: string): boolean {
  const code = ch.codePointAt(0) ?? 0;
  if (code < 0x20) return false;
  if (code >= 0x7f && code <= 0xa0) return false;
  if (code === 0x2028 || code === 0x2029 || code === 0xfeff) return false;
  return true;
}

export function quoteDisplayFilename(filename: unknown): string | null {
  if (typeof filename !== "string") return null;
  const parts = filename.split(/[\\/]/);
  const displayName = (parts.at(-1) ?? "").trim();
  if (!displayName || displayName === "." || displayName === "..") {
    return null;
  }
  const truncated = Array.from(displayName)
    .slice(0, MAX_PROMPT_FILENAME_LENGTH)
    .join("");
  const quoted = JSON.stringify(truncated);
  let out = "";
  for (const ch of quoted) {
    if (isPrintableChar(ch)) out += ch;
    else {
      const code = ch.codePointAt(0) ?? 0;
      out += `\\u${code.toString(16).padStart(4, "0")}`;
    }
  }
  return out;
}

export function formatUploadedFileHint(
  localPath: string,
  filename: unknown,
  language: string,
): string {
  const displayName = quoteDisplayFilename(filename);
  const nameSuffix = displayName ? ` ${displayName}` : "";
  if (language === "zh") {
    return `用户上传文件${nameSuffix}，已经下载到 ${localPath}`;
  }
  return `User uploaded a file${nameSuffix}, downloaded to ${localPath}`;
}

export function localFileUrl(path: string): string {
  const resolved = pythonResolve(path).replace(/#/g, "%23");
  return `file://${resolved}`;
}

export interface MessageProcessingOptions {
  downloadDir: string;
  language?: string;
  audioMode?: string;
  transcribeAudio?: ((path: string) => Promise<string | null>) | null;
  convertAudioToWav?: ((path: string) => Promise<string | null>) | null;
  fetchFn?: typeof fetch;
  freezeImages?: ((msgs: Msg[]) => Promise<unknown>) | null;
}

type DataBlockLike = Extract<
  ContentBlock,
  { type: "image" | "audio" | "video" | "file" }
>;

function blockTextBlock(text: string): ContentBlock {
  return { type: "text", text };
}

async function processAudioBlock(args: {
  content: ContentBlock[];
  index: number;
  localPath: string;
  block: DataBlockLike;
  opts: MessageProcessingOptions;
}): Promise<boolean> {
  const { content, index, localPath, block, opts } = args;
  const audioMode = opts.audioMode ?? "auto";
  if (audioMode === "native") {
    const convert = opts.convertAudioToWav ?? convertAudioToWavDefault;
    const converted = await convert(localPath).catch(() => null);
    const ext = extname(localPath).toLowerCase();
    let audioPath: string;
    if (converted) audioPath = converted;
    else if (FORMATTER_SUPPORTED_AUDIO_EXTS.has(ext)) audioPath = localPath;
    else {
      content[index] = blockTextBlock(
        "[Voice message]: (audio conversion failed, install ffmpeg to enable native audio)",
      );
      return true;
    }
    block.source = {
      type: "url",
      url: localFileUrl(audioPath),
      media_type: mediaTypeFromPath(audioPath),
    } as DataBlockLike["source"];
    return true;
  }
  const text = opts.transcribeAudio
    ? await opts.transcribeAudio(localPath).catch(() => null)
    : null;
  if (text) {
    content[index] = blockTextBlock(`[Voice message]: ${text}`);
    return true;
  }
  content[index] = blockTextBlock("[Voice message]: (audio file received)");
  return false;
}

async function processSingleBlock(args: {
  content: ContentBlock[];
  index: number;
  block: DataBlockLike;
  opts: MessageProcessingOptions;
}): Promise<string | null> {
  const { content, index, block, opts } = args;
  const blockType = block.type;
  const source = asRecord(block.source);
  if (!source) return null;
  // DingTalk voice: base64 source whose data is a local path.
  if (
    blockType === "audio" &&
    source["type"] === "base64" &&
    typeof source["data"] === "string" &&
    existsSync(source["data"] as string) &&
    statSync(source["data"] as string).isFile()
  ) {
    const dataPath = source["data"] as string;
    block.source = {
      type: "url",
      url: localFileUrl(dataPath),
      media_type: mediaTypeFromPath(dataPath),
    } as DataBlockLike["source"];
  }
  try {
    let localPath: string | null = null;
    const currentSource = asRecord(block.source);
    if (currentSource?.["type"] === "base64") {
      const data = String(currentSource["data"] ?? "");
      if (data) {
        localPath = await downloadFileFromBase64({
          data,
          filename: block.filename ?? null,
          downloadDir: opts.downloadDir,
        });
      }
    } else if (currentSource?.["type"] === "url") {
      const url = String(currentSource["url"] ?? "");
      if (url) {
        let filename = block.filename ?? null;
        if (!filename) {
          try {
            filename = basename(new URL(url).pathname) || null;
          } catch {
            filename = null;
          }
        }
        localPath = await downloadFileFromUrl({
          url,
          filename,
          downloadDir: opts.downloadDir,
          ...(opts.fetchFn ? { fetchFn: opts.fetchFn } : {}),
        });
      }
    }
    if (localPath) {
      if (blockType === "audio") {
        block.source = {
          type: "url",
          url: localFileUrl(localPath),
          media_type: mediaTypeFromPath(localPath),
        } as DataBlockLike["source"];
        const handled = await processAudioBlock({
          content,
          index,
          localPath,
          block,
          opts,
        });
        if (handled) return null;
      } else if (blockType === "file") {
        // Python legacy writes the raw local path as the file block
        // source string; TS DataBlock keeps the typed url source.
        block.source = {
          type: "url",
          url: localFileUrl(localPath),
        } as DataBlockLike["source"];
        if (!block.filename) block.filename = basename(localPath);
      } else {
        block.source = {
          type: "url",
          url: localFileUrl(localPath),
        } as DataBlockLike["source"];
      }
      console.debug(`Updated ${blockType} block with local path: ${localPath}`);
      return localPath;
    }
    if (blockType === "file") {
      content[index] = blockTextBlock(
        "[Error: Unknown file source type or empty data]",
      );
    } else {
      console.debug(`Failed to download ${blockType} block, keeping original`);
    }
    return null;
  } catch (exc) {
    const message = exc instanceof Error ? exc.message : String(exc);
    console.error(`Failed to process ${blockType} block: ${message}`);
    if (blockType === "file") {
      content[index] = blockTextBlock(
        `[Error: Failed to download file - ${message}]`,
      );
    }
    return null;
  }
}

async function processLocalDataBlock(args: {
  content: ContentBlock[];
  index: number;
  block: DataBlockLike;
  opts: MessageProcessingOptions;
}): Promise<string | null> {
  const { content, index, block, opts } = args;
  const source = asRecord(block.source);
  const url = source?.["type"] === "url" ? String(source["url"] ?? "") : "";
  if (!url.startsWith("file://")) return null;
  const localPath = fileUrlToLocalPath(url);
  if (!localPath) return null;
  const mediaType =
    (typeof source?.["media_type"] === "string"
      ? (source["media_type"] as string)
      : "") || (block.type === "audio" ? mediaTypeFromPath(localPath) : "");
  if (block.type === "audio" && mediaType.startsWith("audio/")) {
    const handled = await processAudioBlock({
      content,
      index,
      localPath,
      block,
      opts,
    });
    if (handled) return null;
  }
  return localPath;
}

export async function processFileAndMediaBlocksInMessage(
  messages: Msg[],
  opts: MessageProcessingOptions,
): Promise<void> {
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    const downloaded: Array<{
      index: number;
      path: string;
      filename: unknown;
    }> = [];
    for (let i = 0; i < message.content.length; i++) {
      const block = message.content[i] as ContentBlock;
      if (
        block.type !== "image" &&
        block.type !== "audio" &&
        block.type !== "video" &&
        block.type !== "file"
      ) {
        continue;
      }
      const dataBlock = block as DataBlockLike;
      const source = asRecord(dataBlock.source);
      if (
        source?.["type"] === "url" &&
        String(source["url"] ?? "").startsWith("file://")
      ) {
        const localPath = await processLocalDataBlock({
          content: message.content,
          index: i,
          block: dataBlock,
          opts,
        });
        if (localPath) {
          downloaded.push({
            index: i,
            path: localPath,
            filename: dataBlock.filename ?? null,
          });
        }
        continue;
      }
      const localPath = await processSingleBlock({
        content: message.content,
        index: i,
        block: dataBlock,
        opts,
      });
      if (localPath)
        downloaded.push({ index: i, path: localPath, filename: null });
    }
    if (downloaded.length > 0) {
      const language = opts.language ?? "zh";
      for (const entry of [...downloaded].reverse()) {
        const hint = formatUploadedFileHint(
          entry.path,
          entry.filename,
          language,
        );
        message.content.splice(entry.index + 1, 0, blockTextBlock(hint));
      }
    }
  }
  const freeze = opts.freezeImages ?? freezeLocalImages;
  await freeze(messages).catch((exc) => {
    console.warn(
      `freeze_local_images failed: ${exc instanceof Error ? exc.message : String(exc)}`,
    );
  });
}

export function isFirstUserInteraction(messages: Msg[]): boolean {
  const systemCount = messages.filter((m) => m.role === "system").length;
  const rest = messages.slice(systemCount);
  const userCount = rest.filter((m) => m.role === "user").length;
  const assistantCount = rest.filter((m) => m.role === "assistant").length;
  return userCount === 1 && assistantCount === 0;
}
