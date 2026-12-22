// Port of agents/utils/media_token_estimate.py: context-ring token
// estimates for inlined media payloads. Local heuristic only, not
// a billing formula. PIL image sizing becomes Bun.Image metadata;
// WAV duration parses the RIFF/data chunk lengths directly.
import { createHash } from "node:crypto";

export const EMPTY_MEDIA_TOKENS = 10;
export const IMAGE_FALLBACK_TOKENS = 2048;
export const AUDIO_FALLBACK_TOKENS = 2048;
const AUDIO_TOKENS_PER_SECOND = 10;
const AUDIO_MAX_TOKENS = 100_000;
const VIDEO_FALLBACK_TOKENS = 4096;
const FILE_FALLBACK_TOKENS = 2048;
// Image geometry uses Qwen-VL 28px patches, not OpenAI 32px.
const IMAGE_PATCH_SIZE = 28;
const IMAGE_COST_SAFETY_MARGIN = 1.1;
const IMAGE_MAX_TOKENS = 16_384;

const CACHE_MAX = 128;
const cache = new Map<string, number>();

const DATA_URL_RE = /data:([^;,]+)(?:;[^,]*)?;base64,([A-Za-z0-9+/=]+)/gi;

export interface DataUrlSpan {
  start: number;
  end: number;
  mediaType: string;
  payload: string;
}

export function iterDataUrlSpans(text: string): DataUrlSpan[] {
  const lowered = text.toLowerCase();
  if (!lowered.includes("data:") || !lowered.includes(";base64,")) {
    return [];
  }
  const spans: DataUrlSpan[] = [];
  DATA_URL_RE.lastIndex = 0;
  for (const match of text.matchAll(DATA_URL_RE)) {
    spans.push({
      start: match.index,
      end: match.index + match[0].length,
      mediaType: match[1]!,
      payload: match[2]!,
    });
  }
  return spans;
}

function cacheKey(mediaType: string, data: string): string {
  const digest = createHash("sha256");
  digest.update(data.slice(0, 4096), "ascii");
  if (data.length > 256) {
    digest.update(data.slice(-256), "ascii");
  }
  return `${mediaType}|${data.length}|${digest.digest("base64")}`;
}

export function estimateInlineMediaTokens(
  mediaType: string,
  data: string,
): number {
  if (!data) return EMPTY_MEDIA_TOKENS;
  const key = cacheKey(mediaType, data);
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  const value = estimateUncached(mediaType, data);
  if (cache.size >= CACHE_MAX) {
    const first = cache.keys().next().value;
    if (first !== undefined) cache.delete(first);
  }
  cache.set(key, value);
  return value;
}

export function estimateDataUrlTokens(url: string): number | null {
  const stripped = url.trim();
  if (!stripped.toLowerCase().startsWith("data:")) return null;
  DATA_URL_RE.lastIndex = 0;
  const match = new RegExp(DATA_URL_RE.source, "i").exec(stripped);
  if (!match || match.index !== 0 || match[0].length !== stripped.length) {
    return null;
  }
  return estimateInlineMediaTokens(match[1]!, match[2]!);
}

type MediaKind = "image" | "audio" | "video" | "text" | "file";

function mediaKind(mediaType: string): MediaKind {
  const mt = mediaType.toLowerCase().trim();
  if (mt.startsWith("image/")) return "image";
  if (mt.startsWith("audio/")) return "audio";
  if (mt.startsWith("video/")) return "video";
  if (
    mt.startsWith("text/") ||
    mt === "application/json" ||
    mt === "application/xml" ||
    mt === "application/javascript"
  ) {
    return "text";
  }
  return "file";
}

function fallbackFor(kind: MediaKind): number {
  if (kind === "image") return IMAGE_FALLBACK_TOKENS;
  if (kind === "audio") return AUDIO_FALLBACK_TOKENS;
  if (kind === "video") return VIDEO_FALLBACK_TOKENS;
  return FILE_FALLBACK_TOKENS;
}

function b64decode(data: string): Buffer {
  const compact = data.replace(/\s+/g, "");
  const pad = (4 - (compact.length % 4)) % 4;
  return Buffer.from(compact + "=".repeat(pad), "base64");
}

function textTokens(raw: Buffer): number {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    return FILE_FALLBACK_TOKENS;
  }
  if (raw.length === 0) return 0;
  return Math.trunc(raw.length / 4 + 0.5);
}

async function imageTokens(raw: Buffer): Promise<number> {
  try {
    const meta = await new Bun.Image(raw).metadata();
    const width = Number(meta.width ?? 0);
    const height = Number(meta.height ?? 0);
    if (width <= 0 || height <= 0) return IMAGE_FALLBACK_TOKENS;
    const patches =
      Math.ceil(width / IMAGE_PATCH_SIZE) *
      Math.ceil(height / IMAGE_PATCH_SIZE);
    return Math.min(
      IMAGE_MAX_TOKENS,
      Math.max(1, Math.ceil(patches * IMAGE_COST_SAFETY_MARGIN)),
    );
  } catch {
    return IMAGE_FALLBACK_TOKENS;
  }
}

function wavDurationSeconds(raw: Buffer): number | null {
  // RIFF/WAVE: walk chunks to the data chunk; fmt chunk gives the
  // sample rate and block alignment needed for duration.
  if (raw.length < 44) return null;
  if (raw.toString("ascii", 0, 4) !== "RIFF") return null;
  if (raw.toString("ascii", 8, 12) !== "WAVE") return null;
  let offset = 12;
  let sampleRate = 0;
  let blockAlign = 0;
  let dataBytes: number | null = null;
  while (offset + 8 <= raw.length) {
    const chunkId = raw.toString("ascii", offset, offset + 4);
    const size = raw.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    if (chunkId === "fmt " && bodyStart + 16 <= raw.length) {
      sampleRate = raw.readUInt32LE(bodyStart + 4);
      blockAlign = raw.readUInt16LE(bodyStart + 12);
    } else if (chunkId === "data") {
      dataBytes = size;
      break;
    }
    offset = bodyStart + size + (size % 2);
  }
  if (sampleRate <= 0 || dataBytes === null) return null;
  const frames =
    blockAlign > 0 ? dataBytes / blockAlign : dataBytes / sampleRate;
  const seconds = blockAlign > 0 ? frames / sampleRate : frames;
  return Number.isFinite(seconds) ? seconds : null;
}

function audioTokens(raw: Buffer): number {
  const duration = wavDurationSeconds(raw);
  if (duration === null) return AUDIO_FALLBACK_TOKENS;
  return Math.min(
    AUDIO_MAX_TOKENS,
    Math.max(1, Math.ceil(duration * AUDIO_TOKENS_PER_SECOND)),
  );
}

function estimateUncached(mediaType: string, data: string): number {
  const kind = mediaKind(mediaType);
  let raw: Buffer;
  try {
    raw = b64decode(data);
  } catch {
    return fallbackFor(kind);
  }
  if (kind === "text") return textTokens(raw);
  if (kind === "audio") return audioTokens(raw);
  return fallbackFor(kind);
}

// Image sizing is async (Bun.Image), so the sync estimate used by
// the history stats defers to a promise-aware variant.
export async function estimateInlineMediaTokensAsync(
  mediaType: string,
  data: string,
): Promise<number> {
  if (!data) return EMPTY_MEDIA_TOKENS;
  const key = cacheKey(mediaType, data);
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  const kind = mediaKind(mediaType);
  let value: number;
  if (kind === "image") {
    let raw: Buffer;
    try {
      raw = b64decode(data);
    } catch {
      raw = Buffer.alloc(0);
    }
    value = raw.length > 0 ? await imageTokens(raw) : IMAGE_FALLBACK_TOKENS;
  } else {
    value = estimateUncached(mediaType, data);
  }
  if (cache.size >= CACHE_MAX) {
    const first = cache.keys().next().value;
    if (first !== undefined) cache.delete(first);
  }
  cache.set(key, value);
  return value;
}
