// Port of the file-tool helpers in agents/tools/utils.py:
// truncation metadata/notice, capped snapshot reads on the strict
// decode ladder, and newline-preserving find-and-replace.
import { existsSync, readFileSync, statSync } from "node:fs";
import { decodeTextBytes } from "../utils/file-handling.ts";

export const DEFAULT_MAX_BYTES = 50 * 1024;
export const MAX_FILE_READ_BYTES = 200 * 1024 * 1024;
export const TRUNCATION_METADATA_KEY = "qwenpaw_truncation";
export const MAX_TRUNCATION_NOTICE_BYTES = 1024;
export const TRUNCATION_NOTICE_MARKER = "<<<TRUNCATED>>>";

export type TruncationInfo = Record<string, unknown>;

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

function encodeWithEncoding(text: string, encoding: string): Uint8Array {
  if (encoding === "utf-8" || encoding === "utf-8-sig")
    return new TextEncoder().encode(text);
  if (encoding === "latin-1") {
    const out = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
    return out;
  }
  // cp1252/gbk encoding via TextDecoder is decode-only in web APIs;
  // fall back to UTF-8 bytes for length purposes in truncation paths
  // (callers pass utf-8 by default).
  return new TextEncoder().encode(text);
}

function decodeIgnore(bytes: Uint8Array, encoding: string): string {
  if (encoding === "latin-1") {
    let out = "";
    for (const b of bytes) out += String.fromCodePoint(b);
    return out;
  }
  return new TextDecoder(
    (encoding === "cp1252"
      ? "windows-1252"
      : encoding) as ConstructorParameters<typeof TextDecoder>[0],
  ).decode(bytes);
}

function fitTruncationNotice(notice: string, info: TruncationInfo): string {
  if (utf8ByteLength(notice) <= MAX_TRUNCATION_NOTICE_BYTES) return notice;
  let compact: string;
  if (info["continuation_mode"] === "artifact") {
    compact =
      TRUNCATION_NOTICE_MARKER +
      "\nOversized single line truncated; recovery details are in " +
      "qwenpaw_truncation metadata." +
      `\nThe ${String(info["excerpt_bytes"])}-byte preview starts at line ` +
      `${String(info["start_line"])}. Inspect the saved artifact for the full ` +
      "content.";
  } else {
    compact =
      TRUNCATION_NOTICE_MARKER +
      "\nOutput truncated; recovery details are in " +
      "qwenpaw_truncation metadata." +
      `\nTotal lines: ${String(info["total_lines"])}; ` +
      `excerpt starts at line ${String(info["start_line"])} and contains ` +
      `${String(info["excerpt_bytes"])} bytes.` +
      `\nContinue with read_file at line ${String(info["read_from"])}.`;
  }
  const bytes = new TextEncoder().encode(compact);
  if (bytes.length <= MAX_TRUNCATION_NOTICE_BYTES) return compact;
  return new TextDecoder().decode(bytes.slice(0, MAX_TRUNCATION_NOTICE_BYTES));
}

export function buildTruncationMetadata(args: {
  filePath: string | null;
  fileSizeBytes: number | null;
  totalLines: number;
  startLine: number;
  maxBytes: number;
  excerptBytes: number;
  readFrom: number | null;
  blockIndex?: number;
}): Record<string, Record<string, TruncationInfo>> {
  const info: TruncationInfo = {
    version: 1,
    file_path: args.filePath,
    file_size_bytes: args.fileSizeBytes,
    total_lines: args.totalLines,
    start_line: args.startLine,
    max_bytes: args.maxBytes,
    excerpt_bytes: args.excerptBytes,
    read_from: args.readFrom,
  };
  let notice: string;
  if (args.readFrom === null) {
    info["continuation_mode"] = "artifact";
    notice =
      TRUNCATION_NOTICE_MARKER +
      "\nThe output above was truncated." +
      `\nThe full content is saved to the file and contains ${args.totalLines} lines in total.` +
      `\nThis excerpt starts at line ${args.startLine} and covers the first ${args.excerptBytes} bytes of an oversized line.` +
      "\nThe remaining content is part of the same oversized line, so line-based continuation is unavailable." +
      `\nInspect the saved artifact at file_path="${args.filePath ?? ""}" with a byte- or structure-aware tool.`;
  } else {
    notice =
      TRUNCATION_NOTICE_MARKER +
      "\nThe output above was truncated." +
      `\nThe full content is saved to the file and contains ${args.totalLines} lines in total.` +
      `\nThis excerpt starts at line ${args.startLine} and covers the next ${args.excerptBytes} bytes.` +
      "\nIf the current content is not enough, call `read_file` with " +
      `file_path="${args.filePath ?? ""}" start_line=${args.readFrom} to read more.`;
  }
  info["notice"] = fitTruncationNotice(notice, info);
  return {
    [TRUNCATION_METADATA_KEY]: {
      [String(args.blockIndex ?? 0)]: info,
    },
  };
}

function truncateFresh(args: {
  text: string;
  startLine: number;
  totalLines: number;
  maxBytes: number;
  filePath: string | null;
  fileSizeBytes: number | null;
  encoding: string;
  blockIndex: number;
}): [string, Record<string, Record<string, TruncationInfo>>] {
  const textBytes = encodeWithEncoding(args.text, args.encoding);
  if (textBytes.length <= args.maxBytes) return [args.text, {}];
  const result = decodeIgnore(textBytes.slice(0, args.maxBytes), args.encoding);
  const newlineCount = (result.match(/\n/g) ?? []).length;
  const nextLine = args.startLine + Math.max(1, newlineCount);
  let readFrom: number | null;
  if (newlineCount === 0) readFrom = null;
  else if (nextLine <= args.totalLines) readFrom = nextLine;
  else if (args.startLine < args.totalLines) readFrom = args.totalLines;
  else readFrom = null;
  const metadata = buildTruncationMetadata({
    filePath: args.filePath,
    fileSizeBytes: args.fileSizeBytes ?? textBytes.length,
    totalLines: args.totalLines,
    startLine: args.startLine,
    maxBytes: args.maxBytes,
    excerptBytes: encodeWithEncoding(result, args.encoding).length,
    readFrom,
    blockIndex: args.blockIndex,
  });
  const info = metadata[TRUNCATION_METADATA_KEY]![String(args.blockIndex)]!;
  return [result + String(info["notice"]), metadata];
}

function legacyTruncationMetadata(
  text: string,
  blockIndex: number,
): Record<string, Record<string, TruncationInfo>> {
  const notice = text.split(TRUNCATION_NOTICE_MARKER)[1] ?? "";
  const patterns: Record<string, RegExp> = {
    total_lines: /contains (\d+) lines in total/,
    start_line: /starts at line (\d+)/,
    max_bytes: /covers the next (\d+) bytes/,
    read_from: /start_line=(\d+) to read more/,
  };
  const values: Record<string, number> = {};
  for (const [key, pattern] of Object.entries(patterns)) {
    const match = pattern.exec(notice);
    if (!match) return {};
    values[key] = Number(match[1]);
  }
  const pathMatch =
    /file_path=(?:"([^"]*)"|(.*)) start_line=\d+ to read more/.exec(notice);
  const filePath = pathMatch ? (pathMatch[1] ?? pathMatch[2] ?? null) : null;
  return buildTruncationMetadata({
    filePath,
    fileSizeBytes: null,
    excerptBytes: utf8ByteLength(text.split(TRUNCATION_NOTICE_MARKER)[0] ?? ""),
    totalLines: values["total_lines"]!,
    startLine: values["start_line"]!,
    maxBytes: values["max_bytes"]!,
    readFrom: values["read_from"]!,
    blockIndex,
  });
}

function retruncate(args: {
  text: string;
  maxBytes: number;
  metadata: Record<string, unknown> | null;
  encoding: string;
  blockIndex: number;
}): [string, Record<string, Record<string, TruncationInfo>>] {
  const byBlock = args.metadata?.[TRUNCATION_METADATA_KEY];
  let info: TruncationInfo | undefined;
  if (
    byBlock !== null &&
    typeof byBlock === "object" &&
    !Array.isArray(byBlock)
  ) {
    const candidate = (byBlock as Record<string, unknown>)[
      String(args.blockIndex)
    ];
    if (candidate !== null && typeof candidate === "object")
      info = candidate as TruncationInfo;
  }
  if (!info) {
    const legacy = legacyTruncationMetadata(args.text, args.blockIndex);
    info = legacy[TRUNCATION_METADATA_KEY]?.[String(args.blockIndex)];
  }
  if (!info) return [args.text, {}];
  const startLine = Number(info["start_line"]);
  const totalLines = Number(info["total_lines"]);
  if (
    !Number.isInteger(startLine) ||
    !Number.isInteger(totalLines) ||
    startLine < 1 ||
    totalLines < startLine
  )
    return [args.text, {}];
  const oldNotice = typeof info["notice"] === "string" ? info["notice"] : "";
  const originalContent =
    oldNotice && args.text.endsWith(oldNotice)
      ? args.text.slice(0, args.text.length - oldNotice.length)
      : (args.text.split(TRUNCATION_NOTICE_MARKER)[0] ?? "");
  const textBytes = encodeWithEncoding(originalContent, args.encoding);
  if (textBytes.length <= args.maxBytes) return [args.text, {}];
  const result = decodeIgnore(textBytes.slice(0, args.maxBytes), args.encoding);
  const newlineCount = (result.match(/\n/g) ?? []).length;
  const nextLine = startLine + Math.max(1, newlineCount);
  const readFrom = info["continuation_mode"] === "artifact" ? null : nextLine;
  const updated = buildTruncationMetadata({
    filePath: typeof info["file_path"] === "string" ? info["file_path"] : null,
    fileSizeBytes:
      typeof info["file_size_bytes"] === "number"
        ? info["file_size_bytes"]
        : null,
    totalLines,
    startLine,
    maxBytes: args.maxBytes,
    excerptBytes: encodeWithEncoding(result, args.encoding).length,
    readFrom,
    blockIndex: args.blockIndex,
  });
  const updatedInfo =
    updated[TRUNCATION_METADATA_KEY]![String(args.blockIndex)]!;
  return [result + String(updatedInfo["notice"]), updated];
}

export function truncateTextOutput(
  text: string,
  args: {
    startLine?: number;
    totalLines?: number;
    maxBytes?: number;
    filePath?: string | null;
    fileSizeBytes?: number | null;
    metadata?: Record<string, unknown> | null;
    encoding?: string;
    blockIndex?: number;
  } = {},
): [string, Record<string, Record<string, TruncationInfo>>] {
  const {
    startLine = 1,
    totalLines = 0,
    maxBytes = DEFAULT_MAX_BYTES,
    filePath = null,
    fileSizeBytes = null,
    metadata = null,
    encoding = "utf-8",
    blockIndex = 0,
  } = args;
  if (!text) return [text, {}];
  if (maxBytes <= 0) return [text, {}];
  try {
    if (text.includes(TRUNCATION_NOTICE_MARKER))
      return retruncate({ text, maxBytes, metadata, encoding, blockIndex });
    return truncateFresh({
      text,
      startLine,
      totalLines,
      maxBytes,
      filePath,
      fileSizeBytes,
      encoding,
      blockIndex,
    });
  } catch (exc) {
    console.warn(
      `truncate_text_output failed, returning original text: ${exc instanceof Error ? exc.message : String(exc)}`,
    );
    return [text, {}];
  }
}

export function readFileBytesSync(
  filePath: string,
  maxBytes: number,
): [Uint8Array, boolean] {
  if (!existsSync(filePath)) {
    const err = new Error(`ENOENT: ${filePath}`);
    err.name = "FileNotFoundError";
    throw err;
  }
  const stat = statSync(filePath);
  if (!stat.isFile()) {
    const err = new Error(`EISDIR: ${filePath}`);
    err.name = "IsADirectoryError";
    throw err;
  }
  const readSize = Math.min(stat.size, maxBytes);
  const buffer = readFileSync(filePath);
  return [buffer.subarray(0, readSize), stat.size > readSize];
}

export function readFileSafeSync(filePath: string, maxBytes: number): string {
  const [content, truncated] = readFileBytesSync(filePath, maxBytes);
  return decodeTextBytes(content, {
    normalizeNewlines: true,
    truncated,
    fileName: filePath,
  }).text;
}

export function readFileNativeWithEncodingSync(
  filePath: string,
  maxBytes: number,
): [string, string, boolean] {
  const [content, truncated] = readFileBytesSync(filePath, maxBytes);
  const decoded = decodeTextBytes(content, {
    normalizeNewlines: false,
    truncated,
    fileName: filePath,
  });
  return [decoded.text, decoded.encoding, decoded.lossy];
}

export function toLf(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function singleNewlineStyle(text: string): string | null {
  if (!text.includes("\r")) return "\n";
  const stripped = text.replace(/\r\n/g, "");
  const hasCrlf = stripped.length !== text.length;
  const hasLoneCr = stripped.includes("\r");
  const hasLoneLf = stripped.includes("\n");
  const count = [hasCrlf, hasLoneCr, hasLoneLf].filter(Boolean).length;
  if (count > 1) return null;
  if (hasCrlf) return "\r\n";
  if (hasLoneCr) return "\r";
  return "\n";
}

function applyNewlineStyle(text: string, newline: string): string {
  const normalized = toLf(text);
  if (newline === "\n") return normalized;
  return normalized.replace(/\n/g, newline);
}

function nextLineEnding(text: string, start: number): [number, string] | null {
  const carriage = text.indexOf("\r", start);
  const lineFeed = text.indexOf("\n", start);
  if (carriage < 0 && lineFeed < 0) return null;
  if (carriage < 0 || (lineFeed >= 0 && lineFeed < carriage))
    return [lineFeed, "\n"];
  if (carriage + 1 < text.length && text[carriage + 1] === "\n")
    return [carriage, "\r\n"];
  return [carriage, "\r"];
}

function firstLineEnding(
  text: string,
  start: number,
  end: number,
): string | null {
  const found = nextLineEnding(text, start);
  if (!found || found[0] >= end) return null;
  return found[1];
}

function lastLineEnding(text: string, end: number): string | null {
  const carriage = text.lastIndexOf("\r", end - 1);
  const lineFeed = text.lastIndexOf("\n", end - 1);
  if (carriage < 0 && lineFeed < 0) return null;
  if (lineFeed > carriage) {
    if (lineFeed > 0 && text[lineFeed - 1] === "\r") return "\r\n";
    return "\n";
  }
  if (carriage + 1 < text.length && text[carriage + 1] === "\n") return "\r\n";
  return "\r";
}

function newlineStyleForSpan(
  original: string,
  start: number,
  end: number,
): string {
  const inSpan = firstLineEnding(original, start, end);
  if (inSpan) return inSpan;
  const after = firstLineEnding(original, end, original.length);
  if (after) return after;
  return lastLineEnding(original, start) ?? "\n";
}

class LineEndingCursor {
  private from = 0;
  private pos = -1;
  private style = "\n";
  private cached = false;
  private readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
  styleFor(start: number, end: number): string {
    if (this.cached && this.from <= start && start <= this.pos)
      return this.style;
    this.style = newlineStyleForSpan(this.text, start, end);
    const found = nextLineEnding(this.text, start);
    this.pos = found ? found[0] : this.text.length;
    this.from = start;
    this.cached = true;
    return this.style;
  }
}

function restyleNewlines(newText: string, newline: string): string {
  return applyNewlineStyle(newText, newline);
}

function splitLineAt(text: string, start: number): [string, string, number] {
  const carriage = text.indexOf("\r", start);
  const lineFeed = text.indexOf("\n", start);
  if (carriage < 0 && lineFeed < 0) return [text.slice(start), "", text.length];
  if (carriage < 0 || (lineFeed >= 0 && lineFeed < carriage))
    return [text.slice(start, lineFeed), "\n", lineFeed + 1];
  if (carriage + 1 < text.length && text[carriage + 1] === "\n")
    return [text.slice(start, carriage), "\r\n", carriage + 2];
  return [text.slice(start, carriage), "\r", carriage + 1];
}

function advanceLfOffset(
  original: string,
  origIndex: number,
  normIndex: number,
  target: number,
): [number, number] {
  const limit = original.length;
  let oi = origIndex;
  let ni = normIndex;
  while (ni < target && oi < limit) {
    if (original[oi] !== "\r") {
      const budget = target - ni;
      const windowEnd = oi + budget;
      const nextCr = original.indexOf("\r", oi);
      if (nextCr < 0 || nextCr >= windowEnd) {
        const step = Math.min(budget, limit - oi);
        oi += step;
        ni += step;
      } else {
        const gap = nextCr - oi;
        oi = nextCr;
        ni += gap;
      }
      continue;
    }
    if (oi + 1 < limit && original[oi + 1] === "\n") oi += 2;
    else oi += 1;
    ni += 1;
  }
  return [oi, ni];
}

function joinPreservingLfBreaks(left: string, right: string): string {
  if (left.endsWith("\r") && right.startsWith("\n")) return left + "\n" + right;
  return left + right;
}

function writePreservingLfBreaks(
  buffer: string[],
  tail: string,
  part: string,
): string {
  if (!part) return tail;
  const head = part.slice(0, 1);
  const boundary = joinPreservingLfBreaks(tail, head);
  const inserted = boundary.slice(tail.length, boundary.length - head.length);
  if (inserted) buffer.push(inserted);
  buffer.push(part);
  return part.slice(-1);
}

function concatPreservingLfBreaks(parts: string[]): string {
  const buffer: string[] = [];
  let tail = "";
  for (const part of parts) tail = writePreservingLfBreaks(buffer, tail, part);
  return buffer.join("");
}

function lineEndingsInSpan(text: string, start: number, end: number): string[] {
  const endings: string[] = [];
  let index = start;
  while (index < end) {
    const carriage = text.indexOf("\r", index);
    const lineFeed = text.indexOf("\n", index);
    if ((carriage < 0 || carriage >= end) && (lineFeed < 0 || lineFeed >= end))
      break;
    if (
      carriage < 0 ||
      carriage >= end ||
      (lineFeed >= 0 && lineFeed < carriage && lineFeed < end)
    ) {
      endings.push("\n");
      index = lineFeed + 1;
      continue;
    }
    if (carriage + 1 < end && text[carriage + 1] === "\n") {
      endings.push("\r\n");
      index = carriage + 2;
      continue;
    }
    endings.push("\r");
    index = carriage + 1;
  }
  return endings;
}

function applyPositionalEndings(
  normalizedNew: string,
  endings: string[],
): string {
  if (endings.every((e) => e === "\n")) return normalizedNew;
  const pieces = normalizedNew.split("\n");
  const parts: string[] = [];
  pieces.forEach((piece, i) => {
    if (i > 0) parts.push(endings[i - 1]!);
    parts.push(piece);
  });
  return concatPreservingLfBreaks(parts);
}

function cachedRestyle(
  normalizedNew: string,
  style: string,
  cache: Map<string, string>,
): string {
  const hit = cache.get(style);
  if (hit !== undefined) return hit;
  const cached =
    style === "\n" || !normalizedNew.includes("\n")
      ? normalizedNew
      : normalizedNew.replace(/\n/g, style);
  cache.set(style, cached);
  return cached;
}

function restyleMixedReplacement(
  original: string,
  start: number,
  end: number,
  normalizedNew: string,
  oldBreaks: number,
  newBreaks: number,
  cache: Map<string, string>,
  styles: LineEndingCursor,
): string {
  if (newBreaks === oldBreaks) {
    if (newBreaks === 0) return normalizedNew;
    const endings = lineEndingsInSpan(original, start, end);
    if (endings.length === newBreaks)
      return applyPositionalEndings(normalizedNew, endings);
  }
  const style = styles.styleFor(start, end);
  return cachedRestyle(normalizedNew, style, cache);
}

function replaceEmptyPattern(original: string, newText: string): string {
  if (newText === "") return original;
  if (original === "") return restyleNewlines(newText, "\n");
  const parts: string[] = [];
  let lastStyle = "\n";
  let index = 0;
  const limit = original.length;
  while (index < limit) {
    const [content, ending, next] = splitLineAt(original, index);
    index = next;
    const style = ending || lastStyle;
    if (ending) lastStyle = ending;
    const styled = restyleNewlines(newText, style);
    for (const ch of content) {
      parts.push(styled);
      parts.push(ch);
    }
    parts.push(styled);
    if (ending) parts.push(ending);
  }
  if (original.endsWith("\n") || original.endsWith("\r"))
    parts.push(restyleNewlines(newText, lastStyle));
  return concatPreservingLfBreaks(parts);
}

function replaceMixedNewlines(
  original: string,
  oldText: string,
  newText: string,
): string | null {
  const normalized = toLf(original);
  if (oldText === "") return replaceEmptyPattern(original, newText);
  const oldLen = oldText.length;
  let foundAt = normalized.indexOf(oldText);
  if (foundAt < 0) return null;
  const normalizedNew = toLf(newText);
  const newBreaks = (normalizedNew.match(/\n/g) ?? []).length;
  const oldBreaks = (oldText.match(/\n/g) ?? []).length;
  const fallbackStyles = new Map<string, string>();
  const styles = new LineEndingCursor(original);
  const buffer: string[] = [];
  let tail = "";
  let origIndex = 0;
  let normIndex = 0;
  while (foundAt >= 0) {
    const gapStart = origIndex;
    [origIndex, normIndex] = advanceLfOffset(
      original,
      origIndex,
      normIndex,
      foundAt,
    );
    const origStart = origIndex;
    const matchEnd = foundAt + oldLen;
    [origIndex, normIndex] = advanceLfOffset(
      original,
      origIndex,
      normIndex,
      matchEnd,
    );
    tail = writePreservingLfBreaks(
      buffer,
      tail,
      original.slice(gapStart, origStart),
    );
    tail = writePreservingLfBreaks(
      buffer,
      tail,
      restyleMixedReplacement(
        original,
        origStart,
        origIndex,
        normalizedNew,
        oldBreaks,
        newBreaks,
        fallbackStyles,
        styles,
      ),
    );
    foundAt = normalized.indexOf(oldText, matchEnd);
  }
  writePreservingLfBreaks(buffer, tail, original.slice(origIndex));
  return buffer.join("");
}

export function replaceTextPreservingNewlines(
  original: string,
  oldText: string,
  newText: string,
): string | null {
  const style = singleNewlineStyle(original);
  if (style === null) return replaceMixedNewlines(original, oldText, newText);
  const normalized = toLf(original);
  if (!normalized.includes(oldText)) return null;
  if (oldText === "") {
    // Python str.replace("", new) inserts at every boundary,
    // including both ends; JS split/join would skip the ends.
    const ins = toLf(newText);
    let replaced = "";
    for (const ch of normalized) replaced += ins + ch;
    replaced += ins;
    return applyNewlineStyle(replaced, style);
  }
  const replaced = normalized.split(oldText).join(toLf(newText));
  return applyNewlineStyle(replaced, style);
}
