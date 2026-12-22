// Port of agents/utils/image_freezing.py. PIL open/verify becomes
// Bun.Image full decoding; format comes from Bun.Image metadata.
// BMP converts to PNG through Bun.Image; TIFF conversion is not
// attempted because Bun.Image rejects TIFF on this platform (Python
// converts it) - it surfaces as an invalid-image error instead.
import { readFileSync, statSync } from "node:fs";
import type { ContentBlock, DataBlock } from "../../agentscope/message.ts";
import { fileUrlToPath } from "../../utils/media-paths.ts";

export const MAX_INLINE_MEDIA_BYTES = 2 * 1024 * 1024;
export const MAX_SNAPSHOT_IMAGE_BYTES = 50 * 1024 * 1024;

const NATIVE_IMAGE_MEDIA_TYPES = new Set([
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);
const PNG_CONVERTIBLE_FORMATS = new Set(["BMP", "TIFF"]);

const FORMAT_TO_MEDIA_TYPE: Record<string, string> = {
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  tiff: "image/tiff",
  avif: "image/avif",
  heic: "image/heic",
};

interface DetectedImage {
  mediaType: string | null;
  format: string;
}

async function detectImage(bytes: Uint8Array): Promise<DetectedImage> {
  const img = new Bun.Image(bytes as Buffer);
  const meta = await img.metadata();
  const format = String(meta.format ?? "").toLowerCase();
  // Full decode, mirroring PIL verify().
  await img.bytes();
  return { mediaType: FORMAT_TO_MEDIA_TYPE[format] ?? null, format };
}

function detectedLabel(detected: DetectedImage): string {
  return detected.mediaType || detected.format || "unknown";
}

export async function validateImageBytes(
  imageBytes: Uint8Array,
  displayName: string,
): Promise<[string | null, string | null]> {
  let detected: DetectedImage;
  try {
    detected = await detectImage(imageBytes);
  } catch (err) {
    return [
      null,
      `Error: ${displayName} is not a valid image: ${err instanceof Error ? err.message : String(err)}`,
    ];
  }
  const formatUpper = detected.format.toUpperCase();
  if (
    detected.mediaType === null ||
    (detected.mediaType !== null &&
      !NATIVE_IMAGE_MEDIA_TYPES.has(detected.mediaType) &&
      !PNG_CONVERTIBLE_FORMATS.has(formatUpper))
  ) {
    return [
      null,
      `Error: ${displayName} uses unsupported image format ${detectedLabel(detected)}.`,
    ];
  }
  return [detected.mediaType, null];
}

export async function freezeImageBytes(
  imageBytes: Uint8Array,
  displayName: string,
  maxBytes: number = MAX_INLINE_MEDIA_BYTES,
): Promise<[DataBlock | null, string | null]> {
  if (imageBytes.length > maxBytes) {
    return [
      null,
      `Error: ${displayName} exceeds the ${maxBytes}-byte image limit.`,
    ];
  }
  let frozenBytes: Uint8Array;
  let mediaType: string | null;
  try {
    const img = new Bun.Image(imageBytes as Buffer);
    const meta = await img.metadata();
    const format = String(meta.format ?? "").toLowerCase();
    mediaType = FORMAT_TO_MEDIA_TYPE[format] ?? null;
    if (mediaType !== null && NATIVE_IMAGE_MEDIA_TYPES.has(mediaType)) {
      await img.bytes();
      frozenBytes = imageBytes;
    } else if (PNG_CONVERTIBLE_FORMATS.has(format.toUpperCase())) {
      const pngBytes = await img.png().bytes();
      frozenBytes = pngBytes;
      mediaType = "image/png";
    } else {
      return [
        null,
        `Error: ${displayName} uses unsupported image format ${mediaType ?? format ?? "unknown"}.`,
      ];
    }
  } catch (err) {
    return [
      null,
      `Error: ${displayName} is not a valid image: ${err instanceof Error ? err.message : String(err)}`,
    ];
  }
  if (frozenBytes.length > maxBytes) {
    return [
      null,
      `Error: converted ${displayName} is ${frozenBytes.length} bytes and exceeds the ${maxBytes}-byte image limit.`,
    ];
  }
  return [
    {
      type: "image",
      source: {
        type: "base64",
        data: Buffer.from(frozenBytes).toString("base64"),
        media_type: mediaType ?? "image/png",
      },
    },
    null,
  ];
}

export async function freezeLocalImage(
  imagePath: string,
  maxBytes: number = MAX_INLINE_MEDIA_BYTES,
): Promise<[DataBlock | null, string | null]> {
  let imageBytes: Buffer;
  try {
    const fileSize = statSync(imagePath).size;
    const base = imagePath.split("/").pop() ?? imagePath;
    if (fileSize > maxBytes) {
      return [
        null,
        `Error: ${base} is ${fileSize} bytes and exceeds the ${maxBytes}-byte image limit.`,
      ];
    }
    imageBytes = readFileSync(imagePath).subarray(0, maxBytes + 1);
  } catch (err) {
    const base = imagePath.split("/").pop() ?? imagePath;
    return [
      null,
      `Error: ${base} is not a valid image: ${err instanceof Error ? err.message : String(err)}`,
    ];
  }
  return freezeImageBytes(
    imageBytes,
    imagePath.split("/").pop() ?? imagePath,
    maxBytes,
  );
}

function replacementText(error: string): { type: "text"; text: string } {
  return { type: "text", text: `[Image unavailable: ${error}]` };
}

function freezeDataBlockValue(
  value: Record<string, unknown>,
): Promise<[Record<string, unknown>, number]> | null {
  const blockType = value.type;
  const source = value.source as Record<string, unknown> | undefined;
  if (
    (blockType !== "data" && blockType !== "image") ||
    typeof source !== "object" ||
    source === null
  ) {
    return null;
  }
  const mediaType = String(source.media_type ?? "");
  if (!mediaType.startsWith("image/") || source.type !== "url") return null;
  const url = String(source.url ?? "");
  if (!url) return null;
  const localPath = ((): string | null => {
    if (url.startsWith("file://")) return fileUrlToPath(url);
    if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(url) && !/^[A-Za-z]:/.test(url)) {
      return null;
    }
    try {
      return decodeURIComponent(url);
    } catch {
      return url;
    }
  })();
  if (localPath === null) return null;
  return (async () => {
    const [frozen, error] = await freezeLocalImage(
      localPath,
      MAX_SNAPSHOT_IMAGE_BYTES,
    );
    if (frozen === null || error !== null) {
      return [replacementText(error ?? "failed to load image"), 1] as [
        Record<string, unknown>,
        number,
      ];
    }
    const result: Record<string, unknown> = { ...value };
    result.type = blockType;
    result.source = frozen.source;
    return [result, 1] as [Record<string, unknown>, number];
  })();
}

async function freezeValueAsync(value: unknown): Promise<[unknown, number]> {
  if (Array.isArray(value)) {
    let total = 0;
    for (let i = 0; i < value.length; i++) {
      const [next, count] = await freezeValueAsync(value[i]);
      value[i] = next;
      total += count;
    }
    return [value, total];
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const frozen = freezeDataBlockValue(record);
    if (frozen) return frozen;
    let total = 0;
    for (const key of ["content", "output"]) {
      const nested = record[key];
      if (Array.isArray(nested)) {
        const [next, count] = await freezeValueAsync(nested);
        record[key] = next;
        total += count;
      }
    }
    return [value, total];
  }
  return [value, 0];
}

export async function freezeLocalImages(value: unknown): Promise<number> {
  const [, count] = await freezeValueAsync(value);
  return count;
}

export type { ContentBlock };
