// Port of agents/tools/view_media.py (view_image/view_video/view_audio).
// PIL freezing becomes Bun.Image (see utils/image-freezing.ts); remote
// image downloads pin DNS to a validated global IP with Host/SNI
// preserved, mirroring Python's httpx extension approach; multimodal
// capability probing and audio transcription are injected seams on
// ToolContext (builder/mail slices wire them), defaulting to Python's
// no-model-info behavior. Audio conversion uses ffmpeg when present.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import {
  existsSync,
  mkdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { basename, dirname, extname, join } from "node:path";
import { domainToASCII } from "node:url";
import type { ContentBlock, DataBlock } from "../../agentscope/message.ts";
import type { Tool, ToolContext } from "../../agentscope/toolkit.ts";
import { resolveWorkingDir } from "../../config/root-config.ts";
import { defineToolDescriptor } from "../../runtime/tool-registry.ts";
import { percentDecode } from "../../utils/media-paths.ts";
import { stageOutboundFileSync } from "../../utils/outbound-media.ts";
import {
  freezeImageBytes,
  freezeLocalImage,
  MAX_INLINE_MEDIA_BYTES,
  validateImageBytes,
} from "../utils/image-freezing.ts";
import { guessMimeType, mediaBlockType } from "./send-file.ts";
import { pathToFileUrl, resolveFilePath } from "./file-io.ts";

const REMOTE_IMAGE_CONNECT_TIMEOUT_MS = 5000;
const REMOTE_IMAGE_READ_TIMEOUT_MS = 10000;
const REMOTE_IMAGE_TOTAL_TIMEOUT_MS = 30000;
const REMOTE_IMAGE_MAX_REDIRECTS = 3;
const REMOTE_IMAGE_DOWNLOAD_MAX_MB_ENV = "QWENPAW_REMOTE_IMAGE_DOWNLOAD_MAX_MB";
const REMOTE_IMAGE_DOWNLOAD_DEFAULT_MB = 50;
const REMOTE_IMAGE_SUFFIXES: Record<string, string> = {
  "image/bmp": ".bmp",
  "image/gif": ".gif",
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/tiff": ".tiff",
  "image/webp": ".webp",
};

export const IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".tiff",
  ".tif",
]);
export const VIDEO_EXTENSIONS = new Set([
  ".mp4",
  ".webm",
  ".mpeg",
  ".mov",
  ".avi",
  ".mkv",
]);
export const AUDIO_EXTENSIONS = new Set([
  ".mp3",
  ".wav",
  ".ogg",
  ".flac",
  ".m4a",
  ".amr",
  ".opus",
]);
const FORMATTER_SUPPORTED_AUDIO_EXTS = new Set([".wav", ".mp3"]);

export function remoteImageDownloadMaxBytes(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env[REMOTE_IMAGE_DOWNLOAD_MAX_MB_ENV];
  let maxMb = REMOTE_IMAGE_DOWNLOAD_DEFAULT_MB;
  if (raw !== undefined && /^-?\d+$/.test(raw.trim())) {
    maxMb = Number.parseInt(raw.trim(), 10);
  }
  if (maxMb <= 0) maxMb = REMOTE_IMAGE_DOWNLOAD_DEFAULT_MB;
  return maxMb * 1024 * 1024;
}

export function mediaDataBlock(url: string, modality: string): DataBlock {
  let mediaType = guessMimeType(url);
  if (mediaType === "application/octet-stream") {
    const ext = extname(new URL(url).pathname).toLowerCase();
    if (!ext || ext === ".bin") mediaType = `${modality}/*`;
  }
  return {
    type: mediaBlockType(mediaType),
    source: { type: "url", url, media_type: mediaType },
  };
}

export function isUrl(path: string): boolean {
  return path.startsWith("http://") || path.startsWith("https://");
}

export function isGlobalIp(address: string): boolean {
  const version = isIP(address);
  if (version === 4) {
    const [a, b, c, d] = address
      .split(".")
      .map((n) => Number.parseInt(n, 10)) as [number, number, number, number];
    if (a === 0 || a === 10 || a === 127) return false;
    if (a === 100 && b >= 64 && b < 128) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b < 32) return false;
    if (a === 192 && b === 0 && c === 0 && (d < 8 || d === 170 || d === 171)) {
      return false;
    }
    if (a === 192 && b === 168) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    if (a === 198 && b === 51) return false;
    if (a === 203 && b === 0) return false;
    if (a >= 224) return false;
    return true;
  }
  if (version === 6) {
    const lower = address.toLowerCase();
    if (lower === "::1" || lower === "::") return false;
    const first = lower.split(":")[0] ?? "";
    const firstValue = first === "" ? 0 : Number.parseInt(first, 16);
    if ((firstValue & 0xffc0) === 0xfe80) return false; // fe80::/10
    if ((firstValue & 0xfe00) === 0xfc00) return false; // fc00::/7
    if ((firstValue & 0xff00) === 0xff00) return false; // ff00::/8
    if (lower.startsWith("2001:db8:") || lower === "2001:db8::") return false;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped) return isGlobalIp(mapped[1] as string);
    return true;
  }
  return false;
}

export interface RemoteImageTarget {
  requestUrl: string;
  hostHeader: string;
  serverHostname: string;
}

export type HostLookupFn = (host: string) => Promise<string[]>;

async function defaultLookup(host: string): Promise<string[]> {
  const results = await lookup(host, { all: true, verbatim: true });
  return [...new Set(results.map((r) => r.address.split("%")[0] as string))];
}

function urlHost(address: string): string {
  return address.includes(":") ? `[${address}]` : address;
}

function hostHeader(host: string, port: number | null, scheme: string): string {
  let authority: string;
  if (isIP(host)) {
    authority = urlHost(host);
  } else {
    authority = domainToASCII(host);
    if (!authority) throw new Error("invalid host");
  }
  const defaultPort = scheme === "https" ? 443 : 80;
  if (port !== null && port !== defaultPort) return `${authority}:${port}`;
  return authority;
}

export async function resolveRemoteImageTarget(
  url: string,
  lookupFn: HostLookupFn = defaultLookup,
): Promise<[RemoteImageTarget | null, string | null]> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return [null, "remote image URL is invalid"];
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return [null, "remote image URL must use HTTP or HTTPS"];
  }
  if (!parsed.hostname) {
    return [null, "remote image URL must use HTTP or HTTPS"];
  }
  if (parsed.username || parsed.password) {
    return [null, "remote image URL must not contain credentials"];
  }
  const scheme = parsed.protocol.slice(0, -1);
  const explicitPort = parsed.port ? Number.parseInt(parsed.port, 10) : null;
  const host = parsed.hostname.replace(/\.+$/, "");
  if (host.toLowerCase() === "localhost") {
    return [null, "remote image URL targets a non-public address"];
  }
  let addresses: string[];
  if (isIP(host)) {
    addresses = [host];
  } else {
    try {
      addresses = await lookupFn(host);
    } catch {
      return [null, "remote image host could not be resolved"];
    }
  }
  if (addresses.length === 0) {
    return [null, "remote image host could not be resolved"];
  }
  const validated: string[] = [];
  for (const value of addresses) {
    if (!isIP(value)) {
      return [null, "remote image host resolved to an invalid address"];
    }
    if (!isGlobalIp(value)) {
      return [null, "remote image URL targets a non-public address"];
    }
    validated.push(value);
  }
  const selected = validated[0] as string;
  let requestNetloc = urlHost(selected);
  if (explicitPort !== null) requestNetloc += `:${explicitPort}`;
  const requestUrl = `${scheme}://${requestNetloc}${parsed.pathname}${parsed.search}`;
  let serverHostname: string;
  let header: string;
  try {
    serverHostname = domainToASCII(host);
    if (!serverHostname) throw new Error("invalid host");
    header = hostHeader(host, explicitPort, scheme);
  } catch {
    return [null, "remote image URL is invalid"];
  }
  return [{ requestUrl, hostHeader: header, serverHostname }, null];
}

interface DownloadDeps {
  lookupFn?: HostLookupFn;
}

export async function downloadRemoteImage(
  url: string,
  maxBytes: number,
  deps: DownloadDeps = {},
): Promise<[Uint8Array | null, string | null]> {
  let currentUrl = url;
  const totalDeadline = Date.now() + REMOTE_IMAGE_TOTAL_TIMEOUT_MS;
  for (let attempt = 0; attempt <= REMOTE_IMAGE_MAX_REDIRECTS; attempt++) {
    const [target, validationError] = await resolveRemoteImageTarget(
      currentUrl,
      deps.lookupFn,
    );
    if (validationError !== null || target === null) {
      return [null, validationError];
    }
    let outcome: Awaited<ReturnType<typeof fetchPinned>>;
    try {
      const remaining = totalDeadline - Date.now();
      if (remaining <= 0) return [null, "remote image download timed out"];
      outcome = await fetchPinned(target, maxBytes, remaining);
    } catch (err) {
      if (err instanceof Error && err.name === "TimeoutError") {
        return [null, "remote image download timed out"];
      }
      return [null, "remote image download failed"];
    }
    if (outcome.kind === "redirect") {
      if (!outcome.location) {
        return [null, "remote image redirect is missing a URL"];
      }
      currentUrl = new URL(outcome.location, currentUrl).toString();
      continue;
    }
    if (outcome.kind === "http-error") {
      return [null, `remote server returned HTTP ${outcome.status}`];
    }
    if (outcome.kind === "too-large") {
      return [null, `remote image exceeds the ${maxBytes}-byte download limit`];
    }
    return [outcome.bytes, null];
  }
  return [null, "remote image exceeded redirect limit"];
}

type PinnedOutcome =
  | { kind: "ok"; bytes: Uint8Array }
  | { kind: "redirect"; location: string | null }
  | { kind: "http-error"; status: number }
  | { kind: "too-large" };

function fetchPinned(
  target: RemoteImageTarget,
  maxBytes: number,
  totalRemainingMs: number,
): Promise<PinnedOutcome> {
  return new Promise((resolvePromise, rejectPromise) => {
    const url = new URL(target.requestUrl);
    const isHttps = url.protocol === "https:";
    const requestFn = isHttps ? httpsRequest : httpRequest;
    const req = requestFn(
      target.requestUrl,
      {
        headers: { Host: target.hostHeader },
        ...(isHttps ? { servername: target.serverHostname } : {}),
        timeout: REMOTE_IMAGE_CONNECT_TIMEOUT_MS,
      },
      (res) => {
        req.setTimeout(REMOTE_IMAGE_READ_TIMEOUT_MS);
        const status = res.statusCode ?? 0;
        if (
          status === 301 ||
          status === 302 ||
          status === 303 ||
          status === 307 ||
          status === 308
        ) {
          const location = res.headers.location ?? null;
          res.resume();
          clearTimeout(overall);
          resolvePromise({ kind: "redirect", location });
          return;
        }
        if (status >= 400) {
          res.resume();
          clearTimeout(overall);
          resolvePromise({ kind: "http-error", status });
          return;
        }
        const contentLength = res.headers["content-length"];
        if (contentLength) {
          const reported = Number.parseInt(contentLength, 10);
          if (!Number.isNaN(reported) && maxBytes > 0 && reported > maxBytes) {
            res.resume();
            resolvePromise({ kind: "too-large" });
            return;
          }
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (maxBytes > 0 && total > maxBytes) {
            req.destroy();
            resolvePromise({ kind: "too-large" });
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          clearTimeout(overall);
          resolvePromise({ kind: "ok", bytes: Buffer.concat(chunks) });
        });
        res.on("error", (err) => rejectPromise(err));
      },
    );
    const overall = setTimeout(() => {
      const err = new Error("remote image download timed out");
      err.name = "TimeoutError";
      req.destroy(err);
      rejectPromise(err);
    }, totalRemainingMs);
    overall.unref?.();
    req.on("timeout", () => {
      const err = new Error("remote image download timed out");
      err.name = "TimeoutError";
      req.destroy(err);
      rejectPromise(err);
    });
    req.on("error", (err) => {
      clearTimeout(overall);
      rejectPromise(err);
    });
    req.end();
  });
}

export function remoteImageName(url: string): string {
  try {
    const path = new URL(url).pathname;
    return basename(percentDecode(path)) || "remote-image";
  } catch {
    return "remote-image";
  }
}

function stageRemoteImageForCompression(
  imageBytes: Uint8Array,
  mediaType: string,
  workspaceDir: string,
): string {
  const downloadsDir = join(workspaceDir, "downloads");
  mkdirSync(downloadsDir, { recursive: true });
  const digest = createHash("sha256")
    .update(imageBytes)
    .digest("hex")
    .slice(0, 16);
  const suffix = REMOTE_IMAGE_SUFFIXES[mediaType] as string;
  const imagePath = join(downloadsDir, `remote-image-${digest}${suffix}`);
  writeFileSync(imagePath, imageBytes, { mode: 0o644 });
  return imagePath;
}

function imageErrorText(error: string | null): string {
  return `Error: failed to load remote image: ${error ?? "unknown error"}`;
}

type MediaValidation =
  { path: string; error: null } | { path: string; error: string };

function validateUrlExtension(
  url: string,
  allowedExtensions: Set<string>,
  mimePrefix: string,
): string | null {
  let ext: string;
  try {
    ext = extname(new URL(url).pathname).toLowerCase();
  } catch {
    ext = "";
  }
  if (!ext) return null;
  const mime = guessMimeType(url);
  if (!allowedExtensions.has(ext) && !mime.startsWith(`${mimePrefix}/`)) {
    return `Error: URL does not point to a supported ${mimePrefix} format: ${url}`;
  }
  return null;
}

function validateMediaPath(
  filePath: string,
  allowedExtensions: Set<string>,
  mimePrefix: string,
  ctx: ToolContext,
): MediaValidation {
  const processed = percentDecode(filePath).normalize("NFC");
  const expanded =
    processed === "~" || processed.startsWith("~/")
      ? join(process.env.HOME ?? "", processed.slice(1))
      : processed;
  if (expanded.includes("\u0000")) {
    return { path: expanded, error: "Error: embedded null byte" };
  }
  const resolved = resolveFilePath(expanded, ctx);
  let isFile: boolean;
  try {
    isFile = existsSync(resolved) && statSync(resolved).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) {
    return {
      path: resolved,
      error: `Error: ${processed} does not exist or is not a file.`,
    };
  }
  const ext = extname(resolved).toLowerCase();
  const mime = guessMimeType(resolved);
  if (!allowedExtensions.has(ext) && !mime.startsWith(`${mimePrefix}/`)) {
    return {
      path: resolved,
      error: `Error: ${basename(resolved)} is not a supported ${mimePrefix} format.`,
    };
  }
  return { path: resolved, error: null };
}

async function fallbackHint(
  mediaType: "image" | "video",
  path: string,
  ctx: ToolContext,
): Promise<string | null> {
  const status = ctx.multimodalStatus?.(mediaType);
  if (status === true || status === undefined) return null;
  const probe = ctx.probeMultimodal
    ? await ctx.probeMultimodal(mediaType)
    : null;
  if (probe === true) return null;
  if (status === false) {
    console.warn(
      `view_${mediaType} was called but the active model explicitly does not support multimodal input. The ${mediaType} at '${path}' will be shown to the user but the model cannot see it.`,
    );
    return (
      `[Note: the current model does not support multimodal input — ` +
      `you cannot see this ${mediaType}, but it has been shown to ` +
      `the user. Inform the user that you cannot analyze the ` +
      `${mediaType} content. If they believe this model actually ` +
      `supports vision, they can override \`supports_multimodal: true\` ` +
      `in the provider settings, or switch to a vision-capable model.]`
    );
  }
  console.warn(
    `view_${mediaType} was called but multimodal capability has not been confirmed for the active model. The ${mediaType} at '${path}' will be shown to the user but the model cannot see it. To fix, set supports_multimodal=true in provider settings.`,
  );
  return (
    `[Note: this model does not appear to support multimodal ` +
    `input — no multimodal capability was detected. You cannot ` +
    `see this ${mediaType}, but it has been shown to the user. ` +
    `Inform the user that you cannot analyze the ${mediaType} ` +
    `content. If they believe this model supports vision, they ` +
    `can override this in provider settings by setting ` +
    `\`supports_multimodal: true\`, then retry.]`
  );
}

export async function viewImageTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<string | ContentBlock[]> {
  const imagePath =
    typeof input.image_path === "string" ? input.image_path : "";
  const hint = await fallbackHint("image", imagePath, ctx);

  if (isUrl(imagePath)) {
    const extError = validateUrlExtension(imagePath, IMAGE_EXTENSIONS, "image");
    if (extError) return extError;
    const downloadLimit = remoteImageDownloadMaxBytes();
    const [imageBytes, downloadError] = await downloadRemoteImage(
      imagePath,
      downloadLimit,
    );
    if (downloadError !== null || imageBytes === null) {
      return imageErrorText(downloadError);
    }
    if (imageBytes.length > MAX_INLINE_MEDIA_BYTES) {
      const [mediaType, validationError] = await validateImageBytes(
        imageBytes,
        remoteImageName(imagePath),
      );
      if (validationError !== null || mediaType === null) {
        return imageErrorText(validationError);
      }
      let localPath: string;
      try {
        localPath = stageRemoteImageForCompression(
          imageBytes,
          mediaType,
          ctx.workspaceDir ?? resolveWorkingDir(),
        );
      } catch (err) {
        return imageErrorText(
          `failed to save oversized remote image: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return (
        `Remote image is ${imageBytes.length} bytes and exceeds the ` +
        `${MAX_INLINE_MEDIA_BYTES}-byte inline image limit. ` +
        `It was downloaded to: ${localPath}. Compress or ` +
        "resize this local file below the inline limit, then " +
        "call view_image with the compressed file path."
      );
    }
    const [frozen, freezeError] = await freezeImageBytes(
      imageBytes,
      remoteImageName(imagePath),
    );
    if (freezeError !== null || frozen === null) {
      return imageErrorText(freezeError);
    }
    return [
      frozen,
      { type: "text", text: hint ?? "Image loaded from remote source." },
    ];
  }

  const validation = validateMediaPath(
    imagePath,
    IMAGE_EXTENSIONS,
    "image",
    ctx,
  );
  if (validation.error) return validation.error;
  const [frozen, freezeError] = await freezeLocalImage(validation.path);
  if (freezeError !== null || frozen === null) {
    return freezeError ?? `Error: failed to load ${validation.path}`;
  }
  return [
    frozen,
    {
      type: "text",
      text: hint ?? `Image loaded: ${basename(validation.path)}`,
    },
  ];
}

export async function viewVideoTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<string | ContentBlock[]> {
  const videoPath =
    typeof input.video_path === "string" ? input.video_path : "";
  const hint = await fallbackHint("video", videoPath, ctx);

  if (isUrl(videoPath)) {
    const extError = validateUrlExtension(videoPath, VIDEO_EXTENSIONS, "video");
    if (extError) return extError;
    return [
      mediaDataBlock(videoPath, "video"),
      {
        type: "text",
        text: hint ?? `Video loaded from URL: ${videoPath}`,
      },
    ];
  }

  const validation = validateMediaPath(
    videoPath,
    VIDEO_EXTENSIONS,
    "video",
    ctx,
  );
  if (validation.error) return validation.error;
  let snapshot: string;
  try {
    snapshot = stageOutboundFileSync(
      validation.path,
      ctx.workspaceDir ?? resolveWorkingDir(),
    );
  } catch (err) {
    return `Error: failed to stage video: ${err instanceof Error ? err.message : String(err)}`;
  }
  return [
    mediaDataBlock(pathToFileUrl(snapshot), "video"),
    {
      type: "text",
      text: hint ?? `Video loaded: ${basename(validation.path)}`,
    },
  ];
}

export function defaultConvertAudioToWav(srcPath: string): string | null {
  const ext = extname(srcPath).toLowerCase();
  if (FORMATTER_SUPPORTED_AUDIO_EXTS.has(ext)) return null;
  const ffmpeg = Bun.which("ffmpeg");
  if (!ffmpeg) {
    console.warn(
      `ffmpeg not found; cannot convert ${ext} audio to wav. Install ffmpeg to enable audio format conversion.`,
    );
    return null;
  }
  const dstPath = join(
    dirname(srcPath),
    `.qwenpaw-convert-${Date.now()}-${Math.random().toString(16).slice(2)}.wav`,
  );
  const amrExtra =
    ext === ".amr" || ext === ".amr-wb"
      ? ["-analyzeduration", "200M", "-probesize", "200M"]
      : [];
  const result = spawnSync(
    ffmpeg,
    [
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
    { timeout: 30000 },
  );
  if (result.status === 0) return dstPath;
  try {
    unlinkSync(dstPath);
  } catch {
    // Best effort cleanup.
  }
  return null;
}

export async function viewAudioTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<string | ContentBlock[]> {
  const audioPath =
    typeof input.audio_path === "string" ? input.audio_path : "";
  const validation = validateMediaPath(
    audioPath,
    AUDIO_EXTENSIONS,
    "audio",
    ctx,
  );
  if (validation.error) return validation.error;
  const resolved = validation.path;
  const localPath = resolved;

  const audioMode = ctx.audioMode ?? "auto";

  if (audioMode === "native") {
    let converted: string | null;
    try {
      converted = ctx.convertAudioToWav
        ? await ctx.convertAudioToWav(localPath)
        : defaultConvertAudioToWav(localPath);
    } catch {
      converted = null;
    }
    const ext = extname(localPath).toLowerCase();
    let audioFile: string;
    if (converted) {
      audioFile = converted;
    } else if (FORMATTER_SUPPORTED_AUDIO_EXTS.has(ext)) {
      audioFile = localPath;
    } else {
      return (
        `Error: audio conversion failed for ${basename(resolved)}. ` +
        "Install ffmpeg to enable native audio playback for this format."
      );
    }
    let snapshot: string;
    try {
      snapshot = stageOutboundFileSync(
        audioFile,
        ctx.workspaceDir ?? resolveWorkingDir(),
      );
    } catch (err) {
      return `Error: failed to stage audio: ${err instanceof Error ? err.message : String(err)}`;
    }
    return [
      mediaDataBlock(pathToFileUrl(snapshot), "audio"),
      {
        type: "text",
        text: `Audio loaded in native mode: ${basename(resolved)}`,
      },
    ];
  }

  const text = ctx.transcribeAudio
    ? await ctx.transcribeAudio(localPath)
    : null;
  if (text) {
    return `[Audio transcript of ${basename(resolved)}]:\n${text}`;
  }

  const providerType = ctx.transcriptionProviderType ?? "disabled";
  if (providerType === "disabled") {
    return (
      "Error: audio transcription is not configured. " +
      "To enable it, go to Settings \u2192 Voice Transcription " +
      "and select a backend (Local Whisper or Whisper API), " +
      "then restart QwenPaw. " +
      "Alternatively, set audio_mode=native in the config to " +
      "send audio directly to models that support audio input."
    );
  }
  return (
    `Error: transcription of ${basename(resolved)} failed or ` +
    `returned empty text. Check that the file contains ` +
    `audible content and that the transcription backend ` +
    `(${providerType}) is working correctly.`
  );
}

export const viewImageToolDef: Tool = {
  name: "view_image",
  description:
    "Load an image file into the LLM context so the model can see it. Use this after any tool that produces an image file path. Also accepts an HTTP(S) URL for online images.",
  parameters: {
    type: "object",
    properties: { image_path: { type: "string" } },
    required: ["image_path"],
  },
  execute: viewImageTool,
};

export const viewVideoToolDef: Tool = {
  name: "view_video",
  description:
    "Load a video file into the LLM context so the model can see it. Use this when the user asks about a video file or when another tool produces a video file path. Unlike remote images, an HTTP(S) video URL is passed directly to the model without downloading or freezing.",
  parameters: {
    type: "object",
    properties: { video_path: { type: "string" } },
    required: ["video_path"],
  },
  execute: viewVideoTool,
};

export const viewAudioToolDef: Tool = {
  name: "view_audio",
  description:
    "Load an audio file so the model can listen to and understand it. In auto mode (default) the audio is transcribed to text via the configured transcription backend. In native mode the audio is sent directly to the model.",
  parameters: {
    type: "object",
    properties: { audio_path: { type: "string" } },
    required: ["audio_path"],
  },
  execute: viewAudioTool,
};

export const viewMediaTools: Tool[] = [
  viewImageToolDef,
  viewVideoToolDef,
  viewAudioToolDef,
];

defineToolDescriptor(viewImageTool, {
  name: "view_image",
  module: "server/src/agents/tools/view-media.ts",
  tool_type: "file",
  target_param: "image_path",
  policy_name: "ViewImage",
  default_policy: "allow",
  policy_reason: "Image view (global)",
  requires_sandbox: ["file_read", "file_write"],
  async_execution: true,
  ui_description: "Load an image into LLM context for visual analysis",
  ui_icon: "🖼️",
  display_to_user: false,
  metadata: { decision_model_local_read: true },
});

defineToolDescriptor(viewVideoTool, {
  name: "view_video",
  module: "server/src/agents/tools/view-media.ts",
  tool_type: "file",
  target_param: "video_path",
  policy_name: "ViewVideo",
  default_policy: "allow",
  policy_reason: "Video view (global)",
  requires_sandbox: ["file_read"],
  async_execution: true,
  ui_description: "Load a video into LLM context for visual analysis",
  ui_icon: "🎥",
  display_to_user: false,
  metadata: { decision_model_local_read: true },
});

defineToolDescriptor(viewAudioTool, {
  name: "view_audio",
  module: "server/src/agents/tools/view-media.ts",
  tool_type: "file",
  target_param: "audio_path",
  policy_name: "ListenAudio",
  requires_sandbox: ["file_read"],
  async_execution: true,
  ui_description: "Load audio into LLM context for transcription or analysis",
  ui_icon: "🎧",
  display_to_user: false,
});
