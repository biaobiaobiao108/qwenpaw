// Errors are thrown ToolResultError; SUCCESS returns are plain
// text. read_file's truncation notice is part of the returned
// string. gbk has no web TextEncoder, so gbk edits fall back to
// UTF-8 bytes; cp1252 encodes through a reverse windows-1252 table.
import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  resolve,
} from "node:path";
import {
  ToolResultError,
  type Tool,
  type ToolContext,
} from "../../agentscope/toolkit.ts";
import { defineToolDescriptor } from "../../runtime/tool-registry.ts";
import { pythonRepr } from "../../security/tool-guard/models.ts";
import {
  buildTruncationMetadata,
  DEFAULT_MAX_BYTES,
  MAX_FILE_READ_BYTES,
  readFileNativeWithEncodingSync,
  readFileSafeSync,
  replaceTextPreservingNewlines,
  TRUNCATION_METADATA_KEY,
  truncateTextOutput,
  unknownParameterError,
} from "./utils.ts";

const USER_FILE_MODE = 0o644;
const UTF8_BOM = Uint8Array.from([0xef, 0xbb, 0xbf]);
const TABULAR_SUFFIXES = new Set([".csv", ".tsv", ".tab"]);

export function pathToFileUrl(path: string): string {
  // No percent-encoding, matching Python: downstream formatters extract
  // the local path from the URL without unquoting.
  const absPath = resolve(path);
  return `file://${absPath}`;
}

export function resolveFilePath(filePath: string, ctx: ToolContext): string {
  const expanded =
    filePath === "~" || filePath.startsWith("~/")
      ? join(homedir(), filePath.slice(1))
      : filePath;
  if (isAbsolute(expanded)) return expanded;
  const roots = ctx.projectDirs?.length
    ? ctx.projectDirs
    : [ctx.workspaceDir ?? process.cwd()];
  return join(roots[0] as string, filePath);
}

function codePointLength(text: string): number {
  return Array.from(text).length;
}

function errorName(err: unknown): string {
  return err instanceof Error ? err.name : "";
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// Process-local per-path promise mutex, mirroring get_path_lock.
const pathLocks = new Map<string, Promise<void>>();

export async function withPathLock<T>(
  resolvedPath: string,
  fn: () => Promise<T> | T,
): Promise<T> {
  const key = resolve(resolvedPath);
  const prev = pathLocks.get(key) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const current = new Promise<void>((res) => {
    release = res;
  });
  const chained = prev.then(
    () => current,
    () => current,
  );
  pathLocks.set(key, chained);
  await prev.then(
    () => undefined,
    () => undefined,
  );
  try {
    return await fn();
  } finally {
    release();
    if (pathLocks.get(key) === chained) pathLocks.delete(key);
  }
}

export function getEncodingForFile(filePath: string): string {
  let hasBom: boolean;
  try {
    const fd = openSync(filePath, "r");
    let head: Buffer;
    try {
      head = Buffer.alloc(3);
      const read = readSync(fd, head, 0, 3, 0);
      head = head.subarray(0, read);
    } finally {
      closeSync(fd);
    }
    hasBom =
      head.length === 3 &&
      head[0] === UTF8_BOM[0] &&
      head[1] === UTF8_BOM[1] &&
      head[2] === UTF8_BOM[2];
  } catch (err) {
    if (
      errorName(err) === "Error" &&
      (err as NodeJS.ErrnoException).code === "ENOENT"
    ) {
      hasBom = TABULAR_SUFFIXES.has(extname(filePath).toLowerCase());
    } else {
      throw err;
    }
  }
  return hasBom ? "utf-8-sig" : "utf-8";
}

let cp1252Reverse: Map<string, number> | null = null;

function cp1252Encode(text: string): Uint8Array {
  if (cp1252Reverse === null) {
    cp1252Reverse = new Map();
    const bytes = new Uint8Array(256);
    for (let i = 0; i < 256; i++) bytes[i] = i;
    const decoded = new TextDecoder("windows-1252").decode(bytes);
    for (let i = 0; i < 256; i++) {
      const ch = decoded[i] as string;
      if (!cp1252Reverse.has(ch)) cp1252Reverse.set(ch, i);
    }
  }
  const out: number[] = [];
  for (const ch of text) {
    const byte = cp1252Reverse.get(ch);
    if (byte === undefined) {
      throw new Error(
        `'cp1252' codec can't encode character '${ch}' in position ${out.length}`,
      );
    }
    out.push(byte);
  }
  return Uint8Array.from(out);
}

export function encodeTextForEncoding(
  text: string,
  encoding: string,
  opts: { bomAtStreamStart?: boolean } = {},
): Uint8Array {
  if (encoding === "utf-8-sig") {
    const body = new TextEncoder().encode(text);
    if (opts.bomAtStreamStart === false) return body;
    const out = new Uint8Array(UTF8_BOM.length + body.length);
    out.set(UTF8_BOM, 0);
    out.set(body, UTF8_BOM.length);
    return out;
  }
  if (encoding === "latin-1") {
    const out: number[] = [];
    for (const ch of text) {
      const cp = ch.codePointAt(0) ?? 0;
      if (cp > 0xff) {
        throw new Error(
          `'latin-1' codec can't encode character '${ch}' in position ${out.length}`,
        );
      }
      out.push(cp);
    }
    return Uint8Array.from(out);
  }
  if (encoding === "cp1252") return cp1252Encode(text);
  // utf-8, and gbk (no web encoder): UTF-8 bytes.
  return new TextEncoder().encode(text);
}

function resolveWriteTarget(path: string): string {
  try {
    if (lstatSync(path).isSymbolicLink()) return realpathSync(path);
  } catch {
    // Missing path: write at the path itself.
  }
  return path;
}

export function writeTextAtomicSync(
  filePath: string,
  content: string,
  encoding: string,
  newFileMode: number = USER_FILE_MODE,
): void {
  const target = resolveWriteTarget(filePath);
  const dir = dirname(resolve(target));
  mkdirSync(dir, { recursive: true });
  let finalMode: number;
  try {
    finalMode = statSync(target).mode & 0o7777;
  } catch {
    finalMode = newFileMode;
  }
  const bytes = encodeTextForEncoding(content, encoding);
  let tempPath: string | null = null;
  try {
    for (let attempt = 0; attempt < 100; attempt++) {
      const candidate = join(
        dir,
        `.${basename(target)}.${randomBytes(8).toString("hex")}.tmp`,
      );
      try {
        const fd = openSync(candidate, "wx", 0o600);
        tempPath = candidate;
        try {
          writeSync(fd, bytes);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw err;
      }
    }
    if (tempPath === null) {
      throw new Error(`Unable to allocate an atomic temp file for ${target}`);
    }
    chmodSync(tempPath, finalMode);
    renameSync(tempPath, target);
    tempPath = null;
  } finally {
    if (tempPath !== null) {
      try {
        unlinkSync(tempPath);
      } catch {
        // Best-effort temp cleanup, mirroring the Python finally block.
      }
    }
  }
}

function appendFileSync(filePath: string, content: string): void {
  const encoding = getEncodingForFile(filePath);
  let size: number;
  try {
    size = statSync(filePath).size;
  } catch {
    size = 0;
  }
  // Python's utf-8-sig encoder emits the BOM only at stream start, so an
  // append to a non-empty file does not grow a second BOM.
  const bytes = encodeTextForEncoding(content, encoding, {
    bomAtStreamStart: size === 0,
  });
  const fd = openSync(filePath, "a");
  try {
    writeSync(fd, bytes);
  } finally {
    closeSync(fd);
  }
}

function asString(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  return String(value);
}

function parseLineNumber(
  value: unknown,
  param: "start_line" | "end_line",
): number | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.trunc(value);
  }
  if (typeof value === "string" && /^[+-]?\d+$/.test(value.trim())) {
    return Number.parseInt(value.trim(), 10);
  }
  throw new ToolResultError(
    `Error: ${param} must be an integer, got ${pythonRepr(value)}.`,
  );
}

export async function readFileTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<string> {
  const unknownRead = unknownParameterError(
    input,
    ["file_path", "start_line", "end_line"],
    "read_file",
  );
  if (unknownRead) throw new ToolResultError(`Error: ${unknownRead}`);
  const startLine = parseLineNumber(input.start_line, "start_line");
  const endLine = parseLineNumber(input.end_line, "end_line");
  if (startLine !== undefined && startLine < 1) {
    throw new ToolResultError(
      `Error: start_line must be at least 1, got ${startLine}.`,
    );
  }
  if (endLine !== undefined && endLine < 1) {
    throw new ToolResultError(
      `Error: end_line must be at least 1, got ${endLine}.`,
    );
  }
  const resolved = resolveFilePath(asString(input.file_path), ctx);
  try {
    const content = readFileSafeSync(resolved, MAX_FILE_READ_BYTES);
    const allLines = content.split("\n");
    // A trailing newline terminates the last line; it does not add
    // another empty one.
    const total =
      content === "" ? 0 : allLines.length - (content.endsWith("\n") ? 1 : 0);
    if (total === 0) return "";
    const s = startLine ?? 1;
    const e = Math.min(total, endLine ?? total);
    if (s > total) {
      throw new ToolResultError(
        `Error: start_line ${s} exceeds file length (${total} lines).`,
      );
    }
    if (s > e) {
      throw new ToolResultError(`Error: start_line (${s}) > end_line (${e}).`);
    }
    const selected = allLines.slice(s - 1, e).join("\n");
    const fileSizeBytes = new TextEncoder().encode(content).length;
    let text = truncateTextOutput(selected, {
      startLine: s,
      totalLines: total,
      filePath: resolved,
      fileSizeBytes,
      maxBytes: DEFAULT_MAX_BYTES,
    })[0];
    if (text === selected && e < total) {
      const contentBytes = new TextEncoder().encode(text).length;
      const metadata = buildTruncationMetadata({
        filePath: resolved,
        fileSizeBytes,
        totalLines: total,
        startLine: s,
        maxBytes: contentBytes,
        excerptBytes: contentBytes,
        readFrom: e + 1,
      });
      const info = metadata[TRUNCATION_METADATA_KEY]?.["0"];
      text += String(info?.["notice"] ?? "");
    }
    return text;
  } catch (err) {
    if (err instanceof ToolResultError) throw err;
    if (errorName(err) === "FileNotFoundError") {
      throw new ToolResultError(`Error: The file ${resolved} does not exist.`);
    }
    if (errorName(err) === "IsADirectoryError") {
      throw new ToolResultError(`Error: The path ${resolved} is not a file.`);
    }
    throw new ToolResultError(
      `Error: Read file failed due to \n${errorText(err)}`,
    );
  }
}

export async function writeFileTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<string> {
  const unknownWrite = unknownParameterError(
    input,
    ["file_path", "content"],
    "write_file",
  );
  if (unknownWrite) throw new ToolResultError(`Error: ${unknownWrite}`);
  const rawPath = asString(input.file_path);
  const content = asString(input.content);
  if (!rawPath) {
    throw new ToolResultError("Error: No `file_path` provided.");
  }
  const resolved = resolveFilePath(rawPath, ctx);
  try {
    await withPathLock(resolved, () => {
      const encoding = getEncodingForFile(resolved);
      writeTextAtomicSync(resolved, content, encoding, USER_FILE_MODE);
    });
  } catch (err) {
    if (err instanceof ToolResultError) throw err;
    throw new ToolResultError(
      `Error: Write file failed due to \n${errorText(err)}`,
    );
  }
  return `Wrote ${codePointLength(content)} bytes to ${resolved}.`;
}

export async function editFileTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<string> {
  const rawPath = asString(input.file_path);
  const oldText = asString(input.old_text);
  const newText = asString(input.new_text);
  const unknownEdit = unknownParameterError(
    input,
    ["file_path", "old_text", "new_text", "replace_all"],
    "edit_file",
  );
  if (unknownEdit) throw new ToolResultError(`Error: ${unknownEdit}`);
  if (!rawPath) {
    throw new ToolResultError("Error: No `file_path` provided.");
  }
  if (oldText === "") {
    throw new ToolResultError("Error: `old_text` must not be empty.");
  }
  const replaceAll = input.replace_all === true;
  const resolved = resolveFilePath(rawPath, ctx);
  return withPathLock(resolved, () => {
    let original: string;
    let encoding: string;
    let lossy: boolean;
    try {
      [original, encoding, lossy] = readFileNativeWithEncodingSync(
        resolved,
        MAX_FILE_READ_BYTES,
      );
    } catch (err) {
      if (errorName(err) === "FileNotFoundError") {
        throw new ToolResultError(
          `Error: The file ${resolved} does not exist.`,
        );
      }
      if (errorName(err) === "IsADirectoryError") {
        throw new ToolResultError(`Error: The path ${resolved} is not a file.`);
      }
      throw new ToolResultError(
        `Error: Read file failed due to \n${errorText(err)}`,
      );
    }
    if (lossy) {
      throw new ToolResultError(
        `Error: Refusing to edit ${resolved} because it could not ` +
          "be decoded strictly. Writing the file " +
          "back would replace unread bytes.",
      );
    }
    let newContent: string | null;
    try {
      if (!replaceAll) {
        const toLfText = (t: string) => t.replace(/\r\n|\r/g, "\n");
        const occurrences =
          toLfText(original).split(toLfText(oldText)).length - 1;
        if (occurrences > 1) {
          throw new ToolResultError(
            `Error: \`old_text\` matches ${occurrences} times in ${rawPath}. ` +
              "Add more context to match exactly once, or pass replace_all=true.",
          );
        }
      }
      newContent = replaceTextPreservingNewlines(original, oldText, newText);
      if (newContent === null) {
        throw new ToolResultError(
          `Error: The text to replace was not found in ${rawPath}.`,
        );
      }
      writeTextAtomicSync(resolved, newContent, encoding, USER_FILE_MODE);
    } catch (err) {
      if (err instanceof ToolResultError) throw err;
      throw new ToolResultError(
        `Error: Write file failed due to \n${errorText(err)}`,
      );
    }
    return `Successfully replaced text in ${rawPath}.`;
  });
}

export async function appendFileTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<string> {
  const unknownAppend = unknownParameterError(
    input,
    ["file_path", "content"],
    "append_file",
  );
  if (unknownAppend) throw new ToolResultError(`Error: ${unknownAppend}`);
  const rawPath = asString(input.file_path);
  const content = asString(input.content);
  if (!rawPath) {
    throw new ToolResultError("Error: No `file_path` provided.");
  }
  const resolved = resolveFilePath(rawPath, ctx);
  try {
    await withPathLock(resolved, () => {
      appendFileSync(resolved, content);
    });
  } catch (err) {
    if (err instanceof ToolResultError) throw err;
    throw new ToolResultError(
      `Error: Append file failed due to \n${errorText(err)}`,
    );
  }
  return `Appended ${codePointLength(content)} bytes to ${resolved}.`;
}

const objectSchema = (
  properties: Record<string, unknown>,
  required: string[],
) => ({
  type: "object",
  properties,
  required,
});
const stringParam = { type: "string" };

export const readFileToolDef: Tool = {
  name: "read_file",
  description:
    "Read a text file. Relative paths resolve from the project directory. Use start_line/end_line to read a specific 1-based line range; output is the raw file text for that range. Omit both to read from the start. If output is truncated, the tail says which start_line to resume from. Images, PDFs and other binaries come back as unusable bytes rather than an error. Use view_image for images.",
  parameters: objectSchema(
    {
      file_path: stringParam,
      start_line: { type: ["integer", "string"] },
      end_line: { type: ["integer", "string"] },
    },
    ["file_path"],
  ),
  execute: readFileTool,
};

export const writeFileToolDef: Tool = {
  name: "write_file",
  description:
    "Create or overwrite a file. Relative paths resolve from the project directory. New text files use UTF-8 without a BOM; new CSV/TSV/TAB files use a BOM. Existing files retain their BOM state.",
  parameters: objectSchema({ file_path: stringParam, content: stringParam }, [
    "file_path",
    "content",
  ]),
  execute: writeFileTool,
};

export const editFileToolDef: Tool = {
  name: "edit_file",
  description:
    "Find-and-replace text in a file. old_text must match exactly once by default; pass replace_all=true to replace every occurrence. Matching is by substring, so include enough surrounding context to match uniquely. Empty old_text is rejected. Relative paths resolve from the project directory.",
  parameters: objectSchema(
    {
      file_path: stringParam,
      old_text: stringParam,
      new_text: stringParam,
      replace_all: { type: "boolean" },
    },
    ["file_path", "old_text", "new_text"],
  ),
  execute: editFileTool,
};

export const appendFileToolDef: Tool = {
  name: "append_file",
  description:
    "Append content to the end of a file. Relative paths resolve from WORKING_DIR.",
  parameters: objectSchema({ file_path: stringParam, content: stringParam }, [
    "file_path",
    "content",
  ]),
  execute: appendFileTool,
};

export const fileIoTools: Tool[] = [
  readFileToolDef,
  writeFileToolDef,
  editFileToolDef,
  appendFileToolDef,
];

defineToolDescriptor(readFileTool, {
  name: "read_file",
  side_effect: "read",
  concurrency_safe: true,
  safe_retry: true,
  module: "server/src/agents/tools/file-io.ts",
  tool_type: "file",
  target_param: "file_path",
  policy_name: "Read",
  default_policy: "allow",
  policy_reason: "Read-only file access (global)",
  requires_sandbox: ["file_read"],
  async_execution: true,
  ui_description: "Read file contents",
  ui_icon: "📄",
  metadata: { decision_model_local_read: true },
});

defineToolDescriptor(writeFileTool, {
  name: "write_file",
  side_effect: "write",
  module: "server/src/agents/tools/file-io.ts",
  tool_type: "file",
  target_param: "file_path",
  policy_name: "Write",
  requires_sandbox: ["file_write"],
  async_execution: true,
  ui_description: "Write content to file",
  ui_icon: "✍️",
});

defineToolDescriptor(editFileTool, {
  name: "edit_file",
  side_effect: "write",
  module: "server/src/agents/tools/file-io.ts",
  tool_type: "file",
  target_param: "file_path",
  policy_name: "Edit",
  requires_sandbox: ["file_write"],
  async_execution: true,
  ui_description: "Edit file using find-and-replace",
  ui_icon: "🖊️",
});

defineToolDescriptor(appendFileTool, {
  name: "append_file",
  side_effect: "write",
  module: "server/src/agents/tools/file-io.ts",
  tool_type: "file",
  target_param: "file_path",
  policy_name: "Append",
  enabled_by_default: false,
  requires_sandbox: ["file_write"],
  async_execution: true,
  ui_description: "Append content to a file",
  ui_icon: "📎",
});
