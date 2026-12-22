// Port of agents/skill_system/models.py: shared models and constants.

export const ALL_SKILL_ROUTING_CHANNELS = [
  "console",
  "discord",
  "telegram",
  "feishu",
  "qq",
  "wechat",
] as const;

export interface BuiltinSkillVariant {
  name: string;
  language: string;
  sourceName: string;
  skillDir: string;
  skillMdPath: string;
  description: string;
  versionText: string;
}

export interface BuiltinSkillIdentity {
  name: string;
  language: string;
  sourceName: string;
}

export interface SkillInfo {
  name: string;
  description: string;
  versionText: string;
  installationOrigin: Record<string, unknown> | null;
  content: string;
  source: string;
  references: Record<string, unknown>;
  scripts: Record<string, unknown>;
  emoji: string;
}

export function skillInfoToDict(info: SkillInfo): Record<string, unknown> {
  return {
    name: info.name,
    description: info.description,
    version_text: info.versionText,
    installation_origin: info.installationOrigin,
    content: info.content,
    source: info.source,
    references: info.references,
    scripts: info.scripts,
    emoji: info.emoji,
  };
}

export interface SkillRequirements {
  requireBins: string[];
  requireEnvs: string[];
  requireMcps: string[];
}

export function skillRequirementsToDict(
  req: SkillRequirements,
): Record<string, unknown> {
  return {
    require_bins: req.requireBins,
    require_envs: req.requireEnvs,
    require_mcps: req.requireMcps,
  };
}

// Errors (exceptions.py SkillsError family)

export class SkillsError extends Error {
  readonly errorCode: string = "SKILLS_ERROR";
  readonly details: Record<string, unknown>;
  constructor(message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "SkillsError";
    this.details = details;
  }
}

export class SkillConflictError extends SkillsError {
  readonly detail: Record<string, unknown>;
  constructor(detail: Record<string, unknown>) {
    super(String(detail["message"] ?? "") || "Skill conflict", detail);
    this.name = "SkillConflictError";
    this.detail = detail;
  }
}

export class SkillImportCancelled extends SkillsError {
  constructor(message: string = "Skill import cancelled by user") {
    super(message);
    this.name = "SkillImportCancelled";
  }
}
