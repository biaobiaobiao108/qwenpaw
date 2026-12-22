// Port of backup/_ops/storage.py and _utils/constants.py zip lookup.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import {
  BackupConflictError,
  normalizeMeta,
  type BackupDetail,
  type BackupMeta,
  type BackupTrustMode,
} from "./models.ts";
import {
  SIGNING_SCHEME,
  resolveSignatureAction,
  signTrustedBackup,
} from "./signing.ts";
import { entryBytesByName, isZipFile, readCentralDirectory } from "./zip.ts";
export const META_FILE = "meta.json";
export const PREFIX_WORKSPACES = "data/workspaces/";
export const PREFIX_SECRETS = "data/secrets/";
export const PREFIX_SKILL_POOL = "data/skill_pool/";
export const PREFIX_CONFIG = "data/config.json";
const BACKUP_ID_RE = /^[a-zA-Z0-9._-]{1,200}$/;
export function validateBackupId(backupId: string): void {
  if (!BACKUP_ID_RE.test(backupId)) {
    throw new Error(
      `Invalid backup id '${backupId}': must match ${BACKUP_ID_RE.source}`,
    );
  }
}
export function zipPathFor(backupDir: string, backupId: string): string {
  return join(backupDir, `${backupId}.zip`);
}
async function readMetaFromZip(zipPath: string): Promise<BackupMeta | null> {
  const bytes = await entryBytesByName(zipPath, META_FILE);
  if (bytes === null) return null;
  return normalizeMeta(
    JSON.parse(Buffer.from(bytes).toString("utf8")) as unknown,
  );
}
export async function findZipPath(
  backupDir: string,
  backupId: string,
): Promise<string | null> {
  try {
    validateBackupId(backupId);
  } catch {
    return null;
  }
  const canonical = zipPathFor(backupDir, backupId);
  if (existsSync(canonical)) return canonical;
  if (!existsSync(backupDir)) return null;
  const names = readdirSync(backupDir).sort();
  for (const name of names) {
    const path = join(backupDir, name);
    if (path === canonical || !name.endsWith(".zip")) continue;
    try {
      const meta = await readMetaFromZip(path);
      if (meta && meta.id === backupId) return path;
    } catch {
      continue;
    }
  }
  return null;
}
export async function listBackups(backupDir: string): Promise<BackupMeta[]> {
  if (!existsSync(backupDir)) return [];
  const results: BackupMeta[] = [];
  for (const name of readdirSync(backupDir)) {
    if (!name.endsWith(".zip")) continue;
    const path = join(backupDir, name);
    try {
      const meta = await readMetaFromZip(path);
      if (meta) results.push(meta);
    } catch (exc) {
      console.warn(`Skipping invalid backup file: ${name}: ${String(exc)}`);
    }
  }
  results.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  return results;
}
export async function getBackup(
  backupDir: string,
  backupId: string,
): Promise<BackupDetail | null> {
  const zp = await findZipPath(backupDir, backupId);
  if (!zp) return null;
  try {
    const entries = await readCentralDirectory(zp);
    const meta = await readMetaFromZip(zp);
    if (!meta) return null;
    const stats: BackupDetail["workspace_stats"] = {};
    const agentJsonPaths = new Map<string, string>();
    for (const entry of entries) {
      if (entry.isDir || !entry.name.startsWith(PREFIX_WORKSPACES)) continue;
      const segments = entry.name.split("/");
      if (segments.length < 4) continue;
      const aid = segments[2]!;
      const stat = (stats[aid] ??= { files: 0, size: 0 });
      stat.files += 1;
      stat.size += entry.uncompressedSize;
      if (segments.slice(3).join("/") === "agent.json") {
        agentJsonPaths.set(aid, entry.name);
      }
    }
    for (const [aid, jsonPath] of agentJsonPaths) {
      try {
        const bytes = await entryBytesByName(zp, jsonPath);
        if (bytes === null) continue;
        const data = JSON.parse(Buffer.from(bytes).toString("utf8")) as Record<
          string,
          unknown
        >;
        if (typeof data.name === "string" && data.name) {
          stats[aid]!.name = data.name;
        }
      } catch {
        void 0;
      }
    }
    return { ...meta, workspace_stats: stats };
  } catch (exc) {
    console.warn(`Failed to read backup: ${backupId}: ${String(exc)}`);
    return null;
  }
}
export async function deleteBackups(
  backupDir: string,
  ids: string[],
): Promise<{
  deleted: string[];
  failed: Array<{ id: string; reason: string }>;
}> {
  console.log(`Deleting ${ids.length} backup(s): ${ids.join(", ")}`);
  const deleted: string[] = [];
  const failed: Array<{ id: string; reason: string }> = [];
  for (const sid of ids) {
    const zp = await findZipPath(backupDir, sid);
    if (!zp) {
      console.warn(`Delete failed: backup not found: ${sid}`);
      failed.push({ id: sid, reason: "not found" });
      continue;
    }
    try {
      unlinkSync(zp);
      console.log(`Deleted backup: ${sid}`);
      deleted.push(sid);
    } catch (exc) {
      console.error(`Failed to delete backup ${sid}: ${String(exc)}`);
      failed.push({
        id: sid,
        reason: exc instanceof Error ? exc.message : String(exc),
      });
    }
  }
  return { deleted, failed };
}
export async function exportBackup(
  backupDir: string,
  backupId: string,
): Promise<{ zipPath: string; name: string }> {
  const zp = await findZipPath(backupDir, backupId);
  if (!zp) throw new Error(`Backup not found: ${backupId}`);
  const meta = await readMetaFromZip(zp);
  if (!meta) throw new Error(`Backup not found: ${backupId}`);
  return { zipPath: zp, name: meta.name };
}
export async function importBackup(opts: {
  backupDir: string;
  tmpPath: string;
  overwrite?: boolean;
  trustMode?: BackupTrustMode | null;
}): Promise<BackupMeta> {
  const overwrite = opts.overwrite ?? false;
  const trustMode = opts.trustMode ?? null;
  console.log(`Importing backup from ${opts.tmpPath} (overwrite=${overwrite})`);
  if (!isZipFile(opts.tmpPath)) {
    throw new Error("Uploaded file is not a valid zip archive");
  }
  const entries = await readCentralDirectory(opts.tmpPath);
  const meta = await readMetaFromZip(opts.tmpPath);
  if (!meta) throw new Error("Zip does not contain a valid meta.json");
  const signatureAction = await resolveSignatureAction({
    zipPath: opts.tmpPath,
    entries,
    meta,
    backupId: meta.id,
    trustMode,
    operation: "Importing",
    backupDir: opts.backupDir,
  });
  validateBackupId(meta.id);
  mkdirSync(opts.backupDir, { recursive: true });
  const existing = await findZipPath(opts.backupDir, meta.id);
  if (existing !== null && !overwrite) {
    const existingMeta = await readMetaFromZip(existing);
    if (existingMeta) {
      console.warn(
        `Import conflict: backup id=${meta.id} already exists; raising BackupConflictError`,
      );
      throw new BackupConflictError(existingMeta);
    }
  }
  const dest = zipPathFor(opts.backupDir, meta.id);
  const noncanonicalExisting =
    existing !== null && existing !== dest ? existing : null;
  let finalMeta = meta;
  if (signatureAction === "none") {
    renameSync(opts.tmpPath, dest);
  } else {
    finalMeta = await signTrustedBackup({
      srcZip: opts.tmpPath,
      meta,
      backupDir: opts.backupDir,
      destZip: dest,
    });
  }
  if (noncanonicalExisting !== null) {
    try {
      unlinkSync(noncanonicalExisting);
    } catch {
      void 0;
    }
  }
  console.log(
    `Backup imported: id=${meta.id} name='${meta.name}' dest=${dest}`,
  );
  return finalMeta;
}
export { SIGNING_SCHEME };
