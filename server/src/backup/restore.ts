// Port of backup/_ops/restore.py and restore_helpers.py. Restore
// stages every directory target next to its destination, commits
// them with the safe-swap protocol, then fixes config profiles.
// Agent stop/preload orchestration lives in orchestration.ts so
// this stays pure file work.
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { expandHome } from "../config/agent-config.ts";
import {
  configPath,
  loadRootConfig,
  saveRootConfig,
} from "../config/root-config.ts";
import { configuredHistoryDbPath, validateHistoryDatabase } from "./history.ts";
import {
  BackupRequestError,
  BackupValidationError,
  normalizeMeta,
  type BackupMeta,
  type RestoreBackupRequest,
} from "./models.ts";
import {
  cleanupStaleRestoreArtifacts,
  commitTmp,
  discardTmp,
  extractToTmp,
} from "./safe-swap.ts";
import { resolveSignatureAction, signTrustedBackup } from "./signing.ts";
import {
  PREFIX_CONFIG,
  PREFIX_SECRETS,
  PREFIX_SKILL_POOL,
  PREFIX_WORKSPACES,
  findZipPath,
} from "./storage.ts";
import {
  entryBytesByName,
  readCentralDirectory,
  type ZipEntryInfo,
} from "./zip.ts";
export const LOCAL_PROTECTED_CONFIG_KEYS = ["security", "mcp"] as const;
const SUPPORTED_BACKUP_VERSIONS = new Set(["1"]);
export interface RestoreDeps {
  workingDir: string;
  backupDir: string;
  secretDir: string;
  skillPoolDir: string;
  onSecretsCommitted?: () => void;
  processLock?: { acquire: () => void; release: () => void };
}
export function resolvePreserveFlag(
  req: RestoreBackupRequest,
  meta: BackupMeta,
): boolean {
  if (req.preserve_local_protected_config !== null) {
    return req.preserve_local_protected_config;
  }
  return meta.accepted_via_trust === true;
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function overlayLocalKeys(
  backupCfg: Record<string, unknown>,
  currentCfg: Record<string, unknown>,
): Record<string, unknown> {
  const merged = structuredClone(backupCfg) as Record<string, unknown>;
  for (const key of LOCAL_PROTECTED_CONFIG_KEYS) {
    if (key in currentCfg) merged[key] = structuredClone(currentCfg[key]);
    else delete merged[key];
  }
  return merged;
}
export function collectWorkspaceAgentsFromEntries(
  entries: ZipEntryInfo[],
): Set<string> {
  const agents = new Set<string>();
  for (const entry of entries) {
    if (entry.isDir || !entry.name.startsWith(PREFIX_WORKSPACES)) continue;
    const segments = entry.name.split("/");
    if (segments.length >= 4) agents.add(segments[2]!);
  }
  return agents;
}
export function resolveWorkspaceDst(opts: {
  aid: string;
  ref: { workspace_dir?: string } | null;
  defaultWorkspaceDir: string | null;
  workingDir: string;
}): { dst: string; isNew: boolean } {
  if (opts.ref) {
    const dst = expandHome(String(opts.ref.workspace_dir ?? ""));
    if (existsSync(dst)) return { dst: resolve(dst), isNew: false };
  }
  const dst = opts.defaultWorkspaceDir
    ? join(expandHome(opts.defaultWorkspaceDir), opts.aid)
    : join(opts.workingDir, "workspaces", opts.aid);
  return { dst: resolve(dst), isNew: opts.ref === null };
}
export function rewriteAgentWorkspaceDir(dst: string, aid: string): void {
  const agentJsonPath = join(dst, "agent.json");
  if (!existsSync(agentJsonPath)) return;
  const tmpPath = agentJsonPath + ".tmp";
  try {
    const data = JSON.parse(readFileSync(agentJsonPath, "utf8")) as Record<
      string,
      unknown
    >;
    data.workspace_dir = dst;
    writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf8");
    renameSync(tmpPath, agentJsonPath);
    console.debug(`Rewrote workspace_dir in agent.json for agent '${aid}'`);
  } catch (exc) {
    try {
      unlinkSync(tmpPath);
    } catch {
      void 0;
    }
    console.warn(
      `Failed to rewrite workspace_dir in agent.json for agent '${aid}': ${String(exc)}`,
    );
  }
}
function formatStamp(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
}
export async function handleMasterKeyConflict(opts: {
  zipPath: string;
  entries: ZipEntryInfo[];
  backupDir: string;
  secretDir: string;
  bakDir?: string;
}): Promise<string | null> {
  const entryName = `${PREFIX_SECRETS}.master_key`;
  const currentPath = join(opts.secretDir, ".master_key");
  if (!existsSync(currentPath)) return null;
  if (!opts.entries.some((entry) => entry.name === entryName)) return null;
  const backupBytes = await entryBytesByName(opts.zipPath, entryName);
  if (backupBytes === null) return null;
  const currentBytes = readFileSync(currentPath);
  if (Buffer.from(backupBytes).equals(currentBytes)) return null;
  const bakDir = opts.bakDir ?? join(opts.backupDir, "_pre_restore_keys");
  const bak = join(bakDir, `${formatStamp(new Date())}.master_key.bak`);
  try {
    mkdirSync(bakDir, { recursive: true });
    copyFileSync(currentPath, bak);
    return bak;
  } catch {
    console.error("Failed to back up current master_key before restore");
    return null;
  }
}
async function readMetaOrMissing(
  zipPath: string,
  backupId: string,
): Promise<BackupMeta> {
  const bytes = await entryBytesByName(zipPath, "meta.json");
  if (bytes === null) throw new Error(`Backup not found: ${backupId}`);
  return normalizeMeta(
    JSON.parse(Buffer.from(bytes).toString("utf8")) as unknown,
  );
}
function validateVersion(meta: BackupMeta): void {
  if (!SUPPORTED_BACKUP_VERSIONS.has(meta.version)) {
    throw new BackupRequestError(
      `Unsupported backup version: '${meta.version}'. Supported versions: ['1']`,
    );
  }
}
export async function preflightRestore(opts: {
  deps: RestoreDeps;
  backupId: string;
  req: RestoreBackupRequest;
}): Promise<BackupMeta> {
  const zp = await findZipPath(opts.deps.backupDir, opts.backupId);
  if (!zp) throw new Error(`Backup not found: ${opts.backupId}`);
  const entries = await readCentralDirectory(zp);
  const meta = await readMetaOrMissing(zp, opts.backupId);
  await resolveSignatureAction({
    zipPath: zp,
    entries,
    meta,
    backupId: opts.backupId,
    trustMode: opts.req.trust_mode,
    operation: "Restoring",
    backupDir: opts.deps.backupDir,
  });
  validateVersion(meta);
  return meta;
}
function zipHasPrefix(entries: ZipEntryInfo[], prefix: string): boolean {
  return entries.some((entry) => !entry.isDir && entry.name.startsWith(prefix));
}
type ProfileMap = Record<
  string,
  { workspace_dir?: string; [key: string]: unknown }
>;
async function loadProfiles(workingDir: string): Promise<{
  root: Awaited<ReturnType<typeof loadRootConfig>>;
  profiles: ProfileMap;
}> {
  const root = await loadRootConfig(configPath(workingDir));
  const profiles = (root.agents.profiles ?? {}) as ProfileMap;
  return { root, profiles };
}
function planAgentDestinations(opts: {
  agentIds: string[];
  wsAgents: Set<string>;
  profiles: ProfileMap;
  req: RestoreBackupRequest;
  workingDir: string;
}): Map<string, { dst: string; isNew: boolean }> {
  const restoreSet = new Set(opts.agentIds);
  const otherPaths = new Set<string>();
  for (const [aid, ref] of Object.entries(opts.profiles)) {
    if (restoreSet.has(aid)) continue;
    if (typeof ref.workspace_dir === "string") {
      otherPaths.add(resolve(expandHome(ref.workspace_dir)));
    }
  }
  const dstMap = new Map<string, { dst: string; isNew: boolean }>();
  const seen = new Map<string, string>();
  for (const aid of opts.agentIds) {
    if (!opts.wsAgents.has(aid)) continue;
    const ref = opts.profiles[aid] ?? null;
    const { dst, isNew } = resolveWorkspaceDst({
      aid,
      ref,
      defaultWorkspaceDir: opts.req.default_workspace_dir,
      workingDir: opts.workingDir,
    });
    const previous = seen.get(dst);
    if (previous !== undefined) {
      throw new BackupRequestError(
        `Agent destination conflict: both '${previous}' and '${aid}' would restore to ${dst}. Ensure agent_ids are unique and have distinct workspaces.`,
      );
    }
    seen.set(dst, aid);
    if (isNew && otherPaths.has(dst)) {
      throw new BackupRequestError(
        `New agent '${aid}' destination ${dst} is already used by an existing agent that is not part of this restore. Provide a different default_workspace_dir to avoid overwriting it.`,
      );
    }
    dstMap.set(aid, { dst, isNew });
  }
  return dstMap;
}
function hardenSecretDir(secretDir: string): void {
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const stat = statSync(path);
      if (stat.isDirectory()) {
        walk(path);
        chmodSync(path, 0o700);
      } else if (stat.isFile()) {
        chmodSync(path, 0o600);
      }
    }
  };
  chmodSync(secretDir, 0o700);
  walk(secretDir);
}
function mergeProfilesInto(opts: {
  backupCfg: Record<string, unknown>;
  currentCfg: Record<string, unknown>;
  restoreAids: Set<string>;
}): Record<string, unknown> {
  const merged = structuredClone(opts.backupCfg) as Record<string, unknown>;
  const backupAgents = isRecord(opts.backupCfg.agents)
    ? opts.backupCfg.agents
    : {};
  const backupProfiles = isRecord(backupAgents.profiles)
    ? backupAgents.profiles
    : {};
  const currentAgents = isRecord(opts.currentCfg.agents)
    ? opts.currentCfg.agents
    : {};
  const currentProfiles = isRecord(currentAgents.profiles)
    ? currentAgents.profiles
    : {};
  const mergedProfiles: Record<string, unknown> = structuredClone(
    currentProfiles,
  ) as Record<string, unknown>;
  for (const aid of opts.restoreAids) {
    if (aid in backupProfiles) {
      mergedProfiles[aid] = structuredClone(backupProfiles[aid]);
    }
  }
  const agents = isRecord(merged.agents)
    ? (merged.agents as Record<string, unknown>)
    : {};
  agents.profiles = mergedProfiles;
  merged.agents = agents;
  return merged;
}
async function stageGlobalConfig(opts: {
  zipPath: string;
  entries: ZipEntryInfo[];
  req: RestoreBackupRequest;
  meta: BackupMeta;
  restoreAids: Set<string>;
  workingDir: string;
}): Promise<string | null> {
  if (!opts.req.include_global_config) return null;
  if (!opts.entries.some((entry) => entry.name === PREFIX_CONFIG)) {
    console.warn(
      "include_global_config=True requested but backup contains no config.json; skipping",
    );
    return null;
  }
  const dest = join(opts.workingDir, "config.json");
  mkdirSync(dirname(dest), { recursive: true });
  const tmp = dest + ".tmp";
  try {
    const preserve = resolvePreserveFlag(opts.req, opts.meta);
    if (opts.req.mode === "full" && !preserve) {
      const bytes = await entryBytesByName(opts.zipPath, PREFIX_CONFIG);
      if (bytes === null) throw new Error("backup config missing");
      writeFileSync(tmp, bytes);
    } else {
      const bytes = await entryBytesByName(opts.zipPath, PREFIX_CONFIG);
      if (bytes === null) throw new Error("backup config missing");
      const backupCfg = JSON.parse(
        Buffer.from(bytes).toString("utf8"),
      ) as Record<string, unknown>;
      let currentCfg: Record<string, unknown> = {};
      try {
        currentCfg = JSON.parse(readFileSync(dest, "utf8")) as Record<
          string,
          unknown
        >;
      } catch {
        currentCfg = {};
      }
      let merged: Record<string, unknown>;
      if (opts.req.mode === "full") {
        merged = backupCfg;
      } else {
        merged = mergeProfilesInto({
          backupCfg,
          currentCfg,
          restoreAids: opts.restoreAids,
        });
      }
      if (preserve) merged = overlayLocalKeys(merged, currentCfg);
      writeFileSync(tmp, JSON.stringify(merged, null, 2), "utf8");
    }
    return tmp;
  } catch (exc) {
    try {
      unlinkSync(tmp);
    } catch {
      void 0;
    }
    throw exc;
  }
}
async function restoreSyncLocked(opts: {
  deps: RestoreDeps;
  backupId: string;
  req: RestoreBackupRequest;
}): Promise<BackupMeta> {
  const { deps, backupId, req } = opts;
  const zp = await findZipPath(deps.backupDir, backupId);
  if (!zp) throw new Error(`Backup not found: ${backupId}`);
  let entries = await readCentralDirectory(zp);
  let meta = await readMetaOrMissing(zp, backupId);
  const signatureAction = await resolveSignatureAction({
    zipPath: zp,
    entries,
    meta,
    backupId,
    trustMode: req.trust_mode,
    operation: "Restoring",
    backupDir: deps.backupDir,
  });
  validateVersion(meta);
  if (signatureAction === "sign_trusted") {
    await signTrustedBackup({
      srcZip: zp,
      meta,
      backupDir: deps.backupDir,
    });
  }
  entries = await readCentralDirectory(zp);
  meta = await readMetaOrMissing(zp, backupId);
  await resolveSignatureAction({
    zipPath: zp,
    entries,
    meta,
    backupId,
    trustMode: null,
    operation: "Restoring",
    backupDir: deps.backupDir,
  });
  validateVersion(meta);
  const agentIds = req.include_agents ? [...new Set(req.agent_ids)] : [];
  const wsAgents = req.include_agents
    ? collectWorkspaceAgentsFromEntries(entries)
    : new Set<string>();
  const restoreAids = new Set(agentIds.filter((aid) => wsAgents.has(aid)));
  const { profiles } = await loadProfiles(deps.workingDir);
  const planned = planAgentDestinations({
    agentIds,
    wsAgents,
    profiles,
    req,
    workingDir: deps.workingDir,
  });
  const stagedDirs: string[] = [];
  const dstMap = new Map<string, string>();
  const newAids: string[] = [];
  let stagedConfigTmp: string | null = null;
  try {
    stagedConfigTmp = await stageGlobalConfig({
      zipPath: zp,
      entries,
      req,
      meta,
      restoreAids,
      workingDir: deps.workingDir,
    });
    if (req.include_secrets && zipHasPrefix(entries, PREFIX_SECRETS)) {
      const bakPath = await handleMasterKeyConflict({
        zipPath: zp,
        entries,
        backupDir: deps.backupDir,
        secretDir: deps.secretDir,
      });
      if (bakPath !== null) {
        console.warn(`master_key differs; old key preserved at ${bakPath}`);
      }
      cleanupStaleRestoreArtifacts(deps.secretDir);
      const staged = await extractToTmp({
        zipPath: zp,
        entries,
        prefix: PREFIX_SECRETS,
        dst: deps.secretDir,
        zipSlipBase: deps.secretDir,
        dirMode: 0o700,
      });
      try {
        hardenSecretDir(staged);
        if (existsSync(deps.secretDir)) {
          chmodSync(deps.secretDir, 0o700);
        }
      } catch (exc) {
        discardTmp(deps.secretDir);
        throw exc;
      }
      stagedDirs.push(deps.secretDir);
    } else if (req.include_secrets) {
      console.warn(
        "include_secrets=True but backup contains no secrets entries; skipping to avoid wiping existing secrets.",
      );
    }
    if (req.include_skill_pool && zipHasPrefix(entries, PREFIX_SKILL_POOL)) {
      cleanupStaleRestoreArtifacts(deps.skillPoolDir);
      await extractToTmp({
        zipPath: zp,
        entries,
        prefix: PREFIX_SKILL_POOL,
        dst: deps.skillPoolDir,
        zipSlipBase: deps.skillPoolDir,
      });
      stagedDirs.push(deps.skillPoolDir);
    } else if (req.include_skill_pool) {
      console.warn(
        "include_skill_pool=True but backup contains no skill pool entries; skipping to avoid wiping existing skill pool.",
      );
    }
    for (const aid of agentIds) {
      if (!wsAgents.has(aid)) {
        console.warn(`Agent '${aid}' not found in backup, skipping`);
        continue;
      }
      const plannedEntry = planned.get(aid)!;
      const prefix = `${PREFIX_WORKSPACES}${aid}/`;
      if (!zipHasPrefix(entries, prefix)) {
        console.warn(
          `Agent '${aid}' has no files in backup; skipping to avoid wiping existing workspace.`,
        );
        continue;
      }
      const { dst, isNew } = plannedEntry;
      cleanupStaleRestoreArtifacts(dst);
      const stagedWorkspace = await extractToTmp({
        zipPath: zp,
        entries,
        prefix,
        dst,
      });
      void stagedWorkspace;
      try {
        const historyDb = configuredHistoryDbPath(dst + ".restore_tmp");
        const stagedResolved = resolve(dst + ".restore_tmp");
        const rel = historyDb.startsWith(stagedResolved + "/")
          ? historyDb.slice(stagedResolved.length + 1)
          : null;
        if (historyDb !== stagedResolved && rel === null) {
          throw new Error("Archived history must remain inside the workspace");
        }
      } catch (exc) {
        discardTmp(dst);
        throw new BackupValidationError(
          "history_database_path_invalid",
          `Agent '${aid}' history database path is invalid: ${String(exc)}`,
          { agent_id: aid, error: String(exc) },
        );
      }
      const stagedHistory = join(
        dst + ".restore_tmp",
        relativeHistoryName(dst + ".restore_tmp"),
      );
      if (existsSync(stagedHistory)) {
        try {
          validateHistoryDatabase(stagedHistory, { checkIntegrity: true });
        } catch (exc) {
          discardTmp(dst);
          throw new BackupValidationError(
            "history_database_invalid",
            `Agent '${aid}' history database failed restore validation: ${String(exc)}`,
            { agent_id: aid, path: stagedHistory, error: String(exc) },
          );
        }
      }
      try {
        writeFileSync(
          join(dst + ".restore_tmp", ".scroll-migration-pending"),
          "",
        );
      } catch {
        void 0;
      }
      stagedDirs.push(dst);
      dstMap.set(aid, dst);
      if (isNew) newAids.push(aid);
    }
  } catch (exc) {
    for (const dir of stagedDirs) discardTmp(dir);
    if (stagedConfigTmp !== null) {
      try {
        unlinkSync(stagedConfigTmp);
      } catch {
        void 0;
      }
    }
    throw exc;
  }
  if (stagedConfigTmp !== null) {
    renameSync(stagedConfigTmp, join(deps.workingDir, "config.json"));
  }
  const committed: string[] = [];
  try {
    for (const dir of stagedDirs) {
      commitTmp(dir);
      committed.push(dir);
    }
  } catch (exc) {
    for (const dir of stagedDirs) {
      if (!committed.includes(dir)) discardTmp(dir);
    }
    throw exc;
  }
  if (committed.includes(deps.secretDir)) {
    deps.onSecretsCommitted?.();
  }
  for (const [aid, dst] of dstMap) rewriteAgentWorkspaceDir(dst, aid);
  const { root } = await loadProfiles(deps.workingDir);
  const rootProfiles = root.agents.profiles as ProfileMap;
  for (const aid of newAids) {
    if (!(aid in rootProfiles)) {
      rootProfiles[aid] = { id: aid, workspace_dir: dstMap.get(aid)! };
    }
  }
  for (const [aid, dst] of dstMap) {
    const ref = rootProfiles[aid];
    if (ref) ref.workspace_dir = dst;
  }
  if (dstMap.size > 0) {
    await saveRootConfig(configPath(deps.workingDir), root);
  }
  console.log(
    `Restore complete: backup_id=${backupId} restored_agents=${[...dstMap.keys()].join(", ")}`,
  );
  return meta;
}
function relativeHistoryName(stagedWorkspace: string): string {
  const historyDb = configuredHistoryDbPath(stagedWorkspace);
  const rel = historyDb.slice(resolve(stagedWorkspace).length + 1);
  return rel;
}
export async function restoreBackup(opts: {
  deps: RestoreDeps;
  backupId: string;
  req: RestoreBackupRequest;
}): Promise<BackupMeta> {
  const lock = opts.deps.processLock;
  if (lock) {
    lock.acquire();
    try {
      return await restoreSyncLocked(opts);
    } finally {
      lock.release();
    }
  }
  return restoreSyncLocked(opts);
}
export async function backupContainsGlobalConfig(
  deps: RestoreDeps,
  backupId: string,
): Promise<boolean> {
  const zp = await findZipPath(deps.backupDir, backupId);
  if (!zp) return false;
  try {
    const entries = await readCentralDirectory(zp);
    return entries.some((entry) => entry.name === PREFIX_CONFIG);
  } catch {
    return false;
  }
}
