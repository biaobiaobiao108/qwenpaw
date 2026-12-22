// Port of app/routers/skills.py (+ skills_stream.py): workspace and
// skill-pool APIs under /api/skills.
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  jsonResponse as json,
  readJsonBody,
  resolveAgent,
} from "./feature-routes.ts";
import { uploadMaxSizeMb } from "../config/settings.ts";
import { resolveWorkingDir } from "../config/root-config.ts";
import {
  SkillsError,
  SkillConflictError,
  SkillImportCancelled,
} from "../agents/skill-system/models.ts";
import { SkillService } from "../agents/skill-system/workspace-service.ts";
import { SkillPoolService } from "../agents/skill-system/pool-service.ts";
import {
  refreshPoolAutomation,
  runPoolAutoSync,
} from "../agents/skill-system/pool-service.ts";
import {
  SkillScanError,
  type ScanResult,
} from "../security/skill-scanner/index.ts";
import {
  BUILTIN_SKILL_LANGUAGES,
  getPoolBuiltinSyncStatus,
  getPoolBuiltinUpdateNotice,
  importBuiltinSkills,
  listBuiltinImportCandidates,
  listWorkspaces,
  reconcileWorkspaceManifest,
  updateSingleBuiltin,
} from "../agents/skill-system/registry.ts";
import {
  ROLLBACK_ROOT_PREFIX,
  buildSkillMetadata,
  defaultWorkspaceManifest,
  getWorkspaceSkillManifestPath,
  getWorkspaceSkillsDir,
  mutateJson,
  mutatePoolManifest,
  normalizeSkillManifestEntry,
  readPoolSkillAutomation,
  readSkillContentAndMetadataFromDir,
  readSkillManifest,
  readSkillPoolManifest,
  resolvePoolSkillDir,
  getCancelChecker,
  safeSkillDir,
  setCancelChecker,
  suggestConflictName,
} from "../agents/skill-system/store.ts";
import type { JsonRecord } from "../agents/skill-system/store.ts";
import { validatedOrigin } from "../agents/skill-system/installation-origin.ts";
import {
  searchHubSkills,
  importPoolSkillFromHub,
  installSkillFromHub,
  setHubFetch,
} from "../agents/skill-system/hub.ts";
import type { HubFetchFn } from "../agents/skill-system/hub.ts";
import type { InboxStore } from "./inbox-store.ts";

export interface SkillsRouteDeps {
  workingDir?: string;
  onAgentReload?: (agentId: string) => void;
  inboxStore?: InboxStore | null;
  hubFetch?: HubFetchFn;
  // AI optimize stream: yields cumulative text for (systemPrompt,
  // userContent); a first yield of null means no model is configured
  // (Python's SSE error event). Null/absent does the same.
  optimizeStream?:
    ((system: string, user: string) => AsyncIterable<string | null>) | null;
}

const MAX_TAGS = 8;
const MAX_TAG_LENGTH = 16;
const SKILL_AUTOMATION_INBOX_SOURCE = "skill_autoupdate";
const ALLOWED_ZIP_TYPES = new Set([
  "application/zip",
  "application/x-zip-compressed",
  "application/octet-stream",
]);
const RESTORE_FAILED_MARKER = ".restore_failed";

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function detail(message: string, status: number): Response {
  return json({ detail: message }, status);
}

function detailObject(value: unknown, status: number): Response {
  return json({ detail: value }, status);
}

function strList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((v) => String(v));
}

interface AgentCtx {
  agentId: string;
  workspaceDir: string;
}

async function agentCtx(
  req: Request,
  workingDir: string,
): Promise<AgentCtx | Response> {
  const resolved = await resolveAgent(req, workingDir);
  if (resolved instanceof Response) return resolved;
  return {
    agentId: resolved.agentId,
    workspaceDir: resolved.profile.workspace_dir,
  };
}

function skillsOf(payload: JsonRecord): JsonRecord {
  const skills = payload["skills"];
  if (!isRecord(skills)) {
    payload["skills"] = {};
    return payload["skills"] as JsonRecord;
  }
  return skills;
}

// --- Inbox automation events ---

async function appendAutomationEvent(
  deps: SkillsRouteDeps,
  args: {
    eventType: string;
    status: string;
    severity: string;
    title: string;
    body: string;
    payload: JsonRecord;
  },
): Promise<boolean> {
  try {
    if (!deps.inboxStore) return false;
    await deps.inboxStore.appendEvent({
      agentId: "default",
      sourceType: SKILL_AUTOMATION_INBOX_SOURCE,
      sourceId: "",
      eventType: args.eventType,
      status: args.status,
      severity: args.severity,
      title: args.title,
      body: args.body,
      payload: args.payload,
    });
    return true;
  } catch (exc) {
    console.error(
      `Failed to append Skill Pool automation event: ${exc instanceof Error ? exc.message : String(exc)}`,
    );
    return false;
  }
}

async function postAutoSyncInbox(
  deps: SkillsRouteDeps,
  result: JsonRecord | null,
): Promise<boolean> {
  if (!result) return false;
  const syncedRaw = Array.isArray(result["synced"]) ? result["synced"] : [];
  const synced = syncedRaw.filter(
    (item) => isRecord(item) && Boolean(item["agents"]),
  ) as JsonRecord[];
  const failed = (
    Array.isArray(result["failed"]) ? result["failed"] : []
  ) as JsonRecord[];
  if (synced.length === 0 && failed.length === 0) return false;
  const lines: string[] = synced.map(
    (item) =>
      `${String(item["skill"])} → ${(item["agents"] as string[]).join(", ")}`,
  );
  for (const item of failed) {
    const agents = item["agents"] as string[] | undefined;
    lines.push(
      `${String(item["skill"])} (failed) → ${agents && agents.length > 0 ? agents.join(", ") : "unknown"}`,
    );
  }
  const failureCount = failed.length;
  const title =
    failureCount > 0
      ? `Auto Sync: ${synced.length} synced, ${failureCount} failed`
      : `Auto Sync: ${synced.length} skill(s) synced`;
  return appendAutomationEvent(deps, {
    eventType: "auto_sync",
    status: failureCount > 0 ? "error" : "success",
    severity: failureCount > 0 ? "error" : "info",
    title,
    body: lines.join("; "),
    payload: { synced, failed },
  });
}

async function postPoolAutomationInbox(
  deps: SkillsRouteDeps,
  result: JsonRecord | null,
): Promise<boolean> {
  if (!result) return false;
  const poolUpdated = (
    Array.isArray(result["pool_updated"]) ? result["pool_updated"] : []
  ) as JsonRecord[];
  const poolFailed = (
    Array.isArray(result["pool_failed"]) ? result["pool_failed"] : []
  ) as JsonRecord[];
  const synced = (
    Array.isArray(result["synced"]) ? result["synced"] : []
  ) as JsonRecord[];
  const syncFailed = (
    Array.isArray(result["sync_failed"]) ? result["sync_failed"] : []
  ) as JsonRecord[];
  if (poolUpdated.length === 0 && poolFailed.length === 0) {
    return postAutoSyncInbox(deps, { synced, failed: syncFailed });
  }
  const lines: string[] = poolUpdated.map(
    (item) =>
      `${String(item["skill"])}: ${String(item["from_version"] ?? "-")} → ${String(item["to_version"] ?? "-")}`,
  );
  for (const item of poolFailed) {
    lines.push(`${String(item["skill"] ?? "unknown")} (pool update failed)`);
  }
  for (const item of synced) {
    if (item["agents"]) {
      lines.push(
        `${String(item["skill"])} → ${(item["agents"] as string[]).join(", ")}`,
      );
    }
  }
  for (const item of syncFailed) {
    const agents = item["agents"] as string[] | undefined;
    lines.push(
      `${String(item["skill"])} (sync failed) → ${agents && agents.length > 0 ? agents.join(", ") : "unknown"}`,
    );
  }
  const failureCount = poolFailed.length + syncFailed.length;
  return appendAutomationEvent(deps, {
    eventType: "auto_update",
    status: failureCount > 0 ? "error" : "success",
    severity: failureCount > 0 ? "error" : "info",
    title: `Auto Update: ${poolUpdated.length} updated, ${failureCount} failed`,
    body: lines.join("; "),
    payload: {
      pool_updated: poolUpdated,
      pool_failed: poolFailed,
      synced,
      sync_failed: syncFailed,
    },
  });
}

async function followAutoSync(
  deps: SkillsRouteDeps,
  skillName: string | null = null,
): Promise<void> {
  try {
    const result = runPoolAutoSync(skillName, deps.workingDir);
    await postAutoSyncInbox(deps, result);
  } catch (exc) {
    console.warn(
      `Auto Sync follow-up failed: ${exc instanceof Error ? exc.message : String(exc)}`,
    );
  }
}

// --- Scan errors ---

export function scanErrorPayload(exc: SkillScanError): JsonRecord {
  const result: ScanResult = exc.result;
  return {
    type: "security_scan_failed",
    detail: exc.message,
    skill_name: result.skillName,
    max_severity: result.maxSeverity,
    findings: result.findings.map((f) => ({
      severity: f.severity,
      title: f.title,
      description: f.description,
      file_path: f.filePath,
      line_number: f.lineNumber,
      rule_id: f.ruleId,
    })),
  };
}

function scanErrorResponse(exc: SkillScanError): Response {
  return json(scanErrorPayload(exc), 422);
}

// --- Upload validation ---

class HttpError extends Error {
  readonly status: number;
  readonly detailValue: unknown;
  constructor(status: number, detailValue: unknown) {
    super(typeof detailValue === "string" ? detailValue : "http error");
    this.status = status;
    this.detailValue = detailValue;
  }
  toResponse(): Response {
    return detailObject(this.detailValue, this.status);
  }
}

async function readValidatedZipUpload(file: File): Promise<Uint8Array> {
  const contentType = file.type;
  if (contentType && !ALLOWED_ZIP_TYPES.has(contentType)) {
    throw new HttpError(
      400,
      `Expected a zip file, got content-type: ${contentType}`,
    );
  }
  const data = new Uint8Array(await file.arrayBuffer());
  const limitMb = uploadMaxSizeMb();
  if (limitMb !== null) {
    const maxBytes = limitMb * 1024 * 1024;
    if (data.length > maxBytes) {
      throw new HttpError(
        400,
        `File too large (${Math.floor(data.length / (1024 * 1024))} MB). ` +
          `Limit is ${limitMb} MB.`,
      );
    }
  }
  return data;
}

function parseRenameMap(raw: string): Record<string, string> | null {
  if (!raw.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new HttpError(400, "rename_map must be valid JSON");
  }
  if (!isRecord(parsed)) {
    throw new HttpError(400, "rename_map must be a JSON object");
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed)) out[k] = String(v);
  return out;
}

// --- Spec builders ---

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function requirementsDict(metadata: JsonRecord): JsonRecord {
  const req = metadata["requirements"];
  if (!isRecord(req)) {
    return { require_bins: [], require_envs: [], require_mcps: [] };
  }
  return {
    require_bins: strList(req["require_bins"]),
    require_envs: strList(req["require_envs"]),
    require_mcps: strList(req["require_mcps"]),
  };
}

function buildWorkspaceSkillSpecs(workspaceDir: string): JsonRecord[] {
  const manifest = readSkillManifest(workspaceDir);
  const entriesRaw = manifest["skills"];
  const entries: JsonRecord = isRecord(entriesRaw) ? entriesRaw : {};
  const skillRoot = getWorkspaceSkillsDir(workspaceDir);
  const specs: JsonRecord[] = [];
  for (const skillName of Object.keys(entries).sort()) {
    const rawEntry = entries[skillName];
    const entry = normalizeSkillManifestEntry(rawEntry);
    if (rawEntry !== undefined && rawEntry !== null && !isRecord(rawEntry)) {
      console.warn(
        `Skipping malformed workspace skill entry '${skillName}' in manifest`,
      );
    }
    try {
      const sourceValue = entry["source"];
      const source =
        sourceValue === undefined || sourceValue === null
          ? "customized"
          : String(sourceValue);
      const skillDir = safeSkillDir(skillRoot, skillName);
      if (!isFile(join(skillDir, "SKILL.md"))) continue;
      const metadata = buildSkillMetadata(skillName, skillDir, { source });
      specs.push({
        name: skillName,
        description: String(metadata["description"] ?? ""),
        version_text: String(metadata["version_text"] ?? ""),
        source,
        installation_origin: validatedOrigin(entry["installation_origin"]),
        emoji: String(metadata["emoji"] ?? ""),
        enabled: Boolean(entry["enabled"] ?? false),
        channels:
          Array.isArray(entry["channels"]) && entry["channels"].length > 0
            ? entry["channels"]
            : ["all"],
        preload: entry["preload"] === true,
        tags: entry["tags"] ?? [],
        last_updated: String(metadata["updated_at"] ?? ""),
      });
    } catch (exc) {
      console.warn(
        `Skipping workspace skill '${skillName}': failed to build spec: ${exc instanceof Error ? exc.message : String(exc)}`,
      );
    }
  }
  return specs;
}

function buildPoolSkillSpecs(workingDir: string): JsonRecord[] {
  const manifest = readSkillPoolManifest(workingDir);
  const entriesRaw = manifest["skills"];
  const entries: JsonRecord = isRecord(entriesRaw) ? entriesRaw : {};
  const syncInfo = getPoolBuiltinSyncStatus({
    poolSkills: entries,
    workingDir,
  });
  const specs: JsonRecord[] = [];
  for (const skillName of Object.keys(entries).sort()) {
    const rawEntry = entries[skillName];
    const entry = normalizeSkillManifestEntry(rawEntry);
    if (rawEntry !== undefined && rawEntry !== null && !isRecord(rawEntry)) {
      console.warn(
        `Skipping malformed pool skill entry '${skillName}' in manifest`,
      );
    }
    try {
      const sourceValue = entry["source"];
      const source =
        sourceValue === undefined || sourceValue === null
          ? "customized"
          : String(sourceValue);
      const skillDir = resolvePoolSkillDir(skillName, workingDir);
      if (skillDir === null) continue;
      const metadata = buildSkillMetadata(skillName, skillDir, { source });
      const info = syncInfo[skillName] ?? {};
      const isExternal = Boolean(entry["external"] ?? false);
      const automation = readPoolSkillAutomation(entry);
      specs.push({
        name: skillName,
        description: String(metadata["description"] ?? ""),
        version_text: String(metadata["version_text"] ?? ""),
        source,
        installation_origin: validatedOrigin(entry["installation_origin"]),
        emoji: String(metadata["emoji"] ?? ""),
        external: isExternal,
        external_path: isExternal ? skillDir : "",
        sync_status: String(info["sync_status"] ?? ""),
        tags: entry["tags"] ?? [],
        last_updated: String(metadata["updated_at"] ?? ""),
        auto_sync: automation.autoSync,
        auto_update: source === "builtin" && automation.autoUpdate,
      });
    } catch (exc) {
      console.warn(
        `Skipping pool skill '${skillName}': failed to build spec: ${exc instanceof Error ? exc.message : String(exc)}`,
      );
    }
  }
  return specs;
}

function buildWorkspaceSkillDetail(
  workspaceDir: string,
  skillName: string,
): JsonRecord | null {
  const manifest = readSkillManifest(workspaceDir);
  const entriesRaw = manifest["skills"];
  const rawEntry = isRecord(entriesRaw) ? entriesRaw[skillName] : undefined;
  if (rawEntry === undefined || rawEntry === null) return null;
  const entry = normalizeSkillManifestEntry(rawEntry);
  let skillDir: string;
  try {
    skillDir = safeSkillDir(getWorkspaceSkillsDir(workspaceDir), skillName);
  } catch {
    return null;
  }
  const source = String(entry["source"] ?? "customized") || "customized";
  const skillData = readSkillContentAndMetadataFromDir(skillName, skillDir, {
    source,
  });
  if (skillData === null) return null;
  const [content, metadata] = skillData;
  return {
    name: skillName,
    description: String(metadata["description"] ?? ""),
    version_text: String(metadata["version_text"] ?? ""),
    source,
    installation_origin: validatedOrigin(entry["installation_origin"]),
    emoji: String(metadata["emoji"] ?? ""),
    enabled: Boolean(entry["enabled"] ?? false),
    channels:
      Array.isArray(entry["channels"]) && entry["channels"].length > 0
        ? entry["channels"]
        : ["all"],
    preload: entry["preload"] === true,
    tags: entry["tags"] ?? [],
    last_updated: String(metadata["updated_at"] ?? ""),
    content,
    config: isRecord(entry["config"]) ? entry["config"] : {},
    installed_from: String(entry["installed_from"] ?? ""),
    requirements: requirementsDict(metadata),
  };
}

function buildPoolSkillDetail(
  skillName: string,
  workingDir: string,
): JsonRecord | null {
  const manifest = readSkillPoolManifest(workingDir);
  const entriesRaw = manifest["skills"];
  const entries: JsonRecord = isRecord(entriesRaw) ? entriesRaw : {};
  const rawEntry = entries[skillName];
  if (rawEntry === undefined || rawEntry === null) return null;
  const entry = normalizeSkillManifestEntry(rawEntry);
  const skillDir = resolvePoolSkillDir(skillName, workingDir);
  if (skillDir === null) return null;
  const source = String(entry["source"] ?? "customized") || "customized";
  const skillData = readSkillContentAndMetadataFromDir(skillName, skillDir, {
    source,
  });
  if (skillData === null) return null;
  const [content, metadata] = skillData;
  const info =
    getPoolBuiltinSyncStatus({ poolSkills: entries, workingDir })[skillName] ??
    {};
  const isExternal = Boolean(entry["external"] ?? false);
  const automation = readPoolSkillAutomation(entry);
  const availableRaw =
    info["available_languages"] ?? entry["available_builtin_languages"] ?? [];
  return {
    name: skillName,
    description: String(metadata["description"] ?? ""),
    version_text: String(metadata["version_text"] ?? ""),
    source,
    installation_origin: validatedOrigin(entry["installation_origin"]),
    emoji: String(metadata["emoji"] ?? ""),
    external: isExternal,
    external_path: isExternal ? skillDir : "",
    sync_status: String(info["sync_status"] ?? ""),
    tags: entry["tags"] ?? [],
    last_updated: String(metadata["updated_at"] ?? ""),
    auto_sync: automation.autoSync,
    auto_update: source === "builtin" && automation.autoUpdate,
    content,
    config: isRecord(entry["config"]) ? entry["config"] : {},
    installed_from: String(entry["installed_from"] ?? ""),
    requirements: requirementsDict(metadata),
    builtin_language: String(entry["builtin_language"] ?? ""),
    available_builtin_languages: strList(availableRaw).filter((s) => s),
    auto_sync_targets: automation.autoSyncTargets
      ? [...automation.autoSyncTargets]
      : null,
  };
}

function listWorkspaceSkillNames(workspaceDir: string): string[] {
  const manifest = readSkillManifest(workspaceDir);
  const entriesRaw = manifest["skills"];
  const entries: JsonRecord = isRecord(entriesRaw) ? entriesRaw : {};
  const skillRoot = getWorkspaceSkillsDir(workspaceDir);
  const names: string[] = [];
  for (const skillName of Object.keys(entries).sort()) {
    let skillDir: string;
    try {
      skillDir = safeSkillDir(skillRoot, skillName);
    } catch {
      continue;
    }
    if (isFile(join(skillDir, "SKILL.md"))) names.push(skillName);
  }
  return names;
}

// --- Workspace skill snapshot / rollback (pool download) ---

interface SkillSnapshot {
  workspaceDir: string;
  skillName: string;
  entry: JsonRecord | null;
  backupDir: string | null;
  filesRestored?: boolean;
  restoreFailed?: boolean;
}

function renameOrCopyDirectory(src: string, dst: string): void {
  try {
    renameSync(src, dst);
  } catch {
    cpSync(src, dst, { recursive: true, dereference: true });
    rmSync(src, { recursive: true, force: true });
  }
}

function copyTreePlain(src: string, dst: string): void {
  cpSync(src, dst, { recursive: true, dereference: true });
}

function snapshotWorkspaceSkill(
  workspaceDir: string,
  skillName: string,
): SkillSnapshot {
  const manifest = readSkillManifest(workspaceDir);
  const entriesRaw = manifest["skills"];
  const entryRaw = isRecord(entriesRaw) ? entriesRaw[skillName] : undefined;
  const entry: JsonRecord | null =
    entryRaw === undefined || entryRaw === null
      ? null
      : isRecord(entryRaw)
        ? (JSON.parse(JSON.stringify(entryRaw)) as JsonRecord)
        : {};
  const skillDir = join(workspaceDir, "skills", skillName);
  let backupDir: string | null = null;
  if (existsSync(skillDir)) {
    const prefix = `${ROLLBACK_ROOT_PREFIX}${skillName}_`;
    let lastError: unknown = null;
    for (const parent of [join(workspaceDir, "skills"), tmpdir()]) {
      let backupRoot: string | null = null;
      try {
        backupRoot = mkdtempSync(join(parent, prefix));
        const candidate = join(backupRoot, skillName);
        copyTreePlain(skillDir, candidate);
        backupDir = candidate;
        break;
      } catch (exc) {
        lastError = exc;
        if (backupRoot !== null) {
          rmSync(backupRoot, { recursive: true, force: true });
        }
      }
    }
    if (backupDir === null && lastError !== null) throw lastError;
  }
  return { workspaceDir, skillName, entry, backupDir };
}

function restoreWorkspaceSkill(snapshot: SkillSnapshot): void {
  const { workspaceDir, skillName, entry, backupDir } = snapshot;
  const skillDir = join(workspaceDir, "skills", skillName);
  if (!snapshot.filesRestored) {
    if (backupDir === null) {
      if (existsSync(skillDir)) {
        rmSync(skillDir, { recursive: true, force: true });
      }
      snapshot.filesRestored = true;
    } else if (existsSync(backupDir)) {
      if (existsSync(skillDir)) {
        rmSync(skillDir, { recursive: true, force: true });
      }
      mkdirSync(join(workspaceDir, "skills"), { recursive: true });
      renameOrCopyDirectory(backupDir, skillDir);
      snapshot.filesRestored = true;
    } else {
      throw new Error(
        `Rollback backup ${backupDir} is missing; cannot confirm ${skillName} was restored`,
      );
    }
  }
  mutateJson(
    getWorkspaceSkillManifestPath(workspaceDir),
    defaultWorkspaceManifest(),
    (payload) => {
      const skills = skillsOf(payload);
      if (entry === null) {
        delete skills[skillName];
        return;
      }
      skills[skillName] = JSON.parse(JSON.stringify(entry)) as JsonRecord;
    },
  );
  reconcileWorkspaceManifest(workspaceDir);
}

function markRetainedBackup(snapshot: SkillSnapshot): void {
  if (snapshot.backupDir === null) return;
  const marker = join(dirnameOf(snapshot.backupDir), RESTORE_FAILED_MARKER);
  try {
    writeFileSync(marker, "restore_failed\n", "utf8");
  } catch {
    console.warn(
      `Could not mark the retained backup ${dirnameOf(snapshot.backupDir)}`,
    );
  }
}

function dirnameOf(path: string): string {
  return path.replace(/[/\\][^/\\]*$/, "") || path;
}

interface EnteredTarget {
  workspace_id: string;
  workspace_dir: string;
  snapshot: SkillSnapshot;
}

function restoreFailure(
  rollback: EnteredTarget,
  step: string,
  exc: unknown,
): JsonRecord {
  return {
    workspace_id: String(rollback.workspace_id ?? ""),
    workspace_dir: String(rollback.workspace_dir ?? ""),
    step,
    error: `${exc instanceof Error ? exc.name : "Error"}: ${exc instanceof Error ? exc.message : String(exc)}`,
  };
}

function restoreWorkspaceSkills(enteredTargets: EnteredTarget[]): JsonRecord[] {
  const failures: JsonRecord[] = [];
  for (const rollback of [...enteredTargets].reverse()) {
    const snapshot = rollback.snapshot;
    try {
      restoreWorkspaceSkill(snapshot);
      continue;
    } catch (exc) {
      if (!snapshot.filesRestored) {
        snapshot.restoreFailed = true;
        failures.push(restoreFailure(rollback, "files", exc));
        continue;
      }
      try {
        restoreWorkspaceSkill(snapshot);
      } catch (exc2) {
        snapshot.restoreFailed = true;
        failures.push(restoreFailure(rollback, "manifest", exc2));
      }
    }
  }
  return failures;
}

function reportRestoreFailures(cause: unknown, failures: JsonRecord[]): void {
  if (failures.length === 0) return;
  for (const failure of failures) {
    console.error(
      `Rollback left ${String(failure["workspace_id"])} needing attention (${String(failure["step"])}): ${String(failure["error"])}`,
    );
  }
  if (cause instanceof HttpError) {
    if (isRecord(cause.detailValue)) {
      cause.detailValue["restore_failures"] = failures;
    } else {
      // rebuild detail as {detail, restore_failures}
      (cause as { detailValue: unknown }).detailValue = {
        detail: cause.detailValue,
        restore_failures: failures,
      };
    }
  }
}

// --- Hub install tasks ---

type HubTaskStatus =
  "pending" | "importing" | "completed" | "failed" | "cancelled";

interface HubInstallTask {
  task_id: string;
  bundle_url: string;
  version: string;
  enable: boolean;
  status: HubTaskStatus;
  error: string | null;
  result: JsonRecord | null;
  created_at: number;
  updated_at: number;
}

const HUB_TASK_TTL_SECONDS = 10 * 60;
const HUB_TASK_MAX_HISTORY = 100;
const HUB_TERMINAL: ReadonlySet<HubTaskStatus> = new Set([
  "completed",
  "failed",
  "cancelled",
]);

interface CancelFlag {
  cancelled: boolean;
}

class SkillsTaskRegistry {
  readonly hubTasks = new Map<string, HubInstallTask>();
  readonly hubRuntime = new Set<string>();
  readonly hubCancel = new Map<string, CancelFlag>();
  readonly downloadJobs = new Map<string, PoolDownloadJobInternal>();
  readonly downloadRuntime = new Set<string>();
  readonly downloadCancel = new Map<string, CancelFlag>();

  hubCleanup(now = Date.now() / 1000): void {
    const finished = [...this.hubTasks.values()].filter(
      (t) => HUB_TERMINAL.has(t.status) && !this.hubRuntime.has(t.task_id),
    );
    const expired = new Set<string>();
    for (const task of finished) {
      if (now - task.updated_at > HUB_TASK_TTL_SECONDS)
        expired.add(task.task_id);
    }
    const retained = finished.filter((t) => !expired.has(t.task_id));
    const excess = Math.max(0, retained.length - HUB_TASK_MAX_HISTORY);
    if (excess > 0) {
      retained.sort(
        (a, b) => a.updated_at - b.updated_at || a.created_at - b.created_at,
      );
      for (const task of retained.slice(0, excess)) expired.add(task.task_id);
    }
    for (const id of expired) {
      this.hubTasks.delete(id);
      this.hubCancel.delete(id);
    }
  }

  downloadCleanup(now = Date.now() / 1000): void {
    const finished = [...this.downloadJobs.values()].filter(
      (j) =>
        DOWNLOAD_TERMINAL.has(j.state) && !this.downloadRuntime.has(j.job_id),
    );
    const expired = new Set<string>();
    for (const job of finished) {
      if (now - job.updated_at > DOWNLOAD_TTL_SECONDS) expired.add(job.job_id);
    }
    const retained = finished.filter((j) => !expired.has(j.job_id));
    const excess = Math.max(0, retained.length - DOWNLOAD_MAX_HISTORY);
    if (excess > 0) {
      retained.sort(
        (a, b) => a.updated_at - b.updated_at || a.created_at - b.created_at,
      );
      for (const job of retained.slice(0, excess)) expired.add(job.job_id);
    }
    for (const id of expired) {
      this.downloadJobs.delete(id);
      this.downloadCancel.delete(id);
    }
  }
}

type PoolDownloadState =
  "running" | "cancelling" | "completed" | "failed" | "cancelled";

interface PoolDownloadJobInternal {
  job_id: string;
  skill_name: string;
  workspace_ids: string[];
  state: PoolDownloadState;
  error: string | null;
  result: JsonRecord | null;
  created_at: number;
  updated_at: number;
}

const DOWNLOAD_TTL_SECONDS = 10 * 60;
const DOWNLOAD_MAX_HISTORY = 100;
const DOWNLOAD_TERMINAL: ReadonlySet<PoolDownloadState> = new Set([
  "completed",
  "failed",
  "cancelled",
]);

// Per-workspace download locks: promise chains keyed by workspace id.
const downloadLockChains = new Map<string, Promise<void>>();

async function acquireDownloadLocks(keys: string[]): Promise<() => void> {
  const releases: Array<() => void> = [];
  for (const key of keys) {
    const previous = downloadLockChains.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    downloadLockChains.set(
      key,
      previous.then(() => current),
    );
    await previous;
    releases.push(release);
  }
  return () => {
    for (const release of releases) release();
  };
}

function cleanupImportedSkill(workspaceDir: string, skillName: string): void {
  if (!skillName) return;
  try {
    const service = new SkillService(workspaceDir);
    service.disableSkill(skillName);
    service.deleteSkill(skillName);
  } catch (exc) {
    console.warn(
      `Cleanup after cancelled import failed for '${skillName}': ${exc instanceof Error ? exc.message : String(exc)}`,
    );
  }
}

// --- Pool download machinery ---

interface DownloadTarget {
  workspace_id: string;
  workspace_dir: string;
}

interface DownloadBody {
  skillName: string;
  targets: Array<{ workspace_id: string }>;
  allWorkspaces: boolean;
  overwrite: boolean;
  previewOnly: boolean;
}

function workspaceDirForAgent(agentId: string, workingDir: string): string {
  for (const workspace of listWorkspaces(workingDir)) {
    if (workspace.agent_id === agentId) return workspace.workspace_dir;
  }
  throw new HttpError(404, `Workspace '${agentId}' not found`);
}

function resolveDownloadTargets(
  body: DownloadBody,
  workingDir: string,
): DownloadTarget[] {
  if (body.allWorkspaces) {
    return listWorkspaces(workingDir).map((workspace) => ({
      workspace_id: String(workspace.agent_id),
      workspace_dir: workspace.workspace_dir,
    }));
  }
  return body.targets.map((target) => ({
    workspace_id: target.workspace_id,
    workspace_dir: workspaceDirForAgent(target.workspace_id, workingDir),
  }));
}

function poolService(deps: SkillsRouteDeps): SkillPoolService {
  return new SkillPoolService(
    deps.workingDir ? { workingDir: deps.workingDir } : {},
  );
}

function preflightDownload(
  deps: SkillsRouteDeps,
  body: DownloadBody,
  targets: DownloadTarget[],
): SkillPoolService {
  const service = poolService(deps);
  const conflicts: JsonRecord[] = [];
  try {
    for (const target of targets) {
      const result = service.preflightDownloadToWorkspace(
        body.skillName,
        target.workspace_dir,
        { overwrite: body.overwrite },
      );
      if (result["success"] !== true) {
        if (result["reason"] === "not_found") {
          throw new HttpError(404, result);
        }
        conflicts.push(result);
      }
    }
  } catch (exc) {
    if (exc instanceof HttpError) throw exc;
    if (exc instanceof SkillsError || exc instanceof Error) {
      throw new HttpError(400, exc.message);
    }
    throw exc;
  }
  if (conflicts.length > 0) {
    throw new HttpError(409, { downloaded: [], conflicts });
  }
  return service;
}

type DownloadPlanEntry = EnteredTarget;

function buildDownloadPlan(
  targets: DownloadTarget[],
  skillName: string,
): DownloadPlanEntry[] {
  const plan: DownloadPlanEntry[] = [];
  try {
    for (const target of targets) {
      const snapshot = snapshotWorkspaceSkill(
        target.workspace_dir,
        String(skillName),
      );
      plan.push({
        workspace_id: target.workspace_id,
        workspace_dir: target.workspace_dir,
        snapshot,
      });
    }
  } catch (exc) {
    for (const entry of plan) {
      const backupDir = entry.snapshot.backupDir;
      if (backupDir !== null) {
        rmSync(dirnameOf(backupDir), { recursive: true, force: true });
      }
    }
    throw exc;
  }
  return plan;
}

function downloadOneOrRaise(
  service: SkillPoolService,
  plan: DownloadPlanEntry,
  opts: { skillName: string; overwrite: boolean },
): JsonRecord {
  const result = service.downloadToWorkspace(
    opts.skillName,
    plan.workspace_dir,
    {
      overwrite: opts.overwrite,
    },
  );
  if (result["success"] !== true) {
    if (result["reason"] === "not_found") {
      throw new HttpError(404, result);
    }
    throw new HttpError(409, { downloaded: [], conflicts: [result] });
  }
  return {
    workspace_id: String(plan.workspace_id),
    workspace_name: String(result["workspace_name"] ?? ""),
    name: String(result["name"] ?? ""),
  };
}

function downloadPoolSkillLocked(
  deps: SkillsRouteDeps,
  body: DownloadBody,
  targets: DownloadTarget[],
): JsonRecord {
  const service = preflightDownload(deps, body, targets);
  if (body.previewOnly) return { downloaded: [] };
  const executionPlan = buildDownloadPlan(targets, body.skillName);
  const downloaded: JsonRecord[] = [];
  const entered: DownloadPlanEntry[] = [];
  try {
    for (const plan of executionPlan) {
      entered.push(plan);
      downloaded.push(
        downloadOneOrRaise(service, plan, {
          skillName: body.skillName,
          overwrite: body.overwrite,
        }),
      );
    }
  } catch (cause) {
    const failures = restoreWorkspaceSkills(entered);
    reportRestoreFailures(cause, failures);
    throw cause;
  } finally {
    for (const plan of executionPlan) {
      const snapshot = plan.snapshot;
      const backupDir = snapshot.backupDir;
      if (backupDir === null) continue;
      if (snapshot.restoreFailed) {
        markRetainedBackup(snapshot);
        continue;
      }
      rmSync(dirnameOf(backupDir), { recursive: true, force: true });
    }
  }
  return { downloaded };
}

async function downloadPoolSkill(
  deps: SkillsRouteDeps,
  body: DownloadBody,
  opts: {
    targets?: DownloadTarget[];
    cancelFlag?: CancelFlag;
  } = {},
): Promise<JsonRecord> {
  const targets =
    opts.targets ??
    resolveDownloadTargets(body, deps.workingDir ?? resolveWorkingDir());
  if (targets.length === 0) {
    throw new HttpError(400, "No workspace targets provided");
  }
  const lockKeys = [...new Set(targets.map((t) => t.workspace_id))].sort();
  const release = await acquireDownloadLocks(lockKeys);
  const previousChecker = getCancelChecker();
  setCancelChecker(opts.cancelFlag ? () => opts.cancelFlag!.cancelled : null);
  try {
    return downloadPoolSkillLocked(deps, body, targets);
  } finally {
    setCancelChecker(previousChecker);
    release();
  }
}

// The store cancel checker is process-global; pool download jobs arm it
// for the whole blocking body like Python's with_cancel_checker
// (getDownloadCancelChecker / setDownloadCancelChecker aliases below).

// --- Hub install task runner ---

function hubTaskSetStatus(
  registry: SkillsTaskRegistry,
  taskId: string,
  status: HubTaskStatus,
  opts: { error?: string | null; result?: JsonRecord | null } = {},
): void {
  const task = registry.hubTasks.get(taskId);
  if (!task) return;
  task.status = status;
  task.updated_at = Date.now() / 1000;
  if (opts.error !== undefined && opts.error !== null) task.error = opts.error;
  if (opts.result !== undefined && opts.result !== null) {
    task.result = opts.result;
  }
}

function hubTaskFinishRuntime(
  registry: SkillsTaskRegistry,
  taskId: string,
): void {
  registry.hubRuntime.delete(taskId);
  registry.hubCancel.delete(taskId);
  const task = registry.hubTasks.get(taskId);
  if (task && HUB_TERMINAL.has(task.status)) {
    task.updated_at = Date.now() / 1000;
  }
  registry.hubCleanup();
}

interface HubInstallBody {
  bundleUrl: string;
  providerKey: string | null;
  version: string;
  enable: boolean;
  targetName: string;
}

async function runHubInstallTask(opts: {
  registry: SkillsTaskRegistry;
  taskId: string;
  workspaceDir: string;
  body: HubInstallBody;
  cancelFlag: CancelFlag;
}): Promise<void> {
  const { registry, taskId, workspaceDir, body, cancelFlag } = opts;
  hubTaskSetStatus(registry, taskId, "importing");
  let importedSkillName: string | null = null;
  try {
    const result = await installSkillFromHub({
      workspaceDir,
      bundleUrl: body.bundleUrl,
      providerKey: body.providerKey,
      version: body.version,
      enable: body.enable,
      targetName: body.targetName,
      cancelChecker: () => cancelFlag.cancelled,
    });
    importedSkillName = result.name;
    if (cancelFlag.cancelled) {
      cleanupImportedSkill(workspaceDir, result.name);
      hubTaskSetStatus(registry, taskId, "cancelled", {
        result: {
          installed: false,
          name: result.name,
          enabled: false,
          source_url: result.sourceUrl,
          installed_from: result.installedFrom,
          installation_origin: result.installationOrigin,
        },
      });
      return;
    }
    hubTaskSetStatus(registry, taskId, "completed", {
      result: {
        installed: true,
        name: result.name,
        enabled: result.enabled,
        source_url: result.sourceUrl,
        installed_from: result.installedFrom,
        installation_origin: result.installationOrigin,
      },
    });
  } catch (exc) {
    if (exc instanceof SkillImportCancelled) {
      if (importedSkillName) {
        cleanupImportedSkill(workspaceDir, importedSkillName);
      }
      hubTaskSetStatus(registry, taskId, "cancelled");
    } else if (exc instanceof SkillScanError) {
      hubTaskSetStatus(registry, taskId, "failed", {
        error: exc.message,
        result: scanErrorPayload(exc),
      });
    } else if (exc instanceof SkillConflictError) {
      hubTaskSetStatus(registry, taskId, "failed", {
        error: exc.message,
        result: exc.detail,
      });
    } else if (exc instanceof Error) {
      hubTaskSetStatus(registry, taskId, "failed", { error: exc.message });
    } else {
      hubTaskSetStatus(registry, taskId, "failed", {
        error: `Skill hub import failed: ${String(exc)}`,
      });
    }
  } finally {
    hubTaskFinishRuntime(registry, taskId);
  }
}

function downloadJobSetState(
  registry: SkillsTaskRegistry,
  jobId: string,
  state: PoolDownloadState,
  opts: { error?: string | null; result?: JsonRecord | null } = {},
): void {
  const job = registry.downloadJobs.get(jobId);
  if (!job) return;
  job.state = state;
  job.updated_at = Date.now() / 1000;
  if (opts.error !== undefined && opts.error !== null) job.error = opts.error;
  if (opts.result !== undefined && opts.result !== null) {
    job.result = opts.result;
  }
}

function downloadJobFinishRuntime(
  registry: SkillsTaskRegistry,
  jobId: string,
): void {
  registry.downloadRuntime.delete(jobId);
  registry.downloadCancel.delete(jobId);
  const job = registry.downloadJobs.get(jobId);
  if (job && DOWNLOAD_TERMINAL.has(job.state)) {
    job.updated_at = Date.now() / 1000;
  }
  registry.downloadCleanup();
}

async function runPoolDownloadJob(opts: {
  deps: SkillsRouteDeps;
  registry: SkillsTaskRegistry;
  jobId: string;
  body: DownloadBody;
  targets: DownloadTarget[];
  cancelFlag: CancelFlag;
}): Promise<void> {
  const { deps, registry, jobId, body, targets, cancelFlag } = opts;
  try {
    const result = await downloadPoolSkill(deps, body, {
      targets,
      cancelFlag,
    });
    downloadJobSetState(registry, jobId, "completed", { result });
  } catch (exc) {
    if (exc instanceof SkillImportCancelled) {
      downloadJobSetState(registry, jobId, "cancelled");
    } else if (exc instanceof HttpError) {
      downloadJobSetState(registry, jobId, "failed", {
        error: String(
          isRecord(exc.detailValue)
            ? JSON.stringify(exc.detailValue)
            : exc.detailValue,
        ),
        result: isRecord(exc.detailValue) ? exc.detailValue : null,
      });
    } else if (exc instanceof SkillScanError) {
      downloadJobSetState(registry, jobId, "failed", {
        error: exc.message,
        result: scanErrorPayload(exc),
      });
    } else {
      downloadJobSetState(registry, jobId, "failed", {
        error: exc instanceof Error ? exc.message : String(exc),
      });
    }
  } finally {
    downloadJobFinishRuntime(registry, jobId);
  }
}

// --- Route helpers ---

function workingDirOf(deps: SkillsRouteDeps): string {
  return deps.workingDir ?? resolveWorkingDir();
}

function validateTags(tags: string[]): string[] {
  if (tags.length > MAX_TAGS) {
    throw new HttpError(422, `At most ${MAX_TAGS} tags allowed`);
  }
  const cleaned: string[] = [];
  for (const t of tags) {
    const value = String(t).trim().slice(0, MAX_TAG_LENGTH);
    if (value) cleaned.push(value);
  }
  return cleaned;
}

async function readArrayBody(req: Request): Promise<string[]> {
  try {
    const value = (await req.json()) as unknown;
    if (Array.isArray(value)) return value.map((v) => String(v));
  } catch {
    // fall through
  }
  return [];
}

function badRequest(exc: unknown): Response {
  if (exc instanceof SkillScanError) return scanErrorResponse(exc);
  if (exc instanceof Error) return detail(exc.message, 400);
  return detail(String(exc), 400);
}

function parseDownloadBody(body: JsonRecord): DownloadBody {
  const targetsRaw = Array.isArray(body["targets"]) ? body["targets"] : [];
  return {
    skillName: String(body["skill_name"] ?? ""),
    targets: targetsRaw.map((t) => ({
      workspace_id: isRecord(t) ? String(t["workspace_id"] ?? "") : String(t),
    })),
    allWorkspaces: body["all_workspaces"] === true,
    overwrite: body["overwrite"] === true,
    previewOnly: body["preview_only"] === true,
  };
}

function builtinSpec(item: JsonRecord): JsonRecord {
  return {
    name: String(item["name"] ?? ""),
    description: String(item["description"] ?? ""),
    version_text: String(item["version_text"] ?? ""),
    current_version_text: String(item["current_version_text"] ?? ""),
    current_source: String(item["current_source"] ?? ""),
    current_language: String(item["current_language"] ?? ""),
    available_languages: strList(item["available_languages"]),
    languages: isRecord(item["languages"]) ? item["languages"] : {},
    status: String(item["status"] ?? ""),
  };
}

function removedSpec(item: JsonRecord): JsonRecord {
  return {
    name: String(item["name"] ?? ""),
    description: String(item["description"] ?? ""),
    current_version_text: String(item["current_version_text"] ?? ""),
    current_source: String(item["current_source"] ?? ""),
  };
}

export async function handleSkillsRoute(
  req: Request,
  deps: SkillsRouteDeps,
  pathname: string,
): Promise<Response | null> {
  if (deps.hubFetch) setHubFetch(deps.hubFetch);
  const workingDir = workingDirOf(deps);
  const method = req.method;
  const url = new URL(req.url);
  const rest =
    pathname === "/api/skills"
      ? ""
      : pathname.startsWith("/api/skills/")
        ? pathname.slice("/api/skills".length)
        : null;
  if (rest === null) return null;
  const segments = rest.split("/").filter((s) => s.length > 0);
  const seg = (i: number): string => decodeURIComponent(segments[i] ?? "");
  const registry: SkillsTaskRegistry = getRegistry();
  const reload = (agentId: string) => deps.onAgentReload?.(agentId);

  try {
    // --- AI optimize stream (skills_stream.py, mounted at /api) ---
    if (pathname === "/api/skills/ai/optimize/stream" && method === "POST") {
      return handleAiOptimize(req, deps);
    }

    // --- Workspace skill list / refresh ---
    if (segments.length === 0 && method === "GET") {
      const ctx = await agentCtx(req, workingDir);
      if (ctx instanceof Response) return ctx;
      return json(buildWorkspaceSkillSpecs(ctx.workspaceDir));
    }
    if (segments.length === 1 && seg(0) === "refresh" && method === "POST") {
      const ctx = await agentCtx(req, workingDir);
      if (ctx instanceof Response) return ctx;
      reconcileWorkspaceManifest(ctx.workspaceDir);
      return json(buildWorkspaceSkillSpecs(ctx.workspaceDir));
    }

    // --- Hub search ---
    if (
      segments.length === 2 &&
      seg(0) === "hub" &&
      seg(1) === "search" &&
      method === "GET"
    ) {
      const q = url.searchParams.get("q") ?? "";
      const limitRaw = Number(url.searchParams.get("limit") ?? "20");
      const limit = Number.isFinite(limitRaw) ? Math.trunc(limitRaw) : 20;
      const results = await searchHubSkills(q, { limit });
      return json(
        results.map((item) => ({
          slug: item.slug,
          name: item.name,
          description: item.description,
          version: item.version,
          source_url: item.sourceUrl,
          author: item.author,
          icon_url: item.iconUrl,
        })),
      );
    }

    // --- Workspace summaries ---
    if (segments.length === 1 && seg(0) === "workspaces" && method === "GET") {
      return json(
        listWorkspaces(workingDir).map((workspace) => ({
          agent_id: workspace.agent_id,
          agent_name: workspace.agent_name ?? "",
          skill_names: listWorkspaceSkillNames(workspace.workspace_dir),
        })),
      );
    }

    // --- Hub install tasks ---
    if (
      segments.length === 3 &&
      seg(0) === "hub" &&
      seg(1) === "install" &&
      seg(2) === "start" &&
      method === "POST"
    ) {
      const ctx = await agentCtx(req, workingDir);
      if (ctx instanceof Response) return ctx;
      const body = await readJsonBody(req);
      const task: HubInstallTask = {
        task_id: randomUUID(),
        bundle_url: String(body["bundle_url"] ?? ""),
        version: String(body["version"] ?? ""),
        enable: body["enable"] !== false,
        status: "pending",
        error: null,
        result: null,
        created_at: Date.now() / 1000,
        updated_at: Date.now() / 1000,
      };
      const cancelFlag: CancelFlag = { cancelled: false };
      registry.hubCleanup();
      registry.hubTasks.set(task.task_id, task);
      registry.hubCancel.set(task.task_id, cancelFlag);
      registry.hubRuntime.add(task.task_id);
      void runHubInstallTask({
        registry,
        taskId: task.task_id,
        workspaceDir: ctx.workspaceDir,
        body: {
          bundleUrl: task.bundle_url,
          providerKey:
            typeof body["provider_key"] === "string"
              ? (body["provider_key"] as string)
              : null,
          version: task.version,
          enable: task.enable,
          targetName: String(body["target_name"] ?? ""),
        },
        cancelFlag,
      });
      return json(taskView(task));
    }
    if (
      segments.length === 4 &&
      seg(0) === "hub" &&
      seg(1) === "install" &&
      seg(2) === "status" &&
      method === "GET"
    ) {
      registry.hubCleanup();
      const task = registry.hubTasks.get(seg(3));
      if (!task) return detail("install task not found", 404);
      return json(taskView(task));
    }
    if (
      segments.length === 4 &&
      seg(0) === "hub" &&
      seg(1) === "install" &&
      seg(2) === "cancel" &&
      method === "POST"
    ) {
      const taskId = seg(3);
      const task = registry.hubTasks.get(taskId);
      if (!task) return detail("install task not found", 404);
      if (HUB_TERMINAL.has(task.status)) {
        return json({ task_id: taskId, status: task.status });
      }
      const flag = registry.hubCancel.get(taskId);
      if (flag) flag.cancelled = true;
      task.status = "cancelled";
      task.updated_at = Date.now() / 1000;
      return json({ task_id: taskId, status: "cancelled" });
    }

    // --- Pool list / refresh / builtin sources & notice ---
    if (segments.length === 1 && seg(0) === "pool" && method === "GET") {
      return json(buildPoolSkillSpecs(workingDir));
    }
    if (
      segments.length === 2 &&
      seg(0) === "pool" &&
      seg(1) === "refresh" &&
      method === "POST"
    ) {
      const result = refreshPoolAutomation(workingDir);
      await postPoolAutomationInbox(deps, result);
      return json(buildPoolSkillSpecs(workingDir));
    }
    if (
      segments.length === 2 &&
      seg(0) === "pool" &&
      seg(1) === "builtin-sources" &&
      method === "GET"
    ) {
      return json(
        listBuiltinImportCandidates(workingDir).map((item) =>
          builtinSpec(item as unknown as JsonRecord),
        ),
      );
    }
    if (
      segments.length === 2 &&
      seg(0) === "pool" &&
      seg(1) === "builtin-notice" &&
      method === "GET"
    ) {
      const notice = getPoolBuiltinUpdateNotice(workingDir);
      const items = (key: string): JsonRecord[] =>
        Array.isArray(notice[key])
          ? (notice[key] as JsonRecord[]).filter(isRecord)
          : [];
      return json({
        fingerprint: String(notice["fingerprint"] ?? ""),
        has_updates: notice["has_updates"] === true,
        total_changes: Number(notice["total_changes"] ?? 0) || 0,
        actionable_skill_names: strList(
          notice["actionable_skill_names"],
        ).filter((s) => s),
        added: items("added").map(builtinSpec),
        missing: items("missing").map(builtinSpec),
        updated: items("updated").map(builtinSpec),
        removed: items("removed").map(removedSpec),
      });
    }

    // --- Workspace create ---
    if (segments.length === 0 && method === "POST") {
      const ctx = await agentCtx(req, workingDir);
      if (ctx instanceof Response) return ctx;
      const body = await readJsonBody(req);
      let created: string | null;
      try {
        created = new SkillService(ctx.workspaceDir).createSkill(
          String(body["name"] ?? ""),
          String(body["content"] ?? ""),
          {
            references: isRecord(body["references"])
              ? body["references"]
              : null,
            scripts: isRecord(body["scripts"]) ? body["scripts"] : null,
            config: isRecord(body["config"]) ? body["config"] : null,
            enable: body["enable"] !== false,
          },
        );
      } catch (exc) {
        return badRequest(exc);
      }
      if (!created) {
        return detailObject(
          {
            reason: "conflict",
            suggested_name: suggestConflictName(String(body["name"] ?? "")),
          },
          409,
        );
      }
      if (body["enable"] !== false) reload(ctx.agentId);
      return json({ created: true, name: created });
    }

    // --- Workspace zip upload ---
    if (segments.length === 1 && seg(0) === "upload" && method === "POST") {
      return handleZipUpload(req, deps, {
        pool: false,
        followAutoSync: false,
      });
    }

    // --- Pool create / save / zip / import / upload ---
    if (
      segments.length === 2 &&
      seg(0) === "pool" &&
      seg(1) === "create" &&
      method === "POST"
    ) {
      const body = await readJsonBody(req);
      let created: string | null;
      try {
        created = poolService(deps).createSkill(
          String(body["name"] ?? ""),
          String(body["content"] ?? ""),
          {
            references: isRecord(body["references"])
              ? body["references"]
              : null,
            scripts: isRecord(body["scripts"]) ? body["scripts"] : null,
            config: isRecord(body["config"]) ? body["config"] : null,
          },
        );
      } catch (exc) {
        return badRequest(exc);
      }
      if (!created) {
        return detailObject(
          {
            reason: "conflict",
            suggested_name: suggestConflictName(String(body["name"] ?? "")),
          },
          409,
        );
      }
      return json({ created: true, name: created });
    }
    if (
      segments.length === 2 &&
      seg(0) === "pool" &&
      seg(1) === "save" &&
      method === "PUT"
    ) {
      const body = await readJsonBody(req);
      let result: JsonRecord;
      try {
        result = poolService(deps).savePoolSkill({
          skillName:
            String(body["source_name"] ?? "") || String(body["name"] ?? ""),
          targetName: String(body["name"] ?? ""),
          content: String(body["content"] ?? ""),
          config: isRecord(body["config"]) ? body["config"] : null,
          overwrite: body["overwrite"] === true,
        });
      } catch (exc) {
        return badRequest(exc);
      }
      if (result["success"] !== true) {
        const status = result["reason"] === "not_found" ? 404 : 409;
        return detailObject(result, status);
      }
      await followAutoSync(
        deps,
        typeof result["name"] === "string" ? result["name"] : null,
      );
      return json(result);
    }
    if (
      segments.length === 2 &&
      seg(0) === "pool" &&
      seg(1) === "upload-zip" &&
      method === "POST"
    ) {
      return handleZipUpload(req, deps, {
        pool: true,
        followAutoSync: true,
      });
    }
    if (
      segments.length === 2 &&
      seg(0) === "pool" &&
      seg(1) === "import" &&
      method === "POST"
    ) {
      const body = await readJsonBody(req);
      let result: Awaited<ReturnType<typeof importPoolSkillFromHub>>;
      try {
        result = await importPoolSkillFromHub({
          bundleUrl: String(body["bundle_url"] ?? ""),
          providerKey:
            typeof body["provider_key"] === "string"
              ? (body["provider_key"] as string)
              : null,
          version: String(body["version"] ?? ""),
          targetName: String(body["target_name"] ?? ""),
          workingDir,
        });
      } catch (exc) {
        if (exc instanceof SkillScanError) return scanErrorResponse(exc);
        if (exc instanceof SkillConflictError) {
          return detailObject(exc.detail, 409);
        }
        if (exc instanceof Error && exc.name === "RuntimeError") {
          return detail(exc.message, 409);
        }
        return badRequest(exc);
      }
      await followAutoSync(deps, result.name);
      return json({
        installed: true,
        name: result.name,
        enabled: false,
        source_url: result.sourceUrl,
        installed_from: result.installedFrom,
        installation_origin: result.installationOrigin,
      });
    }
    if (
      segments.length === 2 &&
      seg(0) === "pool" &&
      seg(1) === "upload" &&
      method === "POST"
    ) {
      const body = await readJsonBody(req);
      const workspaceDir = workspaceDirForAgent(
        String(body["workspace_id"] ?? ""),
        workingDir,
      );
      let result: JsonRecord;
      try {
        result = poolService(deps).uploadFromWorkspace(
          workspaceDir,
          String(body["skill_name"] ?? ""),
          {
            overwrite: body["overwrite"] === true,
            previewOnly: body["preview_only"] === true,
          },
        );
      } catch (exc) {
        return badRequest(exc);
      }
      if (result["success"] !== true) {
        const status = result["reason"] === "not_found" ? 404 : 409;
        return detailObject(result, status);
      }
      if (body["preview_only"] !== true) {
        await followAutoSync(
          deps,
          typeof result["name"] === "string" ? result["name"] : null,
        );
      }
      return json(result);
    }

    const poolDownloadShift = await handlePoolDownloadRoutes(
      req,
      deps,
      segments,
      seg,
    );
    if (poolDownloadShift) return poolDownloadShift;

    const poolSkillResponse = await handlePoolSkillRoutes(
      req,
      deps,
      segments,
      seg,
    );
    if (poolSkillResponse) return poolSkillResponse;

    const workspaceSkillResponse = await handleWorkspaceSkillRoutes(
      req,
      deps,
      segments,
      seg,
    );
    if (workspaceSkillResponse) return workspaceSkillResponse;

    return null;
  } catch (exc) {
    if (exc instanceof HttpError) return exc.toResponse();
    throw exc;
  }
}

function taskView(task: HubInstallTask): JsonRecord {
  return {
    task_id: task.task_id,
    bundle_url: task.bundle_url,
    version: task.version,
    enable: task.enable,
    status: task.status,
    error: task.error,
    result: task.result,
    created_at: task.created_at,
    updated_at: task.updated_at,
  };
}

let sharedRegistry: SkillsTaskRegistry | null = null;
function getRegistry(): SkillsTaskRegistry {
  if (sharedRegistry === null) sharedRegistry = new SkillsTaskRegistry();
  return sharedRegistry;
}

export function resetSkillsRoutesForTests(): void {
  sharedRegistry = new SkillsTaskRegistry();
}

async function handleZipUpload(
  req: Request,
  deps: SkillsRouteDeps,
  opts: { pool: boolean; followAutoSync: boolean },
): Promise<Response> {
  const workingDir = workingDirOf(deps);
  let form: Awaited<ReturnType<Request["formData"]>>;
  try {
    form = await req.formData();
  } catch {
    return detail("file is required", 400);
  }
  const fileEntry = form.get("file");
  if (!(fileEntry instanceof File)) return detail("file is required", 400);
  const url = new URL(req.url);
  const enableRaw = url.searchParams.get("enable");
  const enable =
    enableRaw === null ? true : enableRaw === "true" || enableRaw === "1";
  const targetName = url.searchParams.get("target_name") ?? "";
  const renameMapRaw = url.searchParams.get("rename_map") ?? "";
  let data: Uint8Array;
  let renameMap: Record<string, string> | null;
  try {
    data = await readValidatedZipUpload(fileEntry);
    renameMap = parseRenameMap(renameMapRaw);
  } catch (exc) {
    if (exc instanceof HttpError) return exc.toResponse();
    throw exc;
  }
  let ctx: AgentCtx | null = null;
  if (!opts.pool) {
    const resolved = await agentCtx(req, workingDir);
    if (resolved instanceof Response) return resolved;
    ctx = resolved;
  }
  let result: JsonRecord;
  try {
    if (opts.pool) {
      result = await poolService(deps).importFromZip({
        data,
        targetName: targetName || null,
        renameMap,
      });
    } else {
      result = await new SkillService(
        (ctx as AgentCtx).workspaceDir,
      ).importFromZip({
        data,
        enable,
        targetName: targetName || null,
        renameMap,
      });
    }
  } catch (exc) {
    return badRequest(exc);
  }
  if (
    Array.isArray(result["conflicts"]) &&
    (result["conflicts"] as unknown[]).length > 0
  ) {
    return detailObject(result, 409);
  }
  if (!opts.pool) {
    if (enable && Number(result["count"] ?? 0) > 0 && ctx) {
      deps.onAgentReload?.(ctx.agentId);
    }
  } else if (opts.followAutoSync) {
    await followAutoSync(deps);
  }
  return json(result);
}

function jobView(job: PoolDownloadJobInternal): JsonRecord {
  return {
    job_id: job.job_id,
    state: job.state,
    error: job.error,
    result: job.result,
  };
}

async function handlePoolDownloadRoutes(
  req: Request,
  deps: SkillsRouteDeps,
  segments: string[],
  seg: (i: number) => string,
): Promise<Response | null> {
  const method = req.method;
  const registry = getRegistry();
  // POST /pool/download (sync)
  if (
    segments.length === 2 &&
    seg(0) === "pool" &&
    seg(1) === "download" &&
    method === "POST"
  ) {
    const body = parseDownloadBody(await readJsonBody(req));
    try {
      const result = await downloadPoolSkill(deps, body);
      return json(result);
    } catch (exc) {
      if (exc instanceof SkillScanError) return scanErrorResponse(exc);
      if (exc instanceof HttpError) return exc.toResponse();
      throw exc;
    }
  }
  // POST /pool/downloads (async job, 202)
  if (
    segments.length === 2 &&
    seg(0) === "pool" &&
    seg(1) === "downloads" &&
    method === "POST"
  ) {
    const body = parseDownloadBody(await readJsonBody(req));
    const workingDir = workingDirOf(deps);
    const targets = resolveDownloadTargets(body, workingDir);
    if (targets.length === 0) {
      return detail("No workspace targets provided", 400);
    }
    const job: PoolDownloadJobInternal = {
      job_id: randomUUID(),
      skill_name: body.skillName,
      workspace_ids: targets.map((t) => t.workspace_id),
      state: "running",
      error: null,
      result: null,
      created_at: Date.now() / 1000,
      updated_at: Date.now() / 1000,
    };
    const cancelFlag: CancelFlag = { cancelled: false };
    registry.downloadCleanup();
    registry.downloadJobs.set(job.job_id, job);
    registry.downloadCancel.set(job.job_id, cancelFlag);
    registry.downloadRuntime.add(job.job_id);
    void runPoolDownloadJob({
      deps,
      registry,
      jobId: job.job_id,
      body,
      targets,
      cancelFlag,
    });
    return json(jobView(job), 202);
  }
  // GET /pool/downloads/{job_id}
  if (
    segments.length === 3 &&
    seg(0) === "pool" &&
    seg(1) === "downloads" &&
    method === "GET"
  ) {
    registry.downloadCleanup();
    const job = registry.downloadJobs.get(seg(2));
    if (!job) return detail("download job not found", 404);
    return json(jobView(job));
  }
  // DELETE /pool/downloads/{job_id} (cancel)
  if (
    segments.length === 3 &&
    seg(0) === "pool" &&
    seg(1) === "downloads" &&
    method === "DELETE"
  ) {
    const jobId = seg(2);
    const job = registry.downloadJobs.get(jobId);
    if (!job) return detail("download job not found", 404);
    if (DOWNLOAD_TERMINAL.has(job.state)) return json(jobView(job));
    const flag = registry.downloadCancel.get(jobId);
    if (flag) flag.cancelled = true;
    job.state = "cancelling";
    job.updated_at = Date.now() / 1000;
    return json(jobView(job));
  }
  return null;
}

async function handlePoolSkillRoutes(
  req: Request,
  deps: SkillsRouteDeps,
  segments: string[],
  seg: (i: number) => string,
): Promise<Response | null> {
  const method = req.method;
  const workingDir = workingDirOf(deps);
  if (segments.length < 2 || seg(0) !== "pool") return null;
  const skillName = seg(1);

  // /pool/{skill_name}/config
  if (segments.length === 3 && seg(2) === "config") {
    if (method === "GET") {
      const manifest = readSkillPoolManifest(workingDir);
      const entriesRaw = manifest["skills"];
      const entry = isRecord(entriesRaw) ? entriesRaw[skillName] : undefined;
      if (entry === undefined || entry === null) {
        return detail("Pool skill not found", 404);
      }
      const cfg = isRecord(entry) ? entry["config"] : undefined;
      return json({ config: cfg ?? {} });
    }
    if (method === "PUT") {
      const body = await readJsonBody(req);
      const config = isRecord(body["config"]) ? body["config"] : {};
      const updated = mutatePoolManifest((payload) => {
        const entry = skillsOf(payload)[skillName];
        if (entry === undefined || entry === null) return false;
        (entry as JsonRecord)["config"] = { ...config };
        return true;
      }, workingDir);
      if (!updated) return detail("Pool skill not found", 404);
      return json({ updated: true });
    }
    if (method === "DELETE") {
      const updated = mutatePoolManifest((payload) => {
        const entry = skillsOf(payload)[skillName];
        if (entry === undefined || entry === null) return false;
        delete (entry as JsonRecord)["config"];
        return true;
      }, workingDir);
      if (!updated) return detail("Pool skill not found", 404);
      return json({ cleared: true });
    }
    return null;
  }

  // /pool/import-builtin
  if (
    segments.length === 2 &&
    skillName === "import-builtin" &&
    method === "POST"
  ) {
    const body = await readJsonBody(req);
    const importsRaw = Array.isArray(body["imports"]) ? body["imports"] : [];
    const skillNames = Array.isArray(body["skill_names"])
      ? (body["skill_names"] as unknown[]).map(String)
      : [];
    const overwriteConflicts = body["overwrite_conflicts"] === true;
    const imports: JsonRecord[] =
      importsRaw.length > 0
        ? importsRaw.filter(isRecord).map((item) => ({
            skill_name: String(item["skill_name"] ?? ""),
            language: String(item["language"] ?? ""),
          }))
        : skillNames.map((name) => ({ skill_name: name }));
    const result = importBuiltinSkills(imports, {
      overwriteConflicts,
      workingDir,
    }) as unknown as JsonRecord;
    if (
      Array.isArray(result["conflicts"]) &&
      (result["conflicts"] as unknown[]).length > 0 &&
      !overwriteConflicts
    ) {
      return detailObject(result, 409);
    }
    await followAutoSync(deps);
    return json(result);
  }

  // /pool/{skill_name}/update-builtin
  if (
    segments.length === 3 &&
    seg(2) === "update-builtin" &&
    method === "POST"
  ) {
    let language: string;
    try {
      const body = await readJsonBody(req);
      language = String(body["language"] ?? "");
    } catch {
      language = "";
    }
    if (language && !BUILTIN_SKILL_LANGUAGES.includes(language)) {
      return detail(
        `Invalid language '${language}', must be one of ${BUILTIN_SKILL_LANGUAGES.join(",")}`,
        400,
      );
    }
    let result: JsonRecord;
    try {
      result = updateSingleBuiltin(skillName, {
        language: language || null,
        workingDir,
      }) as unknown as JsonRecord;
    } catch (exc) {
      return badRequest(exc);
    }
    await followAutoSync(deps);
    return json(result);
  }

  // /pool/{skill_name}/tags
  if (segments.length === 3 && seg(2) === "tags" && method === "PUT") {
    let tags: string[];
    try {
      tags = validateTags(await readArrayBody(req));
    } catch (exc) {
      if (exc instanceof HttpError) return exc.toResponse();
      throw exc;
    }
    const updated = poolService(deps).setPoolSkillTags(skillName, tags);
    if (!updated) return detail("Pool skill not found", 404);
    return json({ updated: true, tags });
  }

  // /pool/{skill_name}/auto-update (deprecated) + /auto-sync
  if (
    segments.length === 3 &&
    (seg(2) === "auto-sync" || seg(2) === "auto-update") &&
    method === "PUT"
  ) {
    const body = await readJsonBody(req);
    const enabled = body["enabled"] === true;
    const targets = Array.isArray(body["targets"])
      ? (body["targets"] as unknown[]).map(String)
      : null;
    const result = poolService(deps).setSkillAutoSync({
      name: skillName,
      enabled,
      targets,
    });
    if (result === null) return detail("Pool skill not found", 404);
    await postAutoSyncInbox(deps, result);
    return json({ updated: true, enabled, targets });
  }

  // /pool/{skill_name}/automation
  if (segments.length === 3 && seg(2) === "automation" && method === "PUT") {
    const body = await readJsonBody(req);
    const builtinSet = "auto_update" in body;
    if (
      builtinSet &&
      (body["auto_update"] === null || body["auto_update"] === undefined)
    ) {
      return detail("auto_update must be true or false", 422);
    }
    const autoSync = isRecord(body["auto_sync"]) ? body["auto_sync"] : null;
    if (!builtinSet && autoSync === null) {
      return detail("At least one automation setting is required", 422);
    }
    const targetsProvided = autoSync !== null && "targets" in autoSync;
    const result = poolService(deps).setSkillAutomation(skillName, {
      autoUpdate: builtinSet ? body["auto_update"] === true : null,
      autoSyncEnabled: autoSync ? autoSync["enabled"] === true : null,
      ...(targetsProvided && autoSync
        ? {
            autoSyncTargets: Array.isArray(autoSync["targets"])
              ? (autoSync["targets"] as unknown[]).map(String)
              : null,
          }
        : {}),
    });
    if (result["success"] !== true) {
      const reason = result["reason"];
      if (reason === "not_found") return detail("Pool skill not found", 404);
      if (reason === "not_builtin") {
        return detail("Auto Update is only supported for builtin skills", 400);
      }
      return detail("Invalid automation", 400);
    }
    await postPoolAutomationInbox(
      deps,
      isRecord(result["automation"]) ? result["automation"] : null,
    );
    return json({
      updated: true,
      auto_update: Boolean(result["auto_update"]),
      auto_sync: isRecord(result["auto_sync"]) ? result["auto_sync"] : {},
      automation: isRecord(result["automation"]) ? result["automation"] : {},
    });
  }

  // /pool/{skill_name} detail / delete
  if (segments.length === 2 && method === "GET") {
    const detailData = buildPoolSkillDetail(skillName, workingDir);
    if (detailData === null) return detail("Pool skill not found", 404);
    return json(detailData);
  }
  if (segments.length === 2 && method === "DELETE") {
    const deleted = poolService(deps).deleteSkill(skillName);
    if (!deleted) {
      return detail("Skill pool entry cannot be deleted", 409);
    }
    return json({ deleted: true });
  }

  // /pool/batch-delete
  if (
    segments.length === 2 &&
    skillName === "batch-delete" &&
    method === "POST"
  ) {
    const skills = await readArrayBody(req);
    const service = poolService(deps);
    const results: JsonRecord = {};
    for (const name of skills) {
      try {
        const deleted = service.deleteSkill(name);
        results[name] = {
          success: deleted,
          reason: deleted ? null : "delete_failed",
        };
      } catch (exc) {
        results[name] = {
          success: false,
          reason: exc instanceof Error ? exc.message : String(exc),
        };
      }
    }
    return json({ results });
  }
  return null;
}

async function handleWorkspaceSkillRoutes(
  req: Request,
  deps: SkillsRouteDeps,
  segments: string[],
  seg: (i: number) => string,
): Promise<Response | null> {
  const method = req.method;
  const workingDir = workingDirOf(deps);
  const reload = (agentId: string) => deps.onAgentReload?.(agentId);

  // /batch-delete
  if (segments.length === 1 && seg(0) === "batch-delete" && method === "POST") {
    const ctx = await agentCtx(req, workingDir);
    if (ctx instanceof Response) return ctx;
    const skills = await readArrayBody(req);
    const service = new SkillService(ctx.workspaceDir);
    const results: JsonRecord = {};
    for (const skillName of skills) {
      try {
        service.disableSkill(skillName);
        const deleted = service.deleteSkill(skillName);
        results[skillName] = {
          success: deleted,
          reason: deleted ? null : "delete_failed",
        };
      } catch (exc) {
        results[skillName] = {
          success: false,
          reason: exc instanceof Error ? exc.message : String(exc),
        };
      }
    }
    return json({ results });
  }
  // /batch-disable
  if (
    segments.length === 1 &&
    seg(0) === "batch-disable" &&
    method === "POST"
  ) {
    const ctx = await agentCtx(req, workingDir);
    if (ctx instanceof Response) return ctx;
    const skills = await readArrayBody(req);
    const service = new SkillService(ctx.workspaceDir);
    const results: JsonRecord = {};
    for (const skill of skills) results[skill] = service.disableSkill(skill);
    if (
      Object.values(results).some((r) => isRecord(r) && r["success"] === true)
    ) {
      reload(ctx.agentId);
    }
    return json({ results });
  }
  // /batch-enable
  if (segments.length === 1 && seg(0) === "batch-enable" && method === "POST") {
    const ctx = await agentCtx(req, workingDir);
    if (ctx instanceof Response) return ctx;
    const skills = await readArrayBody(req);
    const service = new SkillService(ctx.workspaceDir);
    const results: JsonRecord = {};
    for (const skill of skills) {
      try {
        results[skill] = service.enableSkill(skill);
      } catch (exc) {
        if (exc instanceof SkillScanError) {
          results[skill] = {
            success: false,
            reason: "security_scan_failed",
            detail: scanErrorPayload(exc),
          };
        } else {
          throw exc;
        }
      }
    }
    if (
      Object.values(results).some((r) => isRecord(r) && r["success"] === true)
    ) {
      reload(ctx.agentId);
    }
    return json({ results });
  }

  // PUT /save
  if (segments.length === 1 && seg(0) === "save" && method === "PUT") {
    const ctx = await agentCtx(req, workingDir);
    if (ctx instanceof Response) return ctx;
    const body = await readJsonBody(req);
    const sourceName = String(body["source_name"] ?? "");
    let result: JsonRecord;
    try {
      result = new SkillService(ctx.workspaceDir).saveSkill({
        skillName: sourceName || String(body["name"] ?? ""),
        content: String(body["content"] ?? ""),
        targetName: sourceName ? String(body["name"] ?? "") : null,
        config: isRecord(body["config"]) ? body["config"] : null,
        overwrite: body["overwrite"] === true,
      });
    } catch (exc) {
      return badRequest(exc);
    }
    if (result["success"] !== true) {
      if (result["reason"] === "conflict") return detailObject(result, 409);
      return detail("Skill not found", 404);
    }
    if (result["mode"] !== "noop") reload(ctx.agentId);
    return json(result);
  }

  if (segments.length < 1) return null;
  const skillName = seg(0);

  // POST /{skill_name}/disable | /enable
  if (segments.length === 2 && seg(1) === "disable" && method === "POST") {
    const ctx = await agentCtx(req, workingDir);
    if (ctx instanceof Response) return ctx;
    const result = new SkillService(ctx.workspaceDir).disableSkill(skillName);
    if (result["success"] !== true) return detail("Skill not found", 404);
    reload(ctx.agentId);
    return json({ disabled: true, ...result });
  }
  if (segments.length === 2 && seg(1) === "enable" && method === "POST") {
    const ctx = await agentCtx(req, workingDir);
    if (ctx instanceof Response) return ctx;
    let result: JsonRecord;
    try {
      result = new SkillService(ctx.workspaceDir).enableSkill(skillName);
    } catch (exc) {
      if (exc instanceof SkillScanError) return scanErrorResponse(exc);
      throw exc;
    }
    if (result["success"] !== true) {
      return detail(
        typeof result["reason"] === "string"
          ? result["reason"]
          : "Skill not found",
        404,
      );
    }
    reload(ctx.agentId);
    return json({ enabled: true, ...result });
  }

  // GET /{skill_name}
  if (segments.length === 1 && method === "GET") {
    const ctx = await agentCtx(req, workingDir);
    if (ctx instanceof Response) return ctx;
    const detailData = buildWorkspaceSkillDetail(ctx.workspaceDir, skillName);
    if (detailData === null) return detail("Skill not found", 404);
    return json(detailData);
  }
  // DELETE /{skill_name}
  if (segments.length === 1 && method === "DELETE") {
    const ctx = await agentCtx(req, workingDir);
    if (ctx instanceof Response) return ctx;
    const service = new SkillService(ctx.workspaceDir);
    service.disableSkill(skillName);
    const deleted = service.deleteSkill(skillName);
    if (!deleted) {
      return detail("Only disabled workspace skills can be deleted", 409);
    }
    return json({ deleted: true });
  }

  // GET /{skill_name}/files/{file_path...}
  if (segments.length >= 3 && seg(1) === "files" && method === "GET") {
    const ctx = await agentCtx(req, workingDir);
    if (ctx instanceof Response) return ctx;
    const filePath = segments
      .slice(2)
      .map((s) => decodeURIComponent(s))
      .join("/");
    const content = new SkillService(ctx.workspaceDir).loadSkillFile(
      skillName,
      filePath,
    );
    if (content === null) return detail("File not found", 404);
    return json({ content });
  }

  // PUT /{skill_name}/channels | /preload | /tags
  if (segments.length === 2 && seg(1) === "channels" && method === "PUT") {
    const ctx = await agentCtx(req, workingDir);
    if (ctx instanceof Response) return ctx;
    const channels = await readArrayBody(req);
    const updated = new SkillService(ctx.workspaceDir).setSkillChannels(
      skillName,
      channels,
    );
    if (!updated) return detail("Skill not found", 404);
    reload(ctx.agentId);
    return json({ updated: true, channels });
  }
  if (segments.length === 2 && seg(1) === "preload" && method === "PUT") {
    const ctx = await agentCtx(req, workingDir);
    if (ctx instanceof Response) return ctx;
    const body = await readJsonBody(req);
    const preload = body["preload"] === true;
    const updated = new SkillService(ctx.workspaceDir).setSkillPreload(
      skillName,
      preload,
    );
    if (!updated) return detail("Skill not found", 404);
    reload(ctx.agentId);
    return json({ updated: true, preload });
  }
  if (segments.length === 2 && seg(1) === "tags" && method === "PUT") {
    let tags: string[];
    try {
      tags = validateTags(await readArrayBody(req));
    } catch (exc) {
      if (exc instanceof HttpError) return exc.toResponse();
      throw exc;
    }
    const ctx = await agentCtx(req, workingDir);
    if (ctx instanceof Response) return ctx;
    const updated = new SkillService(ctx.workspaceDir).setSkillTags(
      skillName,
      tags,
    );
    if (!updated) return detail("Skill not found", 404);
    return json({ updated: true, tags });
  }

  // /{skill_name}/config
  if (segments.length === 2 && seg(1) === "config") {
    const ctx = await agentCtx(req, workingDir);
    if (ctx instanceof Response) return ctx;
    const manifestPath = getWorkspaceSkillManifestPath(ctx.workspaceDir);
    if (method === "GET") {
      const manifest = readSkillManifest(ctx.workspaceDir);
      const entriesRaw = manifest["skills"];
      const entry = isRecord(entriesRaw) ? entriesRaw[skillName] : undefined;
      if (entry === undefined || entry === null) {
        return detail("Skill not found", 404);
      }
      const cfg = isRecord(entry) ? entry["config"] : undefined;
      return json({ config: cfg ?? {} });
    }
    if (method === "PUT") {
      const body = await readJsonBody(req);
      const config = isRecord(body["config"]) ? body["config"] : {};
      const updated = mutateJson(
        manifestPath,
        defaultWorkspaceManifest(),
        (payload) => {
          const entry = skillsOf(payload)[skillName];
          if (entry === undefined || entry === null) return false;
          (entry as JsonRecord)["config"] = { ...config };
          return true;
        },
      );
      if (!updated) return detail("Skill not found", 404);
      return json({ updated: true });
    }
    if (method === "DELETE") {
      const updated = mutateJson(
        manifestPath,
        defaultWorkspaceManifest(),
        (payload) => {
          const entry = skillsOf(payload)[skillName];
          if (entry === undefined || entry === null) return false;
          delete (entry as JsonRecord)["config"];
          return true;
        },
      );
      if (!updated) return detail("Skill not found", 404);
      return json({ cleared: true });
    }
    return null;
  }
  return null;
}

// --- AI optimize stream (skills_stream.py) ---

const AI_OPTIMIZE_SYSTEM_PROMPTS: Record<string, string> = {
  en: `You are an AI skill optimization expert. Please optimize the following skill content.

## Output Format Requirements
Output the skill content directly. Do NOT use code block markers (like \`\`\`yaml or \`\`\`). Do NOT add any explanations.

## Optimization Rules
1. Keep the frontmatter structure (--- enclosed header section)
2. name field: lowercase with underscores
3. description field: clear and concise, no more than 80 characters
4. Body content: use Markdown format, well-structured
5. Total length: keep within 500 characters

## Example Output
---
name: weather_query
description: Query weather info for a city, returns temperature, humidity, wind
---

## Features
Query real-time weather data.

## Usage
User inputs city name, returns weather information.

---
Please optimize this skill:`,
  zh: `你是AI技能优化专家。请优化以下技能内容。

## 输出格式要求
直接输出技能内容，禁止使用代码块标记（如 \`\`\`yaml 或 \`\`\`），禁止添加任何解释说明。

## 优化规则
1. 保持frontmatter结构（--- 包围的头部区域）
2. name字段：英文小写下划线命名
3. description字段：简洁清晰，不超过80字
4. 正文用Markdown格式，结构清晰
5. 总长度控制在500字以内

## 示例输出
---
name: weather_query
description: 查询指定城市天气信息，返回温度、湿度、风力等数据
---

## 功能
查询实时天气数据。

## 使用
输入城市名，返回天气信息。

---
请优化此技能:`,
};

async function handleAiOptimize(
  req: Request,
  deps: SkillsRouteDeps,
): Promise<Response> {
  const body = await readJsonBody(req).catch(() => ({}) as JsonRecord);
  const content = String(body["content"] ?? "");
  const language = String(body["language"] ?? "en");
  const stream = deps.optimizeStream ?? null;
  const encoder = new TextEncoder();
  const sse = (data: JsonRecord): Uint8Array =>
    encoder.encode(`data: ${JSON.stringify(data)}\n\n`);
  const readable = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        if (stream === null) {
          controller.enqueue(
            sse({
              error: "No AI model configured. Please configure in Settings.",
            }),
          );
          controller.close();
          return;
        }
        const systemPrompt =
          AI_OPTIMIZE_SYSTEM_PROMPTS[language] ??
          AI_OPTIMIZE_SYSTEM_PROMPTS["en"]!;
        let accumulated = "";
        for await (const text of stream(systemPrompt, content)) {
          if (text === null) {
            controller.enqueue(
              sse({
                error: "No AI model configured. Please configure in Settings.",
              }),
            );
            controller.close();
            return;
          }
          if (text && text.length > accumulated.length) {
            const delta = text.slice(accumulated.length);
            accumulated = text;
            controller.enqueue(sse({ text: delta }));
          }
        }
        controller.enqueue(sse({ done: true }));
      } catch (exc) {
        controller.enqueue(
          sse({
            error: `Failed to optimize skill: ${exc instanceof Error ? exc.message : String(exc)}`,
          }),
        );
      }
      controller.close();
    },
  });
  return new Response(readable, {
    status: 200,
    headers: {
      "content-type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
