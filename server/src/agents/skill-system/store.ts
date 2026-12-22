// Port of agents/skill_system/store.py: local skill storage, manifest,
// metadata, and filesystem helpers. Python Path objects become strings;
// the flock manifest lock becomes an O_EXCL lock file (backup
// safe-swap precedent — a crashed holder leaves a stale lock file);
// zip extraction reuses the backup ZIP reader.
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { resolveWorkingDir } from "../../config/root-config.ts";
import { decodeTextBytesWithEncodingFallback } from "../utils/file-handling.ts";
import { parseYaml, yamlEmitScalar, type YamlValue } from "./yaml.ts";
import {
  SkillImportCancelled,
  SkillRequirements,
  SkillsError,
  skillRequirementsToDict,
  type SkillInfo,
} from "./models.ts";
import { scanSkillDirectory } from "../../security/skill-scanner/index.ts";
import {
  extractEntryToFile,
  readCentralDirectory,
  type ZipEntryInfo,
} from "../../backup/zip.ts";

export { SkillImportCancelled, SkillsError };

const MAX_ZIP_BYTES = 200 * 1024 * 1024;
const SKILL_STAGE_PREFIX = "qwenpaw_skill_stage_";
const SKILL_IMPORT_STAGE_PREFIX = ".skill-import-";
const REQUIREMENTS_METADATA_NAMESPACES = ["openclaw", "qwenpaw", "clawdbot"];
const FRONTMATTER_ENCODINGS = [
  "utf-8-sig",
  "utf-8",
  "gbk",
  "cp936",
  "cp1252",
  "latin-1",
];
const MAX_FRONTMATTER_LINES = 4096;
const MAX_FRONTMATTER_BYTES = 256 * 1024;
const POOL_MANIFEST_SCHEMA = "skill-pool-manifest.v1";
const LEGACY_POOL_AUTOMATION_KEYS = [
  "auto_update",
  "auto_update_targets",
  "auto_update_synced_hash",
];
const FLAT_POOL_AUTOMATION_KEYS = [
  ...LEGACY_POOL_AUTOMATION_KEYS,
  "auto_sync",
  "auto_sync_targets",
  "auto_sync_synced_hash",
];
const PAWPORT_MARKER = ".qwenpaw-pawport.json";
const IGNORED_SKILL_ARTIFACTS = new Set([
  "__pycache__",
  "__MACOSX",
  ".DS_Store",
  "Thumbs.db",
  "desktop.ini",
]);

export type JsonRecord = Record<string, unknown>;

function isRecord(v: unknown): v is JsonRecord {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function deepCopyJson<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

export function expandUser(p: string): string {
  return p.replace(/^~(?=$|\/)/, process.env.HOME ?? "");
}

// --- Path getters ---

export function getSkillPoolDir(
  workingDir: string = resolveWorkingDir(),
): string {
  return join(workingDir, "skill_pool");
}

export function getWorkspaceSkillsDir(workspaceDir: string): string {
  const preferred = join(workspaceDir, "skills");
  const legacy = join(workspaceDir, "skill");
  if (existsSync(preferred)) return preferred;
  if (existsSync(legacy)) {
    try {
      renameSync(legacy, preferred);
    } catch {
      return legacy;
    }
  }
  return preferred;
}

export function getWorkspaceSkillManifestPath(workspaceDir: string): string {
  return join(workspaceDir, "skill.json");
}

export function getWorkspaceIdentity(
  workspaceDir: string,
  workingDir: string = resolveWorkingDir(),
): Record<string, string> {
  const workspaceId = basename(workspaceDir);
  let workspaceName = workspaceId;
  try {
    const cfgPath = join(
      workingDir,
      process.env.QWENPAW_CONFIG_FILE ?? "config.json",
    );
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as JsonRecord;
    const agents = isRecord(cfg["agents"]) ? cfg["agents"] : {};
    const profiles = isRecord(agents["profiles"]) ? agents["profiles"] : {};
    const match =
      profiles[workspaceId] ??
      Object.values(profiles).find(
        (p) =>
          isRecord(p) &&
          basename(String(p["workspace_dir"] ?? "")) === workspaceId,
      );
    if (isRecord(match) && typeof match["name"] === "string" && match["name"]) {
      workspaceName = match["name"];
    }
  } catch {
    // keep directory name
  }
  return { workspace_id: workspaceId, workspace_name: workspaceName };
}

export function getPoolSkillManifestPath(
  workingDir: string = resolveWorkingDir(),
): string {
  return join(getSkillPoolDir(workingDir), "skill.json");
}

export function getExtraSkillDirs(
  workingDir: string = resolveWorkingDir(),
): string[] {
  let rawPaths: unknown[];
  try {
    const cfgPath = join(
      workingDir,
      process.env.QWENPAW_CONFIG_FILE ?? "config.json",
    );
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as JsonRecord;
    rawPaths = Array.isArray(cfg["skill_paths"])
      ? (cfg["skill_paths"] as unknown[])
      : [];
  } catch (exc) {
    console.warn(`Failed to load configured skill_paths: ${String(exc)}`);
    return [];
  }
  const primary = resolve(getSkillPoolDir(workingDir));
  const dirs: string[] = [];
  const seen = new Set<string>([primary]);
  for (const raw of rawPaths) {
    let path: string;
    try {
      path = resolve(expandUser(String(raw)));
    } catch {
      console.warn(`Skipping invalid skill path: ${JSON.stringify(raw)}`);
      continue;
    }
    if (seen.has(path)) continue;
    let isDir: boolean;
    try {
      isDir = statSync(path).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) continue;
    seen.add(path);
    dirs.push(path);
  }
  return dirs;
}

export function getSkillPoolDirs(
  workingDir: string = resolveWorkingDir(),
): string[] {
  return [getSkillPoolDir(workingDir), ...getExtraSkillDirs(workingDir)];
}

export function resolvePoolSkillDir(
  skillName: string,
  workingDir: string = resolveWorkingDir(),
): string | null {
  let normalized: string;
  try {
    normalized = normalizeSkillDirName(skillName);
  } catch (exc) {
    if (exc instanceof SkillsError) return null;
    throw exc;
  }
  for (const root of getSkillPoolDirs(workingDir)) {
    let candidate: string;
    try {
      candidate = safeSkillDir(root, normalized);
    } catch {
      continue;
    }
    if (existsSync(join(candidate, "SKILL.md"))) return candidate;
  }
  return null;
}

export function isPrimaryPoolSkillDir(
  skillDir: string,
  workingDir: string = resolveWorkingDir(),
): boolean {
  try {
    return resolve(dirname(skillDir)) === resolve(getSkillPoolDir(workingDir));
  } catch {
    return false;
  }
}

// --- Frontmatter parsing (python-frontmatter semantics) ---

export interface FrontmatterPost {
  metadata: JsonRecord;
  content: string;
}

const FM_BOUNDARY = /^-{3,}\s*$/;

export function parseFrontmatter(text: string): FrontmatterPost {
  const stripped = text.trim();
  if (!stripped.startsWith("---")) {
    return { metadata: {}, content: stripped };
  }
  const lines = stripped.split("\n");
  // split maxsplit=2 on boundary lines: parts[0] is "" before first ---.
  const parts: string[] = [];
  let current: string[] = [];
  for (const line of lines) {
    if (FM_BOUNDARY.test(line.trimEnd()) && parts.length < 2) {
      parts.push(current.join("\n"));
      current = [];
    } else {
      current.push(line);
    }
  }
  parts.push(current.join("\n"));
  if (parts.length < 3) {
    return { metadata: {}, content: stripped };
  }
  const fm = parts[1] as string;
  const content = (parts[2] as string).trim();
  const parsed = parseYaml(fm);
  const metadata: JsonRecord = isRecord(parsed) ? (parsed as JsonRecord) : {};
  return { metadata, content };
}

export function readTextFileWithEncodingFallback(path: string): string {
  if (!existsSync(path)) {
    const err = new Error(`File not found: ${path}`) as Error & {
      code?: string;
    };
    err.code = "ENOENT";
    err.name = "FileNotFoundError";
    throw err;
  }
  return decodeTextBytesWithEncodingFallback(readFileSync(path));
}

export function singleLineLogValue(value: unknown): string {
  return String(value)
    .replace(/[\r\n]+/g, " ")
    .trim();
}

export function readFrontmatterSafeFromPath(
  skillMdPath: string,
  skillName: string = "",
): JsonRecord {
  if (!skillName) skillName = basename(dirname(skillMdPath));
  try {
    return parseFrontmatter(readTextFileWithEncodingFallback(skillMdPath))
      .metadata;
  } catch (e) {
    console.warn(
      `Failed to read SKILL frontmatter for '${skillName}' at ${skillMdPath}: ${String(e)}. Using fallback values.`,
    );
    return { name: skillName, description: "" };
  }
}

function readFrontmatterFromDir(skillDir: string): FrontmatterPost {
  return parseFrontmatter(
    readTextFileWithEncodingFallback(join(skillDir, "SKILL.md")),
  );
}

function readFrontmatterSafe(
  skillDir: string,
  skillName: string = "",
): JsonRecord {
  if (!skillName) skillName = basename(skillDir);
  try {
    return readFrontmatterFromDir(skillDir).metadata;
  } catch (e) {
    console.warn(
      `Failed to read SKILL.md frontmatter for '${skillName}' at ${skillDir}: ${String(e)}. Using fallback values.`,
    );
    return { name: skillName, description: "" };
  }
}

// Bounded header reader: first line must be --- (BOM tolerated), then
// lines until the closing ---, capped at 4096 lines / 256 KiB total.
function readBoundedFrontmatterBytes(skillMd: string): Uint8Array | null {
  const data = readFileSync(skillMd);
  const readline = (start: number, cap: number): [Uint8Array, number] => {
    const end = Math.min(start + cap, data.length);
    let nl = data.indexOf(0x0a, start);
    if (nl === -1 || nl >= end) nl = end;
    else nl += 1;
    return [data.subarray(start, nl), nl];
  };
  const stripBom = (b: Uint8Array): Uint8Array =>
    b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf
      ? b.subarray(3)
      : b;
  const [firstLine, afterFirst] = readline(0, MAX_FRONTMATTER_BYTES + 1);
  const validHeader =
    firstLine.length <= MAX_FRONTMATTER_BYTES &&
    Buffer.from(stripBom(firstLine)).toString("latin1").trim() === "---";
  const lines: Uint8Array[] = [firstLine];
  let bytesRead = firstLine.length;
  let pos = afterFirst;
  for (let i = 0; i < MAX_FRONTMATTER_LINES - 1; i += 1) {
    if (!validHeader) break;
    if (pos >= data.length) break;
    const remaining = MAX_FRONTMATTER_BYTES - bytesRead;
    if (remaining <= 0) break;
    const [line, next] = readline(pos, remaining + 1);
    if (line.length === 0 || line.length > remaining) break;
    lines.push(line);
    bytesRead += line.length;
    pos = next;
    if (Buffer.from(line).toString("latin1").trim() === "---") {
      return Buffer.concat(lines);
    }
  }
  return null;
}

const ENCODING_LABELS: Record<string, string> = {
  "utf-8-sig": "utf-8",
  "utf-8": "utf-8",
  gbk: "gbk",
  cp936: "gbk",
  cp1252: "windows-1252",
  "latin-1": "latin1",
};

export function loadSkillFrontmatterFromDir(skillDir: string): JsonRecord {
  const skillMd = join(skillDir, "SKILL.md");
  const raw = readBoundedFrontmatterBytes(skillMd);
  if (raw === null) {
    throw new SkillsError(
      "SKILL.md is missing a bounded YAML frontmatter header",
    );
  }
  for (const encoding of FRONTMATTER_ENCODINGS) {
    let text: string;
    try {
      const bytes =
        encoding === "utf-8-sig" &&
        raw.length >= 3 &&
        raw[0] === 0xef &&
        raw[1] === 0xbb &&
        raw[2] === 0xbf
          ? raw.subarray(3)
          : raw;
      text = new TextDecoder(
        ENCODING_LABELS[encoding] as ConstructorParameters<
          typeof TextDecoder
        >[0],
        { fatal: true },
      ).decode(bytes);
    } catch {
      continue;
    }
    try {
      return parseFrontmatter(text).metadata;
    } catch (exc) {
      throw new SkillsError(
        `SKILL.md frontmatter is invalid: ${String(exc)}`,
        {},
      );
    }
  }
  throw new SkillsError("Failed to decode SKILL.md frontmatter");
}

export function readSkillFrontmatterFromDir(
  skillDir: string,
  skillName: string = "",
): JsonRecord {
  if (!skillName) skillName = basename(skillDir);
  try {
    return loadSkillFrontmatterFromDir(skillDir);
  } catch (exc) {
    if (
      exc instanceof SkillsError ||
      (exc as NodeJS.ErrnoException).code !== undefined
    ) {
      console.warn(
        `Failed to read SKILL frontmatter for '${singleLineLogValue(skillName)}' at ${singleLineLogValue(join(skillDir, "SKILL.md"))}: ${singleLineLogValue(exc)}. Using fallback values.`,
      );
      return { name: skillName, description: "" };
    }
    throw exc;
  }
}

export function getSkillMtime(skillDir: string): string {
  try {
    const dirMtime = statSync(skillDir).mtimeMs / 1000;
    const skillMd = join(skillDir, "SKILL.md");
    const mdMtime = existsSync(skillMd)
      ? statSync(skillMd).mtimeMs / 1000
      : 0.0;
    const mtime = Math.max(dirMtime, mdMtime);
    return pythonTimestampIso(mtime);
  } catch {
    return "";
  }
}

// datetime.fromtimestamp(ts, utc).isoformat() with +00:00 replaced by Z.
export function pythonTimestampIso(epochSeconds: number): string {
  const microsTotal = Math.round(epochSeconds * 1_000_000);
  const sec = Math.floor(microsTotal / 1_000_000);
  const micros = microsTotal - sec * 1_000_000;
  const d = new Date(sec * 1000);
  const base = d.toISOString().slice(0, 19);
  if (micros === 0) return `${base}Z`;
  return `${base}.${String(micros).padStart(6, "0")}Z`;
}

export function computeSkillMdHash(skillDir: string): string {
  const skillMd = join(skillDir, "SKILL.md");
  if (!existsSync(skillMd)) return "";
  let content: string;
  try {
    content = readTextFileWithEncodingFallback(skillMd);
  } catch {
    return "";
  }
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export function directoryTree(directory: string): Record<string, unknown> {
  const tree: Record<string, unknown> = {};
  let lst;
  try {
    lst = statSync(directory);
  } catch {
    return tree;
  }
  if (!lst.isDirectory()) return tree;
  const entries = readdirSync(directory).sort();
  for (const name of entries) {
    const p = join(directory, name);
    let st;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    if (st.isFile()) tree[name] = null;
    else if (st.isDirectory()) tree[name] = directoryTree(p);
  }
  return tree;
}

export function extractVersion(post: JsonRecord): string {
  const metadataRaw = post["metadata"];
  const metadata: JsonRecord = isRecord(metadataRaw) ? metadataRaw : {};
  for (const value of [
    post["version"],
    metadata["version"],
    metadata["builtin_skill_version"],
  ]) {
    if (value !== null && value !== undefined && value !== "") {
      return pythonStr(value);
    }
  }
  return "";
}

// Python str() for the scalar shapes frontmatter carries.
export function pythonStr(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "number") {
    if (Number.isInteger(value) && Math.abs(value) < 1e16) return String(value);
    return String(value);
  }
  if (value === null || value === undefined) return "None";
  return String(value);
}

// --- Cancel checker ---

let cancelChecker: (() => boolean) | null = null;

export function ensureNotCancelled(): void {
  if (cancelChecker === null) return;
  let cancelled: boolean;
  try {
    cancelled = Boolean(cancelChecker());
  } catch {
    return;
  }
  if (cancelled)
    throw new SkillImportCancelled("Skill import cancelled by user");
}

export function getCancelChecker(): (() => boolean) | null {
  return cancelChecker;
}

export function setCancelChecker(checker: (() => boolean) | null): void {
  cancelChecker = checker;
}

export function withCancelChecker<T>(
  checker: (() => boolean) | null,
  fn: () => T,
): T {
  const previous = cancelChecker;
  cancelChecker = checker;
  try {
    return fn();
  } finally {
    cancelChecker = previous;
  }
}

// --- Skill directory copy / install ---

function copyTreeChecked(src: string, dst: string): void {
  mkdirSync(dst, { recursive: true });
  for (const name of readdirSync(src)) {
    if (IGNORED_SKILL_ARTIFACTS.has(name)) continue;
    const s = join(src, name);
    const d = join(dst, name);
    const st = statSync(s); // follows symlinks, like shutil.copytree default
    if (st.isDirectory()) {
      copyTreeChecked(s, d);
    } else if (st.isFile()) {
      ensureNotCancelled();
      copyFileSync(s, d);
      try {
        utimesSync(d, st.atime, st.mtime);
        chmodSync(d, st.mode & 0o7777);
      } catch {
        // copystat best-effort parity: metadata copy failures are ignored
        // by shutil only on some platforms; keep the copied content.
      }
    }
  }
  try {
    const st = statSync(src);
    utimesSync(dst, st.atime, st.mtime);
  } catch {
    // best effort
  }
}

export function copySkillDir(source: string, target: string): void {
  ensureNotCancelled();
  if (existsSync(target)) {
    rmSync(target, { recursive: true, force: true });
  }
  copyTreeChecked(source, target);
}

const RETIRED_MARK = ".retired-";
export const ROLLBACK_ROOT_PREFIX = ".qwenpaw_skill_rollback_";

export function isInstallerOwnedSkillsEntry(name: string): boolean {
  if (!name.startsWith(".")) return false;
  return name.includes(RETIRED_MARK) || name.startsWith(ROLLBACK_ROOT_PREFIX);
}

function retiredPathFor(targetDir: string): string {
  return join(
    dirname(targetDir),
    `.${basename(targetDir)}${RETIRED_MARK}${randomUUID().replace(/-/g, "")}`,
  );
}

function reclaimRetiredTree(retiredDir: string): void {
  try {
    const timer = setTimeout(() => {
      try {
        rmSync(retiredDir, { recursive: true, force: true });
      } catch {
        // ignore_errors parity
      }
    }, 0);
    (timer as unknown as { unref?: () => void }).unref?.();
  } catch (exc) {
    console.warn(
      `Could not start cleanup of the retired tree ${retiredDir}; leaving it in place: ${String(exc)}`,
    );
  }
}

function renameOrCopyDirectory(
  source: string,
  target: string,
  copyDirectory: (src: string, dst: string) => void,
): void {
  try {
    renameSync(source, target);
  } catch (exc) {
    console.debug(
      `Directory rename failed for ${target} (${String(exc)}); copying instead`,
    );
    copyDirectory(source, target);
  }
}

export function installStagedSkillDir(
  stagedDir: string,
  targetDir: string,
): void {
  ensureNotCancelled();
  mkdirSync(dirname(targetDir), { recursive: true });
  let retiredDir: string | null = null;
  if (existsSync(targetDir)) {
    retiredDir = retiredPathFor(targetDir);
    try {
      renameSync(targetDir, retiredDir);
    } catch {
      retiredDir = null;
      rmSync(targetDir, { recursive: true, force: true });
    }
  }
  try {
    renameOrCopyDirectory(stagedDir, targetDir, copySkillDir);
  } catch (err) {
    if (retiredDir !== null) {
      try {
        if (existsSync(targetDir))
          rmSync(targetDir, { recursive: true, force: true });
        renameSync(retiredDir, targetDir);
        retiredDir = null;
      } catch {
        console.warn(
          `Could not move ${retiredDir} back to ${targetDir}; leaving it in place`,
        );
      }
    }
    throw err;
  }
  if (retiredDir !== null) reclaimRetiredTree(retiredDir);
}

// --- Cross-process JSON locking + atomic I/O ---
// flock becomes an O_EXCL lock file with a token (backup precedent);
// the holder writes its token so a crashed holder leaves a stale file
// that a later cleanup must remove.

function sleepSyncMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function lockPathFor(jsonPath: string): string {
  return join(dirname(jsonPath), `.${basename(jsonPath)}.lock`);
}

export function withFileWriteLock<T>(lockPath: string, fn: () => T): T {
  mkdirSync(dirname(lockPath), { recursive: true });
  const token = `${process.pid}:${Date.now()}:${randomUUID()}`;
  let fd: number;
  for (;;) {
    try {
      fd = openSync(lockPath, "wx");
      break;
    } catch (exc) {
      if ((exc as NodeJS.ErrnoException).code !== "EEXIST") throw exc;
      sleepSyncMs(10);
    }
  }
  try {
    writeFileSync(fd, token, "utf8");
    return fn();
  } finally {
    try {
      closeSync(fd);
    } catch {
      // already closed
    }
    try {
      if (readFileSync(lockPath, "utf8") === token) unlinkSync(lockPath);
    } catch {
      // lock file already gone
    }
  }
}

function readJsonUnlocked(path: string, defaultValue: JsonRecord): JsonRecord {
  if (!existsSync(path)) return deepCopyJson(defaultValue);
  try {
    return JSON.parse(readFileSync(path, "utf8")) as JsonRecord;
  } catch {
    console.warn(`Malformed JSON in ${path}, resetting to default`);
    return deepCopyJson(defaultValue);
  }
}

export function readJson(path: string, defaultValue: JsonRecord): JsonRecord {
  return withFileWriteLock(lockPathFor(path), () =>
    readJsonUnlocked(path, defaultValue),
  );
}

function pythonInt(value: unknown): number {
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number") return Math.trunc(value);
  if (typeof value === "string" && /^[-+]?\d+$/.test(value.trim())) {
    return parseInt(value.trim(), 10);
  }
  throw new Error(
    `invalid literal for int() with base 10: ${JSON.stringify(value)}`,
  );
}

export function writeJsonAtomic(path: string, payloadIn: JsonRecord): void {
  const payload: JsonRecord = { ...payloadIn };
  payload["version"] = Math.max(
    pythonInt(payload["version"] ?? 0) + 1,
    Math.trunc(Date.now()),
  );
  mkdirSync(dirname(path), { recursive: true });
  const stem = basename(path).replace(
    new RegExp(`${escapeRegExp(extname(path))}$`),
    "",
  );
  const tmpPath = join(
    dirname(path),
    `.${stem}_${randomUUID().replace(/-/g, "")}${extname(path)}`,
  );
  try {
    writeFileSync(tmpPath, JSON.stringify(payload, null, 2), "utf8");
    renameSync(tmpPath, path);
  } finally {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // already replaced
    }
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function mutateJson<T>(
  path: string,
  defaultValue: JsonRecord,
  mutator: (payload: JsonRecord) => T,
): T {
  return withFileWriteLock(lockPathFor(path), () => {
    const payload = readJsonUnlocked(path, defaultValue);
    const result = mutator(payload);
    if (result !== false) writeJsonAtomic(path, payload);
    return result;
  });
}

// --- Manifest defaults + entry normalization ---

export function defaultWorkspaceManifest(): JsonRecord {
  return {
    schema_version: "workspace-skill-manifest.v1",
    version: 0,
    skills: {},
  };
}

export function manifestForExternalSkills(directory: string): JsonRecord {
  const manifest = defaultWorkspaceManifest();
  manifest["version"] = 1;
  let isDir: boolean;
  try {
    isDir = statSync(directory).isDirectory();
  } catch {
    isDir = false;
  }
  if (isDir) {
    const skills: JsonRecord = {};
    for (const name of readdirSync(directory).sort()) {
      const p = join(directory, name);
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory() && existsSync(join(p, "SKILL.md"))) {
        skills[name] = { enabled: true, channels: ["all"], source: "headless" };
      }
    }
    manifest["skills"] = skills;
  }
  return manifest;
}

export function defaultPoolManifest(): JsonRecord {
  return {
    schema_version: POOL_MANIFEST_SCHEMA,
    version: 0,
    skills: {},
    builtin_skill_names: [],
  };
}

export function normalizeSkillManifestEntry(entry: unknown): JsonRecord {
  return isRecord(entry) ? entry : {};
}

function isBuiltinSkill(skillName: string, builtinNames: string[]): boolean {
  return builtinNames.includes(skillName);
}

export function isPoolBuiltinEntry(
  entry: JsonRecord | null | undefined,
): boolean {
  const normalized = normalizeSkillManifestEntry(entry ?? null);
  return (
    Object.keys(normalized).length > 0 &&
    String(normalized["source"] ?? "") === "builtin"
  );
}

export interface PoolSkillAutomation {
  autoUpdate: boolean;
  autoSync: boolean;
  autoSyncTargets: string[] | null;
  autoSyncSyncedHash: string;
}

export const DEFAULT_POOL_SKILL_AUTOMATION: PoolSkillAutomation = {
  autoUpdate: false,
  autoSync: false,
  autoSyncTargets: null,
  autoSyncSyncedHash: "",
};

function automationEnabled(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return Boolean(value["enabled"] ?? false);
}

function automationTargets(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const targets = [
    ...new Set(value.map((t) => String(t).trim()).filter((t) => t !== "")),
  ];
  return targets.length > 0 ? targets : null;
}

export function readPoolSkillAutomation(entry: unknown): PoolSkillAutomation {
  if (!isRecord(entry)) return { ...DEFAULT_POOL_SKILL_AUTOMATION };
  if ("automation" in entry) {
    const automation = entry["automation"];
    if (!isRecord(automation)) {
      console.warn("Ignoring malformed Skill Pool automation config");
      return { ...DEFAULT_POOL_SKILL_AUTOMATION };
    }
    const autoUpdate = automation["auto_update"];
    const autoSync = automation["auto_sync"];
    const syncConfig: JsonRecord = isRecord(autoSync) ? autoSync : {};
    return {
      autoUpdate: isPoolBuiltinEntry(entry)
        ? automationEnabled(autoUpdate)
        : false,
      autoSync: automationEnabled(autoSync),
      autoSyncTargets: automationTargets(syncConfig["targets"]),
      autoSyncSyncedHash: String(syncConfig["synced_hash"] ?? ""),
    };
  }
  return {
    autoUpdate: false,
    autoSync: Boolean(entry["auto_update"] ?? false),
    autoSyncTargets: automationTargets(entry["auto_update_targets"]),
    autoSyncSyncedHash: String(entry["auto_update_synced_hash"] ?? ""),
  };
}

export function writePoolSkillAutomation(
  entry: JsonRecord,
  settings: PoolSkillAutomation,
): boolean {
  const existing = entry["automation"];
  const automation: JsonRecord = isRecord(existing) ? { ...existing } : {};

  if (isPoolBuiltinEntry(entry)) {
    const updateValue = automation["auto_update"];
    const updateConfig: JsonRecord = isRecord(updateValue)
      ? { ...updateValue }
      : {};
    updateConfig["enabled"] = Boolean(settings.autoUpdate);
    automation["auto_update"] = updateConfig;
  } else {
    delete automation["auto_update"];
  }

  const syncValue = automation["auto_sync"];
  const syncConfig: JsonRecord = isRecord(syncValue) ? { ...syncValue } : {};
  syncConfig["enabled"] = Boolean(settings.autoSync);
  if (settings.autoSyncTargets && settings.autoSyncTargets.length > 0) {
    syncConfig["targets"] = [...settings.autoSyncTargets];
  } else {
    delete syncConfig["targets"];
  }
  if (settings.autoSyncSyncedHash) {
    syncConfig["synced_hash"] = settings.autoSyncSyncedHash;
  } else {
    delete syncConfig["synced_hash"];
  }
  automation["auto_sync"] = syncConfig;

  const changed =
    JSON.stringify(existing ?? null) !== JSON.stringify(automation) ||
    FLAT_POOL_AUTOMATION_KEYS.some((k) => k in entry);
  entry["automation"] = automation;
  for (const key of FLAT_POOL_AUTOMATION_KEYS) delete entry[key];
  return changed;
}

export function copyPoolSkillAutomation(
  source: unknown,
  target: JsonRecord,
): void {
  if (
    !isRecord(source) ||
    !(
      "automation" in source ||
      LEGACY_POOL_AUTOMATION_KEYS.some((k) => k in source)
    )
  ) {
    return;
  }
  const settings = readPoolSkillAutomation(source);
  if (!isPoolBuiltinEntry(target)) settings.autoUpdate = false;
  writePoolSkillAutomation(target, settings);
}

export function normalizePoolManifestPayload(payload: JsonRecord): boolean {
  const schemaVersion = String(payload["schema_version"] ?? "");
  if (schemaVersion !== "" && schemaVersion !== POOL_MANIFEST_SCHEMA) {
    return false;
  }
  let changed = false;
  if (!schemaVersion) {
    payload["schema_version"] = POOL_MANIFEST_SCHEMA;
    changed = true;
  }
  const skills = payload["skills"] ?? {};
  if (!isRecord(skills)) return changed;
  for (const rawEntry of Object.values(skills)) {
    if (!isRecord(rawEntry)) continue;
    const hasCanonical = "automation" in rawEntry;
    const hasLegacy = LEGACY_POOL_AUTOMATION_KEYS.some((k) => k in rawEntry);
    if (hasCanonical || hasLegacy) {
      changed =
        writePoolSkillAutomation(rawEntry, readPoolSkillAutomation(rawEntry)) ||
        changed;
    }
  }
  return changed;
}

export function mutatePoolManifest<T>(
  mutator: (payload: JsonRecord) => T,
  workingDir: string = resolveWorkingDir(),
): T {
  const path = getPoolSkillManifestPath(workingDir);
  return withFileWriteLock(lockPathFor(path), () => {
    const payload = readJsonUnlocked(path, defaultPoolManifest());
    const normalized = normalizePoolManifestPayload(payload);
    const result = mutator(payload);
    if (result !== false || normalized) writeJsonAtomic(path, payload);
    return result;
  });
}

export function classifyPoolSkillSource(
  skillName: string,
  skillDir: string,
  existing: JsonRecord,
  builtinNames: string[],
): [string, boolean] {
  if (Object.keys(existing).length > 0 && isPoolBuiltinEntry(existing)) {
    return ["builtin", false];
  }
  if (!isBuiltinSkill(skillName, builtinNames)) {
    return ["customized", false];
  }
  if (Object.keys(existing).length > 0) {
    return ["customized", false];
  }
  const poolVersion = extractVersion(readFrontmatterSafe(skillDir, skillName));
  if (poolVersion) return ["builtin", false];
  return ["customized", false];
}

// --- Zip handling + path-safety helpers ---

export function isIgnoredSkillEntry(name: string): boolean {
  return (
    IGNORED_SKILL_ARTIFACTS.has(name) ||
    name.startsWith(".") ||
    name.startsWith("~")
  );
}

export async function extractAndValidateZip(
  data: Uint8Array,
  tmpDir: string,
): Promise<void> {
  const zipPath = join(tmpDir, ".upload.zip");
  writeFileSync(zipPath, data);
  let entries: ZipEntryInfo[];
  try {
    entries = await readCentralDirectory(zipPath);
  } catch (exc) {
    throw new SkillsError(
      `Uploaded file is not a valid zip archive: ${String(exc)}`,
    );
  }
  const total = entries.reduce((acc, e) => acc + e.uncompressedSize, 0);
  if (total > MAX_ZIP_BYTES) {
    throw new SkillsError("Uncompressed zip exceeds 200MB limit");
  }
  const rootPath = resolve(tmpDir);
  for (const info of entries) {
    const target = resolve(join(tmpDir, info.name));
    if (!(target === rootPath || target.startsWith(rootPath + sep))) {
      throw new SkillsError(`Unsafe path in zip: ${info.name}`);
    }
    if (((info.externalAttr >> 16) & 0o120000) === 0o120000) {
      throw new SkillsError(`Symlink not allowed in zip: ${info.name}`);
    }
  }
  // Declared sizes can lie; enforce the same budget on bytes
  // actually produced while extracting.
  let produced = 0;
  for (const info of entries) {
    const target = resolve(join(tmpDir, info.name));
    if (info.isDir) {
      mkdirSync(target, { recursive: true });
      continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    const { size } = await extractEntryToFile(zipPath, info, target, {
      maxBytes: MAX_ZIP_BYTES - produced,
    });
    produced += size;
    try {
      utimesSync(target, info.date, info.date);
    } catch {
      // mtime restore is best-effort
    }
  }
  try {
    unlinkSync(zipPath);
  } catch {
    // already gone
  }
}

export function safeChildPath(baseDir: string, relativeName: string): string {
  const normalized = (relativeName ?? "").replace(/\\/g, "/").trim();
  if (!normalized) {
    throw new SkillsError("Skill file path cannot be empty");
  }
  if (normalized.startsWith("/")) {
    throw new SkillsError(`Absolute path not allowed: ${relativeName}`);
  }
  const path = resolve(join(baseDir, normalized));
  const baseResolved = resolve(baseDir);
  if (!(path === baseResolved || path.startsWith(baseResolved + sep))) {
    throw new SkillsError(
      `Unsafe path outside skill directory: ${relativeName}`,
    );
  }
  return path;
}

export function normalizeSkillDirName(name: string): string {
  const rawName = String(name ?? "");
  for (const ch of rawName) {
    const cp = ch.codePointAt(0) as number;
    if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) {
      throw new SkillsError("Skill name cannot contain control characters");
    }
  }
  const normalized = rawName.trim();
  if (!normalized) throw new SkillsError("Skill name cannot be empty");
  if (normalized === "." || normalized === "..") {
    throw new SkillsError(`Invalid skill name: ${normalized}`);
  }
  if (normalized.includes("/") || normalized.includes("\\")) {
    throw new SkillsError("Skill name cannot contain path separators");
  }
  return normalized;
}

export function safeSkillDir(baseDir: string, name: string): string {
  const normalized = normalizeSkillDirName(name);
  const candidate = resolve(join(baseDir, normalized));
  const baseResolved = resolve(baseDir);
  if (!(
    candidate === baseResolved || candidate.startsWith(baseResolved + sep)
  )) {
    throw new SkillsError(`Unsafe skill path outside root: ${name}`);
  }
  return candidate;
}

function createFilesFromTree(baseDir: string, tree: JsonRecord): void {
  for (const [name, value] of Object.entries(tree ?? {})) {
    const path = safeChildPath(baseDir, name);
    if (isRecord(value)) {
      mkdirSync(path, { recursive: true });
      createFilesFromTree(path, value);
    } else if (value instanceof Uint8Array) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, value);
    } else if (
      value === null ||
      value === undefined ||
      typeof value === "string"
    ) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, value ?? "", "utf8");
    } else {
      throw new SkillsError(`Invalid tree value for ${name}: ${typeof value}`);
    }
  }
}

// --- Skill metadata building ---

function resolveSkillName(skillDir: string): string {
  const post = readFrontmatterSafe(skillDir);
  const name = String(post["name"] ?? "").trim();
  if (name) return name;
  return basename(skillDir);
}

export function parseSkillRequirements(
  post: JsonRecord,
): [SkillRequirements, string[]] {
  const metadataRaw = post["metadata"];
  const metadata: JsonRecord = isRecord(metadataRaw) ? metadataRaw : {};
  let requires: unknown = null;
  for (const namespace of REQUIREMENTS_METADATA_NAMESPACES) {
    const providerMetadata = metadata[namespace];
    if (isRecord(providerMetadata)) {
      requires = providerMetadata["requires"];
      if (requires !== null && requires !== undefined) break;
    }
  }
  if (requires === null || requires === undefined) {
    requires = metadata["requires"] ?? post["requires"] ?? {};
  }
  if (Array.isArray(requires)) {
    requires = { bins: requires };
  }
  if (!isRecord(requires)) {
    return [
      { requireBins: [], requireEnvs: [], requireMcps: [] },
      ["requires must be a mapping or a list of binaries"],
    ];
  }
  const normalized: Record<string, string[]> = {};
  const errors: string[] = [];
  for (const key of ["bins", "env", "mcp"]) {
    let values = requires[key] ?? [];
    if (
      !Array.isArray(values) ||
      values.some((v) => typeof v !== "string" || !(v as string).trim())
    ) {
      errors.push(`requires.${key} must be a list of non-empty strings`);
      values = [];
    }
    normalized[key] = [...new Set((values as string[]).map((v) => v.trim()))];
  }
  return [
    {
      requireBins: normalized["bins"] as string[],
      requireEnvs: normalized["env"] as string[],
      requireMcps: normalized["mcp"] as string[],
    },
    errors,
  ];
}

export function extractEmojiFromMetadata(metadata: unknown): string {
  if (!isRecord(metadata)) return "";
  const qwenpaw = metadata["qwenpaw"];
  if (isRecord(qwenpaw)) {
    return String(qwenpaw["emoji"] ?? "");
  }
  return "";
}

export function buildSkillMetadataFromPost(
  skillName: string,
  skillDir: string,
  post: JsonRecord,
  opts: { source: string; protected?: boolean },
): JsonRecord {
  const [requirements, errors] = parseSkillRequirements(post);
  for (const error of errors) {
    console.warn(
      `Ignoring invalid requirements in skill '${singleLineLogValue(skillName)}': ${error}`,
    );
  }
  return {
    name: skillName,
    description: String(post["description"] ?? ""),
    version_text: extractVersion(post),
    emoji: extractEmojiFromMetadata(post["metadata"] ?? {}),
    commit_text: "",
    source: opts.source,
    protected: opts.protected ?? false,
    requirements: skillRequirementsToDict(requirements),
    updated_at: getSkillMtime(skillDir),
  };
}

export function buildSkillMetadata(
  skillName: string,
  skillDir: string,
  opts: { source: string; protected?: boolean },
): JsonRecord {
  const post = readSkillFrontmatterFromDir(skillDir, skillName);
  return buildSkillMetadataFromPost(skillName, skillDir, post, opts);
}

export function readSkillContentAndMetadataFromDir(
  skillName: string,
  skillDir: string,
  opts: { source: string },
): [string, JsonRecord] | null {
  const skillMd = join(skillDir, "SKILL.md");
  let dirStat;
  try {
    dirStat = statSync(skillDir);
  } catch {
    return null;
  }
  if (!dirStat.isDirectory() || !existsSync(skillMd)) return null;
  try {
    const content = readTextFileWithEncodingFallback(skillMd);
    let post: JsonRecord;
    try {
      post = parseFrontmatter(content).metadata;
    } catch {
      post = { name: skillName, description: "" };
    }
    const metadata = buildSkillMetadataFromPost(skillName, skillDir, post, {
      source: opts.source,
    });
    return [content, metadata];
  } catch (exc) {
    console.error(
      `Failed to read skill content from ${singleLineLogValue(skillMd)}: ${singleLineLogValue(exc)}`,
    );
    return null;
  }
}

// --- Conflict-name suggestion ---

const TIMESTAMP_SUFFIX_RE = /(-\d{14})+$/;

export function suggestConflictName(
  skillName: string,
  existingNames: Set<string> | null = null,
): string {
  const base = skillName.replace(TIMESTAMP_SUFFIX_RE, "") || skillName;
  const taken = existingNames ?? new Set<string>();
  let suffix = "";
  for (let i = 0; i < 100; i += 1) {
    suffix = formatUtcTimestamp14(new Date());
    const candidate = `${base}-${suffix}`;
    if (!taken.has(candidate)) return candidate;
    sleepSyncMs(10);
  }
  return `${base}-${suffix}`;
}

function formatUtcTimestamp14(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, "0");
  return (
    `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}` +
    `${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`
  );
}

export function workspaceSkillNameConflict(
  workspaceDir: string,
  normalizedName: string,
): [string, string] | null {
  const skillRoot = getWorkspaceSkillsDir(workspaceDir);
  if (!existsSync(join(skillRoot, normalizedName))) return null;
  const existing = new Set<string>();
  if (existsSync(skillRoot)) {
    for (const name of readdirSync(skillRoot)) {
      let st;
      try {
        st = statSync(join(skillRoot, name));
      } catch {
        continue;
      }
      if (st.isDirectory() && !isIgnoredSkillEntry(name)) existing.add(name);
    }
  }
  return [normalizedName, suggestConflictName(normalizedName, existing)];
}

export function renderSkillMd(opts: {
  proposedName: string;
  description: string;
  body: string;
}): string {
  const metadata =
    `description: ${yamlEmitScalar(opts.description, 13)}\n` +
    `name: ${yamlEmitScalar(opts.proposedName, 6)}`;
  return `---\n${metadata}\n---\n\n${opts.body || ""}`.trim();
}

export function buildImportConflict(
  skillName: string,
  existingNames: Set<string> | null = null,
): JsonRecord {
  return {
    reason: "conflict",
    skill_name: skillName,
    suggested_name: suggestConflictName(skillName, existingNames),
  };
}

// --- Manifest readers ---
// Python reads through a signature-based snapshot cache; reading the
// file directly is observably identical (the cache only saves re-reads).

function readJsonSnapshotCached(
  path: string,
  defaultValue: JsonRecord,
): JsonRecord {
  if (!existsSync(path)) return deepCopyJson(defaultValue);
  try {
    const data = readFileSync(path);
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(data),
    ) as JsonRecord;
  } catch (exc) {
    if (exc instanceof SyntaxError) {
      console.warn(`Malformed JSON in ${path}, resetting to default`);
      return deepCopyJson(defaultValue);
    }
    return deepCopyJson(defaultValue);
  }
}

export function readSkillManifest(workspaceDir: string): JsonRecord {
  return readJsonSnapshotCached(
    getWorkspaceSkillManifestPath(workspaceDir),
    defaultWorkspaceManifest(),
  );
}

export function readSkillPoolManifest(
  workingDir: string = resolveWorkingDir(),
): JsonRecord {
  const payload = readJsonSnapshotCached(
    getPoolSkillManifestPath(workingDir),
    defaultPoolManifest(),
  );
  normalizePoolManifestPayload(payload);
  return payload;
}

// --- Skill content reading, validation, and import ---

export function readSkillFromDir(
  skillDir: string,
  source: string,
): SkillInfo | null {
  let dirStat;
  try {
    dirStat = statSync(skillDir);
  } catch {
    return null;
  }
  if (!dirStat.isDirectory()) return null;
  const skillMd = join(skillDir, "SKILL.md");
  if (!existsSync(skillMd)) return null;
  try {
    const content = readTextFileWithEncodingFallback(skillMd);
    let description = "";
    let emoji = "";
    let post: JsonRecord = {};
    try {
      post = parseFrontmatter(content).metadata;
      description = String(post["description"] ?? "");
      emoji = extractEmojiFromMetadata(post["metadata"] ?? {});
    } catch {
      post = {};
    }
    let references: Record<string, unknown> = {};
    let scripts: Record<string, unknown> = {};
    const referencesDir = join(skillDir, "references");
    const scriptsDir = join(skillDir, "scripts");
    if (existsSync(referencesDir)) references = directoryTree(referencesDir);
    if (existsSync(scriptsDir)) scripts = directoryTree(scriptsDir);
    return {
      name: basename(skillDir),
      description,
      versionText: extractVersion(post),
      installationOrigin: null,
      content,
      source,
      references,
      scripts,
      emoji,
    };
  } catch (exc) {
    console.error(`Failed to read skill ${skillDir}: ${String(exc)}`);
    return null;
  }
}

export function validateSkillContent(content: string): [string, string] {
  let post: JsonRecord;
  try {
    post = parseFrontmatter(content).metadata;
  } catch (exc) {
    throw new SkillsError(
      `SKILL.md frontmatter is not valid YAML: ${String(exc)}`,
    );
  }
  const skillName = String(post["name"] ?? "").trim();
  const skillDescription = String(post["description"] ?? "").trim();
  if (!skillName || !skillDescription) {
    throw new SkillsError(
      "SKILL.md must include non-empty frontmatter name and description",
    );
  }
  const metadata = post["metadata"];
  if (metadata !== null && metadata !== undefined && !isRecord(metadata)) {
    throw new SkillsError("SKILL.md frontmatter 'metadata' must be a dict");
  }
  return [skillName, skillDescription];
}

export function importSkillDir(
  srcDir: string,
  targetRoot: string,
  skillName: string,
  pawportOwner: JsonRecord | null = null,
): boolean {
  const post = readFrontmatterSafe(srcDir, skillName);
  if (!post["name"] || !post["description"]) return false;
  const targetDir = safeSkillDir(targetRoot, skillName);
  if (existsSync(targetDir)) return false;

  mkdirSync(targetRoot, { recursive: true });
  const stageRoot = mkdtempSync(join(targetRoot, SKILL_IMPORT_STAGE_PREFIX));
  try {
    const stageDir = safeSkillDir(stageRoot, skillName);
    copyTreeChecked(srcDir, stageDir);
    if (pawportOwner !== null) {
      const sorted: JsonRecord = {};
      for (const key of Object.keys(pawportOwner).sort())
        sorted[key] = pawportOwner[key];
      sorted["state"] = "prepared";
      const ordered: JsonRecord = {};
      for (const key of Object.keys(sorted).sort()) ordered[key] = sorted[key];
      writeFileSync(
        join(stageDir, PAWPORT_MARKER),
        pythonJsonDumpsSorted(ordered),
        "utf8",
      );
    }
    return withFileWriteLock(lockPathFor(join(targetRoot, ".import")), () => {
      if (existsSync(targetDir)) return false;
      renameSync(stageDir, targetDir);
      return true;
    });
  } finally {
    rmSync(stageRoot, { recursive: true, force: true });
  }
}

// json.dumps(obj, sort_keys=True): default separators, ASCII-escaped.
function pythonJsonDumpsSorted(obj: JsonRecord): string {
  const dump = (value: unknown): string => {
    if (Array.isArray(value)) return `[${value.map(dump).join(", ")}]`;
    if (isRecord(value)) {
      const parts = Object.keys(value)
        .sort()
        .map((k) => `${dumpString(k)}: ${dump(value[k])}`);
      return `{${parts.join(", ")}}`;
    }
    if (typeof value === "string") return dumpString(value);
    return JSON.stringify(value) ?? "null";
  };
  return dump(obj);
}

function dumpString(s: string): string {
  let out = '"';
  for (const ch of s) {
    const cp = ch.codePointAt(0) as number;
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (cp < 0x20) out += `\\u${cp.toString(16).padStart(4, "0")}`;
    else if (cp < 0x7f) out += ch;
    else if (cp <= 0xffff) out += `\\u${cp.toString(16).padStart(4, "0")}`;
    else {
      const hi = Math.floor((cp - 0x10000) / 0x400) + 0xd800;
      const lo = ((cp - 0x10000) % 0x400) + 0xdc00;
      out += `\\u${hi.toString(16).padStart(4, "0")}\\u${lo.toString(16).padStart(4, "0")}`;
    }
  }
  return out + '"';
}

function readPawportMarker(skillDir: string): JsonRecord | null {
  try {
    const parsed = JSON.parse(
      readFileSync(join(skillDir, PAWPORT_MARKER), "utf8"),
    ) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function discardPreparedPawportSkill(
  skillDir: string,
  owner: JsonRecord,
): boolean {
  const marker = readPawportMarker(skillDir);
  if (marker === null) return false;
  if (marker["state"] !== "prepared") return false;
  for (const [key, value] of Object.entries(owner)) {
    if (JSON.stringify(marker[key]) !== JSON.stringify(value)) return false;
  }
  rmSync(skillDir, { recursive: true, force: true });
  return true;
}

export function commitPawportSkill(skillDir: string, owner: JsonRecord): void {
  const marker = readPawportMarker(skillDir);
  if (marker === null) return;
  if (marker["state"] !== "prepared") return;
  for (const [key, value] of Object.entries(owner)) {
    if (JSON.stringify(marker[key]) !== JSON.stringify(value)) return;
  }
  try {
    unlinkSync(join(skillDir, PAWPORT_MARKER));
  } catch {
    // missing_ok parity
  }
}

export function writeSkillToDir(
  skillDir: string,
  content: string,
  references: JsonRecord | null = null,
  scripts: JsonRecord | null = null,
  extraFiles: JsonRecord | null = null,
): void {
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, "SKILL.md"), content, "utf8");
  createFilesFromTree(skillDir, extraFiles ?? {});
  if (references && Object.keys(references).length > 0) {
    const refDir = join(skillDir, "references");
    mkdirSync(refDir, { recursive: true });
    createFilesFromTree(refDir, references);
  }
  if (scripts && Object.keys(scripts).length > 0) {
    const scriptDir = join(skillDir, "scripts");
    mkdirSync(scriptDir, { recursive: true });
    createFilesFromTree(scriptDir, scripts);
  }
}

function isZipBytes(data: Uint8Array): boolean {
  // zipfile.is_zipfile: locate the EOCD record with a matching comment.
  const tailLen = Math.min(data.length, 22 + 65535);
  const tail = data.subarray(data.length - tailLen);
  for (let i = tail.length - 22; i >= 0; i -= 1) {
    if (
      tail[i] === 0x50 &&
      tail[i + 1] === 0x4b &&
      tail[i + 2] === 0x05 &&
      tail[i + 3] === 0x06
    ) {
      const commentLen = tail[i + 20]! | (tail[i + 21]! << 8);
      if (i + 22 + commentLen === tail.length) return true;
    }
  }
  return false;
}

export async function extractZipSkills(
  data: Uint8Array,
): Promise<[string, Array<[string, string]>]> {
  if (!isZipBytes(data)) {
    throw new SkillsError("Uploaded file is not a valid zip archive");
  }
  const tmpDir = mkdtempSync(join(tmpdir(), "qwenpaw_skill_upload_"));
  try {
    await extractAndValidateZip(data, tmpDir);
  } catch (exc) {
    rmSync(tmpDir, { recursive: true, force: true });
    throw exc;
  }
  const realEntries = readdirSync(tmpDir).filter(
    (name) => !isIgnoredSkillEntry(name),
  );
  let extractRoot = tmpDir;
  if (realEntries.length === 1) {
    const only = join(tmpDir, realEntries[0] as string);
    try {
      if (statSync(only).isDirectory()) extractRoot = only;
    } catch {
      // keep tmpDir
    }
  }
  let found: Array<[string, string]>;
  if (existsSync(join(extractRoot, "SKILL.md"))) {
    found = [[extractRoot, resolveSkillName(extractRoot)]];
  } else {
    found = [];
    for (const name of readdirSync(extractRoot).sort()) {
      if (isIgnoredSkillEntry(name)) continue;
      const p = join(extractRoot, name);
      try {
        if (!statSync(p).isDirectory()) continue;
      } catch {
        continue;
      }
      if (existsSync(join(p, "SKILL.md"))) {
        found.push([p, resolveSkillName(p)]);
      }
    }
  }
  if (found.length === 0) {
    rmSync(tmpDir, { recursive: true, force: true });
    throw new SkillsError("No valid skills found in uploaded zip");
  }
  return [tmpDir, found];
}

export function scanSkillDirOrRaise(skillDir: string, skillName: string): void {
  scanSkillDirectory(skillDir, { skillName });
}

export function stagedSkillDir<T>(
  skillName: string,
  fn: (dir: string) => T,
): T {
  const tempRoot = mkdtempSync(join(tmpdir(), SKILL_STAGE_PREFIX));
  try {
    return fn(safeSkillDir(tempRoot, skillName));
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

// A staged write touches its files continuously while it runs, so a stage
// dir whose newest entry is older than this has no writer left.
const SKILL_STAGE_ORPHAN_GRACE_SECONDS = 24 * 60 * 60;

function newestEntryMtime(path: string): number | null {
  let newest: number;
  try {
    newest = statSync(path).mtimeMs / 1000;
  } catch {
    return null;
  }
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const p = join(dir, entry.name);
      try {
        const m = statSync(p).mtimeMs / 1000;
        if (m > newest) newest = m;
      } catch {
        continue;
      }
      if (entry.isDirectory() && !entry.isSymbolicLink()) walk(p);
    }
  };
  walk(path);
  return newest;
}

export function cleanupOrphanSkillStages(
  maxAgeSeconds: number = SKILL_STAGE_ORPHAN_GRACE_SECONDS,
): number {
  const cutoff = Date.now() / 1000 - maxAgeSeconds;
  let removed = 0;
  let names: string[];
  try {
    names = readdirSync(tmpdir());
  } catch {
    return 0;
  }
  for (const name of names) {
    if (!name.startsWith("qwenpaw_skill_stage_")) continue;
    const path = join(tmpdir(), name);
    let st;
    try {
      st = statSync(path);
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;
    const newest = newestEntryMtime(path);
    if (newest === null || newest > cutoff) continue;
    rmSync(path, { recursive: true, force: true });
    if (existsSync(path)) {
      console.warn(`Failed to remove orphan skill staging dir ${path}`);
      continue;
    }
    removed += 1;
  }
  if (removed > 0) {
    console.info(`Removed ${removed} orphan skill staging dir(s)`);
  }
  return removed;
}

export type { YamlValue };
