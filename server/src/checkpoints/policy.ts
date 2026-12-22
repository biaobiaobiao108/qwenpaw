// Port of checkpoints/policy.py. The exclude lists are copied exactly:
// they decide what a snapshot contains, so changing one changes what
// restore can bring back. Config parsing covers the scalar TOML shape
// this subsystem writes (sections of int/float/bool values); the
// writer edits values in place like the Python implementation.
import { createHash } from "node:crypto";
import {
  existsSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { CheckpointError } from "./models.ts";
export const DEFAULT_GC_KEEP_COUNT = 20;
export const DEFAULT_GC_KEEP_DAYS = 7;
export const DEFAULT_PRE_RESTORE_RETENTION_DAYS = 7;
export const DEFAULT_AUTO_DEBOUNCE_SECONDS = 1.5;
export const DEFAULT_TIMELINE_LIMIT = 20;
export const DEFAULT_TIMELINE_MAX_LIMIT = 200;
export const DEFAULT_QUERY_PREVIEW_CHARS = 120;
export const DEFAULT_MEMORY_QUIESCE_TIMEOUT = 30;
export const GIT_REQUIRED_MESSAGE =
  "QwenPaw checkpoints require Git, but the git executable was not found on " +
  "PATH. Install Git from https://git-scm.com/downloads, ensure `git` is " +
  "available in your terminal, and then restart QwenPaw.";
export const DEFAULT_CONFIG = `[gc]
gc_keep_count = ${DEFAULT_GC_KEEP_COUNT}
gc_keep_days = ${DEFAULT_GC_KEEP_DAYS}
pre_restore_retention_days = ${DEFAULT_PRE_RESTORE_RETENTION_DAYS}

[auto]
enabled = false
debounce_seconds = ${DEFAULT_AUTO_DEBOUNCE_SECONDS}

[timeline]
default_limit = ${DEFAULT_TIMELINE_LIMIT}
max_limit = ${DEFAULT_TIMELINE_MAX_LIMIT}

[display]
query_preview_chars = ${DEFAULT_QUERY_PREVIEW_CHARS}

[safety]
include_memory_quiesce_timeout = ${DEFAULT_MEMORY_QUIESCE_TIMEOUT}
`;
export const CHECKPOINT_STATE_FILES = new Set(["MEMORY.md"]);
export const CHECKPOINT_STATE_DIRS = [".qwenpaw-checkpoint/", "memory/"];
export const QWENPAW_RUNTIME_STATE_FILES = new Set([
  ".bootstrap_completed",
  ".reme_store_v1",
  ".skill.json.lock",
  ".synced.json",
  "access_control.json",
  "agent.json",
  "AGENTS.md",
  "BOOTSTRAP.md",
  "chats.json",
  "copaw_file_metadata.json",
  "credentials.yaml",
  "dingtalk_session_webhooks.json",
  "feishu_receive_ids.json",
  "HEARTBEAT.md",
  "history.db",
  "jobs.json",
  "matrix_auth_state.json",
  "matrix_sync_token",
  "memory_file_metadata.json",
  "PROFILE.md",
  "skill.json",
  "SOUL.md",
  "transcript_catalog.db",
  "yuanbao_sessions.json",
]);
export const QWENPAW_RUNTIME_STATE_DIRS = [
  ".qwenpaw/",
  ".scroll/",
  ".pawgit/",
  "active_skills/",
  "backup/",
  "browser/",
  "checkpoints/",
  "customized_skills/",
  "dialog/",
  "digest/",
  "drivers/",
  "embedding_cache/",
  "file_store/",
  "jobs_history/",
  "matrix_crypto_store/",
  "media/",
  "mem_agent/",
  "mem_metadata/",
  "mem_session/",
  "missions/",
  "ralph_loops/",
  "resource/",
  "sessions/",
  "skills/",
  "tool_result/",
  "tool_results/",
  "transcripts/",
];
export const QWENPAW_STATE_SUFFIXES = [
  ".json.tmp",
  ".lock",
  ".weixin-migrate.bak",
];
export const QWENPAW_STATE_FILES = new Set([
  ...CHECKPOINT_STATE_FILES,
  ...QWENPAW_RUNTIME_STATE_FILES,
]);
export const QWENPAW_STATE_DIRS = [
  ...CHECKPOINT_STATE_DIRS,
  ...QWENPAW_RUNTIME_STATE_DIRS,
];
export const DEVELOPMENT_ARTIFACT_PATTERNS = [
  ".gitignore",
  "__pycache__/",
  "*.py[cod]",
  "*.egg-info/",
  ".venv/",
  "venv/",
  "env/",
  ".env",
  "node_modules/",
  "dist/",
  "build/",
  ".DS_Store",
  "*.log",
];
export const EXCLUDE_PATTERNS = [
  ".git/",
  ...DEVELOPMENT_ARTIFACT_PATTERNS,
  ...[...QWENPAW_RUNTIME_STATE_FILES].sort().map((name) => `/${name}`),
  ...QWENPAW_RUNTIME_STATE_DIRS.map((name) => `/${name}`),
  ...QWENPAW_STATE_SUFFIXES.map((suffix) => `/*${suffix}`),
];
export function excludePatternToPathspec(pattern: string): string {
  const anchored = pattern.startsWith("/");
  let body = pattern.replace(/^\//, "");
  const isDir = body.endsWith("/");
  body = body.replace(/\/$/, "");
  const scope = anchored ? "top,glob" : "glob";
  if (isDir) {
    const prefix = anchored ? "" : "**/";
    return `:(exclude,${scope})${prefix}${body}/**`;
  }
  if (anchored) return `:(exclude,${scope})${body}`;
  return `:(exclude,${scope})**/${body}`;
}
export const SNAPSHOT_EXCLUDE_PATHSPECS = EXCLUDE_PATTERNS.map(
  excludePatternToPathspec,
);
export function ensureGitAvailable(): void {
  const found = Bun.which("git");
  if (!found) throw new CheckpointError(GIT_REQUIRED_MESSAGE);
}
export function isQwenPawStatePath(rel: string): boolean {
  const normalized = (rel || "").replaceAll("\\", "/").replace(/^\//, "");
  if (!normalized) return false;
  if (!normalized.includes("/") && QWENPAW_STATE_FILES.has(normalized)) {
    return true;
  }
  if (
    !normalized.includes("/") &&
    QWENPAW_STATE_SUFFIXES.some((suffix) => normalized.endsWith(suffix))
  ) {
    return true;
  }
  return QWENPAW_STATE_DIRS.some((prefix) => normalized.startsWith(prefix));
}
type Scalar = number | boolean;
function parseTomlScalars(
  text: string,
): Record<string, Record<string, Scalar>> {
  const out: Record<string, Record<string, Scalar>> = {};
  let section = "";
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const sectionMatch = /^\[([^\]]+)\]$/.exec(line);
    if (sectionMatch) {
      section = sectionMatch[1]!;
      out[section] ??= {};
      continue;
    }
    const kv = /^([A-Za-z0-9_-]+)\s*=\s*(\S+)\s*(?:#.*)?$/.exec(line);
    if (!kv) continue;
    const rawValue = kv[2]!;
    let value: Scalar;
    if (rawValue === "true") value = true;
    else if (rawValue === "false") value = false;
    else if (/^-?\d+$/.test(rawValue)) value = Number.parseInt(rawValue, 10);
    else if (/^-?\d+\.\d+$/.test(rawValue)) value = Number.parseFloat(rawValue);
    else continue;
    (out[section] ??= {})[kv[1]!] = value;
  }
  return out;
}
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
export class CheckpointPolicy {
  readonly configFile: string;
  private config: Record<string, Record<string, Scalar>> = {};
  private mtimeMs: number | null = null;
  constructor(configFile: string) {
    this.configFile = configFile;
    this.reload(true);
  }
  private load(): Record<string, Record<string, Scalar>> {
    let text: string;
    try {
      text = readFileSync(this.configFile, "utf8");
    } catch (exc) {
      throw new CheckpointError(
        `Failed to load checkpoints config ${this.configFile}: ${String(exc)}`,
      );
    }
    return parseTomlScalars(text);
  }
  reload(force = false): Record<string, Record<string, Scalar>> {
    let mtimeMs: number;
    try {
      mtimeMs = statSync(this.configFile).mtimeMs;
    } catch (exc) {
      throw new CheckpointError(
        `Failed to stat checkpoints config ${this.configFile}: ${String(exc)}`,
      );
    }
    if (force || mtimeMs !== this.mtimeMs) {
      this.config = this.load();
      this.mtimeMs = mtimeMs;
    }
    return this.config;
  }
  number(
    section: string,
    key: string,
    defaultValue: number,
    bounds: { minimum: number; maximum: number },
  ): number {
    const table = this.reload()[section] ?? {};
    const value = table[key] ?? defaultValue;
    const isFloatDefault = !Number.isInteger(defaultValue);
    const valid = isFloatDefault
      ? typeof value === "number"
      : Number.isInteger(value);
    if (!valid) {
      throw new CheckpointError(
        `Config ${section}.${key} must be ${isFloatDefault ? "float" : "int"}`,
      );
    }
    const num = Number(value);
    if (num < bounds.minimum || num > bounds.maximum) {
      throw new CheckpointError(
        `Config ${section}.${key} must be between ${bounds.minimum} and ${bounds.maximum}`,
      );
    }
    return num;
  }
  boolean(section: string, key: string, defaultValue: boolean): boolean {
    const table = this.reload()[section] ?? {};
    const value = table[key] ?? defaultValue;
    if (typeof value !== "boolean") {
      throw new CheckpointError(`Config ${section}.${key} must be bool`);
    }
    return value;
  }
  setAutoEnabled(enabled: boolean): void {
    this.setConfigValues("auto", { enabled: enabled ? "true" : "false" });
  }
  setGcRetention(values: {
    gc_keep_count: number;
    gc_keep_days: number;
    pre_restore_retention_days: number;
  }): void {
    const specs = [
      ["gc_keep_count", values.gc_keep_count, 1_000_000],
      ["gc_keep_days", values.gc_keep_days, 36_500],
      ["pre_restore_retention_days", values.pre_restore_retention_days, 36_500],
    ] as const;
    for (const [key, value, maximum] of specs) {
      if (!Number.isInteger(value)) {
        throw new CheckpointError(`Config gc.${key} must be int`);
      }
      if (value < 0 || value > maximum) {
        throw new CheckpointError(
          `Config gc.${key} must be between 0 and ${maximum}`,
        );
      }
    }
    this.setConfigValues("gc", {
      gc_keep_count: String(values.gc_keep_count),
      gc_keep_days: String(values.gc_keep_days),
      pre_restore_retention_days: String(values.pre_restore_retention_days),
    });
  }
  private setConfigValues(
    sectionName: string,
    values: Record<string, string>,
  ): void {
    let text: string;
    try {
      text = existsSync(this.configFile)
        ? readFileSync(this.configFile, "utf8")
        : DEFAULT_CONFIG;
    } catch {
      text = DEFAULT_CONFIG;
    }
    const sectionStartRe = new RegExp(
      `^\\[${escapeRegExp(sectionName)}\\]\\s*$`,
      "m",
    );
    const startMatch = sectionStartRe.exec(text);
    if (startMatch) {
      const sectionStart = startMatch.index;
      const rest = text.slice(sectionStart + startMatch[0].length);
      const nextSection = /^\[/m.exec(rest);
      const sectionEnd = nextSection
        ? sectionStart + startMatch[0].length + nextSection.index
        : text.length;
      let section = text.slice(sectionStart, sectionEnd);
      const missing: Array<[string, string]> = [];
      for (const [key, value] of Object.entries(values)) {
        const keyLineRe = new RegExp(`^${escapeRegExp(key)}\\s*=.*$`, "m");
        if (keyLineRe.test(section)) {
          section = section.replace(keyLineRe, `${key} = ${value}`);
        } else {
          missing.push([key, value]);
        }
      }
      if (missing.length > 0) {
        const additions = missing.map(([k, v]) => `${k} = ${v}`).join("\n");
        section = section.replace(/\s*$/, "") + `\n${additions}\n\n`;
      }
      text = text.slice(0, sectionStart) + section + text.slice(sectionEnd);
    } else {
      const body = Object.entries(values)
        .map(([k, v]) => `${k} = ${v}`)
        .join("\n");
      text = text.replace(/\s*$/, "") + `\n\n[${sectionName}]\n${body}\n`;
    }
    try {
      const tmp = `${this.configFile}.tmp-${process.pid}`;
      writeFileSync(tmp, text, "utf8");
      renameSync(tmp, this.configFile);
    } catch (exc) {
      throw new CheckpointError(
        `Failed to write checkpoints config ${this.configFile}: ${String(exc)}`,
      );
    }
    this.reload(true);
  }
}
// eslint-disable-next-line no-control-regex
const _REF_UNSAFE_RE = /[\u0000-\u0020\u007f~^:?*[\]\\]+/g;
const _REF_DOTLOCK_RE = /\.lock(\/|$)/g;
const WINDOWS_RESERVED_REF_BASENAMES = new Set([
  "aux",
  "con",
  "nul",
  "prn",
  ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`),
]);
export const METADATA_PREFIX = "Checkpoint-Metadata: ";
export function sessionKey(identity: {
  channel: string;
  user_id: string;
  session_id: string;
}): string {
  const parts = [identity.channel, identity.user_id, identity.session_id];
  const encoded = JSON.stringify(parts);
  const digest = createHash("sha256").update(encoded, "utf8").digest("hex");
  const readableRaw = parts.filter(Boolean).join("-");
  const readable = readableRaw
    .normalize("NFKD")
    // eslint-disable-next-line no-control-regex
    .replace(/[^\u0000-\u007f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const prefix = readable.slice(0, 24).replace(/-+$/, "") || "session";
  return `${prefix}-${digest}`;
}
export function sessionSnapshotPath(identity: {
  channel: string;
  user_id: string;
  session_id: string;
}): string {
  return `.qwenpaw-checkpoint/sessions/${sessionKey(identity)}.db`;
}
export function sanitizeRefComponent(
  value: string,
  fallback = "snapshot",
): string {
  let out = value.normalize("NFC").trim();
  if (!out) return fallback;
  out = out.replaceAll("/", "-").replaceAll("\\", "-");
  out = out.replace(_REF_UNSAFE_RE, "-");
  out = out.replace(/-{2,}/g, "-").replace(/^[/.-]+|[/.-]+$/g, "");
  out = out.replaceAll("..", ".");
  out = out.replaceAll("@{", "-");
  out = out.replace(_REF_DOTLOCK_RE, "-");
  const basename = out.split(".")[0]!.toLowerCase();
  if (WINDOWS_RESERVED_REF_BASENAMES.has(basename)) out = `ref-${out}`;
  if (out.length > 80) {
    const digest = createHash("sha256")
      .update(out, "utf8")
      .digest("hex")
      .slice(0, 12);
    out = `${out.slice(0, 67).replace(/[.-]+$/, "")}-${digest}`;
  }
  return out || fallback;
}
export function refKind(ref: string): string {
  const parts = ref.split("/");
  return parts.length > 1 ? parts[1]! : "unknown";
}
export function refSessionKey(ref: string): string {
  if (ref.startsWith("refs/auto/") || ref.startsWith("refs/snap/")) {
    const parts = ref.split("/");
    return parts.length > 2 ? parts[2]! : "";
  }
  if (ref.startsWith("refs/pre-restore/")) {
    const tail = ref.slice("refs/pre-restore/".length);
    const dash = tail.indexOf("-");
    return dash >= 0 ? tail.slice(dash + 1) : "";
  }
  return "";
}
export function refDisplayName(ref: string): string {
  if (refKind(ref) === "pre-restore") {
    return ref.slice("refs/pre-restore/".length).split("-", 1)[0] ?? "";
  }
  const parts = ref.split("/");
  return parts.length > 3 ? parts.slice(3).join("/") : "";
}
export function messageText(content: unknown): string | null {
  if (typeof content === "string") return content.trim() || null;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const block of content) {
    if (
      typeof block === "object" &&
      block !== null &&
      (block as Record<string, unknown>).type === "text" &&
      typeof (block as Record<string, unknown>).text === "string"
    ) {
      parts.push((block as Record<string, string>).text!);
    }
  }
  const text = parts.filter(Boolean).join("\n").trim();
  return text || null;
}
function contextFromSessionPayload(state: Record<string, unknown>): unknown[] {
  const agent = state.agent;
  if (typeof agent !== "object" || agent === null || Array.isArray(agent)) {
    return [];
  }
  const runtimeState = (agent as Record<string, unknown>).state;
  if (
    typeof runtimeState === "object" &&
    runtimeState !== null &&
    !Array.isArray(runtimeState)
  ) {
    const context = (runtimeState as Record<string, unknown>).context;
    if (Array.isArray(context)) return context;
  }
  return [];
}
export function latestUserQuery(state: Record<string, unknown>): string | null {
  const context = contextFromSessionPayload(state);
  for (let i = context.length - 1; i >= 0; i--) {
    const message = context[i];
    if (
      typeof message !== "object" ||
      message === null ||
      Array.isArray(message) ||
      (message as Record<string, unknown>).role !== "user"
    ) {
      continue;
    }
    const text = messageText((message as Record<string, unknown>).content);
    if (text) return text;
  }
  return null;
}
export function encodeMetadata(
  query: string | null,
  fields: {
    channel?: string | null;
    user_id?: string | null;
    session_id?: string | null;
    parent_commit?: string | null;
  } = {},
): string {
  const payload = JSON.stringify({
    query,
    channel: fields.channel ?? null,
    user_id: fields.user_id ?? null,
    session_id: fields.session_id ?? null,
    parent: fields.parent_commit ?? null,
  });
  return `${METADATA_PREFIX}${payload}`;
}
export function metadataFromCommitMessage(
  message: string,
): Record<string, unknown> {
  const lines = message.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.startsWith(METADATA_PREFIX)) continue;
    try {
      const parsed = JSON.parse(line.slice(METADATA_PREFIX.length)) as unknown;
      return typeof parsed === "object" &&
        parsed !== null &&
        !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  return {};
}
export function queryFromCommitMessage(message: string): string | null {
  const query = metadataFromCommitMessage(message).query;
  return typeof query === "string" && query ? query : null;
}

// Port of policy.context_channel: resolve a channel consistently
// from hook and control contexts.
export function contextChannel(context: unknown): string {
  const candidates: unknown[] = [];
  if (context !== null && typeof context === "object") {
    const rec = context as Record<string, unknown>;
    candidates.push(rec["payload"], rec["request"], context);
  }
  for (const candidate of candidates) {
    if (candidate === null || typeof candidate !== "object") continue;
    const value = (candidate as Record<string, unknown>)["channel"];
    if (typeof value === "string" && value) return value;
    if (value !== null && typeof value === "object") {
      const nested =
        (value as Record<string, unknown>)["channel"] ??
        (value as Record<string, unknown>)["id"];
      if (typeof nested === "string" && nested) return nested;
    }
  }
  return "";
}
