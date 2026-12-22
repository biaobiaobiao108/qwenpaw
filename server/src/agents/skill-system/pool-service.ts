// Port of agents/skill_system/pool_service.py: shared skill-pool lifecycle
// service. Python guards automation runs with a threading lock; every TS
// path here is synchronous on one thread, so the lock is a no-op.

import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { SkillsError } from "./models.ts";
import type { SkillInfo } from "./models.ts";
import { validatedOrigin } from "./installation-origin.ts";
import { writeTextAtomicSync } from "../tools/file-io.ts";
import {
  buildImportConflict,
  buildSkillMetadata,
  computeSkillMdHash,
  copyPoolSkillAutomation,
  copySkillDir,
  defaultWorkspaceManifest,
  ensureNotCancelled,
  expandUser,
  extractZipSkills,
  getPoolSkillManifestPath,
  getSkillPoolDir,
  getWorkspaceIdentity,
  getWorkspaceSkillManifestPath,
  getWorkspaceSkillsDir,
  importSkillDir,
  installStagedSkillDir,
  isIgnoredSkillEntry,
  isPoolBuiltinEntry,
  isPrimaryPoolSkillDir,
  mutateJson,
  mutatePoolManifest,
  normalizeSkillDirName,
  readJson,
  readPoolSkillAutomation,
  readSkillFromDir,
  readSkillManifest,
  readSkillPoolManifest,
  readTextFileWithEncodingFallback,
  resolvePoolSkillDir,
  safeSkillDir,
  scanSkillDirOrRaise,
  stagedSkillDir,
  suggestConflictName,
  validateSkillContent,
  writePoolSkillAutomation,
  writeSkillToDir,
} from "./store.ts";
import type { JsonRecord, PoolSkillAutomation } from "./store.ts";
import {
  autoUpdateBuiltinSkills,
  ensureSkillPoolInitialized,
  listWorkspaces,
  reconcilePoolManifest,
  refreshPackagedBuiltinRegistry,
} from "./registry.ts";
import { resolveWorkingDir } from "../../config/root-config.ts";

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function skillsOf(payload: JsonRecord): JsonRecord {
  const skills = payload["skills"];
  if (!isRecord(skills)) {
    payload["skills"] = {};
    return payload["skills"] as JsonRecord;
  }
  return skills;
}

function entryOf(payload: JsonRecord, name: string): JsonRecord | null {
  const entry = skillsOf(payload)[name];
  return isRecord(entry) ? entry : null;
}

// Single source of truth for the pool skill entry shape.
function registerPoolSkillEntry(
  payload: JsonRecord,
  skillName: string,
  skillDir: string,
  opts: {
    source?: string;
    protected?: boolean;
    installedFrom?: string;
    installationOrigin?: JsonRecord | null;
    config?: JsonRecord | null;
    tags?: unknown;
    preserveFrom?: JsonRecord | null;
    workingDir: string;
  },
): void {
  const source = opts.source ?? "customized";
  const protectedFlag = opts.protected ?? false;
  const installedFrom = opts.installedFrom ?? "";
  const installationOrigin = opts.installationOrigin ?? null;
  const config = opts.config ?? null;
  const tags = opts.tags ?? null;
  const skills = skillsOf(payload);
  let preserveFrom: JsonRecord;
  if (opts.preserveFrom === null || opts.preserveFrom === undefined) {
    const current = skills[skillName];
    preserveFrom = isRecord(current) ? current : {};
  } else {
    preserveFrom = opts.preserveFrom;
  }
  const entry = buildSkillMetadata(skillName, skillDir, {
    source,
    protected: protectedFlag,
  });
  entry["external"] = !isPrimaryPoolSkillDir(skillDir, opts.workingDir);
  entry["installation_origin"] = validatedOrigin(
    installationOrigin !== null
      ? installationOrigin
      : preserveFrom["installation_origin"],
  );
  const installedFromFinal =
    installedFrom || String(preserveFrom["installed_from"] ?? "");
  if (installedFromFinal) entry["installed_from"] = installedFromFinal;
  if (config !== null) {
    entry["config"] = { ...config };
  } else if ("config" in preserveFrom) {
    entry["config"] = preserveFrom["config"];
  }
  if (tags !== null && tags !== undefined) {
    entry["tags"] = tags;
  } else if (
    preserveFrom["tags"] !== undefined &&
    preserveFrom["tags"] !== null
  ) {
    entry["tags"] = preserveFrom["tags"];
  }
  if (source === "builtin") {
    const builtinLanguage = String(preserveFrom["builtin_language"] ?? "")
      .trim()
      .toLowerCase();
    if (builtinLanguage) entry["builtin_language"] = builtinLanguage;
    const builtinSourceName = String(
      preserveFrom["builtin_source_name"] ?? "",
    ).trim();
    if (builtinSourceName) entry["builtin_source_name"] = builtinSourceName;
  }
  copyPoolSkillAutomation(preserveFrom, entry);
  skills[skillName] = entry;
}

export interface PoolServiceOpts {
  workingDir?: string;
}

export class SkillPoolService {
  readonly workingDir: string;
  constructor(opts: PoolServiceOpts = {}) {
    this.workingDir = opts.workingDir ?? resolveWorkingDir();
    ensureSkillPoolInitialized(this.workingDir);
  }

  private poolDir(): string {
    return getSkillPoolDir(this.workingDir);
  }

  private poolManifest(): JsonRecord {
    return readSkillPoolManifest(this.workingDir);
  }

  private mutatePool<T>(fn: (payload: JsonRecord) => T): T {
    return mutatePoolManifest(fn, this.workingDir);
  }

  listAllSkills(): SkillInfo[] {
    const manifest = this.poolManifest();
    const poolDir = this.poolDir();
    const skills = skillsOf(manifest);
    const out: SkillInfo[] = [];
    for (const skillName of Object.keys(skills).sort()) {
      const entryRaw = skills[skillName];
      const entry: JsonRecord = isRecord(entryRaw) ? entryRaw : {};
      const skillDir =
        resolvePoolSkillDir(skillName, this.workingDir) ??
        join(poolDir, skillName);
      const sourceValue = entry["source"];
      const source =
        sourceValue === undefined || sourceValue === null
          ? "customized"
          : String(sourceValue);
      const skill = readSkillFromDir(skillDir, source);
      if (skill !== null) {
        skill.installationOrigin = validatedOrigin(
          entry["installation_origin"],
        );
        out.push(skill);
      }
    }
    return out;
  }

  createSkill(
    name: string,
    content: string,
    opts: {
      references?: JsonRecord | null;
      scripts?: JsonRecord | null;
      extraFiles?: JsonRecord | null;
      config?: JsonRecord | null;
      installedFrom?: string;
      installationOrigin?: JsonRecord | null;
    } = {},
  ): string | null {
    validateSkillContent(content);
    const skillName = normalizeSkillDirName(name);
    const poolDir = this.poolDir();
    const skillDir = safeSkillDir(poolDir, skillName);
    const manifest = this.poolManifest();
    const manifestSkills = manifest["skills"];
    const existing = isRecord(manifestSkills)
      ? manifestSkills[skillName]
      : undefined;
    if (existing !== undefined && existing !== null) return null;
    if (existsSync(skillDir)) return null;
    stagedSkillDir(skillName, (stagedDir) => {
      writeSkillToDir(
        stagedDir,
        content,
        opts.references ?? null,
        opts.scripts ?? null,
        opts.extraFiles ?? null,
      );
      scanSkillDirOrRaise(stagedDir, skillName);
      copySkillDir(stagedDir, skillDir);
    });
    try {
      this.mutatePool((payload) => {
        registerPoolSkillEntry(payload, skillName, skillDir, {
          source: "customized",
          installedFrom: opts.installedFrom ?? "",
          installationOrigin: opts.installationOrigin ?? null,
          config: opts.config ?? null,
          preserveFrom: {},
          workingDir: this.workingDir,
        });
      });
    } catch {
      try {
        if (existsSync(skillDir)) {
          rmSync(skillDir, { recursive: true, force: true });
        }
      } catch (cleanupExc) {
        throw new SkillsError(
          "Skill pool files were created, but manifest update failed and rollback cleanup also failed.",
          {
            skill_name: skillName,
            manifest_path: getPoolSkillManifestPath(this.workingDir),
            cleanup_error: String(cleanupExc),
          },
        );
      }
      throw new SkillsError(
        "Skill pool manifest update failed after file creation. File changes were rolled back.",
        {
          skill_name: skillName,
          manifest_path: getPoolSkillManifestPath(this.workingDir),
        },
      );
    }
    return skillName;
  }

  async importFromZip(opts: {
    data: Uint8Array;
    targetName?: string | null;
    renameMap?: Record<string, string> | null;
  }): Promise<JsonRecord> {
    const targetName = opts.targetName ?? null;
    const renameMap = opts.renameMap ?? null;
    const poolDir = this.poolDir();
    const [tmpDir, foundRaw] = await extractZipSkills(opts.data);
    try {
      let found: Array<[string, string]> = [...foundRaw];
      const renames: Record<string, string> = renameMap ?? {};
      const normalizedTarget = String(targetName ?? "").trim();
      if (normalizedTarget) {
        const resolved = normalizeSkillDirName(normalizedTarget);
        if (found.length !== 1) {
          throw new SkillsError(
            "target_name is only supported for single-skill zip imports",
          );
        }
        found = [[found[0]![0], resolved]];
      }
      found = found.map(
        ([dir, name]) =>
          [dir, normalizeSkillDirName(renames[name] ?? name)] as [
            string,
            string,
          ],
      );
      const manifest = this.poolManifest();
      const manifestSkillsRaw = manifest["skills"];
      const manifestSkills: JsonRecord = isRecord(manifestSkillsRaw)
        ? manifestSkillsRaw
        : {};
      const existingPoolNames = new Set(Object.keys(manifestSkills));
      if (existsSync(poolDir)) {
        for (const entry of readdirNames(poolDir)) {
          if (!isIgnoredSkillEntry(entry.name) && entry.isDir) {
            existingPoolNames.add(entry.name);
          }
        }
      }
      for (const [skillDir, skillName] of found) {
        validateSkillContent(
          new TextDecoder("utf-8", { fatal: true }).decode(
            readFileSync(join(skillDir, "SKILL.md")),
          ),
        );
        scanSkillDirOrRaise(skillDir, skillName);
      }
      const conflicts: JsonRecord[] = [];
      const planned: Array<[string, string]> = [];
      const seenNames = new Set<string>();
      for (const [skillDir, skillName] of found) {
        if (seenNames.has(skillName)) {
          conflicts.push(buildImportConflict(skillName, existingPoolNames));
          continue;
        }
        seenNames.add(skillName);
        const existing = manifestSkills[skillName];
        const occupied =
          (existing !== undefined && existing !== null) ||
          existsSync(join(poolDir, skillName));
        if (occupied) {
          conflicts.push(buildImportConflict(skillName, existingPoolNames));
          continue;
        }
        planned.push([skillDir, skillName]);
      }
      if (conflicts.length > 0) {
        return { imported: [], count: 0, conflicts };
      }
      const imported: string[] = [];
      for (const [skillDir, skillName] of planned) {
        if (importSkillDir(skillDir, poolDir, skillName)) {
          imported.push(skillName);
        }
      }
      if (imported.length > 0) {
        this.mutatePool((payload) => {
          for (const name of imported) {
            registerPoolSkillEntry(payload, name, join(poolDir, name), {
              source: "customized",
              installedFrom: "zip",
              preserveFrom: {},
              workingDir: this.workingDir,
            });
          }
        });
      }
      return { imported, count: imported.length, conflicts };
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  deleteSkill(name: string): boolean {
    let skillName: string;
    try {
      skillName = normalizeSkillDirName(name);
    } catch (exc) {
      if (!(exc instanceof SkillsError)) throw exc;
      return false;
    }
    const manifest = this.poolManifest();
    const manifestSkills = manifest["skills"];
    const entry = isRecord(manifestSkills)
      ? manifestSkills[skillName]
      : undefined;
    if (entry === undefined || entry === null) return false;
    const skillDir =
      resolvePoolSkillDir(skillName, this.workingDir) ??
      safeSkillDir(this.poolDir(), skillName);
    if (existsSync(skillDir)) {
      rmSync(skillDir, { recursive: true, force: true });
    }
    try {
      this.mutatePool((payload) => {
        delete skillsOf(payload)[skillName];
      });
    } catch {
      throw new SkillsError(
        "Skill pool files were deleted, but manifest update failed.",
        {
          skill_name: skillName,
          manifest_path: getPoolSkillManifestPath(this.workingDir),
        },
      );
    }
    return true;
  }

  setPoolSkillTags(name: string, tags: string[] | null): boolean {
    let skillName: string;
    try {
      skillName = normalizeSkillDirName(name);
    } catch (exc) {
      if (!(exc instanceof SkillsError)) throw exc;
      return false;
    }
    const normalized = tags && tags.length > 0 ? tags : [];
    return this.mutatePool((payload) => {
      const entry = entryOf(payload, skillName);
      if (entry === null) return false;
      entry["tags"] = normalized;
      return true;
    });
  }

  private configureSkillAutomation(
    name: string,
    opts: {
      autoUpdate?: boolean | null;
      autoSyncEnabled?: boolean | null;
      // undefined preserves the stored targets (Python _PRESERVE_TARGETS).
      autoSyncTargets?: string[] | null;
    },
  ): JsonRecord {
    const autoUpdate = opts.autoUpdate ?? null;
    const autoSyncEnabled = opts.autoSyncEnabled ?? null;
    const hasTargets = opts.autoSyncTargets !== undefined;
    let skillName: string;
    try {
      skillName = normalizeSkillDirName(name);
    } catch (exc) {
      if (!(exc instanceof SkillsError)) throw exc;
      return { success: false, reason: "not_found" };
    }
    const poolSkillsRaw = this.poolManifest()["skills"];
    const poolSkills: JsonRecord = isRecord(poolSkillsRaw) ? poolSkillsRaw : {};
    const currentEntry = poolSkills[skillName];
    if (!isRecord(currentEntry)) {
      return { success: false, reason: "not_found" };
    }
    if (autoUpdate !== null && !isPoolBuiltinEntry(currentEntry)) {
      return { success: false, reason: "not_builtin" };
    }
    let normalizedTargets: string[] | null = null;
    if (hasTargets) {
      const seen = new Set<string>();
      for (const target of opts.autoSyncTargets ?? []) {
        const cleaned = String(target).trim();
        if (cleaned && !seen.has(cleaned)) seen.add(cleaned);
      }
      normalizedTargets = [...seen];
    }
    const configured = this.mutatePool((payload) => {
      const entry = entryOf(payload, skillName);
      if (entry === null) return false;
      let settings: PoolSkillAutomation = readPoolSkillAutomation(entry);
      if (autoUpdate !== null) {
        if (!isPoolBuiltinEntry(entry)) return false;
        settings = { ...settings, autoUpdate: Boolean(autoUpdate) };
      }
      let syncChanged = false;
      if (autoSyncEnabled !== null) {
        const nextEnabled = Boolean(autoSyncEnabled);
        syncChanged = settings.autoSync !== nextEnabled;
        settings = { ...settings, autoSync: nextEnabled };
      }
      if (hasTargets) {
        const nextTargets =
          normalizedTargets && normalizedTargets.length > 0
            ? normalizedTargets
            : null;
        const sameTargets =
          JSON.stringify(settings.autoSyncTargets) ===
          JSON.stringify(nextTargets);
        syncChanged = syncChanged || !sameTargets;
        settings = { ...settings, autoSyncTargets: nextTargets };
      }
      if (settings.autoSync && syncChanged) {
        settings = { ...settings, autoSyncSyncedHash: "" };
      }
      writePoolSkillAutomation(entry, settings);
      return {
        skill_name: skillName,
        auto_update: settings.autoUpdate,
        auto_sync: {
          enabled: settings.autoSync,
          targets: settings.autoSyncTargets
            ? [...settings.autoSyncTargets]
            : null,
        },
      };
    });
    if (!isRecord(configured)) {
      return { success: false, reason: "not_found" };
    }
    return { success: true, ...configured };
  }

  setSkillAutoSync(opts: {
    name: string;
    enabled: boolean;
    targets: string[] | null;
  }): JsonRecord | null {
    const configured = this.configureSkillAutomation(opts.name, {
      autoSyncEnabled: opts.enabled,
      autoSyncTargets: opts.targets,
    });
    if (configured["success"] !== true) return null;
    if (opts.enabled) {
      return runPoolAutoSyncUnlocked(
        String(configured["skill_name"]),
        this.workingDir,
        this,
      );
    }
    return { synced: [], failed: [], checked: 0 };
  }

  setSkillAutomation(
    name: string,
    opts: {
      autoUpdate?: boolean | null;
      autoSyncEnabled?: boolean | null;
      autoSyncTargets?: string[] | null;
    } = {},
  ): JsonRecord {
    const configured = this.configureSkillAutomation(name, opts);
    if (configured["success"] !== true) return configured;
    let automation = emptyPoolAutomationResult();
    if (opts.autoUpdate === true) {
      automation = runPoolAutomationPipelineUnlocked(
        String(configured["skill_name"]),
        this.workingDir,
        this,
      );
    } else if (opts.autoSyncEnabled === true) {
      const syncResult = runPoolAutoSyncUnlocked(
        String(configured["skill_name"]),
        this.workingDir,
        this,
      );
      automation["synced"] = syncResult["synced"];
      automation["sync_failed"] = syncResult["failed"];
      (automation["checked"] as JsonRecord)["auto_sync"] =
        syncResult["checked"];
    }
    return {
      success: true,
      auto_update: configured["auto_update"],
      auto_sync: configured["auto_sync"],
      automation,
    };
  }

  getEditTargetName(opts: {
    skillName: string;
    targetName?: string | null;
    overwrite?: boolean;
  }): JsonRecord {
    let skillName: string;
    try {
      skillName = normalizeSkillDirName(opts.skillName);
    } catch (exc) {
      if (!(exc instanceof SkillsError)) throw exc;
      return { success: false, reason: "not_found" };
    }
    const normalizedTarget = normalizeSkillDirName(
      opts.targetName || skillName,
    );
    const manifest = this.poolManifest();
    const manifestSkillsRaw = manifest["skills"];
    const manifestSkills: JsonRecord = isRecord(manifestSkillsRaw)
      ? manifestSkillsRaw
      : {};
    const entry = manifestSkills[skillName];
    if (entry === undefined || entry === null) {
      return { success: false, reason: "not_found" };
    }
    if (normalizedTarget === skillName) {
      return { success: true, mode: "edit", name: skillName };
    }
    const existing = manifestSkills[normalizedTarget];
    if (
      existing !== undefined &&
      existing !== null &&
      !(opts.overwrite ?? false)
    ) {
      return {
        success: false,
        reason: "conflict",
        mode: "rename",
        suggested_name: suggestConflictName(
          normalizedTarget,
          new Set(Object.keys(manifestSkills)),
        ),
      };
    }
    return { success: true, mode: "rename", name: normalizedTarget };
  }

  savePoolSkill(opts: {
    skillName: string;
    content: string;
    targetName?: string | null;
    config?: JsonRecord | null;
    overwrite?: boolean;
  }): JsonRecord {
    validateSkillContent(opts.content);
    let skillName: string;
    try {
      skillName = normalizeSkillDirName(opts.skillName);
    } catch (exc) {
      if (!(exc instanceof SkillsError)) throw exc;
      return { success: false, reason: "not_found" };
    }
    const manifest = this.poolManifest();
    const manifestSkillsRaw = manifest["skills"];
    const entryRaw = isRecord(manifestSkillsRaw)
      ? manifestSkillsRaw[skillName]
      : undefined;
    if (entryRaw === undefined || entryRaw === null) {
      return { success: false, reason: "not_found" };
    }
    const entry: JsonRecord = isRecord(entryRaw) ? entryRaw : {};
    const editTarget = this.getEditTargetName({
      skillName,
      targetName: opts.targetName ?? null,
      overwrite: opts.overwrite ?? false,
    });
    if (editTarget["success"] !== true) return editTarget;
    const finalName = String(editTarget["name"]);
    if (String(editTarget["mode"]) === "rename" && finalName !== skillName) {
      return this.savePoolSkillAsRename(
        skillName,
        finalName,
        opts.content,
        opts.config ?? null,
        entry,
      );
    }
    return this.savePoolSkillInPlace(
      skillName,
      opts.content,
      opts.config ?? null,
      entry,
    );
  }

  private savePoolSkillInPlace(
    skillName: string,
    content: string,
    config: JsonRecord | null,
    entry: JsonRecord,
  ): JsonRecord {
    const skillDir =
      resolvePoolSkillDir(skillName, this.workingDir) ??
      safeSkillDir(this.poolDir(), skillName);
    const oldConfig: JsonRecord = isRecord(entry["config"])
      ? (entry["config"] as JsonRecord)
      : {};
    const newConfig: JsonRecord = config ?? oldConfig;
    const skillMdPath = join(skillDir, "SKILL.md");
    const oldMd = existsSync(skillMdPath)
      ? new TextDecoder("utf-8", { fatal: true }).decode(
          readFileSync(skillMdPath),
        )
      : "";
    const contentChanged = content !== oldMd;
    if (
      !contentChanged &&
      JSON.stringify(newConfig) === JSON.stringify(oldConfig)
    ) {
      return { success: true, mode: "noop", name: skillName };
    }
    if (contentChanged) {
      stagedSkillDir(skillName, (stagedDir) => {
        if (existsSync(skillDir)) copySkillDir(skillDir, stagedDir);
        writeFileSync(join(stagedDir, "SKILL.md"), content, "utf8");
        scanSkillDirOrRaise(stagedDir, skillName);
      });
      writeTextAtomicSync(skillMdPath, content, "utf-8", 0o644);
    }
    const sourceValue = entry["source"];
    const source = contentChanged
      ? "customized"
      : sourceValue === undefined || sourceValue === null
        ? "customized"
        : String(sourceValue);
    this.mutatePool((payload) => {
      const currentRaw = skillsOf(payload)[skillName];
      const currentEntry: JsonRecord = isRecord(currentRaw)
        ? currentRaw
        : entry;
      registerPoolSkillEntry(payload, skillName, skillDir, {
        source,
        config: newConfig,
        preserveFrom: currentEntry,
        workingDir: this.workingDir,
      });
    });
    return { success: true, mode: "edit", name: skillName };
  }

  private savePoolSkillAsRename(
    skillName: string,
    finalName: string,
    content: string,
    config: JsonRecord | null,
    entry: JsonRecord,
  ): JsonRecord {
    const oldSkillDir =
      resolvePoolSkillDir(skillName, this.workingDir) ??
      safeSkillDir(this.poolDir(), skillName);
    const skillDir = safeSkillDir(dirname(oldSkillDir), finalName);
    stagedSkillDir(finalName, (stagedDir) => {
      if (existsSync(oldSkillDir)) copySkillDir(oldSkillDir, stagedDir);
      writeFileSync(join(stagedDir, "SKILL.md"), content, "utf8");
      scanSkillDirOrRaise(stagedDir, finalName);
      copySkillDir(stagedDir, skillDir);
    });
    if (existsSync(oldSkillDir)) {
      rmSync(oldSkillDir, { recursive: true, force: true });
    }
    const oldConfig: JsonRecord = isRecord(entry["config"])
      ? (entry["config"] as JsonRecord)
      : {};
    const newConfig: JsonRecord = config ?? oldConfig;
    this.mutatePool((payload) => {
      const currentRaw = skillsOf(payload)[skillName];
      const currentEntry: JsonRecord = isRecord(currentRaw)
        ? currentRaw
        : entry;
      registerPoolSkillEntry(payload, finalName, skillDir, {
        source: "customized",
        config: newConfig,
        preserveFrom: currentEntry,
        workingDir: this.workingDir,
      });
      delete skillsOf(payload)[skillName];
    });
    const automation = readPoolSkillAutomation(entry);
    const migration = automation.autoSync
      ? this.renameInWorkspaces(skillName, finalName, {
          targets: automation.autoSyncTargets
            ? [...automation.autoSyncTargets]
            : null,
        })
      : { renamed: [] as string[], overwritten: [] as string[] };
    return {
      success: true,
      mode: "rename",
      name: finalName,
      renamed: migration.renamed,
      overwritten: migration.overwritten,
    };
  }

  renameInWorkspaces(
    oldNameIn: string,
    newNameIn: string,
    opts: { targets?: string[] | null } = {},
  ): { renamed: string[]; overwritten: string[] } {
    let oldName: string;
    let newName: string;
    try {
      oldName = normalizeSkillDirName(oldNameIn);
      newName = normalizeSkillDirName(newNameIn);
    } catch (exc) {
      if (!(exc instanceof SkillsError)) throw exc;
      return { renamed: [], overwritten: [] };
    }
    if (oldName === newName) return { renamed: [], overwritten: [] };
    const sourceDir = resolvePoolSkillDir(newName, this.workingDir);
    if (sourceDir === null) return { renamed: [], overwritten: [] };
    const targets = opts.targets ?? null;
    const pinned =
      targets !== null && targets.length > 0
        ? new Set(targets.map(String))
        : null;
    const renamed: string[] = [];
    const overwritten: string[] = [];
    for (const ws of listWorkspaces(this.workingDir)) {
      const agentId = String(ws.agent_id ?? "");
      if (pinned !== null && !pinned.has(agentId)) continue;
      const workspaceDir = expandUser(ws.workspace_dir);
      const wsManifest = readSkillManifest(workspaceDir);
      const wsSkillsRaw = wsManifest["skills"];
      const wsSkills: JsonRecord = isRecord(wsSkillsRaw) ? wsSkillsRaw : {};
      const oldEntry = wsSkills[oldName];
      if (!isRecord(oldEntry)) continue;
      if (newName in wsSkills) {
        overwritten.push(agentId);
        console.info(
          `rename: overwriting existing '${newName}' in workspace '${agentId}'`,
        );
      }
      const workspaceSkillsDir = getWorkspaceSkillsDir(workspaceDir);
      const targetDir = safeSkillDir(workspaceSkillsDir, newName);
      const oldDir = safeSkillDir(workspaceSkillsDir, oldName);
      try {
        mkdirSync(dirname(targetDir), { recursive: true });
        stagedSkillDir(newName, (stagedDir) => {
          copySkillDir(sourceDir, stagedDir);
          scanSkillDirOrRaise(stagedDir, newName);
          copySkillDir(stagedDir, targetDir);
        });
      } catch (exc) {
        console.warn(
          `rename: failed migrating '${oldName}'->'${newName}' in workspace '${agentId}': ${String(exc)}`,
        );
        continue;
      }
      const oldSnapshot = JSON.parse(JSON.stringify(oldEntry)) as JsonRecord;
      mutateJson(
        getWorkspaceSkillManifestPath(workspaceDir),
        defaultWorkspaceManifest(),
        (payload) => {
          const skills = skillsOf(payload);
          const metadata = buildSkillMetadata(newName, targetDir, {
            source: String(oldSnapshot["source"] ?? "customized"),
            protected: false,
          });
          const wsEntry: JsonRecord = {
            enabled: Boolean(oldSnapshot["enabled"] ?? true),
            channels: oldSnapshot["channels"] || ["all"],
            preload: oldSnapshot["preload"] === true,
            source: metadata["source"],
            installation_origin: validatedOrigin(
              oldSnapshot["installation_origin"],
            ),
            installed_from: String(oldSnapshot["installed_from"] ?? ""),
            config: oldSnapshot["config"] || {},
            metadata,
            requirements: metadata["requirements"],
            updated_at: metadata["updated_at"],
          };
          if (oldSnapshot["builtin_language"]) {
            wsEntry["builtin_language"] = oldSnapshot["builtin_language"];
          }
          if (
            oldSnapshot["tags"] !== undefined &&
            oldSnapshot["tags"] !== null
          ) {
            wsEntry["tags"] = oldSnapshot["tags"];
          }
          skills[newName] = wsEntry;
          delete skills[oldName];
        },
      );
      if (existsSync(oldDir)) {
        rmSync(oldDir, { recursive: true, force: true });
      }
      renamed.push(agentId);
    }
    return { renamed, overwritten };
  }

  uploadFromWorkspace(
    workspaceDirIn: string,
    skillNameIn: string,
    opts: { overwrite?: boolean; previewOnly?: boolean } = {},
  ): JsonRecord {
    const workspaceDir = expandUser(workspaceDirIn);
    let skillName: string;
    let sourceDir: string;
    try {
      skillName = normalizeSkillDirName(skillNameIn);
      sourceDir = safeSkillDir(getWorkspaceSkillsDir(workspaceDir), skillName);
    } catch (exc) {
      if (!(exc instanceof SkillsError)) throw exc;
      return { success: false, reason: "not_found" };
    }
    if (!existsSync(sourceDir)) {
      return { success: false, reason: "not_found" };
    }
    const finalName = normalizeSkillDirName(skillName);
    const targetDir = safeSkillDir(this.poolDir(), finalName);
    const manifest = this.poolManifest();
    const manifestSkillsRaw = manifest["skills"];
    const existing = isRecord(manifestSkillsRaw)
      ? manifestSkillsRaw[finalName]
      : undefined;
    if (
      existing !== undefined &&
      existing !== null &&
      !(opts.overwrite ?? false)
    ) {
      return {
        success: false,
        reason: "conflict",
        suggested_name: suggestConflictName(finalName),
      };
    }
    if (opts.previewOnly ?? false) {
      return { success: true, name: finalName };
    }
    stagedSkillDir(finalName, (stagedDir) => {
      copySkillDir(sourceDir, stagedDir);
      scanSkillDirOrRaise(stagedDir, finalName);
      copySkillDir(stagedDir, targetDir);
    });
    const wsManifest = readJson(
      getWorkspaceSkillManifestPath(workspaceDir),
      defaultWorkspaceManifest(),
    );
    const wsSkillsRaw = wsManifest["skills"];
    const workspaceEntryRaw = isRecord(wsSkillsRaw)
      ? wsSkillsRaw[skillName]
      : undefined;
    const workspaceEntry: JsonRecord = isRecord(workspaceEntryRaw)
      ? workspaceEntryRaw
      : {};
    const wsConfig: JsonRecord = isRecord(workspaceEntry["config"])
      ? (workspaceEntry["config"] as JsonRecord)
      : {};
    const wsTags = workspaceEntry["tags"] ?? null;
    const wsInstalledFrom = String(workspaceEntry["installed_from"] ?? "");
    this.mutatePool((payload) => {
      registerPoolSkillEntry(payload, finalName, targetDir, {
        source: "customized",
        installedFrom: wsInstalledFrom,
        installationOrigin: validatedOrigin(
          workspaceEntry["installation_origin"],
        ),
        config: Object.keys(wsConfig).length > 0 ? wsConfig : null,
        tags: wsTags,
        preserveFrom: {},
        workingDir: this.workingDir,
      });
    });
    return { success: true, name: finalName };
  }

  private checkDownloadConflict(
    entry: JsonRecord,
    existing: JsonRecord | null,
    finalName: string,
    workspaceIdentity: { workspace_id: string; workspace_name: string },
    workspaceDir: string,
  ): JsonRecord | null {
    if (existing === null) return null;
    const wsId = workspaceIdentity.workspace_id;
    const wsName = workspaceIdentity.workspace_name;
    if (entry["source"] === "builtin" && existing["source"] === "builtin") {
      const poolVer = String(entry["version_text"] ?? "");
      const existingMeta = isRecord(existing["metadata"])
        ? (existing["metadata"] as JsonRecord)
        : {};
      const wsVer = String(existingMeta["version_text"] ?? "");
      if (poolVer && wsVer && poolVer === wsVer) {
        const poolLang = String(entry["builtin_language"] ?? "");
        const wsLang = String(existing["builtin_language"] ?? "");
        if (poolLang && wsLang && poolLang !== wsLang) {
          return {
            success: false,
            reason: "language_switch",
            workspace_id: wsId,
            workspace_name: wsName,
            skill_name: finalName,
            source_language: poolLang,
            current_language: wsLang,
          };
        }
        if (poolLang && !wsLang) {
          const poolMd = join(
            safeSkillDir(this.poolDir(), finalName),
            "SKILL.md",
          );
          const wsMd = join(
            safeSkillDir(getWorkspaceSkillsDir(workspaceDir), finalName),
            "SKILL.md",
          );
          let poolHash: string;
          let wsHash: string;
          try {
            poolHash = createHash("sha256")
              .update(readTextFileWithEncodingFallback(poolMd), "utf8")
              .digest("hex");
            wsHash = createHash("sha256")
              .update(readTextFileWithEncodingFallback(wsMd), "utf8")
              .digest("hex");
          } catch {
            poolHash = "";
            wsHash = "";
          }
          if (poolHash && wsHash && poolHash !== wsHash) {
            return {
              success: false,
              reason: "language_switch",
              workspace_id: wsId,
              workspace_name: wsName,
              skill_name: finalName,
              source_language: poolLang,
              current_language: wsLang,
            };
          }
        }
        return {
          success: true,
          mode: "unchanged",
          name: finalName,
          workspace_id: wsId,
          workspace_name: wsName,
          backfill_language: poolLang || "",
        };
      }
      return {
        success: false,
        reason: "builtin_upgrade",
        workspace_id: wsId,
        workspace_name: wsName,
        skill_name: finalName,
        source_version_text: poolVer,
        current_version_text: wsVer,
      };
    }
    return {
      success: false,
      reason: "conflict",
      workspace_id: wsId,
      workspace_name: wsName,
      suggested_name: suggestConflictName(finalName),
    };
  }

  private backfillWorkspaceLanguage(
    workspaceDir: string,
    skillName: string,
    language: string,
  ): void {
    mutateJson(
      getWorkspaceSkillManifestPath(workspaceDir),
      defaultWorkspaceManifest(),
      (payload) => {
        const wsEntry = entryOf(payload, skillName);
        if (wsEntry !== null) wsEntry["builtin_language"] = language;
      },
    );
  }

  downloadToWorkspace(
    skillNameIn: string,
    workspaceDirIn: string,
    opts: { overwrite?: boolean } = {},
  ): JsonRecord {
    const workspaceDir = expandUser(workspaceDirIn);
    let skillName: string;
    try {
      skillName = normalizeSkillDirName(skillNameIn);
    } catch (exc) {
      if (!(exc instanceof SkillsError)) throw exc;
      return { success: false, reason: "not_found" };
    }
    const manifest = this.poolManifest();
    const manifestSkillsRaw = manifest["skills"];
    const entryRaw = isRecord(manifestSkillsRaw)
      ? manifestSkillsRaw[skillName]
      : undefined;
    if (entryRaw === undefined || entryRaw === null) {
      return { success: false, reason: "not_found" };
    }
    const entry: JsonRecord = isRecord(entryRaw) ? entryRaw : {};
    const sourceDir = resolvePoolSkillDir(skillName, this.workingDir);
    if (sourceDir === null) {
      return { success: false, reason: "not_found" };
    }
    const finalName = normalizeSkillDirName(skillName);
    const targetDir = safeSkillDir(
      getWorkspaceSkillsDir(workspaceDir),
      finalName,
    );
    const workspaceManifest = readSkillManifest(workspaceDir);
    const wsSkillsRaw = workspaceManifest["skills"];
    const existingRaw = isRecord(wsSkillsRaw)
      ? wsSkillsRaw[finalName]
      : undefined;
    const existing: JsonRecord | null =
      existingRaw === undefined || existingRaw === null
        ? null
        : isRecord(existingRaw)
          ? existingRaw
          : {};
    const workspaceIdentity = getWorkspaceIdentity(
      workspaceDir,
      this.workingDir,
    );
    const identity = {
      workspace_id: workspaceIdentity["workspace_id"] ?? "",
      workspace_name: workspaceIdentity["workspace_name"] ?? "",
    };
    if (!(opts.overwrite ?? false)) {
      const conflict = this.checkDownloadConflict(
        entry,
        existing,
        finalName,
        identity,
        workspaceDir,
      );
      if (conflict !== null) {
        const backfill = conflict["backfill_language"];
        if (typeof backfill === "string" && backfill) {
          this.backfillWorkspaceLanguage(workspaceDir, finalName, backfill);
        }
        return conflict;
      }
    }
    mkdirSync(dirname(targetDir), { recursive: true });
    stagedSkillDir(finalName, (stagedDir) => {
      copySkillDir(sourceDir, stagedDir);
      scanSkillDirOrRaise(stagedDir, finalName);
      ensureNotCancelled();
      installStagedSkillDir(stagedDir, targetDir);
    });
    const poolConfig: JsonRecord = isRecord(entry["config"])
      ? (entry["config"] as JsonRecord)
      : {};
    const poolTags = entry["tags"] ?? null;
    const poolInstalledFrom = String(entry["installed_from"] ?? "");
    const existingSnapshot: JsonRecord | null =
      existing === null
        ? null
        : (JSON.parse(JSON.stringify(existing)) as JsonRecord);
    mutateJson(
      getWorkspaceSkillManifestPath(workspaceDir),
      defaultWorkspaceManifest(),
      (payload) => {
        const skills = skillsOf(payload);
        const priorRaw = skills[finalName];
        const prior: JsonRecord = isRecord(priorRaw)
          ? priorRaw
          : (existingSnapshot ?? {});
        const metadata = buildSkillMetadata(finalName, targetDir, {
          source: entry["source"] === "builtin" ? "builtin" : "customized",
          protected: false,
        });
        const wsEntry: JsonRecord = {
          enabled: Boolean(prior["enabled"] ?? true),
          channels: prior["channels"] || ["all"],
          preload: prior["preload"] === true,
          source: metadata["source"],
          installed_from: poolInstalledFrom,
          installation_origin: validatedOrigin(entry["installation_origin"]),
          config: "config" in prior ? prior["config"] : poolConfig,
          metadata,
          requirements: metadata["requirements"],
          updated_at: metadata["updated_at"],
        };
        const poolLang = String(entry["builtin_language"] ?? "");
        if (entry["source"] === "builtin" && poolLang) {
          wsEntry["builtin_language"] = poolLang;
        }
        const priorTags = prior["tags"];
        if (priorTags !== undefined && priorTags !== null) {
          wsEntry["tags"] = priorTags;
        } else if (poolTags !== null && poolTags !== undefined) {
          wsEntry["tags"] = poolTags;
        }
        skills[finalName] = wsEntry;
      },
    );
    return {
      success: true,
      name: finalName,
      workspace_id: identity.workspace_id,
      workspace_name: identity.workspace_name,
    };
  }

  preflightDownloadToWorkspace(
    skillNameIn: string,
    workspaceDirIn: string,
    opts: { overwrite?: boolean } = {},
  ): JsonRecord {
    const workspaceDir = expandUser(workspaceDirIn);
    const manifest = this.poolManifest();
    const manifestSkillsRaw = manifest["skills"];
    const entryRaw = isRecord(manifestSkillsRaw)
      ? manifestSkillsRaw[skillNameIn]
      : undefined;
    if (entryRaw === undefined || entryRaw === null) {
      return { success: false, reason: "not_found" };
    }
    const entry: JsonRecord = isRecord(entryRaw) ? entryRaw : {};
    const finalName = normalizeSkillDirName(skillNameIn);
    const workspaceManifest = readSkillManifest(workspaceDir);
    const wsSkillsRaw = workspaceManifest["skills"];
    const existingRaw = isRecord(wsSkillsRaw)
      ? wsSkillsRaw[finalName]
      : undefined;
    const existing: JsonRecord | null =
      existingRaw === undefined || existingRaw === null
        ? null
        : isRecord(existingRaw)
          ? existingRaw
          : {};
    const workspaceIdentity = getWorkspaceIdentity(
      workspaceDir,
      this.workingDir,
    );
    const identity = {
      workspace_id: workspaceIdentity["workspace_id"] ?? "",
      workspace_name: workspaceIdentity["workspace_name"] ?? "",
    };
    if (!(opts.overwrite ?? false)) {
      const conflict = this.checkDownloadConflict(
        entry,
        existing,
        finalName,
        identity,
        workspaceDir,
      );
      if (conflict !== null) return conflict;
    }
    return {
      success: true,
      workspace_id: identity.workspace_id,
      workspace_name: identity.workspace_name,
      name: finalName,
    };
  }
}

function readdirNames(dir: string): Array<{ name: string; isDir: boolean }> {
  return readdirSync(dir, { withFileTypes: true }).map((e) => ({
    name: e.name,
    isDir: e.isDirectory(),
  }));
}

interface WorkspaceRef {
  agent_id: string;
  agent_name: string;
  workspace_dir: string;
}

function resolveAutoSyncTargets(
  skillName: string,
  entry: JsonRecord,
  workspaces: WorkspaceRef[],
  workingDir: string,
): WorkspaceRef[] {
  const explicit = readPoolSkillAutomation(entry).autoSyncTargets;
  if (explicit && explicit.length > 0) {
    const wanted = new Set(explicit);
    return workspaces.filter((ws) => wanted.has(ws.agent_id));
  }
  const targets: WorkspaceRef[] = [];
  for (const ws of workspaces) {
    let wsManifest: JsonRecord;
    try {
      wsManifest = readSkillManifest(expandUser(ws.workspace_dir));
    } catch {
      continue;
    }
    const skills = wsManifest["skills"];
    if (isRecord(skills) && skillName in skills) targets.push(ws);
  }
  void workingDir;
  return targets;
}

function pushAutoSyncSkill(
  service: SkillPoolService,
  name: string,
  targets: WorkspaceRef[],
): { ok: string[]; failed: string[] } {
  const ok: string[] = [];
  const failed: string[] = [];
  for (const ws of targets) {
    const label = String(ws.agent_name || ws.agent_id || "");
    const wsDir = expandUser(ws.workspace_dir);
    let result: JsonRecord;
    try {
      result = service.downloadToWorkspace(name, wsDir, {
        overwrite: true,
      });
    } catch (exc) {
      failed.push(label);
      console.warn(
        `auto-sync: failed to sync '${name}' to workspace '${ws.agent_id}': ${String(exc)}`,
      );
      continue;
    }
    if (result["success"] === true) {
      ok.push(label);
      console.info(`auto-sync: synced '${name}' -> workspace '${label}'`);
    } else {
      failed.push(label);
      console.warn(
        `auto-sync: could not sync '${name}' to workspace '${ws.agent_id}' (${String(result["reason"] ?? "unknown")})`,
      );
    }
  }
  return { ok, failed };
}

function detectChangedAutoSyncSkills(
  entries: JsonRecord,
  skillName: string | null,
  workingDir: string,
): { changed: Array<[string, JsonRecord, string]>; checked: number } {
  const changed: Array<[string, JsonRecord, string]> = [];
  let checked = 0;
  for (const [name, rawEntry] of Object.entries(entries)) {
    const entry: JsonRecord = isRecord(rawEntry) ? rawEntry : {};
    const automation = readPoolSkillAutomation(entry);
    if (!automation.autoSync) continue;
    if (skillName !== null && name !== skillName) continue;
    checked += 1;
    const skillDir = resolvePoolSkillDir(name, workingDir);
    if (skillDir === null) continue;
    const currentHash = computeSkillMdHash(skillDir);
    if (!currentHash) continue;
    if (currentHash !== automation.autoSyncSyncedHash) {
      changed.push([name, entry, currentHash]);
    }
  }
  return { changed, checked };
}

function runPoolAutoSyncUnlocked(
  skillName: string | null,
  workingDir: string,
  service?: SkillPoolService,
): JsonRecord {
  const manifest = readSkillPoolManifest(workingDir);
  const entriesRaw = manifest["skills"];
  const entries: JsonRecord = isRecord(entriesRaw) ? entriesRaw : {};
  const { changed, checked } = detectChangedAutoSyncSkills(
    entries,
    skillName,
    workingDir,
  );
  if (changed.length === 0) {
    return { synced: [], failed: [], checked };
  }
  const workspaces = listWorkspaces(workingDir);
  const svc = service ?? new SkillPoolService({ workingDir });
  const newHashes: Record<string, string> = {};
  const synced: JsonRecord[] = [];
  const failed: JsonRecord[] = [];
  for (const [name, entry, currentHash] of changed) {
    const targets = resolveAutoSyncTargets(name, entry, workspaces, workingDir);
    console.info(
      `auto-sync: '${name}' content changed; syncing ${targets.length} workspace(s)`,
    );
    const push = pushAutoSyncSkill(svc, name, targets);
    if (push.failed.length > 0) {
      failed.push({ skill: name, agents: push.failed });
    } else {
      newHashes[name] = currentHash;
      synced.push({ skill: name, agents: push.ok });
    }
  }
  if (Object.keys(newHashes).length > 0) {
    mutatePoolManifest((payload) => {
      const skills = skillsOf(payload);
      for (const [syncedName, syncedHash] of Object.entries(newHashes)) {
        const entry = skills[syncedName];
        if (isRecord(entry)) {
          const settings = readPoolSkillAutomation(entry);
          writePoolSkillAutomation(entry, {
            ...settings,
            autoSyncSyncedHash: syncedHash,
          });
        }
      }
    }, workingDir);
  }
  return { synced, failed, checked };
}

export function runPoolAutoSync(
  skillName: string | null = null,
  workingDir: string = resolveWorkingDir(),
): JsonRecord {
  return runPoolAutoSyncUnlocked(skillName, workingDir);
}

function runPoolAutoUpdateUnlocked(
  skillName: string | null,
  workingDir: string,
): JsonRecord {
  return autoUpdateBuiltinSkills(skillName, workingDir);
}

export function runPoolAutoUpdate(
  skillName: string | null = null,
  workingDir: string = resolveWorkingDir(),
): JsonRecord {
  return runPoolAutoUpdateUnlocked(skillName, workingDir);
}

function emptyPoolAutomationResult(): JsonRecord {
  return {
    pool_updated: [],
    pool_failed: [],
    synced: [],
    sync_failed: [],
    checked: { auto_update: 0, auto_sync: 0 },
  };
}

function runPoolAutomationPipelineUnlocked(
  skillName: string | null,
  workingDir: string,
  service?: SkillPoolService,
): JsonRecord {
  const builtinResult = runPoolAutoUpdateUnlocked(skillName, workingDir);
  const syncResult = runPoolAutoSyncUnlocked(skillName, workingDir, service);
  const checkedUpdate = builtinResult["checked"];
  const checkedSync = syncResult["checked"];
  return {
    pool_updated: builtinResult["updated"] ?? [],
    pool_failed: builtinResult["failed"] ?? [],
    synced: syncResult["synced"] ?? [],
    sync_failed: syncResult["failed"] ?? [],
    checked: {
      auto_update: typeof checkedUpdate === "number" ? checkedUpdate : 0,
      auto_sync: typeof checkedSync === "number" ? checkedSync : 0,
    },
  };
}

export function runPoolAutomationPipeline(
  skillName: string | null = null,
  workingDir: string = resolveWorkingDir(),
): JsonRecord {
  return runPoolAutomationPipelineUnlocked(skillName, workingDir);
}

export function refreshPoolAutomation(
  workingDir: string = resolveWorkingDir(),
): JsonRecord {
  refreshPackagedBuiltinRegistry();
  reconcilePoolManifest(workingDir);
  return runPoolAutomationPipelineUnlocked(null, workingDir);
}
