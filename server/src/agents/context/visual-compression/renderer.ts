// Port of agents/context/visual_compression/rendering/renderer.py:
// deterministic text layout and PNG rendering against the frozen
// grayscale glyph atlases (assets/, read at runtime and lazily
// decoded). The framebuffer, role-color masking, and PNG encoding
// (filter 0 rows, zlib level 6) mirror Python byte-for-byte;
// zlib output is produced by node:zlib's deflateSync.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { resourceAssetsDir } from "../../../config/resource-root.ts";
import {
  CANVAS_MAX_HEIGHT,
  CANVAS_PADDING,
  CANVAS_WIDTH,
  LOW_EFFORT_PRESET,
  ROLE_MARK_ASSISTANT,
  ROLE_MARK_USER,
  type EffortPreset,
} from "./config.ts";

export class RenderedPage {
  readonly png: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly droppedChars: number;
  readonly droppedCodepoints: Record<string, number>;
  constructor(args: {
    png: Uint8Array;
    width: number;
    height: number;
    droppedChars?: number;
    droppedCodepoints?: Record<string, number>;
  }) {
    this.png = args.png;
    this.width = args.width;
    this.height = args.height;
    this.droppedChars = args.droppedChars ?? 0;
    this.droppedCodepoints = args.droppedCodepoints ?? {};
  }
  get sha256(): string {
    return createHash("sha256").update(this.png).digest("hex");
  }
}

interface DenseAtlas {
  ranks: Map<number, number>;
  offsets: Uint32Array;
  wideFlags: Uint8Array;
  pixels: Uint8Array;
  cellWidth: number;
  cellHeight: number;
}

interface RenderProfile {
  effort: string;
  lineHeight: number;
  cellWidth: number;
  width: number;
  maxHeight: number;
  padding: number;
}

const ASSET_DIR = join(resourceAssetsDir(), "visual-compression");
const ATLAS_FILES: Record<
  string,
  { file: string; cellWidth: number; cellHeight: number }
> = {
  low: { file: "atlas-gray-native.bin", cellWidth: 8, cellHeight: 16 },
  medium: { file: "atlas-gray-readable.bin", cellWidth: 6, cellHeight: 13 },
  high: { file: "atlas-gray.bin", cellWidth: 5, cellHeight: 8 },
};

const atlasCache = new Map<string, DenseAtlas>();

// .bin 布局（小端）：12 字节头依次为 codepoints/offsets/wideFlags 字节长，
// 其后四段原始字节拼接。由原 atlas-gray*.ts 的 base64 段等值转码，不改数据。
function decodeAtlasFile(file: string): {
  codepoints: Uint32Array;
  offsets: Uint32Array;
  wideFlags: Uint8Array;
  pixels: Uint8Array;
} {
  const buf = readFileSync(join(ASSET_DIR, file));
  if (buf.length < 12) throw new Error(`truncated atlas file: ${file}`);
  const [cpLen, offLen, wideLen] = [
    buf.readUInt32LE(0),
    buf.readUInt32LE(4),
    buf.readUInt32LE(8),
  ];
  const total = 12 + cpLen + offLen + wideLen;
  if (buf.length < total) throw new Error(`truncated atlas file: ${file}`);
  const toU32 = (start: number, len: number): Uint32Array => {
    const out = new Uint32Array(len / 4);
    for (let i = 0; i < out.length; i += 1) {
      out[i] = buf.readUInt32LE(start + i * 4);
    }
    return out;
  };
  const cpStart = 12;
  const offStart = cpStart + cpLen;
  const wideStart = offStart + offLen;
  const pixelsStart = wideStart + wideLen;
  return {
    codepoints: toU32(cpStart, cpLen),
    offsets: toU32(offStart, offLen),
    wideFlags: buf.subarray(wideStart, pixelsStart),
    pixels: buf.subarray(pixelsStart),
  };
}

function loadAtlas(effort: string): DenseAtlas {
  const cached = atlasCache.get(effort);
  if (cached) return cached;
  const spec = ATLAS_FILES[effort];
  if (!spec) throw new Error(`unknown frozen atlas profile: ${effort}`);
  const { codepoints, offsets, wideFlags, pixels } = decodeAtlasFile(spec.file);
  const ranks = new Map<number, number>();
  codepoints.forEach((cp, rank) => ranks.set(cp, rank));
  const atlas: DenseAtlas = {
    ranks,
    offsets,
    wideFlags,
    pixels,
    cellWidth: spec.cellWidth,
    cellHeight: spec.cellHeight,
  };
  atlasCache.set(effort, atlas);
  return atlas;
}

const ROLE_PALETTE: Array<[number, number, number]> = [
  [20, 120, 50],
  [30, 70, 180],
];

function cpLen(text: string): number {
  return Array.from(text).length;
}

function profileForPreset(preset: EffortPreset): RenderProfile {
  return {
    effort: preset.effort,
    lineHeight: preset.lineHeight,
    cellWidth: preset.cellWidth,
    width: CANVAS_WIDTH,
    maxHeight: CANVAS_MAX_HEIGHT,
    padding: CANVAS_PADDING,
  };
}

const charCellsCache = new Map<string, number>();

function charCells(char: string): number {
  if (!char) return 0;
  const cached = charCellsCache.get(char);
  if (cached !== undefined) return cached;
  const atlas = loadAtlas("low");
  const cp = char.codePointAt(0) ?? 0;
  const rank = atlas.ranks.get(cp);
  const cells = rank !== undefined && atlas.wideFlags[rank] === 1 ? 2 : 1;
  charCellsCache.set(char, cells);
  return cells;
}

function escapeMissingGlyphs(
  line: string,
  preserveRoleMarkers = false,
): string {
  const atlas = loadAtlas("low");
  let out: string[] | null = null;
  const chars = Array.from(line);
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index] as string;
    const codepoint = char.codePointAt(0) as number;
    const isRoleMarker =
      char === ROLE_MARK_USER || char === ROLE_MARK_ASSISTANT;
    if (!atlas.ranks.has(codepoint) && !(preserveRoleMarkers && isRoleMarker)) {
      if (out === null) out = chars.slice(0, index);
      out.push(`[U+${codepoint.toString(16).toUpperCase()}]`);
    } else if (out !== null) {
      out.push(char);
    }
  }
  return out === null ? line : out.join("");
}

function expandTabsVisible(line: string): string {
  if (!line.includes("\t")) return line;
  const out: string[] = [];
  let col = 0;
  for (const char of line) {
    if (char === "\t") {
      const span = 4 - (col % 4);
      out.push("\u2192");
      if (span > 1) out.push(" ".repeat(span - 1));
      col += span;
    } else {
      out.push(char);
      col += charCells(char);
    }
  }
  return out.join("");
}

function wrapLine(
  line: string,
  maxCols: number,
  preserveRoleMarkers = false,
): string[] {
  if (!line) return [""];
  const out: string[] = [];
  let current = "";
  let usedCols = 0;
  const prepared = escapeMissingGlyphs(
    expandTabsVisible(line),
    preserveRoleMarkers,
  );
  for (const char of prepared) {
    const cells = charCells(char);
    if (usedCols + cells > maxCols) {
      out.push(current);
      current = char;
      usedCols = cells;
    } else {
      current += char;
      usedCols += cells;
    }
  }
  if (current) out.push(current);
  return out;
}

function minifyForRender(text: string): string {
  const stripped = text
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""))
    .join("\n");
  return stripped.replace(/\n{4,}/g, "\n\n\n");
}

function visualLines(
  text: string,
  profile: RenderProfile,
  columns?: number | null,
  preserveRoleMarkers = false,
): string[] {
  const maxCols =
    columns ??
    Math.max(
      1,
      Math.floor((profile.width - 2 * profile.padding) / profile.cellWidth),
    );
  const lines: string[] = [];
  for (const raw of minifyForRender(text).split("\n")) {
    lines.push(...wrapLine(raw, maxCols, preserveRoleMarkers));
  }
  return lines.length > 0 ? lines : [""];
}

export function measureContentColumns(
  text: string,
  preset: EffortPreset = LOW_EFFORT_PRESET,
): number {
  const profile = profileForPreset(preset);
  const cap = Math.max(
    1,
    Math.floor((profile.width - 2 * profile.padding) / profile.cellWidth),
  );
  let widest = 1;
  for (const raw of text.split("\n")) {
    const prepared = escapeMissingGlyphs(expandTabsVisible(raw));
    let width = 0;
    for (const char of prepared) width += charCells(char);
    widest = Math.max(widest, width);
    if (widest >= cap) return cap;
  }
  return Math.min(cap, widest);
}

function profileWithColumns(
  profile: RenderProfile,
  columns: number | null | undefined,
): [RenderProfile, number] {
  const maxColumns = Math.max(
    1,
    Math.floor((profile.width - 2 * profile.padding) / profile.cellWidth),
  );
  if (columns === null || columns === undefined) return [profile, maxColumns];
  const actualColumns = Math.max(1, Math.min(maxColumns, columns));
  return [
    {
      ...profile,
      width: 2 * profile.padding + actualColumns * profile.cellWidth,
    },
    actualColumns,
  ];
}

export function renderRowsPerPage(
  preset: EffortPreset,
  columns: number,
): number {
  const profile = profileForPreset(preset);
  const hardRows = Math.max(
    1,
    Math.floor((profile.maxHeight - 2 * profile.padding) / profile.lineHeight),
  );
  const readableRows = Math.max(
    1,
    Math.floor(
      (preset.readableCharsPerImage + 1) /
        (Math.max(1, Math.trunc(columns)) + 1),
    ),
  );
  return Math.min(hardRows, readableRows);
}

function splitVisualPages(
  lines: string[],
  maxLines: number,
  maxChars: number,
  minPageRows = 0,
): string[][] {
  const pages: string[][] = [];
  let current: string[] = [];
  let currentChars = 0;
  const lineLimit = Math.max(1, maxLines);
  const charLimit = Math.max(1, maxChars);
  for (const line of lines) {
    const lineChars = cpLen(line) + (current.length > 0 ? 1 : 0);
    if (
      current.length > 0 &&
      (current.length >= lineLimit || currentChars + lineChars > charLimit)
    ) {
      pages.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(line);
    currentChars += cpLen(line) + (current.length > 1 ? 1 : 0);
  }
  if (current.length > 0) pages.push(current);
  if (minPageRows > 0) {
    if (
      pages.length === 0 ||
      (pages.length === 1 && (pages[0] as string[]).length < minPageRows)
    ) {
      return [];
    }
    if (
      pages.length > 1 &&
      (pages[pages.length - 1] as string[]).length < minPageRows
    ) {
      const pair = [
        ...(pages[pages.length - 2] as string[]),
        ...(pages[pages.length - 1] as string[]),
      ];
      const total = pair.length;
      const prefixChars = [0];
      for (const line of pair) {
        prefixChars.push(
          (prefixChars[prefixChars.length - 1] as number) + cpLen(line),
        );
      }
      const cuts: number[] = [];
      for (
        let cut = Math.max(minPageRows, total - lineLimit);
        cut <= Math.min(lineLimit, total - minPageRows);
        cut += 1
      ) {
        if (
          (prefixChars[cut] as number) + cut - 1 <= charLimit &&
          (prefixChars[total] as number) -
            (prefixChars[cut] as number) +
            total -
            cut -
            1 <=
            charLimit
        ) {
          cuts.push(cut);
        }
      }
      if (cuts.length === 0) return [];
      cuts.sort(
        (a, b) => Math.abs(2 * a - total) - Math.abs(2 * b - total) || b - a,
      );
      const cut = cuts[0] as number;
      pages.splice(pages.length - 2, 2, pair.slice(0, cut), pair.slice(cut));
    }
    if (
      pages.some(
        (page) =>
          page.length < minPageRows ||
          page.reduce((n, l) => n + cpLen(l), 0) + page.length - 1 > charLimit,
      )
    ) {
      return [];
    }
  }
  return pages.length > 0 ? pages : [[]];
}

function pageRenderLines(
  pageLines: string[],
  profile: RenderProfile,
  columns: number,
  maxLines: number,
  preserveRoleMarkers = false,
): string[] {
  if (
    pageLines.length > 0 &&
    columns >= 2 &&
    pageLines.length <= Math.max(1, maxLines) &&
    pageLines.every((line) => !/[ \t]$/.test(line))
  ) {
    return pageLines;
  }
  const chunk = pageLines.join("\n");
  return visualLines(chunk, profile, columns, preserveRoleMarkers).slice(
    0,
    Math.max(1, maxLines),
  );
}

export function reflowForRender(text: string): string {
  const normalized = minifyForRender(text).replace(/\u21b5/g, "\u23ce");
  return normalized.split("\n").map(expandTabsVisible).join("\u21b5");
}

export function prepareRenderText(text: string): string {
  return reflowForRender(text);
}

export function countRenderCells(text: string): number {
  let total = 0;
  for (const char of escapeMissingGlyphs(text)) total += charCells(char);
  return total;
}

export function pageCountForText(
  text: string,
  preset: EffortPreset = LOW_EFFORT_PRESET,
  opts: { columns?: number | null; minPageRows?: number } = {},
): number {
  return estimateTextPages(text, preset, opts).length;
}

export function estimateTextPages(
  text: string,
  preset: EffortPreset = LOW_EFFORT_PRESET,
  opts: { columns?: number | null; minPageRows?: number } = {},
): RenderedPage[] {
  const minPageRows = opts.minPageRows ?? 0;
  const [profile, actualColumns] = profileWithColumns(
    profileForPreset(preset),
    opts.columns ?? null,
  );
  const lines = visualLines(text, profile, actualColumns);
  const perPage = renderRowsPerPage(preset, actualColumns);
  const pages: RenderedPage[] = [];
  for (const pageLines of splitVisualPages(
    lines,
    perPage,
    preset.readableCharsPerImage,
    minPageRows,
  )) {
    const renderedLines = pageRenderLines(
      pageLines,
      profile,
      actualColumns,
      perPage,
    );
    const count = renderedLines.length;
    if (count < minPageRows) return [];
    const height = Math.max(
      profile.padding * 2 + profile.lineHeight,
      profile.padding * 2 + count * profile.lineHeight,
    );
    pages.push(
      new RenderedPage({
        png: new Uint8Array(0),
        width: profile.width,
        height,
      }),
    );
  }
  return pages;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(kind: string, data: Uint8Array): Uint8Array {
  const kindBytes = Buffer.from(kind, "ascii");
  const payload = Buffer.concat([kindBytes, data]);
  const out = Buffer.alloc(payload.length + 8);
  out.writeUInt32BE(data.length, 0);
  payload.copy(out, 4);
  out.writeUInt32BE(crc32(payload), 4 + payload.length);
  return out;
}

function encodePng(
  pixels: Uint8Array,
  width: number,
  height: number,
  channels: number,
): Uint8Array {
  if (pixels.length !== width * height * channels) {
    throw new Error("invalid framebuffer length");
  }
  const stride = width * channels;
  const rawParts: Buffer[] = [];
  for (let row = 0; row < height; row += 1) {
    rawParts.push(Buffer.from([0]));
    rawParts.push(
      Buffer.from(pixels.subarray(row * stride, (row + 1) * stride)),
    );
  }
  const raw = Buffer.concat(rawParts);
  const colorType = channels === 1 ? 0 : 2;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  const compressed = deflateSync(raw, { level: 6 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", new Uint8Array(0)),
  ]);
}

function encodeGrayPng(
  pixels: Uint8Array,
  width: number,
  height: number,
): Uint8Array {
  return encodePng(pixels, width, height, 1);
}

function encodeRgbPng(
  pixels: Uint8Array,
  width: number,
  height: number,
): Uint8Array {
  return encodePng(pixels, width, height, 3);
}

const roleBlendLuts = new Map<number, Uint8Array>();
function roleBlendLut(channel: number): Uint8Array {
  const cached = roleBlendLuts.get(channel);
  if (cached) return cached;
  const lut = new Uint8Array(256);
  for (let gray = 0; gray < 256; gray += 1) {
    lut[gray] = 255 - Math.floor(((255 - gray) * (255 - channel) + 127) / 255);
  }
  roleBlendLuts.set(channel, lut);
  return lut;
}

function roleColoredPixels(
  framebuffer: Uint8Array,
  roleMask: Uint8Array,
  width: number,
  height: number,
): Uint8Array | null {
  const present = [1, 2].filter((slot) => {
    for (const v of roleMask) if (v === slot) return true;
    return false;
  });
  if (present.length === 0) return null;
  const rgb = new Uint8Array(width * height * 3);
  for (let i = 0; i < framebuffer.length; i += 1) {
    const g = framebuffer[i] as number;
    rgb[i * 3] = g;
    rgb[i * 3 + 1] = g;
    rgb[i * 3 + 2] = g;
  }
  for (const slot of present) {
    const color = ROLE_PALETTE[slot - 1] as [number, number, number];
    for (let px = 0; px < framebuffer.length; px += 1) {
      if (roleMask[px] !== slot) continue;
      const gray = framebuffer[px] as number;
      for (let ch = 0; ch < 3; ch += 1) {
        rgb[px * 3 + ch] = roleBlendLut(color[ch] as number)[gray] as number;
      }
    }
  }
  return rgb;
}

const glyphRowsCache = new Map<string, { width: number; rows: Uint8Array[] }>();
function denseGlyphScanlines(
  rank: number,
  effort: string,
): { width: number; rows: Uint8Array[] } {
  const key = `${effort}:${rank}`;
  const cached = glyphRowsCache.get(key);
  if (cached) return cached;
  const atlas = loadAtlas(effort);
  const cells = atlas.wideFlags[rank] === 1 ? 2 : 1;
  const srcWidth = cells * atlas.cellWidth;
  const srcOffset = atlas.offsets[rank] as number;
  const rows: Uint8Array[] = [];
  for (let glyphY = 0; glyphY < atlas.cellHeight; glyphY += 1) {
    const start = srcOffset + glyphY * srcWidth;
    const row = new Uint8Array(srcWidth);
    for (let x = 0; x < srcWidth; x += 1) {
      row[x] = 255 - (atlas.pixels[start + x] as number);
    }
    rows.push(row);
  }
  const entry = { width: srcWidth, rows };
  glyphRowsCache.set(key, entry);
  return entry;
}

const glyphRoleCache = new Map<string, Uint8Array[]>();
function denseGlyphRoleScanlines(
  rank: number,
  roleSlot: number,
  effort: string,
): Uint8Array[] {
  if (roleSlot !== 1 && roleSlot !== 2)
    throw new Error(`unknown role slot: ${roleSlot}`);
  const key = `${effort}:${rank}:${roleSlot}`;
  const cached = glyphRoleCache.get(key);
  if (cached) return cached;
  const atlas = loadAtlas(effort);
  const cells = atlas.wideFlags[rank] === 1 ? 2 : 1;
  const srcWidth = cells * atlas.cellWidth;
  const srcOffset = atlas.offsets[rank] as number;
  const rows: Uint8Array[] = [];
  for (let glyphY = 0; glyphY < atlas.cellHeight; glyphY += 1) {
    const start = srcOffset + glyphY * srcWidth;
    const row = new Uint8Array(srcWidth);
    for (let x = 0; x < srcWidth; x += 1) {
      row[x] = (atlas.pixels[start + x] as number) !== 0 ? roleSlot : 0;
    }
    rows.push(row);
  }
  glyphRoleCache.set(key, rows);
  return rows;
}

function atlasForProfile(profile: RenderProfile): DenseAtlas {
  const atlas = loadAtlas(profile.effort);
  if (
    atlas.cellWidth !== profile.cellWidth ||
    atlas.cellHeight > profile.lineHeight
  ) {
    throw new Error(`frozen atlas does not match ${profile.effort} preset`);
  }
  return atlas;
}

function renderDenseAtlasPage(
  lines: string[],
  profile: RenderProfile,
  slotLines: string[] | null,
): {
  pixels: Uint8Array;
  channels: number;
  height: number;
  dropped: number;
  droppedCodepoints: Record<string, number>;
} {
  const atlas = atlasForProfile(profile);
  const height = Math.max(
    profile.padding * 2 + profile.lineHeight,
    profile.padding * 2 + lines.length * profile.lineHeight,
  );
  const framebuffer = new Uint8Array(profile.width * height).fill(0xff);
  const roleMask =
    slotLines !== null ? new Uint8Array(profile.width * height) : null;
  let dropped = 0;
  const droppedCodepoints: Record<string, number> = {};
  let scanlineBlitSafe = true;
  lines.forEach((line, row) => {
    const slotLine =
      slotLines && row < slotLines.length ? (slotLines[row] as string) : "";
    const slotChars = Array.from(slotLine);
    let col = 0;
    const baseY = profile.padding + row * profile.lineHeight;
    const chars = Array.from(line);
    chars.forEach((char, charIndex) => {
      const codepoint = char.codePointAt(0) as number;
      const rank = atlas.ranks.get(codepoint);
      if (rank === undefined) {
        dropped += 1;
        const key = `U+${codepoint.toString(16).toUpperCase().padStart(4, "0")}`;
        droppedCodepoints[key] = (droppedCodepoints[key] ?? 0) + 1;
        col += charCells(char);
        return;
      }
      const wide = atlas.wideFlags[rank] === 1;
      const cells = wide ? 2 : 1;
      const srcWidth = cells * atlas.cellWidth;
      const srcOffset = atlas.offsets[rank] as number;
      const baseX = profile.padding + col * profile.cellWidth;
      let roleSlot = 0;
      if (roleMask !== null && charIndex < slotChars.length) {
        const mark = slotChars[charIndex];
        if (mark === ROLE_MARK_USER) roleSlot = 1;
        else if (mark === ROLE_MARK_ASSISTANT) roleSlot = 2;
      }
      const canBlit =
        scanlineBlitSafe &&
        profile.cellWidth >= atlas.cellWidth &&
        atlas.cellHeight <= profile.lineHeight &&
        baseY >= 0 &&
        baseY + atlas.cellHeight <= height &&
        baseX >= 0 &&
        baseX + srcWidth <= profile.width;
      if (canBlit) {
        const { width: cachedWidth, rows: pixelRows } = denseGlyphScanlines(
          rank,
          profile.effort,
        );
        if (cachedWidth !== srcWidth)
          throw new Error("dense glyph width cache mismatch");
        const roleRows = roleSlot
          ? denseGlyphRoleScanlines(rank, roleSlot, profile.effort)
          : [];
        pixelRows.forEach((pixelRow, glyphY) => {
          const dst = (baseY + glyphY) * profile.width + baseX;
          framebuffer.set(pixelRow, dst);
          if (roleMask !== null && roleRows.length > 0) {
            roleMask.set(roleRows[glyphY] as Uint8Array, dst);
          }
        });
      } else {
        scanlineBlitSafe = false;
        for (let glyphY = 0; glyphY < atlas.cellHeight; glyphY += 1) {
          const dst = (baseY + glyphY) * profile.width + baseX;
          const src = srcOffset + glyphY * srcWidth;
          for (let glyphX = 0; glyphX < srcWidth; glyphX += 1) {
            const coverage = atlas.pixels[src + glyphX] as number;
            if (coverage) {
              const pixel = 255 - coverage;
              const index = dst + glyphX;
              if (index >= framebuffer.length) continue;
              if (pixel < (framebuffer[index] as number))
                framebuffer[index] = pixel;
              if (roleMask !== null && roleSlot) roleMask[index] = roleSlot;
            }
          }
        }
      }
      col += cells;
    });
  });
  if (roleMask !== null) {
    const rgb = roleColoredPixels(framebuffer, roleMask, profile.width, height);
    if (rgb !== null) {
      return { pixels: rgb, channels: 3, height, dropped, droppedCodepoints };
    }
  }
  return {
    pixels: framebuffer,
    channels: 1,
    height,
    dropped,
    droppedCodepoints,
  };
}

function renderTextPagesUncached(
  text: string,
  preset: EffortPreset,
  maxPages: number | null,
  slotText: string | null,
  columns: number | null,
  minPageRows: number,
): RenderedPage[] {
  const [profile, actualColumns] = profileWithColumns(
    profileForPreset(preset),
    columns,
  );
  const lines = visualLines(text, profile, actualColumns);
  let slotLines: string[] | null =
    slotText !== null
      ? visualLines(slotText, profile, actualColumns, true)
      : null;
  if (slotLines !== null && slotLines.length !== lines.length) slotLines = null;
  const perPage = renderRowsPerPage(preset, actualColumns);
  const laidOutPages = splitVisualPages(
    lines,
    perPage,
    preset.readableCharsPerImage,
    minPageRows,
  );
  const pageCount = laidOutPages.length;
  if (maxPages !== null && pageCount > Math.max(0, maxPages)) return [];
  const pages: RenderedPage[] = [];
  let lineCursor = 0;
  for (const chunk of laidOutPages) {
    const initialSlotChunk =
      slotLines !== null
        ? slotLines.slice(lineCursor, lineCursor + chunk.length)
        : null;
    lineCursor += chunk.length;
    const renderLines = pageRenderLines(chunk, profile, actualColumns, perPage);
    if (renderLines.length < minPageRows) return [];
    let slotChunk =
      initialSlotChunk !== null
        ? pageRenderLines(
            initialSlotChunk,
            profile,
            actualColumns,
            perPage,
            true,
          )
        : null;
    if (slotChunk !== null && slotChunk.length !== renderLines.length)
      slotChunk = null;
    const rendered = renderDenseAtlasPage(renderLines, profile, slotChunk);
    if (rendered.dropped > 0) {
      const missing = Object.keys(rendered.droppedCodepoints).sort().join(", ");
      throw new Error(
        `frozen atlas dropped characters after preprocessing: ${missing}`,
      );
    }
    const png =
      rendered.channels === 3
        ? encodeRgbPng(rendered.pixels, profile.width, rendered.height)
        : encodeGrayPng(rendered.pixels, profile.width, rendered.height);
    pages.push(
      new RenderedPage({
        png: new Uint8Array(png),
        width: profile.width,
        height: rendered.height,
        droppedChars: rendered.dropped,
        droppedCodepoints: rendered.droppedCodepoints,
      }),
    );
  }
  return pages;
}

interface CacheInfo {
  hits: number;
  misses: number;
  maxsize: number;
  currsize: number;
}
const renderCache = new Map<string, RenderedPage[]>();
let cacheHits = 0;
let cacheMisses = 0;
const RENDER_CACHE_MAX = 64;

export function renderCacheInfo(): CacheInfo {
  return {
    hits: cacheHits,
    misses: cacheMisses,
    maxsize: RENDER_CACHE_MAX,
    currsize: renderCache.size,
  };
}

export function renderTextPages(
  text: string,
  preset: EffortPreset = LOW_EFFORT_PRESET,
  maxPages: number | null = null,
  slotText: string | null = null,
  opts: { columns?: number | null; minPageRows?: number } = {},
): RenderedPage[] {
  const columns = opts.columns ?? null;
  const minPageRows = opts.minPageRows ?? 0;
  const key = JSON.stringify([
    text,
    preset.effort,
    maxPages,
    slotText,
    columns,
    minPageRows,
  ]);
  const cached = renderCache.get(key);
  if (cached) {
    cacheHits += 1;
    renderCache.delete(key);
    renderCache.set(key, cached);
    return [...cached];
  }
  cacheMisses += 1;
  const rendered = renderTextPagesUncached(
    text,
    preset,
    maxPages,
    slotText,
    columns,
    minPageRows,
  );
  renderCache.set(key, rendered);
  while (renderCache.size > RENDER_CACHE_MAX) {
    const oldest = renderCache.keys().next().value as string;
    renderCache.delete(oldest);
  }
  return [...rendered];
}
