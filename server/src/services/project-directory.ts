// Port of services/project_directory.py + fs_name_rules.py:
// normalize, dedupe (by filesystem identity), and resolve the
// effective project-directory list for a turn. Precedence:
// fork > mode pin > trusted request override > per-chat session
// override > agent default > workspace fallback.
import {
  closeSync,
  existsSync,
  openSync,
  realpathSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { randomBytes } from "node:crypto";

export interface NameRules {
  caseSensitive: boolean;
  normalizationSensitive: boolean;
}

export function nameRulesKey(rules: NameRules, name: string): string {
  const comparable = rules.normalizationSensitive
    ? name
    : name.normalize("NFC");
  return rules.caseSensitive ? comparable : comparable.toLowerCase();
}

// Platform guess (fs_name_rules._PLATFORM_RULES): Windows and macOS
// fold case, macOS folds Unicode normalization for paths with no
// filesystem entry to identify.
export const PLATFORM_NAME_RULES: NameRules = {
  caseSensitive: true,
  normalizationSensitive: true,
};

export function platformNameRules(): NameRules {
  return PLATFORM_NAME_RULES;
}

const IDENTITY_KEY_PREFIX = "id:";
const NAME_KEY_PREFIX = "name:";

export const MAX_PROJECT_DIRS = 10;
export const MAX_PROJECT_DIR_LABEL_LENGTH = 50;

export const SOURCE_FORK = "fork";
export const SOURCE_MODE = "active_mode";
export const SOURCE_REQUEST = "request";
export const SOURCE_SESSION = "session";
export const SOURCE_INHERITED = "inherited";
export const SOURCE_AGENT = "agent";
export const SOURCE_WORKSPACE_FALLBACK = "workspace_fallback";

export type RawProjectDirEntry = unknown;

function expandUser(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith(`~${sep}`) || path.startsWith("~/")) {
    return join(homedir(), path.slice(2));
  }
  return path;
}

// Python Path.resolve(strict=False): resolve symlinks for the
// longest existing prefix, then append the lexical remainder.
export function pythonResolve(path: string): string {
  const expanded = expandUser(path);
  const absolute = isAbsolute(expanded)
    ? expanded
    : resolve(process.cwd(), expanded);
  let current = absolute;
  const suffix: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(current);
      return suffix.length ? join(real, ...suffix.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      suffix.push(current.slice(parent.length + 1));
      current = parent;
    }
  }
}

export function normalizeProjectDir(value: string): string {
  const text = value.trim();
  return pythonResolve(text);
}

function normalizeOptional(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const text = String(raw).trim();
  if (!text) return null;
  return normalizeProjectDir(text);
}

export function normalizeProjectDirLabel(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const text = String(raw).trim();
  if (!text) return null;
  return Array.from(text).slice(0, MAX_PROJECT_DIR_LABEL_LENGTH).join("");
}

export interface DirStat {
  isDir: boolean;
  identity: [string, string] | null;
}

export function dirStat(path: string): DirStat {
  try {
    const info = statSync(path, { bigint: true });
    const identity: [string, string] | null =
      info.ino !== 0n ? [info.dev.toString(), info.ino.toString()] : null;
    return { isDir: info.isDirectory(), identity };
  } catch {
    return { isDir: false, identity: null };
  }
}

export function dirKey(
  raw: unknown,
  rules: NameRules = PLATFORM_NAME_RULES,
): string {
  let path!: string;
  try {
    path = expandUser(String(raw));
  } catch {
    return NAME_KEY_PREFIX + nameRulesKey(rules, String(raw));
  }
  const { identity } = dirStat(path);
  if (identity !== null) {
    return `${IDENTITY_KEY_PREFIX}${identity[0]}:${identity[1]}`;
  }
  return NAME_KEY_PREFIX + nameRulesKey(rules, path);
}

export function sameDirNormalized(
  a: string,
  b: string,
  rules: NameRules = PLATFORM_NAME_RULES,
): boolean {
  return nameRulesKey(rules, a) === nameRulesKey(rules, b);
}

function isWithinLexical(target: string, base: string): boolean {
  if (target === base) return true;
  const rel = relative(base, target);
  return rel !== "" && !rel.startsWith(`..${sep}`) && rel !== "..";
}

export function isWithinNormalized(
  target: string,
  base: string,
  rules: NameRules = PLATFORM_NAME_RULES,
): boolean {
  if (isWithinLexical(target, base)) return true;
  if (rules.caseSensitive && rules.normalizationSensitive) return false;
  return isWithinLexical(
    nameRulesKey(rules, target),
    nameRulesKey(rules, base),
  );
}

type JsonRecord = Record<string, unknown>;

export function coerceProjectDirEntry(
  raw: RawProjectDirEntry,
): { path: string; label: string | null } | null {
  if (raw === null || raw === undefined) return null;
  let pathRaw: unknown = raw;
  let label: unknown = null;
  if (typeof raw === "object" && !Array.isArray(raw)) {
    const rec = raw as JsonRecord;
    pathRaw = rec["path"];
    label = rec["label"];
  } else if (Array.isArray(raw)) {
    if (raw.length === 0) return null;
    pathRaw = raw[0];
    label = raw.length > 1 ? raw[1] : null;
  } else if (typeof raw !== "string") {
    return null;
  }
  const normalized = normalizeOptional(pathRaw);
  if (normalized === null) return null;
  return { path: normalized, label: normalizeProjectDirLabel(label) };
}

export interface NormalizedProjectDir {
  path: string;
  label: string | null;
  key: string;
  exists: boolean;
}

export function normalizeDirEntry(
  raw: RawProjectDirEntry,
): NormalizedProjectDir | null {
  const coerced = coerceProjectDirEntry(raw);
  if (!coerced) return null;
  const { isDir, identity } = dirStat(coerced.path);
  const key =
    identity !== null
      ? `${IDENTITY_KEY_PREFIX}${identity[0]}:${identity[1]}`
      : NAME_KEY_PREFIX + nameRulesKey(PLATFORM_NAME_RULES, coerced.path);
  return { path: coerced.path, label: coerced.label, key, exists: isDir };
}

export function normalizeDirEntryList(raw: unknown): NormalizedProjectDir[] {
  if (raw === null || raw === undefined) return [];
  const items = Array.isArray(raw) ? raw : [raw];
  const entries: NormalizedProjectDir[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < items.length; index++) {
    const entry = normalizeDirEntry(items[index]);
    if (!entry || seen.has(entry.key)) continue;
    seen.add(entry.key);
    entries.push(entry);
    if (entries.length >= MAX_PROJECT_DIRS) {
      if (index + 1 < items.length) {
        console.warn(
          `project_dirs: more than ${MAX_PROJECT_DIRS} entries supplied; keeping the first ${MAX_PROJECT_DIRS}`,
        );
      }
      break;
    }
  }
  return entries;
}

export function normalizeProjectDirList(
  raw: unknown,
): Array<{ path: string; label: string | null }> {
  return normalizeDirEntryList(raw).map((e) => ({
    path: e.path,
    label: e.label,
  }));
}

export function nestedRootPairs(paths: string[]): Array<[number, number]> {
  const pairs: Array<[number, number]> = [];
  paths.forEach((child, childIdx) => {
    paths.forEach((anc, ancIdx) => {
      if (childIdx === ancIdx) return;
      if (isWithinNormalized(child, anc)) pairs.push([childIdx, ancIdx]);
    });
  });
  return pairs;
}

export interface ResolvedProjectDir {
  path: string;
  label: string | null;
  exists: boolean;
  key: string;
}

export interface ResolvedProjectDirs {
  dirs: ResolvedProjectDir[];
  source: string;
  workspaceDir: string;
  workspaceExists: boolean;
  workspaceKey: string;
}

export function isWorkspaceFallback(resolved: ResolvedProjectDirs): boolean {
  return resolved.dirs.length === 0;
}

export function primaryOf(resolved: ResolvedProjectDirs): ResolvedProjectDir {
  if (resolved.dirs.length > 0) return resolved.dirs[0] as ResolvedProjectDir;
  return {
    path: resolved.workspaceDir,
    label: null,
    exists: resolved.workspaceExists,
    key: resolved.workspaceKey,
  };
}

export interface ResolveEffectiveArgs {
  workspaceDir: string;
  agentProjectDir?: string | null | undefined;
  agentProjectDirs?: unknown;
  sessionProjectDirs?: unknown;
  requestOverride?: unknown;
  modeOverride?: unknown;
  forkProjectDir?: string | null | undefined;
}

export function agentProjectDirsFromConfig(config: {
  project_dirs?: unknown;
  project_dir?: unknown;
}): unknown[] {
  const dirs = config.project_dirs;
  if (Array.isArray(dirs) && dirs.length > 0) return dirs;
  const primary = config.project_dir;
  return primary ? [primary] : [];
}

export function resolveEffectiveProjectDirs(
  args: ResolveEffectiveArgs,
): ResolvedProjectDirs {
  // Python resolves first (relative paths anchor at the cwd), so
  // only a blank workspace is invalid.
  const normalizedWorkspace = normalizeOptional(args.workspaceDir);
  if (normalizedWorkspace === null || !isAbsolute(normalizedWorkspace)) {
    throw new Error(
      `Invalid workspace_dir: ${JSON.stringify(args.workspaceDir)}`,
    );
  }
  let entries: NormalizedProjectDir[];
  let source: string;
  if (
    args.sessionProjectDirs !== undefined &&
    args.sessionProjectDirs !== null
  ) {
    entries = normalizeDirEntryList(args.sessionProjectDirs);
    source = SOURCE_SESSION;
  } else {
    const agentDirs =
      Array.isArray(args.agentProjectDirs) && args.agentProjectDirs.length > 0
        ? args.agentProjectDirs
        : args.agentProjectDir
          ? [args.agentProjectDir]
          : [];
    entries = normalizeDirEntryList(agentDirs);
    source = entries.length > 0 ? SOURCE_AGENT : SOURCE_WORKSPACE_FALLBACK;
  }
  if (args.requestOverride !== undefined && args.requestOverride !== null) {
    const override = normalizeDirEntry(args.requestOverride);
    if (override) {
      entries = [override, ...entries.filter((e) => e.key !== override.key)];
      source = SOURCE_REQUEST;
    }
  }
  if (args.modeOverride !== undefined && args.modeOverride !== null) {
    const pinned = normalizeDirEntryList(args.modeOverride);
    if (pinned.length > 0) {
      entries = pinned;
      source = SOURCE_MODE;
    }
  }
  if (args.forkProjectDir) {
    const worktree = normalizeDirEntry(args.forkProjectDir);
    if (worktree) {
      entries = [worktree, ...entries.filter((e) => e.key !== worktree.key)];
      source = SOURCE_FORK;
    }
  }
  if (entries.length > MAX_PROJECT_DIRS) {
    console.warn(
      `project_dirs: ${entries.length} effective entries exceed the cap; keeping the first ${MAX_PROJECT_DIRS}`,
    );
    entries = entries.slice(0, MAX_PROJECT_DIRS);
  }
  const dirs: ResolvedProjectDir[] = entries.map((e) => ({
    path: e.path,
    label: e.label,
    exists: e.exists,
    key: e.key,
  }));
  const wsStat = dirStat(normalizedWorkspace);
  const workspaceKey =
    wsStat.identity !== null
      ? `${IDENTITY_KEY_PREFIX}${wsStat.identity[0]}:${wsStat.identity[1]}`
      : NAME_KEY_PREFIX +
        nameRulesKey(PLATFORM_NAME_RULES, normalizedWorkspace);
  return {
    dirs,
    source,
    workspaceDir: normalizedWorkspace,
    workspaceExists: wsStat.isDir,
    workspaceKey,
  };
}

export function resolveEffectiveProjectDir(args: {
  workspaceDir: string;
  agentProjectDir?: string | null | undefined;
  sessionOverride?: string | null | undefined;
  trustedOverride?: string | null | undefined;
  activeModeOverride?: string | null | undefined;
  forkProjectDir?: string | null | undefined;
}): { primaryPath: string; source: string } {
  const resolved = resolveEffectiveProjectDirs({
    workspaceDir: args.workspaceDir,
    agentProjectDir: args.agentProjectDir,
    sessionProjectDirs:
      typeof args.sessionOverride === "string" && args.sessionOverride.trim()
        ? [args.sessionOverride]
        : undefined,
    requestOverride: args.trustedOverride,
    modeOverride:
      typeof args.activeModeOverride === "string" &&
      args.activeModeOverride.trim()
        ? [args.activeModeOverride]
        : undefined,
    forkProjectDir: args.forkProjectDir,
  });
  return { primaryPath: primaryOf(resolved).path, source: resolved.source };
}

export function sessionProjectDirsRawFromMeta(meta: unknown): unknown[] | null {
  if (typeof meta !== "object" || meta === null || Array.isArray(meta)) {
    return null;
  }
  const runtimeContext = (meta as JsonRecord)["runtime_context"];
  if (
    typeof runtimeContext !== "object" ||
    runtimeContext === null ||
    Array.isArray(runtimeContext)
  ) {
    return null;
  }
  const rec = runtimeContext as JsonRecord;
  const stored = rec["project_dirs"];
  if (stored !== undefined && stored !== null) {
    return Array.isArray(stored) ? stored : [stored];
  }
  const legacy = rec["project_dir"];
  if (typeof legacy === "string" && legacy.trim()) return [legacy];
  return null;
}

export function sessionProjectDirsFromMeta(
  meta: unknown,
): Array<{ path: string; label: string | null }> | null {
  const stored = sessionProjectDirsRawFromMeta(meta);
  if (stored === null) return null;
  return normalizeProjectDirList(stored);
}

export function sessionProjectDir(meta: unknown): string | null {
  const dirs = sessionProjectDirsFromMeta(meta);
  if (!dirs || dirs.length === 0) return null;
  return (dirs[0] as { path: string }).path;
}

// fs_name_rules.probe_name_rules: ask the filesystem by writing and
// removing two throwaway dotfiles.
function aliasesByWrite(
  directory: string,
  first: string,
  second: string,
): boolean {
  const firstPath = join(directory, first);
  const fd = openSync(firstPath, "w", 0o600);
  closeSync(fd);
  try {
    return existsSync(join(directory, second));
  } finally {
    try {
      unlinkSync(firstPath);
    } catch {
      // best effort
    }
  }
}

export function probeNameRules(directory: string): NameRules {
  const token = randomBytes(8).toString("hex");
  try {
    const caseAliases = aliasesByWrite(
      directory,
      `.qwenpaw-case-${token}-a`,
      `.QWENPAW-CASE-${token}-A`,
    );
    const normalizationAliases = aliasesByWrite(
      directory,
      `.qwenpaw-unicode-${token}-\u00e9`,
      `.qwenpaw-unicode-${token}-e\u0301`,
    );
    return {
      caseSensitive: !caseAliases,
      normalizationSensitive: !normalizationAliases,
    };
  } catch {
    console.debug(
      `Could not probe name rules for ${directory}; using the platform guess`,
    );
    return PLATFORM_NAME_RULES;
  }
}
