import { mkdtempSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";

const FENCE_RE = /^(`{3,}|~{3,})/;
const TABLE_SEPARATOR_RE = /^\s*\|?\s*:?-{3,}:?(\s*\|\s*:?-{3,}:?)*\s*\|?\s*$/;

function isTableSeparator(line: string): boolean {
  return TABLE_SEPARATOR_RE.test(line) && line.includes("-");
}

function splitTableBlock(tableLines: string[], maxLen: number): string[] {
  if (tableLines.length < 2) return [tableLines.join("\n")];
  const header = tableLines[0] as string;
  const separator = tableLines[1] as string;
  const dataRows = tableLines.slice(2);
  if (dataRows.length === 0) return [tableLines.join("\n")];
  const preamble = `${header}\n${separator}`;
  const preambleLen = preamble.length + 1;
  const chunks: string[] = [];
  let currentRows: string[] = [];
  let currentLen = preambleLen;
  for (const row of dataRows) {
    const rowLen = row.length + 1;
    if (currentRows.length > 0 && currentLen + rowLen > maxLen) {
      chunks.push(`${preamble}\n${currentRows.join("\n")}`);
      currentRows = [];
      currentLen = preambleLen;
    }
    currentRows.push(row);
    currentLen += rowLen;
  }
  if (currentRows.length > 0) {
    chunks.push(`${preamble}\n${currentRows.join("\n")}`);
  }
  return chunks;
}

function collectTableLines(
  lines: string[],
  start: number,
): { tableLines: string[]; nextIndex: number } {
  const tableLines = [lines[start] as string, lines[start + 1] as string];
  let cursor = start + 2;
  while (cursor < lines.length && (lines[cursor] as string).includes("|")) {
    if (FENCE_RE.test((lines[cursor] as string).trim())) break;
    tableLines.push(lines[cursor] as string);
    cursor++;
  }
  return { tableLines, nextIndex: cursor };
}

class SplitBuffer {
  chunks: string[] = [];
  private current: string[] = [];
  private length = 0;
  fenceOpen = "";

  private readonly maxLen: number;

  constructor(maxLen: number) {
    this.maxLen = maxLen;
  }

  private flush(): void {
    let body = this.current.join("").replace(/\n+$/, "");
    if (this.fenceOpen) body += "\n```";
    this.chunks.push(body);
    this.current = [];
    this.length = 0;
  }

  private flushFor(incomingLen: number): void {
    if (this.current.length === 0 || this.length + incomingLen <= this.maxLen) {
      return;
    }
    const savedFence = this.fenceOpen;
    this.flush();
    if (savedFence) {
      const reopener = `${savedFence}\n`;
      this.current.push(reopener);
      this.length = reopener.length;
    }
  }

  private hardSplitLongLine(line: string): void {
    for (let k = 0; k < line.length; k += this.maxLen) {
      this.chunks.push(line.slice(k, k + this.maxLen));
    }
  }

  emitLine(line: string): void {
    const lineWithNl = `${line}\n`;
    this.flushFor(lineWithNl.length);
    if (lineWithNl.length > this.maxLen) {
      this.hardSplitLongLine(line);
      return;
    }
    this.current.push(lineWithNl);
    this.length += lineWithNl.length;
  }

  emitTableChunk(tableText: string): void {
    const block = `${tableText.replace(/\n+$/, "")}\n`;
    if (this.current.length > 0 && this.length + block.length > this.maxLen) {
      this.flush();
    }
    if (block.length > this.maxLen && this.current.length === 0) {
      this.chunks.push(block.replace(/\n+$/, ""));
      return;
    }
    this.current.push(block);
    this.length += block.length;
  }

  finalize(): string[] {
    if (this.current.length > 0) {
      this.chunks.push(this.current.join("").replace(/\n+$/, ""));
    }
    return this.chunks.filter((c) => c.trim());
  }
}

/** Split text into chunks of at most maxLen chars, keeping code fences
 * and GFM tables renderable across chunk boundaries. */
export function splitText(text: string, maxLen = 3000): string[] {
  if (text.length <= maxLen) return [text];
  const buf = new SplitBuffer(maxLen);
  const lines = text.split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] as string;
    const stripped = line.trim();
    if (FENCE_RE.test(stripped)) {
      buf.fenceOpen = buf.fenceOpen ? "" : stripped;
      buf.emitLine(line);
      i++;
      continue;
    }
    const isTableStart =
      !buf.fenceOpen &&
      line.includes("|") &&
      i + 1 < lines.length &&
      isTableSeparator(lines[i + 1] as string);
    if (isTableStart) {
      const { tableLines, nextIndex } = collectTableLines(lines, i);
      for (const chunk of splitTableBlock(tableLines, maxLen)) {
        buf.emitTableChunk(chunk);
      }
      i = nextIndex;
      continue;
    }
    buf.emitLine(line);
    i++;
  }
  return buf.finalize();
}

const MESSAGE_SEPARATOR_RE = /^\s*---\s*$/;

/** Split a channel reply into separate messages at standalone `---`
 * separator lines (surrounded by blank lines) that the model emitted
 * to mark message boundaries. Separator-looking lines inside code
 * fences never split, so code blocks, lists, and tables stay intact.
 * Returns the text as a single segment when no separator is present,
 * which preserves the pre-existing single-message behavior. */
export function splitMessageSegments(text: string): string[] {
  const lines = text.split("\n");
  const segments: string[] = [];
  let current: string[] = [];
  let fenceOpen = false;
  const flush = () => {
    const segment = current.join("\n").trim();
    if (segment) segments.push(segment);
    current = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const stripped = line.trim();
    if (FENCE_RE.test(stripped)) {
      fenceOpen = !fenceOpen;
      current.push(line);
      continue;
    }
    const prevBlank = i === 0 || (lines[i - 1] as string).trim() === "";
    const nextBlank =
      i === lines.length - 1 || (lines[i + 1] as string).trim() === "";
    if (
      !fenceOpen &&
      MESSAGE_SEPARATOR_RE.test(line) &&
      prevBlank &&
      nextBlank
    ) {
      flush();
      continue;
    }
    current.push(line);
  }
  flush();
  return segments.length > 0 ? segments : [text];
}

/** Convert file:// URL or plain local path to a local path (no checks). */
export function fileUrlToLocalPath(url: string): string | null {
  if (!url || typeof url !== "string") return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("file://")) {
    try {
      const parsed = new URL(trimmed);
      let path = decodeURIComponent(parsed.pathname);
      if (!path && parsed.hostname) {
        path = `//${parsed.hostname}`;
      }
      return path || null;
    } catch {
      return null;
    }
  }
  if (/^https?:\/\//i.test(trimmed)) return null;
  if (
    /^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed) &&
    !/^[A-Za-z]:[\\/]/.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

const DATA_URL_MAX_BYTES = 64 * 1024 * 1024;
const SUFFIX_BY_MIME: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "application/pdf": ".pdf",
  "text/plain": ".txt",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "video/mp4": ".mp4",
};

export interface MaterializedMedia {
  path: string;
  filename: string;
  cleanup: () => void;
}

/** Decode a data: URL into a temp file under directory; plain values
 * pass through unchanged with a no-op cleanup. Returns null on reject. */
export function materializeDataUrl(
  value: string,
  directory: string,
  opts: { filenameHint?: string; maxBytes?: number } = {},
): MaterializedMedia | null {
  if (typeof value !== "string" || !value.startsWith("data:")) {
    return {
      path: value,
      filename: opts.filenameHint ?? "",
      cleanup: () => undefined,
    };
  }
  const comma = value.indexOf(",");
  if (comma === -1) return null;
  const meta = value.slice(5, comma);
  const isBase64 = /;base64$/i.test(meta) || meta.includes(";base64");
  const mime = meta.split(";")[0]?.toLowerCase() || "application/octet-stream";
  const dataPart = value.slice(comma + 1);
  let bytes: Buffer;
  try {
    bytes = isBase64
      ? Buffer.from(dataPart.replace(/\s+/g, ""), "base64")
      : Buffer.from(decodeURIComponent(dataPart), "utf8");
  } catch {
    return null;
  }
  if (bytes.length > (opts.maxBytes ?? DATA_URL_MAX_BYTES)) return null;
  const dir = mkdtempSync(join(directory, "outbound-"));
  const suffix =
    SUFFIX_BY_MIME[mime] ??
    opts.filenameHint?.match(/\.[A-Za-z0-9]+$/)?.[0] ??
    ".bin";
  const path = join(dir, `outbound_${Date.now().toString(36)}${suffix}`);
  writeFileSync(path, bytes);
  return {
    path,
    filename: opts.filenameHint ?? `outbound${suffix}`,
    cleanup: () => {
      try {
        unlinkSync(path);
      } catch {
        // Already removed.
      }
    },
  };
}
