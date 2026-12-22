// Port of agents/skill_system/workspace_service.py: workspace-scoped skill
// lifecycle service. <workspace>/skills holds content, <workspace>/skill.json
// holds runtime state (enabled, channels, preload, config).

import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { SkillsError } from "./models.ts";
import type { SkillInfo } from "./models.ts";
import { validatedOrigin } from "./installation-origin.ts";
import { writeTextAtomicSync } from "../tools/file-io.ts";
import {
  buildImportConflict,
  buildSkillMetadata,
  commitPawportSkill,
  copySkillDir,
  defaultWorkspaceManifest,
  discardPreparedPawportSkill,
  expandUser,
  extractZipSkills,
  getWorkspaceSkillManifestPath,
  getWorkspaceSkillsDir,
  importSkillDir,
  isIgnoredSkillEntry,
  mutateJson,
  normalizeSkillDirName,
  readSkillFromDir,
  readSkillManifest,
  readTextFileWithEncodingFallback,
  safeSkillDir,
  scanSkillDirOrRaise,
  stagedSkillDir,
  suggestConflictName,
  validateSkillContent,
  writeSkillToDir,
} from "./store.ts";
import type { JsonRecord } from "./store.ts";
import {
  getPackagedBuiltinVersions,
  reconcileWorkspaceManifest,
  resolveEffectiveSkills,
} from "./registry.ts";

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

function isRelativeTo(path: string, base: string): boolean {
  const rel = relative(base, path);
  return (
    rel === "" ||
    (!rel.startsWith("..") && rel !== ".." && !rel.startsWith(`..${sep}`))
  );
}

// Single source of truth for the workspace skill entry shape.
function registerWorkspaceSkillEntry(
  payload: JsonRecord,
  skillName: string,
  skillDir: string,
  opts: {
    enable?: boolean;
    installedFrom?: string;
    installationOrigin?: JsonRecord | null;
    config?: JsonRecord | null;
    source?: string | null;
  } = {},
): void {
  const enable = opts.enable ?? false;
  const installedFrom = opts.installedFrom ?? "";
  const installationOrigin = opts.installationOrigin ?? null;
  const config = opts.config ?? null;
  const source = opts.source ?? null;
  const skills = skillsOf(payload);
  const existingRaw = skills[skillName];
  const entry: JsonRecord = isRecord(existingRaw) ? existingRaw : {};
  let resolvedSource: string;
  if (source !== null) {
    resolvedSource = source;
  } else if ("source" in entry) {
    resolvedSource = String(entry["source"]);
  } else if (skillName in getPackagedBuiltinVersions()) {
    resolvedSource = "builtin";
  } else {
    resolvedSource = "customized";
  }
  const metadata = buildSkillMetadata(skillName, skillDir, {
    source: resolvedSource,
    protected: false,
  });
  const channelsRaw = entry["channels"];
  skills[skillName] = {
    enabled: Boolean(entry["enabled"] ?? enable),
    channels:
      Array.isArray(channelsRaw) && channelsRaw.length > 0
        ? channelsRaw
        : ["all"],
    preload: entry["preload"] === true,
    source: metadata["source"],
    installation_origin: validatedOrigin(installationOrigin),
    installed_from: installedFrom || String(entry["installed_from"] ?? ""),
    config:
      config !== null
        ? { ...config }
        : { ...((entry["config"] as JsonRecord | undefined) ?? {}) },
    metadata,
    requirements: metadata["requirements"],
    updated_at: metadata["updated_at"],
  };
}

function skillsEntry(
  payload: JsonRecord,
  skillName: string,
): JsonRecord | null {
  const skills = payload["skills"];
  if (!isRecord(skills)) return null;
  const entry = skills[skillName];
  return isRecord(entry) ? entry : null;
}

function resolveInstallSource(sourceDir: string): string {
  const sourceValue = resolve(expandUser(sourceDir));
  let isLink: boolean;
  try {
    isLink = lstatSync(sourceValue).isSymbolicLink();
  } catch {
    isLink = false;
  }
  let isDir: boolean;
  try {
    isDir = statSync(sourceValue).isDirectory();
  } catch {
    isDir = false;
  }
  if (isLink || !isDir) {
    throw new SkillsError("Skill source must be a directory");
  }
  const sourceRoot = realpathSync(sourceValue);
  const skillMd = realpathSync(join(sourceRoot, "SKILL.md"));
  if (!isRelativeTo(skillMd, sourceRoot) || !existsSync(skillMd)) {
    throw new SkillsError("Skill source must contain SKILL.md");
  }
  try {
    const stack: string[] = [sourceRoot];
    while (stack.length > 0) {
      const current = stack.pop() as string;
      for (const entryName of readdirSync(current)) {
        const path = join(current, entryName);
        const lst = lstatSync(path);
        if (lst.isSymbolicLink()) {
          throw new SkillsError(`Symlink not allowed in skill: ${path}`);
        }
        if (lst.isDirectory()) {
          stack.push(path);
        } else if (!lst.isFile()) {
          throw new SkillsError(`Unsupported file type in skill: ${path}`);
        }
      }
    }
  } catch (exc) {
    if (exc instanceof SkillsError) throw exc;
    throw new SkillsError("Could not inspect Skill source", {
      cause: String(exc),
    });
  }
  return sourceRoot;
}

function resolveInstallRoot(workspaceDir: string, sourceRoot: string): string {
  const skillRoot = getWorkspaceSkillsDir(workspaceDir);
  let rootIsLink: boolean;
  try {
    rootIsLink = lstatSync(skillRoot).isSymbolicLink();
  } catch {
    rootIsLink = false;
  }
  if (rootIsLink) {
    throw new SkillsError("Workspace Skill root cannot be a symlink");
  }
  mkdirSync(skillRoot, { recursive: true });
  const resolvedSkillRoot = realpathSync(skillRoot);
  if (dirname(resolvedSkillRoot) !== realpathSync(workspaceDir)) {
    throw new SkillsError("Workspace Skill root is outside workspace");
  }
  if (isRelativeTo(resolvedSkillRoot, sourceRoot)) {
    throw new SkillsError(
      "Skill source cannot contain the install destination",
    );
  }
  return resolvedSkillRoot;
}

function installConflictResult(
  skillRoot: string,
  skillName: string,
): JsonRecord {
  const existing = new Set<string>();
  for (const name of readdirSync(skillRoot)) {
    if (!isIgnoredSkillEntry(name)) existing.add(name);
  }
  return {
    success: false,
    reason: "conflict",
    name: skillName,
    suggested_name: suggestConflictName(skillName, existing),
  };
}

function entryNamesOnDisk(skillRoot: string): Set<string> {
  const existing = new Set<string>();
  if (!existsSync(skillRoot)) return existing;
  for (const entry of readdirSync(skillRoot, { withFileTypes: true })) {
    if (entry.isDirectory() && !isIgnoredSkillEntry(entry.name)) {
      existing.add(entry.name);
    }
  }
  return existing;
}

export interface InstallSkillDirectoryOpts {
  targetName?: string | null;
  enable?: boolean;
  source?: string | null;
  installedFrom?: string;
  installationOrigin?: JsonRecord | null;
  config?: JsonRecord | null;
}

export interface CreateSkillOpts {
  references?: JsonRecord | null;
  scripts?: JsonRecord | null;
  extraFiles?: JsonRecord | null;
  config?: JsonRecord | null;
  enable?: boolean;
  installedFrom?: string;
  installationOrigin?: JsonRecord | null;
  source?: string | null;
}

export class SkillService {
  readonly workspaceDir: string;
  constructor(workspaceDir: string) {
    this.workspaceDir = expandUser(workspaceDir);
    mkdirSync(this.workspaceDir, { recursive: true });
  }

  private readManifest(): JsonRecord {
    return readSkillManifest(this.workspaceDir);
  }

  listAllSkills(): SkillInfo[] {
    const manifest = this.readManifest();
    const skillRoot = getWorkspaceSkillsDir(this.workspaceDir);
    const skills = skillsOf(manifest);
    const out: SkillInfo[] = [];
    for (const skillName of Object.keys(skills).sort()) {
      const entryRaw = skills[skillName];
      const entry: JsonRecord = isRecord(entryRaw) ? entryRaw : {};
      const sourceValue = entry["source"];
      const source =
        sourceValue === undefined || sourceValue === null
          ? "customized"
          : String(sourceValue);
      const skill = readSkillFromDir(join(skillRoot, skillName), source);
      if (skill !== null) {
        skill.installationOrigin = validatedOrigin(
          entry["installation_origin"],
        );
        out.push(skill);
      }
    }
    return out;
  }

  listAvailableSkills(): SkillInfo[] {
    const manifest = this.readManifest();
    const skillRoot = getWorkspaceSkillsDir(this.workspaceDir);
    const skillsRaw = manifest["skills"];
    const skills: JsonRecord = isRecord(skillsRaw) ? skillsRaw : {};
    const out: SkillInfo[] = [];
    for (const skillName of resolveEffectiveSkills(
      this.workspaceDir,
      "console",
    )) {
      const entryRaw = skills[skillName];
      const entry: JsonRecord = isRecord(entryRaw) ? entryRaw : {};
      const sourceValue = entry["source"];
      const sourceName =
        (sourceValue === undefined || sourceValue === null
          ? "customized"
          : String(sourceValue)) === "builtin"
          ? "builtin"
          : "customized";
      const skill = readSkillFromDir(join(skillRoot, skillName), sourceName);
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
    opts: CreateSkillOpts = {},
  ): string | null {
    validateSkillContent(content);
    const skillName = normalizeSkillDirName(name);
    const skillRoot = getWorkspaceSkillsDir(this.workspaceDir);
    mkdirSync(skillRoot, { recursive: true });
    if (existsSync(safeSkillDir(skillRoot, skillName))) return null;
    const result = stagedSkillDir(skillName, (stagedDir) => {
      writeSkillToDir(
        stagedDir,
        content,
        opts.references ?? null,
        opts.scripts ?? null,
        opts.extraFiles ?? null,
      );
      return this.installSkillDirectory(stagedDir, {
        targetName: skillName,
        enable: opts.enable ?? false,
        installedFrom: opts.installedFrom ?? "",
        installationOrigin: opts.installationOrigin ?? null,
        config: opts.config ?? null,
        source: opts.source ?? null,
      });
    });
    return result["success"] === true ? String(result["name"]) : null;
  }

  installSkillDirectory(
    sourceDir: string,
    opts: InstallSkillDirectoryOpts = {},
  ): JsonRecord {
    const targetName = opts.targetName ?? null;
    const enable = opts.enable ?? false;
    const source = opts.source ?? null;
    const installedFrom = opts.installedFrom ?? "";
    const installationOrigin = opts.installationOrigin ?? null;
    const config = opts.config ?? null;
    const sourceRoot = resolveInstallSource(sourceDir);
    const resolvedSkillRoot = resolveInstallRoot(this.workspaceDir, sourceRoot);
    let stagedDir: string | null = null;
    try {
      const stage = mkdtempSync(join(resolvedSkillRoot, "~skill-install-"));
      stagedDir = stage;
      copySkillDir(sourceRoot, stage);
      const skillMd = join(stage, "SKILL.md");
      let skillMdLink: boolean;
      try {
        skillMdLink = lstatSync(skillMd).isSymbolicLink();
      } catch {
        skillMdLink = false;
      }
      if (skillMdLink || !existsSync(skillMd)) {
        throw new SkillsError("Skill source must contain SKILL.md");
      }
      const content = readTextFileWithEncodingFallback(skillMd);
      const [declaredName] = validateSkillContent(content);
      const skillName = normalizeSkillDirName(targetName || declaredName);
      scanSkillDirOrRaise(stage, skillName);

      const targetDir = safeSkillDir(resolvedSkillRoot, skillName);
      const targetExists = (): boolean => {
        if (existsSync(targetDir)) return true;
        try {
          lstatSync(targetDir);
          return true;
        } catch {
          return false;
        }
      };
      if (targetExists()) {
        return installConflictResult(resolvedSkillRoot, skillName);
      }
      const manifestPath = getWorkspaceSkillManifestPath(this.workspaceDir);
      let installed = false;
      let conflict = false;
      let installedEnabled = Boolean(enable);
      try {
        mutateJson(manifestPath, defaultWorkspaceManifest(), (payload) => {
          if (targetExists()) {
            conflict = true;
            return false;
          }
          skillsOf(payload);
          renameSync(stage, targetDir);
          installed = true;
          registerWorkspaceSkillEntry(payload, skillName, targetDir, {
            enable,
            source,
            installedFrom,
            installationOrigin,
            config,
          });
          const entry = skillsEntry(payload, skillName);
          installedEnabled = Boolean(entry?.["enabled"]);
          return true;
        });
      } catch {
        if (installed) {
          try {
            rmSync(targetDir, { recursive: true, force: true });
          } catch (cleanupExc) {
            throw new SkillsError(
              "Workspace skill files were created, but manifest update failed and rollback cleanup also failed.",
              {
                skill_name: skillName,
                workspace_dir: this.workspaceDir,
                manifest_path: manifestPath,
                cleanup_error: String(cleanupExc),
              },
            );
          }
        }
        throw new SkillsError(
          "Workspace skill files were created, but manifest update failed. File changes were rolled back.",
          {
            skill_name: skillName,
            workspace_dir: this.workspaceDir,
            manifest_path: manifestPath,
          },
        );
      }
      if (conflict) {
        return installConflictResult(resolvedSkillRoot, skillName);
      }
      return {
        success: true,
        name: skillName,
        enabled: installedEnabled,
        path: targetDir,
      };
    } finally {
      if (stagedDir !== null && existsSync(stagedDir)) {
        rmSync(stagedDir, { recursive: true, force: true });
      }
    }
  }

  saveSkill(opts: {
    skillName: string;
    content: string;
    targetName?: string | null;
    config?: JsonRecord | null;
    overwrite?: boolean;
  }): JsonRecord {
    const content = opts.content;
    const targetName = opts.targetName ?? null;
    const config = opts.config ?? null;
    const overwrite = opts.overwrite ?? false;
    validateSkillContent(content);
    let skillName: string;
    try {
      skillName = normalizeSkillDirName(opts.skillName);
    } catch (exc) {
      if (exc instanceof SkillsError) {
        return { success: false, reason: "not_found" };
      }
      throw exc;
    }
    const finalName = normalizeSkillDirName(targetName || skillName);
    const manifest = this.readManifest();
    const skillsRaw = manifest["skills"];
    const oldEntryRaw = isRecord(skillsRaw) ? skillsRaw[skillName] : undefined;
    if (oldEntryRaw === undefined || oldEntryRaw === null) {
      return { success: false, reason: "not_found" };
    }
    const oldEntry: JsonRecord = isRecord(oldEntryRaw) ? oldEntryRaw : {};
    if (finalName === skillName) {
      return this.saveSkillInPlace(skillName, content, config, oldEntry);
    }
    const skillRoot = getWorkspaceSkillsDir(this.workspaceDir);
    const targetDir = safeSkillDir(skillRoot, finalName);
    if (existsSync(targetDir) && !overwrite) {
      return {
        success: false,
        reason: "conflict",
        suggested_name: suggestConflictName(
          finalName,
          entryNamesOnDisk(skillRoot),
        ),
      };
    }
    return this.saveSkillAsRename(
      skillName,
      finalName,
      content,
      config,
      oldEntry,
    );
  }

  private saveSkillInPlace(
    skillName: string,
    content: string,
    config: JsonRecord | null,
    oldEntry: JsonRecord,
  ): JsonRecord {
    const oldConfig: JsonRecord = isRecord(oldEntry["config"])
      ? (oldEntry["config"] as JsonRecord)
      : {};
    const newConfig: JsonRecord = config ?? oldConfig;
    const skillRoot = getWorkspaceSkillsDir(this.workspaceDir);
    mkdirSync(skillRoot, { recursive: true });
    const skillDir = safeSkillDir(skillRoot, skillName);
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
    const sourceValue = oldEntry["source"];
    const source = contentChanged
      ? "customized"
      : sourceValue === undefined || sourceValue === null
        ? "customized"
        : String(sourceValue);
    const metadata = buildSkillMetadata(skillName, skillDir, {
      source,
      protected: false,
    });
    mutateJson(
      getWorkspaceSkillManifestPath(this.workspaceDir),
      defaultWorkspaceManifest(),
      (payload) => {
        const skills = skillsOf(payload);
        const currentRaw = skills[skillName];
        const currentEntry: JsonRecord = isRecord(currentRaw)
          ? currentRaw
          : oldEntry;
        const nextEntry: JsonRecord = {
          enabled: Boolean(currentEntry["enabled"]),
          channels: currentEntry["channels"] || ["all"],
          preload: currentEntry["preload"] === true,
          source: metadata["source"],
          installation_origin: validatedOrigin(
            currentEntry["installation_origin"],
          ),
          installed_from: String(currentEntry["installed_from"] ?? ""),
          config: newConfig,
          metadata,
          requirements: metadata["requirements"],
          updated_at: metadata["updated_at"],
        };
        if (
          currentEntry["tags"] !== undefined &&
          currentEntry["tags"] !== null
        ) {
          nextEntry["tags"] = currentEntry["tags"];
        }
        skills[skillName] = nextEntry;
      },
    );
    return { success: true, mode: "edit", name: skillName };
  }

  private saveSkillAsRename(
    skillName: string,
    finalName: string,
    content: string,
    config: JsonRecord | null,
    oldEntry: JsonRecord,
  ): JsonRecord {
    const skillRoot = getWorkspaceSkillsDir(this.workspaceDir);
    const targetDir = safeSkillDir(skillRoot, finalName);
    const oldDir = safeSkillDir(skillRoot, skillName);
    stagedSkillDir(finalName, (stagedDir) => {
      copySkillDir(oldDir, stagedDir);
      writeFileSync(join(stagedDir, "SKILL.md"), content, "utf8");
      scanSkillDirOrRaise(stagedDir, finalName);
      copySkillDir(stagedDir, targetDir);
    });
    const oldConfig: JsonRecord = isRecord(oldEntry["config"])
      ? (oldEntry["config"] as JsonRecord)
      : {};
    const oldConfigResolved: JsonRecord = config ?? oldConfig;
    const oldChannels = (oldEntry["channels"] as unknown[]) || ["all"];
    const metadata = buildSkillMetadata(finalName, targetDir, {
      source: "customized",
      protected: false,
    });
    mutateJson(
      getWorkspaceSkillManifestPath(this.workspaceDir),
      defaultWorkspaceManifest(),
      (payload) => {
        const skills = skillsOf(payload);
        const currentRaw = skills[skillName];
        const currentEntry: JsonRecord = isRecord(currentRaw)
          ? currentRaw
          : oldEntry;
        const nextEntry: JsonRecord = {
          enabled: Boolean(currentEntry["enabled"]),
          channels: currentEntry["channels"] || oldChannels,
          preload: currentEntry["preload"] === true,
          source: metadata["source"],
          installation_origin: validatedOrigin(
            currentEntry["installation_origin"],
          ),
          installed_from: String(currentEntry["installed_from"] ?? ""),
          config: oldConfigResolved,
          metadata,
          requirements: metadata["requirements"],
          updated_at: metadata["updated_at"],
        };
        if (
          currentEntry["tags"] !== undefined &&
          currentEntry["tags"] !== null
        ) {
          nextEntry["tags"] = currentEntry["tags"];
        }
        skills[finalName] = nextEntry;
        delete skills[skillName];
      },
    );
    if (existsSync(oldDir)) {
      rmSync(oldDir, { recursive: true, force: true });
    }
    return { success: true, mode: "rename", name: finalName };
  }

  async importFromZip(opts: {
    data: Uint8Array;
    enable?: boolean;
    targetName?: string | null;
    renameMap?: Record<string, string> | null;
    pawportOwner?: JsonRecord | null;
  }): Promise<JsonRecord> {
    const enable = opts.enable ?? false;
    const targetName = opts.targetName ?? null;
    const renameMap = opts.renameMap ?? null;
    const pawportOwner = opts.pawportOwner ?? null;
    const skillRoot = getWorkspaceSkillsDir(this.workspaceDir);
    mkdirSync(skillRoot, { recursive: true });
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
      const existingOnDisk = entryNamesOnDisk(skillRoot);
      const conflicts: JsonRecord[] = [];
      const planned: Array<[string, string]> = [];
      const seenNames = new Set<string>();
      for (const [skillDir, skillName] of found) {
        validateSkillContent(
          new TextDecoder("utf-8", { fatal: true }).decode(
            readFileSync(join(skillDir, "SKILL.md")),
          ),
        );
        scanSkillDirOrRaise(skillDir, skillName);
        if (seenNames.has(skillName)) {
          conflicts.push(buildImportConflict(skillName, existingOnDisk));
          continue;
        }
        seenNames.add(skillName);
        const targetDir = safeSkillDir(skillRoot, skillName);
        let exists = existsSync(targetDir);
        if (exists && pawportOwner !== null) {
          exists = !discardPreparedPawportSkill(targetDir, pawportOwner);
        }
        if (exists) {
          conflicts.push(buildImportConflict(skillName, existingOnDisk));
          continue;
        }
        planned.push([skillDir, skillName]);
      }
      if (conflicts.length > 0) {
        return {
          imported: [],
          count: 0,
          enabled: false,
          conflicts,
        };
      }
      const imported: string[] = [];
      for (const [skillDir, skillName] of planned) {
        if (importSkillDir(skillDir, skillRoot, skillName, pawportOwner)) {
          imported.push(skillName);
        }
      }
      if (imported.length > 0) {
        reconcileWorkspaceManifest(this.workspaceDir);
        mutateJson(
          getWorkspaceSkillManifestPath(this.workspaceDir),
          defaultWorkspaceManifest(),
          (payload) => {
            const skills = skillsOf(payload);
            for (const name of imported) {
              const entry = skills[name];
              if (isRecord(entry)) {
                entry["installed_from"] = "zip";
                delete entry["installation_origin"];
              }
            }
          },
        );
        if (enable) {
          for (const skillName of imported) this.enableSkill(skillName);
        }
        if (pawportOwner !== null) {
          for (const skillName of imported) {
            commitPawportSkill(
              safeSkillDir(skillRoot, skillName),
              pawportOwner,
            );
          }
        }
      }
      return {
        imported,
        count: imported.length,
        enabled: enable && imported.length > 0,
        conflicts,
      };
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  enableSkill(
    name: string,
    targetWorkspaces: string[] | null = null,
  ): JsonRecord {
    let skillName: string;
    try {
      skillName = normalizeSkillDirName(name);
    } catch (exc) {
      if (!(exc instanceof SkillsError)) throw exc;
      return {
        success: false,
        updated_workspaces: [],
        failed: [basename(this.workspaceDir)],
        reason: "not_found",
      };
    }
    if (
      targetWorkspaces !== null &&
      targetWorkspaces.length > 0 &&
      !targetWorkspaces.includes(basename(this.workspaceDir))
    ) {
      return {
        success: false,
        updated_workspaces: [],
        failed: targetWorkspaces,
        reason: "workspace_mismatch",
      };
    }
    const skillDir = safeSkillDir(
      getWorkspaceSkillsDir(this.workspaceDir),
      skillName,
    );
    if (!existsSync(skillDir)) {
      return {
        success: false,
        updated_workspaces: [],
        failed: [basename(this.workspaceDir)],
        reason: "not_found",
      };
    }
    scanSkillDirOrRaise(skillDir, skillName);
    const updated = mutateJson(
      getWorkspaceSkillManifestPath(this.workspaceDir),
      defaultWorkspaceManifest(),
      (payload) => {
        const entry = skillsEntry(payload, skillName);
        if (entry === null) return false;
        entry["enabled"] = true;
        if (!("channels" in entry)) entry["channels"] = ["all"];
        return true;
      },
    );
    if (!updated) {
      return {
        success: false,
        updated_workspaces: [],
        failed: [basename(this.workspaceDir)],
        reason: "not_found",
      };
    }
    return {
      success: true,
      updated_workspaces: [basename(this.workspaceDir)],
      failed: [],
      reason: null,
    };
  }

  disableSkill(name: string): JsonRecord {
    let skillName: string;
    try {
      skillName = normalizeSkillDirName(name);
    } catch (exc) {
      if (!(exc instanceof SkillsError)) throw exc;
      return { success: false, updated_workspaces: [] };
    }
    const updated = mutateJson(
      getWorkspaceSkillManifestPath(this.workspaceDir),
      defaultWorkspaceManifest(),
      (payload) => {
        const entry = skillsEntry(payload, skillName);
        if (entry === null) return false;
        entry["enabled"] = false;
        return true;
      },
    );
    if (!updated) return { success: false, updated_workspaces: [] };
    return {
      success: true,
      updated_workspaces: [basename(this.workspaceDir)],
    };
  }

  setSkillChannels(name: string, channels: string[] | null): boolean {
    let skillName: string;
    try {
      skillName = normalizeSkillDirName(name);
    } catch (exc) {
      if (!(exc instanceof SkillsError)) throw exc;
      return false;
    }
    const normalized = channels && channels.length > 0 ? channels : ["all"];
    return mutateJson(
      getWorkspaceSkillManifestPath(this.workspaceDir),
      defaultWorkspaceManifest(),
      (payload) => {
        const entry = skillsEntry(payload, skillName);
        if (entry === null) return false;
        entry["channels"] = normalized;
        return true;
      },
    );
  }

  setSkillPreload(name: string, preload: boolean): boolean {
    let skillName: string;
    try {
      skillName = normalizeSkillDirName(name);
    } catch (exc) {
      if (!(exc instanceof SkillsError)) throw exc;
      return false;
    }
    return mutateJson(
      getWorkspaceSkillManifestPath(this.workspaceDir),
      defaultWorkspaceManifest(),
      (payload) => {
        const entry = skillsEntry(payload, skillName);
        if (entry === null) return false;
        entry["preload"] = preload;
        return true;
      },
    );
  }

  setSkillTags(name: string, tags: string[] | null): boolean {
    let skillName: string;
    try {
      skillName = normalizeSkillDirName(name);
    } catch (exc) {
      if (!(exc instanceof SkillsError)) throw exc;
      return false;
    }
    const normalized = tags && tags.length > 0 ? tags : [];
    return mutateJson(
      getWorkspaceSkillManifestPath(this.workspaceDir),
      defaultWorkspaceManifest(),
      (payload) => {
        const entry = skillsEntry(payload, skillName);
        if (entry === null) return false;
        entry["tags"] = normalized;
        return true;
      },
    );
  }

  deleteSkill(name: string): boolean {
    let skillName: string;
    try {
      skillName = normalizeSkillDirName(name);
    } catch (exc) {
      if (!(exc instanceof SkillsError)) throw exc;
      return false;
    }
    const manifest = this.readManifest();
    const skillsRaw = manifest["skills"];
    const entryRaw = isRecord(skillsRaw) ? skillsRaw[skillName] : undefined;
    if (entryRaw === undefined || entryRaw === null) return false;
    const entry: JsonRecord = isRecord(entryRaw) ? entryRaw : {};
    if (entry["enabled"]) return false;
    const skillDir = safeSkillDir(
      getWorkspaceSkillsDir(this.workspaceDir),
      skillName,
    );
    if (existsSync(skillDir)) {
      rmSync(skillDir, { recursive: true, force: true });
    }
    try {
      mutateJson(
        getWorkspaceSkillManifestPath(this.workspaceDir),
        defaultWorkspaceManifest(),
        (payload) => {
          const skills = payload["skills"];
          if (isRecord(skills)) delete skills[skillName];
        },
      );
    } catch {
      throw new SkillsError(
        "Workspace skill files were deleted, but manifest update failed.",
        {
          skill_name: skillName,
          workspace_dir: this.workspaceDir,
          manifest_path: getWorkspaceSkillManifestPath(this.workspaceDir),
        },
      );
    }
    return true;
  }

  loadSkillFile(skillNameIn: string, filePath: string): string | null {
    const normalized = filePath.replaceAll("\\", "/");
    if (
      normalized.includes("..") ||
      normalized.startsWith("/") ||
      !(
        normalized.startsWith("references/") ||
        normalized.startsWith("scripts/")
      )
    ) {
      return null;
    }
    let skillName: string;
    let baseDir: string;
    try {
      skillName = normalizeSkillDirName(skillNameIn);
      baseDir = safeSkillDir(
        getWorkspaceSkillsDir(this.workspaceDir),
        skillName,
      );
    } catch (exc) {
      if (!(exc instanceof SkillsError)) throw exc;
      return null;
    }
    const manifest = this.readManifest();
    const skillsRaw = manifest["skills"];
    if (!isRecord(skillsRaw) || !(skillName in skillsRaw)) return null;
    if (!existsSync(baseDir)) return null;
    const resolvedBase = realpathSync(baseDir);
    const fullPath = realpathSync(join(baseDir, normalized));
    if (!isRelativeTo(fullPath, resolvedBase)) return null;
    let isFile: boolean;
    try {
      isFile = statSync(fullPath).isFile();
    } catch {
      isFile = false;
    }
    if (!isFile) return null;
    return readTextFileWithEncodingFallback(fullPath);
  }
}
