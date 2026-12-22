// Port of backup/models.py plus the meta serialization rules the
// signing layer depends on. created_at stays a raw string so the
// canonical signed bytes reproduce whatever the archive carries
// (Python writes six-digit microseconds; TS writes the same shape).
export type BackupTrustMode = "legacy" | "foreign";
export interface BackupScope {
  include_agents: boolean;
  include_global_config: boolean;
  include_secrets: boolean;
  include_skill_pool: boolean;
}
export const DEFAULT_BACKUP_SCOPE: BackupScope = {
  include_agents: true,
  include_global_config: true,
  include_secrets: false,
  include_skill_pool: true,
};
export interface BackupMeta {
  id: string;
  name: string;
  description: string;
  created_at: string;
  version: string;
  scope: BackupScope;
  agent_count: number;
  qwenpaw_version: string;
  system_info: Record<string, unknown>;
  signature: string | null;
  accepted_via_trust: boolean | null;
}
export interface BackupDetail extends BackupMeta {
  workspace_stats: Record<
    string,
    { files: number; size: number; name?: string }
  >;
}
export interface CreateBackupRequest {
  name: string;
  description: string;
  scope: BackupScope;
  agents: string[];
}
export interface RestoreBackupRequest {
  include_agents: boolean;
  agent_ids: string[];
  include_global_config: boolean;
  include_secrets: boolean;
  include_skill_pool: boolean;
  default_workspace_dir: string | null;
  mode: "full" | "custom";
  preserve_local_protected_config: boolean | null;
  trust_mode: BackupTrustMode | null;
}
export type BackupJobStatus =
  | "pending"
  | "running"
  | "cancel_requested"
  | "completed"
  | "failed"
  | "cancelled";
export type BackupJobPhase = "preparing" | "agents" | "finalizing";
export interface BackupJobSnapshot {
  job_id: string;
  backup_id: string;
  status: BackupJobStatus;
  phase: BackupJobPhase;
  percent: number;
  current_agent: string | null;
  agent_index: number;
  total_agents: number;
  result: BackupMeta | null;
  error: string | null;
}
export class BackupValidationError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown> | null;
  constructor(
    code: string,
    message: string,
    details: Record<string, unknown> | null = null,
  ) {
    super(message);
    this.name = "BackupValidationError";
    this.code = code;
    this.details = details;
  }
}
export class BackupConflictError extends Error {
  readonly existingMeta: BackupMeta;
  constructor(existingMeta: BackupMeta) {
    super(`backup_conflict: ${existingMeta.id}`);
    this.name = "BackupConflictError";
    this.existingMeta = existingMeta;
  }
}
export class BackupOperationConflict extends Error {
  readonly activeOperation: string;
  constructor(activeOperation: string) {
    super(`Backup operation already running: ${activeOperation}`);
    this.name = "BackupOperationConflict";
    this.activeOperation = activeOperation;
  }
}
export function normalizeScope(raw: unknown): BackupScope {
  const doc =
    typeof raw === "object" && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const bool = (key: string, fallback: boolean): boolean =>
    typeof doc[key] === "boolean" ? (doc[key] as boolean) : fallback;
  return {
    include_agents: bool("include_agents", true),
    include_global_config: bool("include_global_config", true),
    include_secrets: bool("include_secrets", false),
    include_skill_pool: bool("include_skill_pool", true),
  };
}
export function normalizeMeta(raw: unknown): BackupMeta {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("backup meta must be an object");
  }
  const doc = raw as Record<string, unknown>;
  const str = (key: string, fallback: string): string =>
    typeof doc[key] === "string" ? (doc[key] as string) : fallback;
  const createdRaw = doc.created_at;
  if (typeof createdRaw !== "string" || Number.isNaN(Date.parse(createdRaw))) {
    throw new Error("backup meta created_at is invalid");
  }
  const systemInfo =
    typeof doc.system_info === "object" &&
    doc.system_info !== null &&
    !Array.isArray(doc.system_info)
      ? (doc.system_info as Record<string, unknown>)
      : {};
  return {
    id: str("id", ""),
    name: str("name", ""),
    description: str("description", ""),
    created_at: createdRaw,
    version: str("version", "1"),
    scope: normalizeScope(doc.scope),
    agent_count: typeof doc.agent_count === "number" ? doc.agent_count : 0,
    qwenpaw_version: str("qwenpaw_version", ""),
    system_info: systemInfo,
    signature: typeof doc.signature === "string" ? doc.signature : null,
    accepted_via_trust:
      typeof doc.accepted_via_trust === "boolean"
        ? doc.accepted_via_trust
        : null,
  };
}
export function serializeMeta(meta: BackupMeta): Record<string, unknown> {
  return {
    id: meta.id,
    name: meta.name,
    description: meta.description,
    created_at: meta.created_at,
    version: meta.version,
    scope: {
      include_agents: meta.scope.include_agents,
      include_global_config: meta.scope.include_global_config,
      include_secrets: meta.scope.include_secrets,
      include_skill_pool: meta.scope.include_skill_pool,
    },
    agent_count: meta.agent_count,
    qwenpaw_version: meta.qwenpaw_version,
    system_info: meta.system_info,
    signature: meta.signature,
    accepted_via_trust: meta.accepted_via_trust,
  };
}
export function metaToJson(meta: BackupMeta): string {
  return JSON.stringify(serializeMeta(meta), null, 2);
}
export function nowUtcStamp(): string {
  const iso = new Date().toISOString();
  return iso.replace(/(\.\d{3})Z$/, "$1000Z");
}
export function formatUtcStamp(date: Date): string {
  const iso = date.toISOString();
  return iso.replace(/(\.\d{3})Z$/, "$1000Z");
}
export function stableStringify(value: unknown): string {
  const sortValue = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sortValue);
    if (typeof v === "object" && v !== null) {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(v).sort()) {
        out[key] = sortValue((v as Record<string, unknown>)[key]);
      }
      return out;
    }
    return v;
  };
  return JSON.stringify(sortValue(value));
}
export function normalizeCreateRequest(raw: unknown): CreateBackupRequest {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("backup creation request must be an object");
  }
  const doc = raw as Record<string, unknown>;
  if (typeof doc.name !== "string") {
    throw new Error("name is required");
  }
  return {
    name: doc.name,
    description: typeof doc.description === "string" ? doc.description : "",
    scope: normalizeScope(doc.scope),
    agents: Array.isArray(doc.agents)
      ? doc.agents.filter((a): a is string => typeof a === "string")
      : [],
  };
}
export function normalizeRestoreRequest(raw: unknown): RestoreBackupRequest {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("backup restore request must be an object");
  }
  const doc = raw as Record<string, unknown>;
  const bool = (key: string, fallback: boolean): boolean =>
    typeof doc[key] === "boolean" ? (doc[key] as boolean) : fallback;
  return {
    include_agents: bool("include_agents", true),
    agent_ids: Array.isArray(doc.agent_ids)
      ? doc.agent_ids.filter((a): a is string => typeof a === "string")
      : [],
    include_global_config: bool("include_global_config", true),
    include_secrets: bool("include_secrets", false),
    include_skill_pool: bool("include_skill_pool", true),
    default_workspace_dir:
      typeof doc.default_workspace_dir === "string"
        ? doc.default_workspace_dir
        : null,
    mode: doc.mode === "full" ? "full" : "custom",
    preserve_local_protected_config:
      typeof doc.preserve_local_protected_config === "boolean"
        ? doc.preserve_local_protected_config
        : null,
    trust_mode:
      doc.trust_mode === "legacy" || doc.trust_mode === "foreign"
        ? doc.trust_mode
        : null,
  };
}
export class BackupRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackupRequestError";
  }
}
