import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";

// Sensitive-path rules for the file preview endpoint, mirroring
// FilePathToolGuardian._is_sensitive plus the default deny dirs
// (secret dirs) and config security.file_guard.sensitive_files.
// Posix paths only; the production target is Linux containers.

export function compatSecretDirs(): string[] {
  return [join(homedir(), ".copaw.secret"), join(homedir(), ".qwenpaw.secret")];
}

export interface FileGuardSettings {
  sensitiveFiles: string[];
  allowPreviewOutsideWorkspace: boolean;
}

export function fileGuardSettingsFromRoot(
  root: Record<string, unknown>,
  secretDir: string,
): FileGuardSettings {
  const security = (root.security ?? {}) as Record<string, unknown>;
  const guard = (security.file_guard ?? {}) as Record<string, unknown>;
  const configured = Array.isArray(guard.sensitive_files)
    ? guard.sensitive_files.filter(
        (v): v is string => typeof v === "string" && Boolean(v),
      )
    : [];
  const allowOutside =
    typeof guard.allow_preview_outside_workspace === "boolean"
      ? guard.allow_preview_outside_workspace
      : true;
  const merged = [
    ...configured,
    `${secretDir}${sep}`,
    ...compatSecretDirs().map((d) => `${d}${sep}`),
  ];
  return {
    sensitiveFiles: [...new Set(merged)],
    allowPreviewOutsideWorkspace: allowOutside,
  };
}

export function isSensitivePath(absPath: string, sensitive: string[]): boolean {
  if (!absPath) return false;
  const normalized = resolve(absPath);
  for (const entry of sensitive) {
    if (!entry) continue;
    const expanded = entry.replace(/^~(?=$|\/)/, homedir());
    const isDirEntry =
      expanded.endsWith("/") ||
      expanded.endsWith("\\") ||
      (existsSync(expanded) && statSync(expanded).isDirectory());
    const target = resolve(expanded);
    if (isDirEntry) {
      if (normalized === target) return true;
      if (normalized.startsWith(target + sep)) return true;
    } else if (normalized === target) {
      return true;
    }
  }
  return false;
}
