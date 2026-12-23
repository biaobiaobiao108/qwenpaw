// Windows-style paths are classified with ntpath-style string handling on
// every host, like Python; POSIX paths resolve through the injected workspace
// root.
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { normalizePosixLineContinuations } from "../../../utils/shell-normalization.ts";
import { GuardFinding } from "../models.ts";
import {
  expandPathToken,
  posixNormpath,
  resolvePath,
  shlexSplit,
} from "../shell-words.ts";
import {
  guardianConfig,
  resolveWorkspaceRoot,
  type GuardianContext,
} from "./context.ts";

const TOOL_FILE_PARAMS: Record<string, string[]> = {
  read_file: ["file_path"],
  write_file: ["file_path"],
  edit_file: ["file_path"],
  append_file: ["file_path"],
  send_file_to_user: ["file_path"],
  view_text_file: ["file_path", "path"],
  write_text_file: ["file_path", "path"],
};

function withPlatformTrailingSep(p: string): string {
  if (p.endsWith("/") || p.endsWith("\\")) return p;
  return p + "/";
}

function secretDir(): string {
  const explicit = process.env["QWENPAW_SECRET_DIR"];
  if (explicit) return explicit;
  const working =
    process.env["QWENPAW_WORKING_DIR"] ?? join(homedir(), ".qwenpaw");
  return working + ".secret";
}

const COMPAT_SECRET_DIRS: string[] = [
  withPlatformTrailingSep(secretDir()),
  withPlatformTrailingSep(join(homedir(), ".copaw.secret")),
  withPlatformTrailingSep(join(homedir(), ".qwenpaw.secret")),
];

export function ensureFileGuardPaths(paths: Iterable<string>): string[] {
  const merged = [...paths].filter((p) => p !== "");
  merged.push(...COMPAT_SECRET_DIRS);
  return [...new Set(merged)];
}

const SHELL_REDIRECT_OPERATORS = new Set([
  ">",
  ">>",
  "1>",
  "1>>",
  "2>",
  "2>>",
  "&>",
  "&>>",
  "<",
  "<<",
  "<<<",
]);
const REDIRECT_OPS_BY_LEN = [...SHELL_REDIRECT_OPERATORS].sort(
  (a, b) => b.length - a.length,
);

const WIN_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const WIN_DRIVE_ONLY_RE = /^[A-Za-z]:/;
const WIN_UNC_RE = /^\\\\[^\\/?%*:|"<>]+[\\/][^\\/?%*:|"<>]+/;

function isWindowsStylePath(raw: string): boolean {
  if (!raw) return false;
  if (WIN_DRIVE_RE.test(raw)) return true;
  if (WIN_UNC_RE.test(raw)) return true;
  if (raw.startsWith(".\\") || raw.startsWith("..\\") || raw.startsWith("\\"))
    return true;
  return raw.includes("\\");
}

function ntNormpath(p: string): string {
  // ntpath.normpath equivalent for the separator styles we accept.
  const unified = p.replace(/\\/g, "/");
  const isAbs = unified.startsWith("/");
  const out: string[] = [];
  for (const seg of unified.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.length && out[out.length - 1] !== "..") out.pop();
      else if (!isAbs) out.push("..");
      continue;
    }
    out.push(seg);
  }
  let joined = out.join("/");
  if (isAbs) joined = "/" + joined;
  if (joined === "") joined = ".";
  return joined;
}

function canonicalizeWindowsPath(raw: string, workspaceRoot: string): string {
  let expanded = expandPathToken(raw);
  if (
    !expanded.startsWith("~") &&
    /^[A-Za-z]:/.test(expanded) === false &&
    !expanded.startsWith("/") &&
    !expanded.startsWith("\\")
  ) {
    expanded = join(workspaceRoot.replaceAll("\\", "/"), expanded);
  } else if (!/^[A-Za-z]:[\\/]/.test(expanded) && !expanded.startsWith("\\")) {
    expanded = join(
      workspaceRoot.replaceAll("\\", "/"),
      expanded.replace(/^[A-Za-z]:/, ""),
    );
  }
  return ntNormpath(expanded).toLowerCase();
}

export function normalizeGuardianPath(
  rawPath: unknown,
  workspaceRoot: string,
): string {
  if (typeof rawPath !== "string") return "";
  const raw = rawPath.trim();
  if (!raw) return "";
  if (isWindowsStylePath(raw)) {
    return canonicalizeWindowsPath(raw, workspaceRoot);
  }
  const expanded = expandPathToken(raw);
  const candidate = isAbsolute(expanded)
    ? expanded
    : join(workspaceRoot, expanded);
  try {
    return resolvePath(candidate);
  } catch {
    return posixNormpath(candidate);
  }
}

const MIME_PREFIXES = [
  "text/",
  "application/",
  "image/",
  "audio/",
  "video/",
  "multipart/",
  "message/",
  "font/",
  "model/",
];

function looksLikePathToken(token: string): boolean {
  if (!token || token.startsWith("-")) return false;
  const lowered = token.toLowerCase();
  if (
    lowered.startsWith("http://") ||
    lowered.startsWith("https://") ||
    lowered.startsWith("ftp://") ||
    lowered.startsWith("data:")
  )
    return false;
  if (MIME_PREFIXES.some((p) => lowered.startsWith(p))) return false;
  const posixSignal =
    token.startsWith("~") ||
    token.startsWith("/") ||
    token.startsWith("./") ||
    token.startsWith("../") ||
    token.includes("/");
  const windowsSignal =
    WIN_DRIVE_RE.test(token) ||
    WIN_DRIVE_ONLY_RE.test(token) ||
    WIN_UNC_RE.test(token) ||
    token.startsWith(".\\") ||
    token.startsWith("..\\") ||
    token.startsWith("\\") ||
    token.includes("\\");
  return posixSignal || windowsSignal;
}

function stripSurroundingQuotes(token: string): string {
  if (
    token.length >= 2 &&
    token[0] === token[token.length - 1] &&
    (token[0] === "'" || token[0] === '"')
  )
    return token.slice(1, -1);
  return token;
}

function sanitizePathCandidate(raw: string): string {
  let candidate = raw.trim();
  if (
    candidate.length >= 4 &&
    ((candidate.startsWith('\\"') && candidate.endsWith('\\"')) ||
      (candidate.startsWith("\\'") && candidate.endsWith("\\'")))
  ) {
    candidate = candidate.slice(2, -2);
  }
  return stripSurroundingQuotes(candidate);
}

function extractAttachedRedirectPath(token: string): string | null {
  for (const op of REDIRECT_OPS_BY_LEN) {
    if (token.startsWith(op) && token.length > op.length) {
      const possible = token.slice(op.length);
      return looksLikePathToken(possible) ? possible : null;
    }
  }
  return null;
}

export function extractPathsFromShellCommand(commandIn: string): string[] {
  const command = normalizePosixLineContinuations(commandIn);
  let tokens: string[];
  try {
    tokens = shlexSplit(command, true);
  } catch {
    tokens = command.split(/\s+/).filter((s) => s !== "");
  }
  const candidates: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = sanitizePathCandidate(tokens[i] as string);
    if (SHELL_REDIRECT_OPERATORS.has(token)) {
      if (i + 1 < tokens.length) {
        const next = sanitizePathCandidate(tokens[i + 1] as string);
        if (looksLikePathToken(next)) candidates.push(next);
      }
      continue;
    }
    const attached = extractAttachedRedirectPath(token);
    if (attached !== null) {
      candidates.push(sanitizePathCandidate(attached));
      continue;
    }
    if (looksLikePathToken(token)) candidates.push(token);
  }
  return [...new Set(candidates)];
}

function isDirPath(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return existsSync(p) && false;
  }
}

export class FilePathToolGuardian {
  readonly name = "file_path_tool_guardian";
  readonly alwaysRun = true;
  private enabled: boolean;
  private sensitiveFiles = new Set<string>();
  private sensitiveDirs = new Set<string>();
  private readonly ctx: GuardianContext | null;

  constructor(
    opts: {
      sensitiveFiles?: Iterable<string>;
      ctx?: GuardianContext | null;
    } = {},
  ) {
    this.ctx = opts.ctx ?? null;
    this.enabled = this.loadEnabled();
    this.setSensitiveFiles(this.loadSensitiveFromConfig());
    if (opts.sensitiveFiles) {
      for (const p of opts.sensitiveFiles) this.addSensitiveFile(p);
    }
  }

  private loadEnabled(): boolean {
    const cfg = guardianConfig(this.ctx)?.fileGuard;
    if (cfg && typeof cfg.enabled === "boolean") return cfg.enabled;
    return true;
  }

  private loadSensitiveFromConfig(): string[] {
    try {
      const cfg = guardianConfig(this.ctx)?.fileGuard;
      const configured = cfg?.sensitive_files ?? [];
      return ensureFileGuardPaths(configured);
    } catch {
      return ensureFileGuardPaths([]);
    }
  }

  get sensitiveFilePaths(): Set<string> {
    return new Set([...this.sensitiveFiles, ...this.sensitiveDirs]);
  }

  setSensitiveFiles(paths: Iterable<string>): void {
    const files = new Set<string>();
    const dirs = new Set<string>();
    const root = resolveWorkspaceRoot(this.ctx);
    for (const path of paths) {
      if (!path) continue;
      const normalized = normalizeGuardianPath(path, root);
      if (isDirPath(normalized) || path.endsWith("/") || path.endsWith("\\"))
        dirs.add(normalized);
      else files.add(normalized);
    }
    this.sensitiveFiles = files;
    this.sensitiveDirs = dirs;
  }

  addSensitiveFile(path: string): void {
    const normalized = normalizeGuardianPath(
      path,
      resolveWorkspaceRoot(this.ctx),
    );
    if (isDirPath(normalized) || path.endsWith("/") || path.endsWith("\\")) {
      this.sensitiveDirs.add(normalized);
      return;
    }
    this.sensitiveFiles.add(normalized);
  }

  removeSensitiveFile(path: string): boolean {
    const normalized = normalizeGuardianPath(
      path,
      resolveWorkspaceRoot(this.ctx),
    );
    if (this.sensitiveFiles.delete(normalized)) return true;
    return this.sensitiveDirs.delete(normalized);
  }

  reload(): void {
    this.enabled = this.loadEnabled();
    this.setSensitiveFiles(this.loadSensitiveFromConfig());
  }

  private isSensitive(absPath: string): boolean {
    if (!absPath) return false;
    if (this.sensitiveFiles.has(absPath)) return true;
    for (const dirPath of this.sensitiveDirs) {
      if (!dirPath) continue;
      const trimmed = dirPath.replace(/[\\/]+$/, "");
      if (!trimmed) continue;
      if (absPath === trimmed) return true;
      if (absPath.startsWith(trimmed + "/")) return true;
      if (absPath.startsWith(trimmed + "\\")) return true;
    }
    return false;
  }

  private makeFinding(
    toolName: string,
    paramName: string,
    rawValue: string,
    absPath: string,
    snippet?: string | null,
  ): GuardFinding {
    return new GuardFinding({
      id: `GUARD-${randomUUID().replaceAll("-", "")}`,
      rule_id: "SENSITIVE_FILE_BLOCK",
      category: "sensitive_file_access",
      severity: "HIGH",
      title: "[HIGH] Access to sensitive file is blocked",
      description: `Tool '${toolName}' attempted to access sensitive file via parameter '${paramName}'.`,
      tool_name: toolName,
      param_name: paramName,
      matched_value: rawValue,
      matched_pattern: absPath,
      snippet: snippet ?? absPath,
      remediation:
        "Use a non-sensitive file path, or remove this path from security.file_guard.sensitive_files if needed.",
      guardian: this.name,
      metadata: { resolved_path: absPath },
    });
  }

  private checkValue(
    toolName: string,
    paramName: string,
    rawValue: string,
    findings: GuardFinding[],
    snippet?: string | null,
  ): void {
    const normalizedInput = sanitizePathCandidate(rawValue);
    const absPath = normalizeGuardianPath(
      normalizedInput,
      resolveWorkspaceRoot(this.ctx),
    );
    if (this.isSensitive(absPath)) {
      findings.push(
        this.makeFinding(toolName, paramName, rawValue, absPath, snippet),
      );
    }
  }

  // Text scan for paths assembled inside interpreters (`python -c`,
  // `node -e`, ...), where shlex tokenization never sees a path
  // token. Only the literal sensitive roots are matched, normalized
  // the same way, so a benign string that merely mentions a parent
  // directory of a sensitive root does not trip it.
  private scanCommandText(
    toolName: string,
    command: string,
    findings: GuardFinding[],
  ): void {
    if (
      !/\b(?:python3?|node|bun|deno|perl|ruby|php|sh|bash)\b[^|;&]*?(?:\s-c\b|\s-e\b|\s--eval\b)/.test(
        command,
      )
    )
      return;
    const root = resolveWorkspaceRoot(this.ctx);
    const roots = [...this.sensitiveDirs, ...this.sensitiveFiles]
      .map((p) => p.replace(/[\\/]+$/, ""))
      .filter(Boolean);
    for (const candidate of roots) {
      if (!command.includes(candidate)) continue;
      const idx = command.indexOf(candidate);
      const tail = command.slice(idx + candidate.length);
      const m = tail.match(/^[\w./-]*/);
      const full = candidate + (m ? m[0] : "");
      const absPath = normalizeGuardianPath(full, root);
      if (this.isSensitive(absPath)) {
        findings.push(
          this.makeFinding(toolName, "command", full, absPath, command),
        );
      }
    }
  }

  guard(toolName: string, params: Record<string, unknown>): GuardFinding[] {
    if (!this.enabled) return [];
    if (!this.sensitiveFiles.size && !this.sensitiveDirs.size) return [];
    const findings: GuardFinding[] = [];
    if (toolName === "execute_shell_command") {
      const command = params["command"];
      if (typeof command !== "string" || command.trim() === "") return findings;
      for (const rawPath of extractPathsFromShellCommand(command)) {
        this.checkValue(toolName, "command", rawPath, findings, command);
      }
      this.scanCommandText(toolName, command, findings);
      return findings;
    }
    const knownParams = TOOL_FILE_PARAMS[toolName];
    if (knownParams) {
      for (const paramName of knownParams) {
        const rawValue = params[paramName];
        if (typeof rawValue !== "string" || rawValue.trim() === "") continue;
        this.checkValue(toolName, paramName, rawValue, findings);
      }
      return findings;
    }
    for (const [paramName, paramValue] of Object.entries(params)) {
      if (typeof paramValue !== "string" || paramValue.trim() === "") continue;
      if (!looksLikePathToken(paramValue)) continue;
      this.checkValue(toolName, paramName, paramValue, findings);
    }
    return findings;
  }
}
