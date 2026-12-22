// Port of backup/_utils/signing/*. The signature format is a local
// trust marker (hmac-sha256-v1), not a portable certificate: it
// binds canonical meta fields plus every non-meta entry's name and
// bytes to this installation's key in BACKUP_DIR/.signing_key.
// Canonical meta reuses the raw created_at string from the archive
// so Python-signed archives verify unchanged.
import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  writeFileSync,
  closeSync,
} from "node:fs";
import { join, resolve } from "node:path";
import {
  BackupValidationError,
  serializeMeta,
  stableStringify,
  type BackupMeta,
  type BackupTrustMode,
} from "./models.ts";
import {
  ZipWriter,
  hashEntry,
  readCentralDirectory,
  readEntryBytes,
  type ZipEntryInfo,
} from "./zip.ts";
export const SIGNING_SCHEME = "hmac-sha256-v1";
export const META_FILE = "meta.json";
const SIGNED_FIELDS = [
  "id",
  "name",
  "description",
  "created_at",
  "version",
  "scope",
  "agent_count",
  "qwenpaw_version",
  "system_info",
  "accepted_via_trust",
] as const;
export function canonicalMetaBytes(meta: BackupMeta): Buffer {
  const full = serializeMeta(meta);
  const data: Record<string, unknown> = {};
  for (const field of SIGNED_FIELDS) data[field] = full[field];
  return Buffer.from(stableStringify(data), "utf8");
}
interface KeyCache {
  dir: string;
  key: Buffer;
  mtimeMs: number;
}
let keyCache: KeyCache | null = null;
function chmodBestEffort(path: string, mode: number): void {
  try {
    chmodSync(path, mode);
  } catch {
    void 0;
  }
}
function readKeyFile(path: string): { key: Buffer; mtimeMs: number } | null {
  if (!existsSync(path)) return null;
  if (lstatSync(path).isSymbolicLink()) {
    throw new Error("refusing to read signing key from symlink");
  }
  const raw = readFileSync(path, "utf8").trim();
  let key: Buffer;
  try {
    key = Buffer.from(raw, "hex");
  } catch {
    throw new Error("invalid backup signing key encoding");
  }
  if (key.length !== 32) {
    throw new Error("invalid backup signing key length");
  }
  return { key, mtimeMs: statSync(path).mtimeMs };
}
export function getSigningKey(backupDir: string): Buffer {
  const path = join(backupDir, ".signing_key");
  let mtimeMs: number | null;
  try {
    mtimeMs = statSync(path).mtimeMs;
  } catch {
    mtimeMs = null;
  }
  if (
    keyCache &&
    keyCache.dir === backupDir &&
    mtimeMs !== null &&
    keyCache.mtimeMs === mtimeMs
  ) {
    return keyCache.key;
  }
  mkdirSync(backupDir, { recursive: true });
  chmodBestEffort(backupDir, 0o700);
  if (lstatSyncSafe(path)) {
    const existing = readKeyFile(path);
    if (existing) {
      keyCache = {
        dir: backupDir,
        key: existing.key,
        mtimeMs: existing.mtimeMs,
      };
      return existing.key;
    }
  }
  const key = randomBytes(32);
  const fd = openSync(path, "wx", 0o600);
  try {
    writeFileSync(fd, key.toString("hex") + "\n", "utf8");
  } finally {
    closeSync(fd);
  }
  chmodBestEffort(path, 0o600);
  const created = readKeyFile(path);
  keyCache = { dir: backupDir, key, mtimeMs: created?.mtimeMs ?? Date.now() };
  return key;
}
function lstatSyncSafe(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}
export async function computeSignature(
  zipPath: string,
  meta: BackupMeta,
  backupDir: string,
  entries?: ZipEntryInfo[],
): Promise<string> {
  const mac = createHmac("sha256", getSigningKey(backupDir));
  mac.update(Buffer.from("META\u0000", "utf8"));
  mac.update(canonicalMetaBytes({ ...meta, signature: null }));
  mac.update(Buffer.from("\u0000", "utf8"));
  const all = entries ?? (await readCentralDirectory(zipPath));
  const sorted = [...all]
    .filter((entry) => !entry.isDir && entry.name !== META_FILE)
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of sorted) {
    mac.update(Buffer.from("ENTRY\u0000", "utf8"));
    mac.update(Buffer.from(entry.name, "utf8"));
    mac.update(Buffer.from("\u0000", "utf8"));
    let size = 0;
    await hashEntry(zipPath, entry, (chunk) => {
      size += chunk.length;
      mac.update(Buffer.from(chunk));
    });
    const sizeBuf = Buffer.alloc(8);
    sizeBuf.writeBigUInt64BE(BigInt(size));
    mac.update(Buffer.from("\u0000", "utf8"));
    mac.update(sizeBuf);
    mac.update(Buffer.from("\u0000", "utf8"));
  }
  return `${SIGNING_SCHEME}:${mac.digest("hex")}`;
}
export async function verifySignature(
  zipPath: string,
  meta: BackupMeta,
  backupDir: string,
  entries?: ZipEntryInfo[],
): Promise<boolean> {
  if (!meta.signature) return false;
  const sep = meta.signature.indexOf(":");
  if (sep < 0 || meta.signature.slice(0, sep) !== SIGNING_SCHEME) return false;
  const expected = await computeSignature(zipPath, meta, backupDir, entries);
  const a = Buffer.from(meta.signature, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}
export function signatureError(meta: BackupMeta): BackupValidationError {
  if (!meta.signature) {
    return new BackupValidationError(
      "backup_legacy_unsigned",
      "Backup has no local signature and must be explicitly trusted.",
    );
  }
  const sep = meta.signature.indexOf(":");
  const scheme = sep >= 0 ? meta.signature.slice(0, sep) : "";
  if (sep < 0 || scheme !== SIGNING_SCHEME) {
    return new BackupValidationError(
      "backup_unknown_signature_scheme",
      "Backup signature uses an unknown signing scheme.",
    );
  }
  return new BackupValidationError(
    "backup_signature_mismatch",
    "Backup signature does not match this instance.",
  );
}
export type SignatureAction = "none" | "sign_trusted";
export async function resolveSignatureAction(opts: {
  zipPath: string;
  entries: ZipEntryInfo[];
  meta: BackupMeta;
  backupId: string;
  trustMode: BackupTrustMode | null;
  operation: string;
  backupDir: string;
}): Promise<SignatureAction> {
  if (opts.meta.signature) {
    if (
      await verifySignature(
        opts.zipPath,
        opts.meta,
        opts.backupDir,
        opts.entries,
      )
    ) {
      return "none";
    }
    if (opts.trustMode === "foreign") {
      console.warn(
        `${opts.operation} foreign signed backup after explicit trust: ${opts.backupId}`,
      );
      return "sign_trusted";
    }
    throw signatureError(opts.meta);
  }
  if (opts.trustMode !== "legacy") {
    throw signatureError(opts.meta);
  }
  console.warn(
    `${opts.operation} legacy unsigned backup after explicit trust: ${opts.backupId}`,
  );
  return "sign_trusted";
}
export async function signTrustedBackup(opts: {
  srcZip: string;
  meta: BackupMeta;
  backupDir: string;
  destZip?: string;
}): Promise<BackupMeta> {
  const dest = opts.destZip ?? opts.srcZip;
  const signedMeta: BackupMeta = {
    ...opts.meta,
    accepted_via_trust: true,
    signature: null,
  };
  const signature = await computeSignature(
    opts.srcZip,
    signedMeta,
    opts.backupDir,
  );
  const finalMeta: BackupMeta = { ...signedMeta, signature };
  const tmp = dest + ".resign.tmp";
  const entries = await readCentralDirectory(opts.srcZip);
  const writer = new ZipWriter(tmp);
  try {
    await writer.addBytes(
      META_FILE,
      Buffer.from(JSON.stringify(serializeMeta(finalMeta), null, 2), "utf8"),
    );
    for (const entry of entries) {
      if (entry.name === META_FILE) continue;
      if (entry.isDir) {
        await writer.addDir(entry.name, {
          date: entry.date,
          externalAttr: entry.externalAttr,
        });
      } else {
        const data = await readEntryBytes(opts.srcZip, entry);
        await writer.addBytes(entry.name, data, {
          date: entry.date,
          externalAttr: entry.externalAttr,
        });
      }
    }
    writer.close();
  } catch (exc) {
    try {
      writer.close();
    } catch {
      void 0;
    }
    const { unlinkSync } = await import("node:fs");
    try {
      unlinkSync(tmp);
    } catch {
      void 0;
    }
    throw exc;
  }
  const { renameSync } = await import("node:fs");
  renameSync(tmp, dest);
  return finalMeta;
}
export function sha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}
export function resolveBackupDir(workingDir: string): string {
  const explicit = process.env.QWENPAW_BACKUP_DIR;
  if (explicit) return resolve(explicit);
  return resolve(`${workingDir}.backups`);
}
