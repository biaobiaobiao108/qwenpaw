import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { randomBytes } from "node:crypto";

// Port of src/qwenpaw/services/workspace_files.py: safe bounded
// filesystem primitives for the unified Files workspace.

export const DEFAULT_PAGE_SIZE = 200;
export const MAX_PAGE_SIZE = 500;
export const DEFAULT_CHUNK_SIZE = 256 * 1024;
export const MAX_CHUNK_SIZE = 1024 * 1024;
export const MAX_API_PATH_BYTES = 4096;

const SKIPPED_NAMES = new Set([
  ".git",
  ".hypothesis",
  ".mypy_cache",
  ".pytest_cache",
  ".ruff_cache",
  ".venv",
  "__pycache__",
  "node_modules",
]);

const WINDOWS_RESERVED_NAMES = new Set([
  "aux",
  "con",
  "nul",
  "prn",
  ...Array.from({ length: 9 }, (_, i) => "com" + String(i + 1)),
  ...Array.from({ length: 9 }, (_, i) => "lpt" + String(i + 1)),
]);

const TEXT_EXTENSIONS = new Set([
  ".bash",
  ".c",
  ".cc",
  ".cpp",
  ".css",
  ".csv",
  ".go",
  ".h",
  ".htm",
  ".html",
  ".ini",
  ".java",
  ".js",
  ".json",
  ".jsx",
  ".less",
  ".log",
  ".md",
  ".mdx",
  ".php",
  ".py",
  ".rb",
  ".rs",
  ".scss",
  ".sh",
  ".sql",
  ".swift",
  ".toml",
  ".ts",
  ".tsx",
  ".txt",
  ".xml",
  ".yaml",
  ".yml",
]);

const IMAGE_EXTENSIONS = new Set([
  ".bmp",
  ".gif",
  ".ico",
  ".jpeg",
  ".jpg",
  ".png",
  ".svg",
  ".webp",
]);

export class InvalidWorkspacePath extends Error {}
export class InvalidCursor extends Error {}
export class FileVersionConflict extends Error {}
export class FileNotFoundError extends Error {}
export class NotADirectoryError extends Error {}

function validateSegment(segment: string, portable: boolean): void {
  if (!segment || segment === "." || segment === "..") {
    throw new InvalidWorkspacePath("Path contains an invalid segment");
  }
  if (segment.includes("\u0000")) {
    throw new InvalidWorkspacePath("Path contains a null byte");
  }
  if (portable && (segment.endsWith(" ") || segment.endsWith("."))) {
    throw new InvalidWorkspacePath(
      "Path segments cannot end with a space or dot",
    );
  }
  if (Buffer.byteLength(segment, "utf8") > 255) {
    throw new InvalidWorkspacePath("Path segment is too long");
  }
  const stem = segment.split(".", 1)[0]!.toLowerCase();
  if (portable && WINDOWS_RESERVED_NAMES.has(stem)) {
    throw new InvalidWorkspacePath("Path uses a reserved Windows name");
  }
}

/**
 * Resolve symlinks in the existing prefix of `target` and verify
 * the real path stays inside the real root. Lexical checks alone
 * let a symlink planted in the workspace escape the root.
 * Returns the lexical target when no prefix exists yet.
 */
export function assertRealPathInside(root: string, target: string): string {
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch {
    return target;
  }
  let existing = target;
  const suffix: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(existing);
      const resolved = suffix.length ? join(real, ...suffix) : real;
      if (resolved !== realRoot && !resolved.startsWith(realRoot + sep)) {
        throw new InvalidWorkspacePath("Path resolves outside the workspace");
      }
      return target;
    } catch (exc) {
      if (exc instanceof InvalidWorkspacePath) throw exc;
      const parent = dirname(existing);
      if (parent === existing) return target;
      suffix.unshift(basename(existing));
      existing = parent;
    }
  }
}

export function resolveWorkspacePath(
  root: string,
  apiPath: string,
  opts: { allowRoot?: boolean; portable?: boolean } = {},
): string {
  if (typeof apiPath !== "string") {
    throw new InvalidWorkspacePath("Path must be a string");
  }
  if (Buffer.byteLength(apiPath, "utf8") > MAX_API_PATH_BYTES) {
    throw new InvalidWorkspacePath("Path is too long");
  }
  if (apiPath.includes("\\")) {
    throw new InvalidWorkspacePath("Path must use POSIX separators");
  }
  if (apiPath.startsWith("/") || apiPath.startsWith("//")) {
    throw new InvalidWorkspacePath("Absolute paths are not allowed");
  }
  if (apiPath.length >= 2 && apiPath[1] === ":") {
    throw new InvalidWorkspacePath("Drive-prefixed paths are not allowed");
  }
  let segments: string[] = [];
  if (apiPath === "") {
    if (!opts.allowRoot) throw new InvalidWorkspacePath("Path cannot be empty");
  } else {
    segments = apiPath.split("/");
    for (const segment of segments)
      validateSegment(segment, opts.portable ?? false);
  }
  const resolvedRoot = resolve(root);
  const target = resolve(resolvedRoot, ...segments);
  if (target !== resolvedRoot && !target.startsWith(resolvedRoot + sep)) {
    throw new InvalidWorkspacePath("Path resolves outside the workspace");
  }
  return assertRealPathInside(root, target);
}

function encodeCursor(offset: number): string {
  const payload = JSON.stringify({ offset });
  return Buffer.from(payload, "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function decodeCursor(cursor: string | null): number {
  if (cursor === null) return 0;
  try {
    const payload = Buffer.from(cursor, "base64url").toString("utf8");
    const value = JSON.parse(payload) as Record<string, unknown>;
    const offset = value.offset;
    if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0) {
      throw new Error("bad cursor");
    }
    return offset;
  } catch {
    throw new InvalidCursor("Invalid directory cursor");
  }
}

export function previewKind(path: string, isDirectory: boolean): string {
  if (isDirectory) return "directory";
  const dot = path.lastIndexOf(".");
  const suffix = dot >= 0 ? path.slice(dot).toLowerCase() : "";
  if (IMAGE_EXTENSIONS.has(suffix)) return "image";
  if (suffix === ".pdf") return "pdf";
  if (suffix === ".csv") return "csv";
  if (TEXT_EXTENSIONS.has(suffix) || !suffix) return "text";
  return "binary";
}

export function modifiedAt(mtimeMs: number): string {
  return new Date(mtimeMs).toISOString().replace(/Z$/, "+00:00");
}

export interface DirectoryEntryInfo {
  kind: string;
  modified_at: string;
  name: string;
  path: string;
  preview_kind: string;
  size: number | null;
}

export function listDirectory(
  root: string,
  apiPath: string,
  cursor: string | null,
  limit: number,
): {
  directory: string;
  entries: DirectoryEntryInfo[];
  has_more: boolean;
  next_cursor: string | null;
} {
  const directory = resolveWorkspacePath(root, apiPath, { allowRoot: true });
  let isDir: boolean;
  try {
    isDir = statSync(directory).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) throw new NotADirectoryError(apiPath);
  const offset = decodeCursor(cursor);
  const pageSize = Math.min(Math.max(limit, 1), MAX_PAGE_SIZE);
  // Sort bare names first (lowercase key precomputed once per entry);
  // stat only the returned page. Previously every entry was lstat'ed
  // and ISO-formatted before pagination, so a 10k-entry directory
  // paid full metadata cost for a 500-entry page.
  const names: Array<{ name: string; lower: string; isDir: boolean }> = [];
  for (const dirent of readdirSync(directory, { withFileTypes: true })) {
    const name = dirent.name;
    if (name.startsWith(".") || SKIPPED_NAMES.has(name)) continue;
    names.push({
      name,
      lower: name.toLowerCase(),
      isDir: dirent.isDirectory(),
    });
  }
  names.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    if (a.lower !== b.lower) return a.lower < b.lower ? -1 : 1;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
  const pageNames = names.slice(offset, offset + pageSize);
  const entries: DirectoryEntryInfo[] = [];
  for (const { name, isDir } of pageNames) {
    let info;
    try {
      info = lstatSync(join(directory, name));
    } catch {
      continue;
    }
    const kind = isDir ? "directory" : "file";
    entries.push({
      kind,
      modified_at: modifiedAt(info.mtimeMs),
      name,
      path: apiPath ? apiPath + "/" + name : name,
      preview_kind: previewKind(name, kind === "directory"),
      size: kind === "file" ? info.size : null,
    });
  }
  const nextOffset = offset + pageNames.length;
  const hasMore = nextOffset < names.length;
  return {
    directory: apiPath,
    entries,
    has_more: hasMore,
    next_cursor: hasMore ? encodeCursor(nextOffset) : null,
  };
}

export function fileEtag(mtimeNs: bigint, size: number): string {
  return 'W/"' + mtimeNs.toString() + "-" + String(size) + '"';
}

function statBigint(path: string) {
  return statSync(path, { bigint: true });
}

export function getFileMetadata(root: string, apiPath: string) {
  const target = resolveWorkspacePath(root, apiPath);
  const info = statBigint(target);
  if (!info.isFile()) throw new FileNotFoundError(apiPath);
  return {
    etag: fileEtag(info.mtimeNs, Number(info.size)),
    modified_at: modifiedAt(Number(info.mtimeMs)),
    path: apiPath,
    preview_kind: previewKind(target, false),
    size: Number(info.size),
  };
}

function endsWithIncompleteSequence(bytes: Buffer): boolean {
  // True when the buffer ends inside a multi-byte UTF-8 sequence.
  let i = bytes.length - 1;
  let continuations = 0;
  while (i >= 0 && (bytes[i]! & 0xc0) === 0x80) {
    continuations++;
    i--;
  }
  if (i < 0) return false;
  const lead = bytes[i]!;
  let expected: number;
  if ((lead & 0xe0) === 0xc0) expected = 1;
  else if ((lead & 0xf0) === 0xe0) expected = 2;
  else if ((lead & 0xf8) === 0xf0) expected = 3;
  else return false;
  return continuations < expected;
}

export function readFileChunk(
  root: string,
  apiPath: string,
  offset: number,
  limit: number,
) {
  const target = resolveWorkspacePath(root, apiPath);
  const chunkLimit = Math.min(Math.max(limit, 1), MAX_CHUNK_SIZE);
  const fd = openSync(target, "r");
  try {
    const info = fstatSync(fd, { bigint: true });
    if (!info.isFile()) throw new FileNotFoundError(apiPath);
    const size = Number(info.size);
    if (offset < 0 || offset > size)
      throw new ValueError_("Offset is outside the file");
    const want = Math.min(chunkLimit, size - offset);
    const buf = Buffer.alloc(want);
    readSync(fd, buf, 0, want, offset);
    let raw: Buffer = buf;
    let actualStart = offset;
    while (raw.length > 0 && actualStart > 0 && (raw[0]! & 0xc0) === 0x80) {
      raw = raw.subarray(1);
      actualStart += 1;
    }
    let content: string;
    const decoder = new TextDecoder("utf-8");
    if (actualStart + raw.length >= size) {
      content = decoder.decode(raw);
    } else if (!endsWithIncompleteSequence(raw)) {
      content = decoder.decode(raw);
    } else {
      // Python extends the read while the decode error is
      // "unexpected end of data" (truncated final sequence).
      let extended = Buffer.from(raw);
      let offsetMore = raw.length;
      while (
        endsWithIncompleteSequence(extended) &&
        actualStart + extended.length < size
      ) {
        const extra = Buffer.alloc(1);
        const read = readSync(fd, extra, 0, 1, actualStart + offsetMore);
        if (read === 0) break;
        extended = Buffer.concat([extended, extra.subarray(0, read)]);
        offsetMore += read;
      }
      content = decoder.decode(extended);
      raw = extended;
    }
    const finalInfo = fstatSync(fd, { bigint: true });
    if (
      fileEtag(finalInfo.mtimeNs, Number(finalInfo.size)) !==
      fileEtag(info.mtimeNs, size)
    ) {
      throw new FileVersionConflict(apiPath);
    }
    const nextOffset = actualStart + raw.length;
    return {
      content,
      encoding: "utf-8",
      eof: nextOffset >= size,
      etag: fileEtag(info.mtimeNs, size),
      limit: raw.length,
      next_offset: nextOffset,
      offset: actualStart,
      path: apiPath,
      truncated: nextOffset < size,
    };
  } finally {
    closeSync(fd);
  }
}

class ValueError_ extends Error {}
export { ValueError_ as WorkspaceOffsetError };

export function saveTextFile(
  root: string,
  apiPath: string,
  content: string,
  expectedEtag: string | null,
): { etag: string; path: string; size: number } {
  let target = resolveWorkspacePath(root, apiPath);
  const exists = existsSync(target);
  if (expectedEtag !== null) {
    if (!exists) throw new FileVersionConflict(apiPath);
    const current = statBigint(target);
    if (expectedEtag !== fileEtag(current.mtimeNs, Number(current.size))) {
      throw new FileVersionConflict(apiPath);
    }
  } else if (!exists) {
    target = resolveWorkspacePath(root, apiPath, { portable: true });
  }
  mkdirSync(dirname(target), { recursive: true });
  const token = randomBytes(8).toString("hex");
  const temporary = join(
    dirname(target),
    "." + basename(target) + "." + token + ".qwenpaw.tmp",
  );
  try {
    writeFileSync(temporary, Buffer.from(content, "utf8"));
    renameSync(temporary, target);
  } catch (exc) {
    try {
      unlinkSync(temporary);
    } catch {
      // Already gone.
    }
    throw exc;
  }
  const info = statBigint(target);
  return {
    etag: fileEtag(info.mtimeNs, Number(info.size)),
    path: apiPath,
    size: Number(info.size),
  };
}
