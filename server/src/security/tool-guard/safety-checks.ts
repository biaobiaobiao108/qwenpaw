// Port of security/tool_guard/safety_checks.py. Regexes and
// classification order are preserved; pathlib operations map to
// lexical posix splitting plus realpath resolution (resolvePath).
import { isAbsolute } from "node:path";
import { join } from "node:path";
import {
  expandUser,
  expandVars,
  posixNormpath,
  resolvePath,
  shlexSplit,
} from "./shell-words.ts";

export type DestructiveKind = "catastrophic" | "system_power";

export interface SafetyOptions {
  cwd?: string | null;
  workspaceRoot?: string | null;
}

const PATH_END = "(?=[\\s|;|&)" + '"' + "'" + "`" + "]|\\\\[\"']|$)";
const ONE_SEGMENT = String.raw`[^/\s|;|&)\"']+`;
const VOLUME_SEGMENT = String.raw`[^/\"';|&)]+`;
const HOME_STAR_GLOB = String.raw`(?:/\*|/\./\*)`;
const EMULATED_DRIVE_SUFFIX =
  String.raw`(?:` +
  String.raw`/?` +
  PATH_END +
  String.raw`|/\*` +
  String.raw`|/[Ww]indows(?:/|${PATH_END})` +
  String.raw`|/[Uu]sers(?:/${ONE_SEGMENT})?${HOME_STAR_GLOB}?/?${PATH_END}` +
  String.raw`)`;
const RM_CATASTROPHIC_TARGET =
  String.raw`(?:` +
  String.raw`['"]?` +
  String.raw`(?:--(?=[/\.~*$%]))?` +
  String.raw`(?:` +
  String.raw`/(?:${PATH_END}|\*)` +
  String.raw`|/(?:home|users)(?:/${ONE_SEGMENT})?${HOME_STAR_GLOB}?/?${PATH_END}` +
  String.raw`|/(?:boot|dev|applications|etc|usr|bin|sbin|lib|opt|windows|library|proc|sys)(?:/|${PATH_END})` +
  // /root is the root user's home: itself and content globs, not subpaths.
  String.raw`|/root(?:${HOME_STAR_GLOB}?/?${PATH_END})` +
  String.raw`|/system(?!/volumes/data(?:/|\b))(?:/|${PATH_END})` +
  String.raw`|/mnt/[A-Za-z]${EMULATED_DRIVE_SUFFIX}` +
  String.raw`|/cygdrive/[A-Za-z]${EMULATED_DRIVE_SUFFIX}` +
  String.raw`|/[A-Za-z]${EMULATED_DRIVE_SUFFIX}` +
  String.raw`|/(?:mnt|media|run|srv)${HOME_STAR_GLOB}?/?${PATH_END}` +
  // Atomic volume segment emulated with an atomic lookahead capture:
  // JS has no possessive quantifiers, and plain backtracking would
  // match the space inside volume names such as "My Disk".
  String.raw`|/volumes(?:/(?=(?<volseg>${VOLUME_SEGMENT}))\k<volseg>(?:${HOME_STAR_GLOB})?/?|${HOME_STAR_GLOB})?${PATH_END}` +
  String.raw`|/var(?!/(?:tmp|folders)\b)(?:/|${PATH_END})` +
  String.raw`|/private(?!/(?:tmp|var/(?:tmp|folders))\b)(?:/|${PATH_END})` +
  String.raw`|~${HOME_STAR_GLOB}?/?${PATH_END}` +
  String.raw`|~${ONE_SEGMENT}${HOME_STAR_GLOB}?/?${PATH_END}` +
  String.raw`|\$(?:\{HOME\}|HOME)${HOME_STAR_GLOB}?/?${PATH_END}` +
  String.raw`|%USERPROFILE%(?:[\\/](?:\./)?\*)?${PATH_END}` +
  String.raw`|\*` +
  String.raw`)` +
  String.raw`['"]?` +
  String.raw`)`;

const RM_RECURSIVE_LOOKAHEAD = String.raw`(?=[^\n]*(?:-[a-z]*r[a-z]*|--recursive|-Recurse))`;
const RM_OPTION_TOKEN = String.raw`(?:-[a-zA-Z][\w]*|--[a-zA-Z][\w-]*|--(?=[\s\"';|&)]|$))`;

const WIN_SEP = String.raw`[\\/]`;
const WIN_ONE_SEGMENT = String.raw`[^\\/\"\s|;|&)]+`;
const WIN_CATASTROPHIC_TARGET =
  String.raw`(?:` +
  String.raw`['"]?[A-Za-z]:${WIN_SEP}?(?:\*|['"]|${PATH_END})` +
  String.raw`|['"]?[A-Za-z]:${WIN_SEP}Users(?:${WIN_SEP}${WIN_ONE_SEGMENT})?(?:${WIN_SEP}\*)?${WIN_SEP}?['"]?${PATH_END}` +
  String.raw`|['"]?[A-Za-z]:${WIN_SEP}Windows(?:${WIN_SEP}[^\"\s|;|&)]*)?['"]?${PATH_END}` +
  String.raw`)`;

const RE_WIN_PATH_TOKEN = new RegExp(
  String.raw`(?<![A-Za-z0-9_$])([A-Za-z]:(?:[\\/][^\\/\"'\s|;|&)]*)+|[A-Za-z]:(?=[\s|;|&)\"']|$))`,
  "gi",
);
const WIN_ENV_TAIL = String.raw`(?:[\\/][^\\/\"'\s|;|&)%]*)*[\\/]?`;
const RE_WIN_ENV_PATH_TOKEN = new RegExp(
  String.raw`(?:%(?:USERPROFILE|PUBLIC|SystemRoot|WINDIR|SystemDrive)%${WIN_ENV_TAIL}|%HOMEDRIVE%(?:[\\/]?%HOMEPATH%)${WIN_ENV_TAIL})`,
  "gi",
);
const RE_PS_HOME_TOKEN = new RegExp(
  String.raw`(?<![A-Za-z0-9_])(~(?=[\\/]|[\s|;|&)\"']|$)(?:[\\/][^\\/\"'\s|;|&)]*)*|\$HOME(?:[\\/][^\\/\"'\s|;|&)]*)*|\$\{HOME\}(?:[\\/][^\\/\"'\s|;|&)]*)*|\$env:(?:USERPROFILE|PUBLIC|SystemRoot|WinDir|SystemDrive)(?:[\\/][^\\/\"'\s|;|&)]*)*|\$env:HOMEDRIVE(?:[\\/]?\$env:HOMEPATH)(?:[\\/][^\\/\"'\s|;|&)]*)*)`,
  "gi",
);

const RM_INDIRECT_UNWRAP: Array<[RegExp, string]> = [
  [/\$\([^)]*\brm\b[^)]*\)/gi, "rm"],
  [/`[^`]*\brm\b[^`]*`/gi, "rm"],
  [/\$\{[^}]*:-rm\}/gi, "rm"],
  [/\$\{[^}]*\brm\b[^}]*\}/gi, "rm"],
];

const RE_WIN_RECURSIVE_CMD = new RegExp(
  String.raw`(?:\b(?:Remove-Item|ri)\b(?=[^\n]*-(?:Recurse|r)\b)|\bdel\b(?=[^\n]*\/[sS]\b)|\b(?:rd|rmdir)\b(?=[^\n]*\/[sS]\b)|\brm\b(?=[^\n]*-Recurse\b))`,
  "gi",
);

const CATASTROPHIC_PATTERNS: string[] = [
  String.raw`\brm\b${RM_RECURSIVE_LOOKAHEAD}(?:\s+${RM_OPTION_TOKEN})+\s+${RM_CATASTROPHIC_TARGET}`,
  String.raw`\b(?:Remove-Item|ri)\b(?=[^\n]*-(?:Recurse|r)\b)[^\n]*${WIN_CATASTROPHIC_TARGET}`,
  String.raw`\brm\b(?=[^\n]*-Recurse\b)[^\n]*${WIN_CATASTROPHIC_TARGET}`,
  String.raw`\bdel\b(?=[^\n]*\/[sS]\b)\s+(?:\/[a-zA-Z]+\s+)*${WIN_CATASTROPHIC_TARGET}`,
  String.raw`\b(?:rd|rmdir)\b(?=[^\n]*\/[sS]\b)\s+(?:\/[a-zA-Z]+\s+)*${WIN_CATASTROPHIC_TARGET}`,
  String.raw`\bformat\s+[A-Za-z]:`,
  String.raw`(?:^|[\n;|&]\s*)(?:sudo\s+)?mkfs(?:\.[a-z0-9_]+)?\b`,
  String.raw`(?:^|[\n;|&]\s*)(?:sudo\s+)?mke2fs\b`,
  String.raw`(?:^|[\n;|&]\s*)(?:sudo\s+)?dd\s+.*\b(?:if|of)=\/dev\/`,
  String.raw`:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:`,
];
const SYSTEM_POWER_PATTERNS: string[] = [
  String.raw`(?:^|[\n;|&]\s*)(?:sudo\s+)?(?:shutdown|reboot|halt|poweroff)\b`,
];

const CATASTROPHIC_COMPILED = CATASTROPHIC_PATTERNS.map(
  (p) => new RegExp(p, "gim"),
);
const SYSTEM_POWER_COMPILED = SYSTEM_POWER_PATTERNS.map(
  (p) => new RegExp(p, "gim"),
);
const RE_RECURSIVE_RM =
  /\brm\b(?=[^\n]*(?:-[a-z]*r[a-z]*|--recursive|-Recurse))/i;

export const BLOCKED_COMMAND_PATTERNS: string[] = [
  ...CATASTROPHIC_PATTERNS,
  ...SYSTEM_POWER_PATTERNS,
];

const CATASTROPHIC_TOP_LEVEL = new Set([
  "boot",
  "dev",
  "applications",
  "etc",
  "usr",
  "bin",
  "sbin",
  "lib",
  "opt",
  "system",
  "windows",
  "library",
  "proc",
  "sys",
  "private",
  "var",
]);
const HOME_TOP_LEVEL = new Set(["home", "users"]);
const MOUNT_RUNTIME_TOP_LEVEL = new Set(["mnt", "media", "run", "srv"]);

function coercePosixRootParts(parts: string[]): string[] {
  if (parts.length && (parts[0] === "/" || parts[0] === "\\")) {
    return ["/", ...parts.slice(1)];
  }
  return parts;
}

function logicalPosixPartsFrom(partsIn: string[]): string[] {
  const parts = coercePosixRootParts(partsIn);
  if (
    parts.length >= 5 &&
    parts[0] === "/" &&
    parts[1] === "System" &&
    parts[2] === "Volumes" &&
    parts[3] === "Data"
  ) {
    return ["/", ...parts.slice(4)];
  }
  return parts;
}

// Parts of an absolute POSIX path as PurePosixPath yields them:
// root "/" then segments, "." dropped, ".." kept verbatim.
export function posixPathParts(token: string): string[] {
  if (!token.startsWith("/")) {
    return token.split("/").filter((s) => s !== "" && s !== ".");
  }
  const segs = token.split("/").filter((s) => s !== "" && s !== ".");
  return ["/", ...segs];
}

function isSafeTempTree(parts: string[]): boolean {
  if (parts.length >= 2 && parts[1] === "tmp") return true;
  if (
    parts.length >= 3 &&
    parts[1] === "var" &&
    (parts[2] === "tmp" || parts[2] === "folders")
  )
    return true;
  if (parts.length >= 3 && parts[1] === "private" && parts[2] === "tmp")
    return true;
  if (
    parts.length >= 4 &&
    parts[1] === "private" &&
    parts[2] === "var" &&
    (parts[3] === "tmp" || parts[3] === "folders")
  )
    return true;
  return false;
}

export function windowsDrivePartsAreCatastrophic(parts: string[]): boolean {
  if (!parts.length) return false;
  const drive = parts[0] as string;
  if (!(
    drive.length >= 2 &&
    /[A-Za-z]/.test(drive[0] as string) &&
    drive[1] === ":"
  ))
    return false;
  if (parts.length === 1) return true;
  const top = (parts[1] as string).toLowerCase();
  if (top === "windows") return true;
  if (top === "users") return parts.length <= 3;
  return false;
}

function emulatedDriveSuffixIsCatastrophic(suffix: string[]): boolean {
  if (!suffix.length) return true;
  const top = (suffix[0] as string).toLowerCase();
  if (top === "windows") return true;
  if (top === "users") return suffix.length <= 2;
  return false;
}

function isEmulatedWindowsPathCatastrophic(parts: string[]): boolean {
  if (!parts.length || parts[0] !== "/") return false;
  const isDrive = (s: string) => s.length === 1 && /[A-Za-z]/.test(s);
  if (
    parts.length >= 3 &&
    (parts[1] as string).toLowerCase() === "mnt" &&
    isDrive(parts[2] as string)
  )
    return emulatedDriveSuffixIsCatastrophic(parts.slice(3));
  if (
    parts.length >= 3 &&
    (parts[1] as string).toLowerCase() === "cygdrive" &&
    isDrive(parts[2] as string)
  )
    return emulatedDriveSuffixIsCatastrophic(parts.slice(3));
  if (parts.length >= 2 && isDrive(parts[1] as string))
    return emulatedDriveSuffixIsCatastrophic(parts.slice(2));
  return false;
}

export function isResolvedPathCatastrophic(parts: string[]): boolean {
  const rawParts = coercePosixRootParts(parts);
  if (!rawParts.length) return false;
  if (rawParts.length === 1 && rawParts[0] === "/") return true;
  if (rawParts.length === 1 && /^[A-Za-z]:\\?$/.test(rawParts[0] as string))
    return true;
  const logical = logicalPosixPartsFrom(parts);
  if (isSafeTempTree(logical)) return false;
  if (windowsDrivePartsAreCatastrophic(parts)) return true;
  if (logical[0] !== "/" || logical.length < 2) return false;
  const top = (logical[1] as string).toLowerCase();
  if (HOME_TOP_LEVEL.has(top)) return logical.length <= 3;
  if (top === "root") return logical.length <= 2;
  if (top === "volumes") return logical.length <= 3;
  if (isEmulatedWindowsPathCatastrophic(logical)) return true;
  if (MOUNT_RUNTIME_TOP_LEVEL.has(top)) return logical.length === 2;
  return CATASTROPHIC_TOP_LEVEL.has(top);
}

export function isPosixAbsTokenCatastrophic(token: string): boolean {
  return isResolvedPathCatastrophic(posixPathParts(token));
}

export function parseWindowsPathParts(token: string): string[] | null {
  const unified = token.replace(/\\/g, "/").replace(/\/+$/, "");
  const m = /^([A-Za-z]:)(\/.*)?$/.exec(unified);
  if (!m) return null;
  const drive = (m[1] as string).toUpperCase();
  const rest = m[2] ?? "";
  const segs = rest.split("/").filter((s) => s !== "" && s !== ".");
  return [drive, ...segs];
}

function windowsTokenIsCatastrophic(token: string): boolean {
  const parts = parseWindowsPathParts(token);
  if (parts === null) return false;
  return windowsDrivePartsAreCatastrophic(parts);
}

function systemDriveEnvIsCatastrophic(upper: string, prefix: string): boolean {
  if (upper === prefix || upper === prefix + "/*") return true;
  if (!upper.startsWith(prefix + "/")) return false;
  const rest = upper
    .slice(prefix.length + 1)
    .split("/")
    .filter((s) => s !== "");
  if (!rest.length || (rest.length === 1 && rest[0] === "*")) return true;
  if (rest[0] === "WINDOWS") return true;
  if (rest[0] === "USERS")
    return rest.length <= 2 || (rest.length === 3 && rest[2] === "*");
  return false;
}

const RE_HOME_CONTENT_GLOB = new RegExp(
  String.raw`^(?:/(?:home|users)(?:/[^/]+)?/\*|~[^/]*/\*|\$(?:\{HOME\}|HOME)/\*|\$env:(?:USERPROFILE|PUBLIC)[\\/]\*|%(?:USERPROFILE|PUBLIC)[\\/]\*|%HOMEDRIVE%(?:[\\/]?%HOMEPATH%)[\\/]\*|\$env:HOMEDRIVE(?:[\\/]?\$env:HOMEPATH)[\\/]\*)$`,
  "i",
);
const RE_NAMED_USER_HOME = /^~[^/]+\/?$/;
const RE_UNEXPANDED_HOME_PREFIX = new RegExp(
  String.raw`^(?:~[^/]*|\$(?:\{HOME\}|HOME)|\$env:(?:USERPROFILE|PUBLIC)|%(?:USERPROFILE|PUBLIC)%|%HOMEDRIVE%(?:[\\/]?%HOMEPATH%)|\$env:HOMEDRIVE(?:[\\/]?\$env:HOMEPATH))(?=/|$)`,
  "i",
);
const RE_UNEXPANDED_WIN_SYS_PREFIX = new RegExp(
  String.raw`^(?:%(?:SystemRoot|WINDIR|SystemDrive)%|\$env:(?:SystemRoot|WinDir|SystemDrive))(?=/|$)`,
  "i",
);
const RE_RM_LONG_OPT = /^--[a-zA-Z][\w-]*$/;
const RE_RM_SHORT_OPT = /^-[a-zA-Z][\w]*$/;

function windowsEnvTokenIsCatastrophic(token: string): boolean {
  const unified = token.replace(/\\/g, "/").replace(/\/+$/, "");
  const upper = unified.toUpperCase();
  for (const prefix of [
    "%SYSTEMROOT%",
    "%WINDIR%",
    "$ENV:SYSTEMROOT",
    "$ENV:WINDIR",
  ]) {
    if (upper === prefix || upper.startsWith(prefix + "/")) return true;
  }
  for (const prefix of ["%SYSTEMDRIVE%", "$ENV:SYSTEMDRIVE"]) {
    if (systemDriveEnvIsCatastrophic(upper, prefix)) return true;
  }
  const homeMatch = RE_UNEXPANDED_HOME_PREFIX.exec(unified);
  if (
    homeMatch &&
    (homeMatch.index ?? 0) === 0 &&
    homeMatch[0].length === unified.length
  )
    return true;
  return unexpandedHomeTargetsHomeOrAbove(unified);
}

function stripGluedEndoptsPrefix(token: string): string {
  if (
    token.startsWith("--") &&
    token.length > 2 &&
    "/\\.~*$%".includes(token[2] as string)
  )
    return token.slice(2);
  return token;
}

function isRmOptionToken(token: string, endOfOpts: boolean): boolean {
  if (endOfOpts) return false;
  if (token === "--") return true;
  return RE_RM_SHORT_OPT.test(token) || RE_RM_LONG_OPT.test(token);
}

function collapseSlashesAndDot(token: string): string {
  let unified = token.replace(/\\/g, "/");
  while (unified.includes("//")) unified = unified.replaceAll("//", "/");
  while (unified.includes("/./")) unified = unified.replaceAll("/./", "/");
  if (unified.endsWith("/."))
    unified = unified.length > 2 ? unified.slice(0, -2) : "/";
  return unified;
}

function expandRmPathToken(token: string): string {
  return expandUser(expandVars(token));
}

function normalizeRmPathToken(tokenIn: string): string {
  const token = stripGluedEndoptsPrefix(tokenIn);
  if (!token || token === "*") return token;
  if (/^[A-Za-z]:/.test(token)) {
    return posixNormpath(collapseSlashesAndDot(token));
  }
  const collapsed = collapseSlashesAndDot(token);
  if (
    RE_UNEXPANDED_HOME_PREFIX.test(collapsed) ||
    RE_UNEXPANDED_WIN_SYS_PREFIX.test(collapsed)
  )
    return collapsed;
  const expanded = expandRmPathToken(token);
  const unified = collapseSlashesAndDot(expanded);
  if (
    RE_UNEXPANDED_HOME_PREFIX.test(unified) ||
    RE_UNEXPANDED_WIN_SYS_PREFIX.test(unified)
  )
    return unified;
  return posixNormpath(unified);
}

function isHomeContentGlobWipe(token: string): boolean {
  return RE_HOME_CONTENT_GLOB.test(token);
}

function unexpandedHomeTargetsHomeOrAbove(token: string): boolean {
  const unified = token.replace(/\\/g, "/").replace(/\/+$/, "");
  const match = RE_UNEXPANDED_HOME_PREFIX.exec(unified);
  if (!match || (match.index ?? 0) !== 0) return false;
  const rest = unified.slice(match[0].length);
  if (!rest) return false;
  let depth = 0;
  let sawDotdot = false;
  for (const seg of rest.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      sawDotdot = true;
      depth -= 1;
      if (depth < 0) return true;
    } else if (seg === "*" || seg === ".*") {
      return depth <= 0;
    } else {
      depth += 1;
    }
  }
  return sawDotdot && depth <= 0;
}

function isLiteralHomeOrEnvWipe(token: string): boolean {
  if (
    token === "*" ||
    token === "~" ||
    token === "$HOME" ||
    token === "${HOME}"
  )
    return true;
  if (isHomeContentGlobWipe(token)) return true;
  if (RE_NAMED_USER_HOME.test(token)) return true;
  if (unexpandedHomeTargetsHomeOrAbove(token)) return true;
  return windowsEnvTokenIsCatastrophic(token);
}

function splitTrailingGlob(normalized: string): [string, boolean] {
  if (normalized.endsWith("/*")) {
    const parent = normalized.slice(0, -2);
    return [parent === "" ? "/" : parent, true];
  }
  if (normalized.endsWith("/.*")) {
    const parent = normalized.slice(0, -3);
    return [parent === "" ? "/" : parent, true];
  }
  return [normalized, false];
}

function resolvePathToken(token: string, base: string): string | null {
  try {
    const expanded = expandRmPathToken(token);
    const candidate = isAbsolute(expanded) ? expanded : join(base, expanded);
    return resolvePath(candidate);
  } catch {
    return null;
  }
}

function resolvedPartsCatastrophic(resolved: string): boolean {
  if (/^[A-Za-z]:/.test(resolved)) {
    const parts = parseWindowsPathParts(resolved);
    return parts !== null && isResolvedPathCatastrophic(parts);
  }
  return isResolvedPathCatastrophic(posixPathParts(resolved));
}

function isGlobParentCatastrophic(parent: string, base: string): boolean {
  if (parent === "~" || parent === "$HOME" || parent === "${HOME}") return true;
  if (RE_NAMED_USER_HOME.test(parent)) return true;
  if (unexpandedHomeTargetsHomeOrAbove(parent)) return true;
  if (windowsTokenIsCatastrophic(parent)) return true;
  if (windowsEnvTokenIsCatastrophic(parent)) return true;
  const resolvedParent = resolvePathToken(parent, base);
  if (resolvedParent !== null && resolvedPartsCatastrophic(resolvedParent))
    return true;
  if (parent.startsWith("/")) return isPosixAbsTokenCatastrophic(parent);
  return false;
}

function tokenIsCatastrophicAfterNormalize(
  normalized: string,
  base: string,
): boolean {
  if (!normalized || normalized === ".") return false;
  if (isLiteralHomeOrEnvWipe(normalized)) return true;
  const [parent, isGlob] = splitTrailingGlob(normalized);
  if (isGlob) return isGlobParentCatastrophic(parent, base);
  if (windowsTokenIsCatastrophic(normalized)) return true;
  if (windowsEnvTokenIsCatastrophic(normalized)) return true;
  const resolved = resolvePathToken(normalized, base);
  if (resolved !== null && resolvedPartsCatastrophic(resolved)) return true;
  if (normalized.startsWith("/"))
    return isPosixAbsTokenCatastrophic(normalized);
  return false;
}

function resolveBaseDir(opts?: SafetyOptions | string | null): string {
  const o: SafetyOptions =
    typeof opts === "string" ? { cwd: opts } : (opts ?? {});
  if (o.cwd) {
    try {
      return resolvePath(expandUser(o.cwd));
    } catch {
      return expandUser(o.cwd);
    }
  }
  if (o.workspaceRoot) {
    try {
      return resolvePath(o.workspaceRoot);
    } catch {
      return o.workspaceRoot;
    }
  }
  return process.cwd();
}

function rstripslash(s: string): string {
  const t = s.replace(/[\\/]+$/, "");
  return t === "" ? s : t;
}

function extractWinPathTokens(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(RE_WIN_PATH_TOKEN)) {
    const tok = m[1] as string;
    out.push(rstripslash(tok) || tok);
  }
  return out;
}

function extractWinEnvAndHomeTokens(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(RE_WIN_ENV_PATH_TOKEN)) {
    const tok = m[0];
    out.push(rstripslash(tok) || tok);
  }
  for (const m of text.matchAll(RE_PS_HOME_TOKEN)) {
    const tok = m[1] as string;
    out.push(rstripslash(tok) || tok);
  }
  return out;
}

function extractRecursiveRmTargets(command: string): string[] {
  const targets: string[] = [];
  for (const segment of command.split(/[|&;]/)) {
    if (!RE_RECURSIVE_RM.test(segment)) continue;
    targets.push(...extractWinPathTokens(segment));
    targets.push(...extractWinEnvAndHomeTokens(segment));
    let tokens: string[];
    try {
      tokens = shlexSplit(segment, true);
    } catch {
      tokens = segment.split(/\s+/).filter((s) => s !== "");
    }
    const rmIdx = tokens.findIndex((t) => t === "rm" || t.endsWith("/rm"));
    if (rmIdx === -1) continue;
    let endOfOpts = false;
    for (const tok of tokens.slice(rmIdx + 1)) {
      if (tok === "--" && !endOfOpts) {
        endOfOpts = true;
        continue;
      }
      if (isRmOptionToken(tok, endOfOpts)) continue;
      targets.push(stripGluedEndoptsPrefix(tok));
    }
  }
  return targets;
}

function extractWindowsDestructiveTargets(command: string): string[] {
  const targets: string[] = [];
  for (const segment of command.split(/[|&;]/)) {
    if (!RE_WIN_RECURSIVE_CMD.test(segment)) continue;
    targets.push(...extractWinPathTokens(segment));
    targets.push(...extractWinEnvAndHomeTokens(segment));
  }
  return targets;
}

function rmResolvedTargetIsCatastrophic(
  command: string,
  opts?: SafetyOptions | string | null,
): boolean {
  if (!RE_RECURSIVE_RM.test(command)) return false;
  const base = resolveBaseDir(opts);
  for (const token of extractRecursiveRmTargets(command)) {
    const normalized = normalizeRmPathToken(token);
    if (tokenIsCatastrophicAfterNormalize(normalized, base)) return true;
  }
  return false;
}

function windowsResolvedTargetIsCatastrophic(
  command: string,
  opts?: SafetyOptions | string | null,
): boolean {
  RE_WIN_RECURSIVE_CMD.lastIndex = 0;
  if (!RE_WIN_RECURSIVE_CMD.test(command)) return false;
  const base = resolveBaseDir(opts);
  for (const token of extractWindowsDestructiveTargets(command)) {
    const normalized = normalizeRmPathToken(token);
    if (tokenIsCatastrophicAfterNormalize(normalized, base)) return true;
  }
  return false;
}

function unwrapIndirectRm(command: string): string {
  let out = command;
  for (const [pattern, replacement] of RM_INDIRECT_UNWRAP)
    out = out.replace(pattern, replacement);
  return out;
}

function classifyCommandText(
  command: string,
  opts?: SafetyOptions | string | null,
): DestructiveKind | null {
  for (const p of CATASTROPHIC_COMPILED) {
    p.lastIndex = 0;
    if (p.test(command)) return "catastrophic";
  }
  if (rmResolvedTargetIsCatastrophic(command, opts)) return "catastrophic";
  if (windowsResolvedTargetIsCatastrophic(command, opts)) return "catastrophic";
  for (const p of SYSTEM_POWER_COMPILED) {
    p.lastIndex = 0;
    if (p.test(command)) return "system_power";
  }
  return null;
}

// Classify a shell command's destructive risk. "catastrophic" is
// auto-deny worthy; "system_power" (shutdown/reboot in command
// position) goes to approval only.
export function classifyDestructiveCommand(
  command: string,
  opts?: SafetyOptions | string | null,
): DestructiveKind | null {
  if (!command || !command.trim()) return null;
  let kind = classifyCommandText(command, opts);
  if (kind === "catastrophic") return "catastrophic";
  const unwrapped = unwrapIndirectRm(command);
  if (unwrapped !== command) {
    const unwrappedKind = classifyCommandText(unwrapped, opts);
    if (unwrappedKind === "catastrophic") return "catastrophic";
    if (kind === null) kind = unwrappedKind;
  }
  return kind;
}

export function isCommandCatastrophic(
  command: string,
  opts?: SafetyOptions | string | null,
): boolean {
  return classifyDestructiveCommand(command, opts) === "catastrophic";
}

export function isCommandDestructive(
  command: string,
  opts?: SafetyOptions | string | null,
): boolean {
  return classifyDestructiveCommand(command, opts) !== null;
}

// True when path resolves outside cwd. Segment-boundary comparison,
// never string prefix matching.
export function isPathOutsideBoundary(
  path: string,
  cwd: string,
  opts: { cwdIsResolved?: boolean; pathIsResolved?: boolean } = {},
): boolean {
  let cwdResolved: string;
  if (opts.cwdIsResolved) {
    cwdResolved = posixNormpath(cwd.replace(/\\/g, "/"));
  } else {
    try {
      cwdResolved = resolvePath(expandUser(cwd));
    } catch {
      cwdResolved = posixNormpath(cwd);
    }
  }
  let resolved: string;
  if (opts.pathIsResolved) {
    resolved = posixNormpath(path.replace(/\\/g, "/"));
  } else {
    const expanded = expandUser(path);
    const candidate = isAbsolute(expanded)
      ? expanded
      : join(cwdResolved, expanded);
    try {
      resolved = resolvePath(candidate);
    } catch {
      return true;
    }
  }
  const rel =
    resolved === cwdResolved
      ? ""
      : resolved.startsWith(
            cwdResolved.endsWith("/") ? cwdResolved : cwdResolved + "/",
          )
        ? resolved.slice(cwdResolved.length)
        : null;
  // Windows drive paths never share a posix prefix with a different drive.
  if (/^[A-Za-z]:/.test(resolved) && /^[A-Za-z]:/.test(cwdResolved)) {
    if (
      (resolved[0] as string).toLowerCase() !==
      (cwdResolved[0] as string).toLowerCase()
    )
      return true;
  }
  return rel === null;
}
