// Shared injection points for guardians. Python reads these from
// config.json and per-turn context vars; the TS builder passes the
// same values in, so guardian logic never imports config loading.
import type { ToolGuardConfigLike } from "../utils.ts";

export interface CustomGuardRuleConfig {
  id: string;
  tools?: string[];
  tool?: string | string[];
  params?: string[];
  param?: string | string[];
  category: string;
  severity: string;
  patterns?: string[];
  exclude_patterns?: string[];
  excludePatterns?: string[];
  description?: string;
  remediation?: string;
}

export interface ToolGuardSectionConfig extends ToolGuardConfigLike {
  disabled_rules?: string[];
  custom_rules?: CustomGuardRuleConfig[];
  shell_evasion_checks?: Record<string, boolean>;
}

export interface FileGuardSectionConfig {
  enabled?: boolean;
  sensitive_files?: string[];
}

export interface GuardianConfig {
  toolGuard?: ToolGuardSectionConfig | null;
  fileGuard?: FileGuardSectionConfig | null;
}

export type GuardianConfigSource =
  GuardianConfig | (() => GuardianConfig | null | undefined) | null | undefined;

export interface GuardianContext {
  workspaceRoot?: string | (() => string);
  projectDirs?: string[] | (() => string[]);
  config?: GuardianConfigSource;
}

export function resolveWorkspaceRoot(ctx?: GuardianContext | null): string {
  const wr = ctx?.workspaceRoot;
  if (typeof wr === "function") return wr();
  if (typeof wr === "string" && wr !== "") return wr;
  return process.cwd();
}

export function resolveProjectDirs(ctx?: GuardianContext | null): string[] {
  const pd = ctx?.projectDirs;
  if (typeof pd === "function") return pd();
  if (Array.isArray(pd)) return pd;
  return [];
}

export function guardianConfig(
  ctx?: GuardianContext | null,
): GuardianConfig | null {
  const c = ctx?.config;
  if (typeof c === "function") return c() ?? null;
  return c ?? null;
}
