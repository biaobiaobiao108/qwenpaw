// All returns are plain strings, including "Error: ..." texts.
// The walk is synchronous with the deadline checked between files,
// files are decoded from a capped snapshot, and regex syntax is JS
// RegExp. Glob uses Bun.Glob with dot-matching on, except the "."
// entry yielded for "**".
import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join, relative, sep } from "node:path";
import type { Tool, ToolContext } from "../../agentscope/toolkit.ts";
import { decodeTextBytes } from "../utils/file-handling.ts";
import { defineToolDescriptor } from "../../runtime/tool-registry.ts";
import { resolveFilePath } from "./file-io.ts";
import { unknownParameterError } from "./utils.ts";

export const MAX_MATCHES = 200;
export const MAX_FILE_SIZE = 2 * 1024 * 1024;
export const MAX_CONTEXT_LINES = 5;
export const MAX_OUTPUT_CHARS = 50_000;
export const MAX_FILES_SCANNED = 10_000;
export const GREP_TIMEOUT_MS = 30_000;
export const GLOB_TIMEOUT_MS = 15_000;

const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".bmp",
  ".ico",
  ".webp",
  ".svg",
  ".mp3",
  ".mp4",
  ".avi",
  ".mov",
  ".mkv",
  ".flac",
  ".wav",
  ".zip",
  ".tar",
  ".gz",
  ".bz2",
  ".7z",
  ".rar",
  ".pdf",
  ".doc",
  ".docx",
  ".xls",
  ".xlsx",
  ".ppt",
  ".pptx",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".bin",
  ".dat",
  ".woff",
  ".woff2",
  ".ttf",
  ".eot",
  ".otf",
  ".pyc",
  ".pyo",
  ".class",
  ".o",
  ".a",
]);

const SKIP_DIRS = new Set([
  ".git",
  ".svn",
  ".hg",
  "node_modules",
  "__pycache__",
  ".tox",
  ".nox",
  ".mypy_cache",
  ".pytest_cache",
  ".ruff_cache",
  ".venv",
  "venv",
  ".eggs",
  "dist",
  "build",
  ".next",
  ".nuxt",
]);

function codePointLength(text: string): number {
  return Array.from(text).length;
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function compileSearchPattern(
  pattern: string,
  isRegex: boolean,
  caseSensitive: boolean,
): RegExp {
  let expr: string;
  if (isRegex) {
    expr = pattern;
  } else if (pattern.includes("|")) {
    const parts = pattern.split("|").filter((part) => part.length > 0);
    expr =
      parts.length === 0
        ? escapeRegExp(pattern)
        : parts.map(escapeRegExp).join("|");
  } else {
    expr = escapeRegExp(pattern);
  }
  return new RegExp(expr, caseSensitive ? "" : "i");
}

// Minimal fnmatch translator for include_pattern (POSIX case-sensitive).
export function fnmatch(name: string, pattern: string): boolean {
  let out = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i] as string;
    if (ch === "*") out += ".*";
    else if (ch === "?") out += ".";
    else if (ch === "[") {
      let j = i + 1;
      if (pattern[j] === "!") j++;
      if (pattern[j] === "]") j++;
      while (j < pattern.length && pattern[j] !== "]") j++;
      if (j >= pattern.length) {
        out += "\\[";
      } else {
        let inner = pattern.slice(i + 1, j);
        if (inner.startsWith("!")) inner = `^${inner.slice(1)}`;
        inner = inner.replace(/\\/g, "\\\\");
        out += `[${inner}]`;
        i = j;
      }
    } else {
      out += escapeRegExp(ch);
    }
  }
  out += "$";
  try {
    return new RegExp(out, "s").test(name);
  } catch {
    return false;
  }
}

function isTextFile(path: string): boolean {
  if (BINARY_EXTENSIONS.has(extname(path).toLowerCase())) return false;
  try {
    return statSync(path).size <= MAX_FILE_SIZE;
  } catch {
    return false;
  }
}

function fileExceedsGrepLimit(path: string): boolean {
  try {
    return statSync(path).size > MAX_FILE_SIZE;
  } catch {
    return true;
  }
}

function relativeDisplay(target: string, root: string): string {
  const rel = relative(root, target);
  // Mirrors Path.relative_to raising ValueError for outside paths.
  if (rel.startsWith("..")) return target.split(sep).join("/");
  return rel.split(sep).join("/");
}

function resolveSearchRoot(
  path: string | undefined,
  ctx: ToolContext,
  requireDir = false,
): { root: string } | { error: string } {
  let root: string;
  if (path) {
    if (path.includes("\u0000")) {
      return { error: "Error: embedded null byte" };
    }
    root = resolveFilePath(path, ctx);
  } else {
    const roots = ctx.projectDirs?.length
      ? ctx.projectDirs
      : [ctx.workspaceDir ?? process.cwd()];
    root = roots[0] as string;
  }
  let exists = true;
  try {
    statSync(root);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      exists = false;
    } else {
      return {
        error: `Error: Cannot access path ${root} — ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  if (!exists) return { error: `Error: The path ${root} does not exist.` };
  if (requireDir) {
    let isDir: boolean;
    try {
      isDir = statSync(root).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) return { error: `Error: The path ${root} is not a directory.` };
  }
  return { root };
}

interface GrepState {
  matches: string[];
  totalChars: number;
  headersEmitted: Set<string>;
  limit: number;
  skippedBinary: number;
}

function appendOutputLine(state: GrepState, line: string): boolean {
  if (state.matches.length >= state.limit) return false;
  const projected = state.totalChars + codePointLength(line) + 1;
  if (projected > MAX_OUTPUT_CHARS) return false;
  state.matches.push(line);
  state.totalChars = projected;
  return true;
}

function formatGrepLine(
  dispPath: string,
  ln: number,
  content: string,
  isHit: boolean,
  showFile: boolean,
): string {
  const prefix = isHit ? ">" : " ";
  return showFile
    ? `${dispPath}:${ln}:${prefix} ${content}`
    : `${ln}:${prefix} ${content}`;
}

function emitFileHeaderIfNeeded(
  state: GrepState,
  dispPath: string,
  showFile: boolean,
  singleFile: boolean,
): boolean {
  if (showFile || singleFile || state.headersEmitted.has(dispPath)) {
    return true;
  }
  if (
    state.headersEmitted.size > 0 &&
    !(
      state.matches.length > 0 &&
      state.matches[state.matches.length - 1] === "---"
    )
  ) {
    if (!appendOutputLine(state, "---")) return false;
  }
  if (!appendOutputLine(state, dispPath)) return false;
  state.headersEmitted.add(dispPath);
  return true;
}

function emitMatchEntries(
  state: GrepState,
  entries: Array<[number, string, boolean]>,
  dispPath: string,
  showFile: boolean,
  singleFile: boolean,
): boolean {
  if (entries.length === 0) return true;
  if (!emitFileHeaderIfNeeded(state, dispPath, showFile, singleFile)) {
    return false;
  }
  for (const [ln, content, isHit] of entries) {
    const entry = formatGrepLine(dispPath, ln, content, isHit, showFile);
    if (!appendOutputLine(state, entry)) return false;
  }
  return true;
}

function outputContextForHit(
  state: GrepState,
  hitLineNo: number,
  window: Array<[number, string]>,
  dispPath: string,
  contextLines: number,
  showFile: boolean,
  singleFile: boolean,
): boolean {
  const hitIdx = window.findIndex(([lineNo]) => lineNo === hitLineNo);
  if (hitIdx < 0) return true;
  const sliceStart = Math.max(0, hitIdx - contextLines);
  const sliceEnd = Math.min(window.length, hitIdx + contextLines + 1);
  const entries: Array<[number, string, boolean]> = window
    .slice(sliceStart, sliceEnd)
    .map(([lineNo, content]) => [lineNo, content, lineNo === hitLineNo]);
  if (!emitMatchEntries(state, entries, dispPath, showFile, singleFile)) {
    return false;
  }
  if (contextLines > 0) {
    if (!appendOutputLine(state, "---")) return false;
  }
  return true;
}

export function linesFromText(text: string): string[] {
  if (!text) return [];
  const parts = text.split("\n");
  const lines = parts.slice(0, -1).map((part) => `${part}\n`);
  const tail = parts[parts.length - 1] ?? "";
  if (tail) lines.push(tail);
  return lines;
}

export function readGrepLines(path: string, maxBytes: number | null): string[] {
  const buffer = readFileSync(path);
  let bytes = buffer;
  let truncated = false;
  if (maxBytes !== null && buffer.length > maxBytes) {
    bytes = buffer.subarray(0, maxBytes);
    truncated = true;
  }
  const text = decodeTextBytes(bytes, {
    normalizeNewlines: true,
    truncated,
    fileName: path,
  }).text;
  return linesFromText(text);
}

export interface WalkGrepOptions {
  includePattern?: string | null;
  showFile?: boolean;
  deadlineMs?: number;
  now?: () => number;
  maxMatches?: number;
}

export function walkAndGrep(
  searchRoot: string,
  regex: RegExp,
  contextLinesRaw: number,
  opts: WalkGrepOptions = {},
): [string[], string, number] {
  const contextLines = Math.min(
    Math.max(contextLinesRaw, 0),
    MAX_CONTEXT_LINES,
  );
  const showFile = opts.showFile ?? true;
  const includePattern = opts.includePattern ?? null;
  const limit = Math.min(
    Math.max(Math.trunc(opts.maxMatches ?? MAX_MATCHES), 1),
    MAX_MATCHES,
  );
  const now = opts.now ?? Date.now;
  const deadline =
    opts.deadlineMs === undefined ? null : now() + opts.deadlineMs;
  const timedOut = (): boolean => deadline !== null && now() >= deadline;

  let singleFile: boolean;
  try {
    singleFile = statSync(searchRoot).isFile();
  } catch {
    singleFile = false;
  }

  const state: GrepState = {
    matches: [],
    totalChars: 0,
    headersEmitted: new Set(),
    limit,
    skippedBinary: 0,
  };
  let status = "ok";

  const truncatedStatus = (): string =>
    state.matches.length >= limit
      ? `truncated: match limit (${limit})`
      : `truncated: output size limit (~${Math.floor(MAX_OUTPUT_CHARS / 1000)}KB)`;

  let fileIter: string[];
  if (singleFile) {
    fileIter = [searchRoot];
  } else {
    fileIter = [];
    const stack: string[] = [searchRoot];
    // Breadth collection mirroring os.walk order, before the final sort.
    while (stack.length > 0) {
      if (timedOut()) {
        status = "timeout";
        break;
      }
      const dir = stack.pop() as string;
      let names: string[];
      try {
        names = readdirSync(dir);
      } catch {
        continue;
      }
      const dirs: string[] = [];
      const files: string[] = [];
      for (const name of names) {
        let lst;
        try {
          lst = lstatSync(join(dir, name));
        } catch {
          continue;
        }
        if (lst.isSymbolicLink()) {
          // os.walk(followlinks=False): symlinked dirs are not descended;
          // symlinked files still appear as files.
          try {
            if (statSync(join(dir, name)).isFile()) files.push(name);
          } catch {
            continue;
          }
        } else if (lst.isDirectory()) {
          if (!SKIP_DIRS.has(name)) dirs.push(name);
        } else {
          files.push(name);
        }
      }
      dirs.sort();
      for (let i = dirs.length - 1; i >= 0; i--) {
        stack.push(join(dir, dirs[i] as string));
      }
      for (const fname of files) {
        const fp = join(dir, fname);
        if (!isTextFile(fp)) continue;
        if (includePattern && !fnmatch(fname, includePattern)) continue;
        fileIter.push(fp);
        if (fileIter.length >= MAX_FILES_SCANNED) break;
      }
      if (fileIter.length >= MAX_FILES_SCANNED) break;
    }
    fileIter.sort();
  }

  const windowSize = contextLines * 2 + 1;
  const middleIdx = contextLines;

  for (const filePath of fileIter) {
    if (timedOut()) {
      status = "timeout";
      break;
    }
    const displayPath = singleFile
      ? basename(filePath)
      : relativeDisplay(filePath, searchRoot);

    const slidingWindow: Array<[number, string]> = [];
    let hitIndices: number[] = [];

    try {
      if (!singleFile && fileExceedsGrepLimit(filePath)) continue;
      const lines = readGrepLines(filePath, singleFile ? null : MAX_FILE_SIZE);
      if (lines.some((line) => line.includes("\0"))) {
        state.skippedBinary += 1;
        continue;
      }
      let lineNo = 0;
      for (const line of lines) {
        if (lineNo % 1000 === 0 && timedOut()) {
          status = "timeout";
          break;
        }
        lineNo += 1;
        const lineContent = line.replace(/\n+$/, "").replace(/\r+$/, "");
        const isMatch = regex.test(lineContent);
        slidingWindow.push([lineNo, lineContent]);
        if (isMatch) hitIndices.push(slidingWindow.length - 1);

        if (slidingWindow.length === windowSize) {
          while (
            hitIndices.length > 0 &&
            (hitIndices[0] as number) < middleIdx
          ) {
            const hitLine = (
              slidingWindow[hitIndices.shift() as number] as [number, string]
            )[0];
            if (
              !outputContextForHit(
                state,
                hitLine,
                slidingWindow,
                displayPath,
                contextLines,
                showFile,
                singleFile,
              )
            ) {
              status = truncatedStatus();
              break;
            }
          }
          if (status !== "ok") break;
          if (hitIndices.length > 0 && hitIndices[0] === middleIdx) {
            const hitLine = (
              slidingWindow[hitIndices.shift() as number] as [number, string]
            )[0];
            if (
              !outputContextForHit(
                state,
                hitLine,
                slidingWindow,
                displayPath,
                contextLines,
                showFile,
                singleFile,
              )
            ) {
              status = truncatedStatus();
              break;
            }
          }
          slidingWindow.shift();
          hitIndices = hitIndices.filter((i) => i > 0).map((i) => i - 1);
        }
      }
      if (status !== "ok") break;

      for (const hitIdx of [...hitIndices]) {
        const hitLineNo = (slidingWindow[hitIdx] as [number, string])[0];
        if (
          !outputContextForHit(
            state,
            hitLineNo,
            slidingWindow,
            displayPath,
            contextLines,
            showFile,
            singleFile,
          )
        ) {
          status = truncatedStatus();
          break;
        }
      }
    } catch {
      continue;
    }
    if (status !== "ok") break;
  }

  return [state.matches, status, state.skippedBinary];
}

export function walkAndGlob(
  searchRoot: string,
  pattern: string,
  opts: WalkGlobOptions = {},
): [string[], boolean] {
  const now = opts.now ?? Date.now;
  const deadline =
    opts.deadlineMs === undefined ? null : now() + opts.deadlineMs;
  const results: string[] = [];
  let truncated = false;
  try {
    const glob = new Bun.Glob(pattern);
    for (const entry of glob.scanSync({
      cwd: searchRoot,
      onlyFiles: false,
      dot: true,
    })) {
      if (deadline !== null && now() >= deadline) break;
      const parts = entry.split(sep);
      if (parts.some((p) => SKIP_DIRS.has(p))) continue;
      let suffix = "";
      try {
        suffix = statSync(join(searchRoot, entry)).isDirectory() ? "/" : "";
      } catch {
        suffix = "";
      }
      results.push(`${entry.split(sep).join("/")}${suffix}`);
      if (results.length >= MAX_MATCHES) {
        truncated = true;
        break;
      }
    }
  } catch {
    return [[], false];
  }
  results.sort();
  return [results, truncated];
}

export interface WalkGlobOptions {
  deadlineMs?: number;
  now?: () => number;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asInt(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value))
    return Math.trunc(value);
  if (typeof value === "string" && /^[+-]?\d+$/.test(value.trim())) {
    return Number.parseInt(value.trim(), 10);
  }
  return fallback;
}

export async function grepSearchTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<string> {
  const unknown = unknownParameterError(
    input,
    [
      "pattern",
      "path",
      "is_regex",
      "case_sensitive",
      "context_lines",
      "include_pattern",
      "show_file",
      "max_results",
    ],
    "grep_search",
  );
  if (unknown) return `Error: ${unknown}`;
  const pattern = asString(input.pattern);
  if (!pattern) return "Error: No search `pattern` provided.";
  const maxResults =
    input.max_results === undefined
      ? MAX_MATCHES
      : asInt(input.max_results, -1);
  if (maxResults < 1 || maxResults > MAX_MATCHES) {
    return `Error: \`max_results\` must be an integer between 1 and ${MAX_MATCHES}.`;
  }
  const pathValue =
    typeof input.path === "string" && input.path ? input.path : undefined;
  const rootOrErr = resolveSearchRoot(pathValue, ctx);
  if ("error" in rootOrErr) return rootOrErr.error;
  const isRegex = Boolean(input.is_regex ?? false);
  const caseSensitive = Boolean(input.case_sensitive ?? true);
  const contextLines = asInt(input.context_lines, 0);
  const includePattern =
    typeof input.include_pattern === "string" && input.include_pattern
      ? input.include_pattern
      : null;
  const showFile = Boolean(input.show_file ?? true);

  let regex: RegExp;
  try {
    regex = compileSearchPattern(pattern, isRegex, caseSensitive);
  } catch (err) {
    return `Error: Invalid regex pattern — ${err instanceof Error ? err.message : String(err)}`;
  }

  let matchLines: string[];
  let status: string;
  let skippedBinary: number;
  try {
    [matchLines, status, skippedBinary] = walkAndGrep(
      rootOrErr.root,
      regex,
      contextLines,
      {
        includePattern,
        showFile,
        deadlineMs: GREP_TIMEOUT_MS,
        maxMatches: maxResults,
      },
    );
  } catch (exc) {
    return `Error: grep failed — error: ${exc instanceof Error ? exc.message : String(exc)}`;
  }
  const binaryNote =
    skippedBinary > 0 ? `\n[skipped ${skippedBinary} binary file(s)]` : "";

  if (status.startsWith("error:")) {
    return `Error: grep failed — ${status}`;
  }
  if (status.startsWith("truncated:")) {
    const reason = status.slice(status.indexOf(":") + 1).trim();
    if (matchLines.length > 0) {
      return (
        `${matchLines.join("\n")}\n\n(Results truncated due to ${reason}. ` +
        "Try narrowing the search path or using a more specific pattern.)" +
        `\n[truncated=true]${binaryNote}`
      );
    }
    return (
      `Results truncated due to ${reason}. ` +
      "Try narrowing the search path or using a more specific pattern." +
      `\n[truncated=true]${binaryNote}`
    );
  }
  if (matchLines.length === 0) {
    return `No matches found for pattern: ${pattern}${binaryNote}`;
  }
  let result = matchLines.join("\n");
  if (status === "timeout") {
    result +=
      `\n\n(Partial results — search timed out after ${Math.round(GREP_TIMEOUT_MS / 1000)}s. ` +
      "Try narrowing the search scope.)";
  }
  return result + binaryNote;
}

export async function globSearchTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<string> {
  const unknown = unknownParameterError(
    input,
    ["pattern", "path"],
    "glob_search",
  );
  if (unknown) return `Error: ${unknown}`;
  const pattern = asString(input.pattern);
  if (!pattern) return "Error: No glob `pattern` provided.";
  const pathValue =
    typeof input.path === "string" && input.path ? input.path : undefined;
  const rootOrErr = resolveSearchRoot(pathValue, ctx, true);
  if ("error" in rootOrErr) return rootOrErr.error;
  const [results, truncated] = walkAndGlob(rootOrErr.root, pattern, {
    deadlineMs: GLOB_TIMEOUT_MS,
  });
  if (results.length === 0) return `No files matched pattern: ${pattern}`;
  let text = results.join("\n");
  if (truncated) text += `\n\n(Results truncated at ${MAX_MATCHES} entries.)`;
  return text;
}

export const grepSearchToolDef: Tool = {
  name: "grep_search",
  description:
    "Search file contents by pattern, recursively. Relative paths resolve from the project directory. Output format: `path:line_number: content`. When *show_file* is False, each match line omits the file path prefix (`line_number:> content`). For multi-file searches, the file path is printed once before that file's matches, with `---` separating file groups. Results stop at `max_results` entries (default 200, hard cap 200) and end with a [truncated=true] marker when cut off; binary files are skipped and counted in a [skipped N binary file(s)] note.",
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string" },
      path: { type: ["string", "null"] },
      is_regex: { type: "boolean" },
      case_sensitive: { type: "boolean" },
      context_lines: { type: "integer" },
      include_pattern: { type: ["string", "null"] },
      show_file: { type: "boolean" },
      max_results: { type: "integer" },
    },
    required: ["pattern"],
  },
  execute: grepSearchTool,
};

export const globSearchToolDef: Tool = {
  name: "glob_search",
  description:
    'Find files matching a glob pattern (e.g. `"*.py"`, `"**/*.json"`). Relative paths resolve from the project directory.',
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string" },
      path: { type: ["string", "null"] },
    },
    required: ["pattern"],
  },
  execute: globSearchTool,
};

export const fileSearchTools: Tool[] = [grepSearchToolDef, globSearchToolDef];

defineToolDescriptor(grepSearchTool, {
  name: "grep_search",
  side_effect: "read",
  concurrency_safe: true,
  safe_retry: true,
  module: "server/src/agents/tools/file-search.ts",
  tool_type: "file",
  target_param: "path",
  policy_name: "Grep",
  default_policy: "allow",
  policy_reason: "Content search (global)",
  requires_sandbox: ["file_read"],
  async_execution: true,
  ui_description: "Search file contents by pattern",
  ui_icon: "🔍",
  metadata: { decision_model_local_read: true },
});

defineToolDescriptor(globSearchTool, {
  name: "glob_search",
  side_effect: "read",
  concurrency_safe: true,
  safe_retry: true,
  module: "server/src/agents/tools/file-search.ts",
  tool_type: "file",
  target_param: "path",
  pattern_param: "pattern",
  policy_name: "Glob",
  default_policy: "allow",
  policy_reason: "File listing (global)",
  requires_sandbox: ["file_read"],
  async_execution: true,
  ui_description: "Find files matching a glob pattern",
  ui_icon: "📁",
  metadata: { decision_model_local_read: true },
});
