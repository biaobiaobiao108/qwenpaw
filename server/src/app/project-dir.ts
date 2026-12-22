import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { expandHome } from "../config/agent-config.ts";

// Subset of services/project_directory.resolve_effective_project_dirs
// needed by the git routes: pending per-request override (header),
// per-chat meta override (chats.json runtime_context), agent
// project_dirs/project_dir, then workspace fallback. Mode/fork
// overrides belong to the chat runner port.

export function normalizeProjectDir(value: string): string {
  return resolve(expandHome(value.replace(/^~(?=$|\/)/, homedir())));
}

type DirEntry = { path: string; label?: string | null };

export function normalizeDirEntries(raw: unknown): DirEntry[] {
  if (raw === null || raw === undefined) return [];
  const items = Array.isArray(raw) ? raw : [raw];
  const out: DirEntry[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    let pathValue: string | null = null;
    let label: string | null = null;
    if (typeof item === "string") {
      pathValue = item.trim() ? item : null;
    } else if (
      typeof item === "object" &&
      item !== null &&
      !Array.isArray(item)
    ) {
      const rec = item as Record<string, unknown>;
      if (typeof rec.path === "string" && rec.path.trim()) {
        pathValue = rec.path;
        label =
          typeof rec.label === "string" && rec.label.trim()
            ? rec.label.trim()
            : null;
      }
    }
    if (!pathValue) continue;
    const normalized = normalizeProjectDir(pathValue);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(label ? { path: normalized, label } : { path: normalized });
  }
  return out;
}

export function sessionProjectDirsRawFromMeta(meta: unknown): unknown {
  if (typeof meta !== "object" || meta === null || Array.isArray(meta))
    return null;
  const runtimeContext = (meta as Record<string, unknown>).runtime_context;
  if (
    typeof runtimeContext !== "object" ||
    runtimeContext === null ||
    Array.isArray(runtimeContext)
  ) {
    return null;
  }
  const rec = runtimeContext as Record<string, unknown>;
  if (rec.project_dirs !== undefined && rec.project_dirs !== null) {
    return Array.isArray(rec.project_dirs)
      ? rec.project_dirs
      : [rec.project_dirs];
  }
  if (typeof rec.project_dir === "string" && rec.project_dir.trim()) {
    return [rec.project_dir];
  }
  return null;
}

export async function readChatMetaFromFile(
  workspaceDir: string,
  chatId: string,
): Promise<Record<string, unknown> | null> {
  const file = Bun.file(join(workspaceDir, "chats.json"));
  if (!(await file.exists())) return null;
  try {
    const raw = (await file.json()) as Record<string, unknown>;
    const chats = raw.chats;
    if (!Array.isArray(chats)) return null;
    for (const chat of chats) {
      if (typeof chat !== "object" || chat === null || Array.isArray(chat))
        continue;
      const rec = chat as Record<string, unknown>;
      if (rec.id === chatId) {
        const meta = rec.meta;
        return typeof meta === "object" && meta !== null && !Array.isArray(meta)
          ? (meta as Record<string, unknown>)
          : {};
      }
    }
  } catch {
    // Corrupt chats.json behaves as no chats in Python load paths that
    // tolerate it; the caller decides based on null.
  }
  return null;
}

export interface ProjectDirResolution {
  primaryPath: string;
  entries: DirEntry[];
}

export async function resolveProjectDirForRequest(opts: {
  workspaceDir: string;
  agentProjectDirs: unknown;
  chatMeta: unknown;
  pendingOverride: string | null;
}): Promise<ProjectDirResolution> {
  const workspaceDir = normalizeProjectDir(opts.workspaceDir);
  let entries: DirEntry[];
  const sessionRaw = sessionProjectDirsRawFromMeta(opts.chatMeta);
  if (sessionRaw !== null && !opts.pendingOverride) {
    entries = normalizeDirEntries(sessionRaw);
  } else if (opts.pendingOverride) {
    const pendingPath = normalizeProjectDir(opts.pendingOverride);
    let isDir: boolean;
    try {
      isDir = existsSync(pendingPath) && statSync(pendingPath).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) {
      throw new ProjectDirUnavailableError(pendingPath);
    }
    entries = [{ path: pendingPath }];
  } else {
    entries = normalizeDirEntries(opts.agentProjectDirs);
  }
  if (!entries.length) entries = [{ path: workspaceDir }];
  return { primaryPath: entries[0]!.path, entries };
}

export class ProjectDirUnavailableError extends Error {
  readonly path: string;
  constructor(path: string) {
    super(`Project directory is unavailable: ${path}`);
    this.path = path;
  }
}

export const MAX_PROJECT_DIRS = 10;

export interface ResolvedEntry extends DirEntry {
  exists: boolean;
  key: string;
}

// Identity key mirroring services/project_directory.dir_key: filesystem
// identity (dev:ino) when statable, name fallback otherwise.
export function dirKey(raw: string): string {
  try {
    const info = statSync(raw, { bigint: true });
    if (info.ino !== 0n)
      return "id:" + info.dev.toString() + ":" + info.ino.toString();
  } catch {
    // Fall through to name key.
  }
  return "name:" + raw;
}

export function entryKey(entry: DirEntry): string {
  return dirKey(entry.path);
}

export async function resolveProjectDirsForRequest(opts: {
  workspaceDir: string;
  agentProjectDirs: unknown;
  chatMeta: unknown;
  pendingOverride: string | null;
}): Promise<{
  entries: ResolvedEntry[];
  workspaceDir: string;
  workspaceKey: string;
}> {
  const workspaceDir = normalizeProjectDir(opts.workspaceDir);
  let rawEntries: DirEntry[];
  const sessionRaw = sessionProjectDirsRawFromMeta(opts.chatMeta);
  if (sessionRaw !== null && !opts.pendingOverride) {
    rawEntries = normalizeDirEntries(sessionRaw);
  } else if (opts.pendingOverride) {
    const pendingPath = normalizeProjectDir(opts.pendingOverride);
    let isDir: boolean;
    try {
      isDir = existsSync(pendingPath) && statSync(pendingPath).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) throw new ProjectDirUnavailableError(pendingPath);
    rawEntries = [{ path: pendingPath }];
  } else {
    rawEntries = normalizeDirEntries(opts.agentProjectDirs);
  }
  const entries: ResolvedEntry[] = [];
  const seen = new Set<string>();
  for (const entry of rawEntries) {
    const key = dirKey(entry.path);
    if (seen.has(key)) continue;
    seen.add(key);
    let exists: boolean;
    try {
      exists = statSync(entry.path).isDirectory();
    } catch {
      exists = false;
    }
    entries.push({ ...entry, exists, key });
    if (entries.length >= MAX_PROJECT_DIRS) break;
  }
  return { entries, workspaceDir, workspaceKey: dirKey(workspaceDir) };
}
