import { randomBytes } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { SecretStore } from "../security/secret-store.ts";
import {
  envKeyIdentity,
  isBootstrapProtectedEnvKey,
  isInternalEnvKey,
  isManagedControlKey,
  validateUniqueEnvKeys,
} from "./registry.ts";

// Encrypted envs.json under the secret dir, legacy migration,
// corrupt-file quarantine, and live process.env sync (bootstrap-
// protected and internal keys excluded). Writes are atomic
// tmp+rename with the same 0600 mode.

export const BASE_PATH_ENV = "QWENPAW_BASE_PATH";

export function resolveSecretDir(
  workingDir: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const explicit = env.QWENPAW_SECRET_DIR;
  if (explicit) {
    return resolve(explicit.replace(/^~(?=$|\/)/, homedir()));
  }
  return resolve(`${workingDir}.secret`);
}

export function envsJsonPath(secretDir: string): string {
  return join(secretDir, "envs.json");
}

function chmodBestEffort(path: string, mode: number): void {
  try {
    chmodSync(path, mode);
  } catch {
    // Filesystems without POSIX modes.
  }
}

function prepareSecretParent(filePath: string): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  chmodBestEffort(dir, 0o700);
}

function samePath(a: string, b: string): boolean {
  try {
    return resolve(a) === resolve(b);
  } catch {
    return false;
  }
}

function writeJsonAtomicSync(
  path: string,
  payload: unknown,
  mode = 0o600,
): void {
  prepareSecretParent(path);
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, JSON.stringify(payload, null, 2), "utf8");
  chmodBestEffort(tmp, mode);
  renameSync(tmp, path);
}

export class EnvStore {
  private secretDir: string;
  private workingDir: string;
  private secrets: SecretStore;
  private hostEnvValues = new Map<string, string | undefined>();
  private desktopRootForced = false;
  private queue: Promise<void> = Promise.resolve();

  constructor(workingDir: string, secrets: SecretStore, secretDir?: string) {
    this.workingDir = workingDir;
    this.secretDir = secretDir ?? resolveSecretDir(workingDir);
    this.secrets = secrets;
  }

  get path(): string {
    return envsJsonPath(this.secretDir);
  }

  private withLock<T>(fn: () => T): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  forceDesktopBasePathRoot(): void {
    this.desktopRootForced = true;
    process.env[BASE_PATH_ENV] = "/";
  }

  private legacyCandidates(): string[] {
    return [
      // The TS build has no package
      // assets, so only the working-dir legacy location applies.
      join(this.workingDir, "envs.json"),
    ];
  }

  private migrateLegacy(path: string): void {
    if (process.env.QWENPAW_RUNTIME_ID || existsSync(path)) return;
    try {
      if (existsSync(path) && !statSync(path).isFile()) {
        console.error(
          `envs.json path exists but is not a regular file: ${path}`,
        );
        return;
      }
    } catch {
      return;
    }
    for (const legacy of this.legacyCandidates()) {
      try {
        if (!existsSync(legacy) || !statSync(legacy).isFile()) continue;
        if (samePath(legacy, path)) continue;
        prepareSecretParent(path);
        copyFileSync(legacy, path);
        chmodBestEffort(path, 0o600);
        return;
      } catch (exc) {
        console.warn(
          `Failed to migrate legacy envs.json from ${legacy}: ${String(exc)}`,
        );
      }
    }
  }

  private quarantineCorrupt(path: string, exc: unknown): void {
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
    const quarantined = `${path}.corrupt-${stamp}-${randomBytes(4).toString("hex")}`;
    try {
      renameSync(path, quarantined);
      chmodBestEffort(quarantined, 0o600);
    } catch (qExc) {
      console.error(
        `Failed to quarantine corrupt envs.json at ${path}: ${String(qExc)}`,
      );
      throw qExc;
    }
    console.warn(
      `Failed to load envs.json from ${path}; quarantined it to ${quarantined}: ${String(exc)}`,
    );
  }

  private rewriteEncrypted(path: string, envs: Record<string, string>): void {
    try {
      const encrypted: Record<string, string> = {};
      for (const [k, v] of Object.entries(envs)) {
        encrypted[k] = this.secrets.encryptValueIfNeeded(v);
      }
      prepareSecretParent(path);
      chmodBestEffort(path, 0o600);
      writeJsonAtomicSync(path, encrypted);
    } catch (exc) {
      console.warn(`Failed to re-encrypt envs.json: ${String(exc)}`);
    }
  }

  private loadUnlocked(
    path: string,
    failOnOsError = false,
  ): Record<string, string> {
    try {
      if (existsSync(path) && !statSync(path).isFile()) {
        console.error(
          `envs.json path exists but is not a regular file: ${path}`,
        );
        return {};
      }
    } catch {
      return {};
    }
    if (!existsSync(path)) return {};
    try {
      const rawText = readFileSync(path, "utf8");
      const data = (rawText.trim() ? JSON.parse(rawText) : {}) as unknown;
      if (typeof data !== "object" || data === null || Array.isArray(data)) {
        throw new Error("envs.json root must be a JSON object");
      }
      const raw: Record<string, string> = {};
      for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
        raw[k] = String(v);
      }
      const hasPlaintext = Object.values(raw).some(
        (v) => v && !this.secrets.isEncrypted(v),
      );
      const decrypted: Record<string, string> = {};
      for (const [k, v] of Object.entries(raw)) {
        try {
          decrypted[k] = this.secrets.decrypt(v);
        } catch (exc) {
          const wrapped = new Error(
            `Failed to decrypt envs.json entry '${k}': ${exc instanceof Error ? exc.message : String(exc)}`,
          ) as Error & { code?: string };
          wrapped.code = "EDECRYPT";
          throw wrapped;
        }
      }
      if (hasPlaintext) this.rewriteEncrypted(path, decrypted);
      return decrypted;
    } catch (exc) {
      if (exc instanceof SyntaxError || exc instanceof Error) {
        // JSON parse failures and shape errors quarantine; OS errors
        // only fail when the caller asked for it.
        const code = (exc as NodeJS.ErrnoException).code;
        if (code === "EDECRYPT") {
          console.error(
            `Failed to decrypt envs.json at ${path}; refusing to quarantine or drop values: ${String(exc)}`,
          );
          throw exc;
        }
        if (code === "ENOENT" || code === "EACCES" || code === "EPERM") {
          console.warn(
            `Failed to read envs.json from ${path} due to OS error: ${String(exc)}`,
          );
          if (failOnOsError) throw exc;
          return {};
        }
        this.quarantineCorrupt(path, exc);
      }
      return {};
    }
  }

  load(): Promise<Record<string, string>> {
    return this.withLock(() => {
      this.migrateLegacy(this.path);
      return this.loadUnlocked(this.path);
    });
  }

  loadSync(): Record<string, string> {
    this.migrateLegacy(this.path);
    return this.loadUnlocked(this.path);
  }

  private applyToEnviron(envs: Record<string, string>, overwrite = true): void {
    const seen = new Set<string>();
    for (const [key, value] of Object.entries(envs)) {
      if (isInternalEnvKey(key) || isManagedControlKey(key)) continue;
      const identity = envKeyIdentity(key);
      if (this.desktopRootForced && identity === BASE_PATH_ENV) continue;
      if (seen.has(identity)) {
        console.warn(`Skipping case-conflicting environment variable: ${key}`);
        continue;
      }
      seen.add(identity);
      if (!this.hostEnvValues.has(key)) {
        this.hostEnvValues.set(key, process.env[key]);
      }
      if (!overwrite && process.env[key] !== undefined) continue;
      process.env[key] = value;
    }
  }

  private removeFromEnviron(key: string): void {
    if (isInternalEnvKey(key)) return;
    const identity = envKeyIdentity(key);
    if (this.desktopRootForced && identity === BASE_PATH_ENV) return;
    const inherited = this.hostEnvValues.get(key);
    if (inherited === undefined) delete process.env[key];
    else process.env[key] = inherited;
  }

  private syncEnviron(
    oldEnvs: Record<string, string>,
    next: Record<string, string>,
  ): void {
    for (const [key, oldValue] of Object.entries(oldEnvs)) {
      if (envKeyIdentity(key) === BASE_PATH_ENV) continue;
      if (!(key in next) && process.env[key] === oldValue) {
        this.removeFromEnviron(key);
      }
    }
    const live: Record<string, string> = {};
    for (const [k, v] of Object.entries(next)) {
      if (envKeyIdentity(k) !== BASE_PATH_ENV) live[k] = v;
    }
    this.applyToEnviron(live, true);
  }

  private saveUnlocked(
    envs: Record<string, string>,
    path: string,
    old: Record<string, string>,
  ): void {
    validateUniqueEnvKeys(Object.keys(envs));
    for (const [key, value] of Object.entries(envs)) {
      if (isInternalEnvKey(key)) {
        if (!(key in old) || old[key] !== value) {
          throw new Error(`Environment variable is managed: ${key}`);
        }
      } else if (isManagedControlKey(key)) {
        throw new Error(`Environment variable is managed: ${key}`);
      }
    }
    if (existsSync(path) && !statSync(path).isFile()) {
      const err = new Error(
        `envs.json path exists but is not a regular file: ${path}`,
      ) as NodeJS.ErrnoException;
      err.code = "EISDIR";
      throw err;
    }
    prepareSecretParent(path);
    const encrypted: Record<string, string> = {};
    for (const [k, v] of Object.entries(envs)) {
      encrypted[k] = this.secrets.encryptValueIfNeeded(v);
    }
    writeJsonAtomicSync(path, encrypted);
    this.syncEnviron(old, envs);
  }

  save(envs: Record<string, string>): Promise<void> {
    return this.withLock(() => {
      this.migrateLegacy(this.path);
      const old = this.loadUnlocked(this.path, true);
      this.saveUnlocked(envs, this.path, old);
    });
  }

  set(key: string, value: string): Promise<Record<string, string>> {
    return this.withLock(() => {
      this.migrateLegacy(this.path);
      const old = this.loadUnlocked(this.path);
      const envs = { ...old, [key]: value };
      this.saveUnlocked(envs, this.path, old);
      return envs;
    });
  }

  update(updates: Record<string, string>): Promise<Record<string, string>> {
    return this.withLock(() => {
      this.migrateLegacy(this.path);
      const old = this.loadUnlocked(this.path);
      const envs = { ...old, ...updates };
      this.saveUnlocked(envs, this.path, old);
      return envs;
    });
  }

  delete(key: string): Promise<Record<string, string>> {
    return this.withLock(() => {
      this.migrateLegacy(this.path);
      const old = this.loadUnlocked(this.path);
      const envs = { ...old };
      delete envs[key];
      this.saveUnlocked(envs, this.path, old);
      return envs;
    });
  }

  loadIntoEnviron(): Record<string, string> {
    const envs = this.loadSync();
    const blocked = Object.keys(envs).filter((k) => isInternalEnvKey(k));
    for (const key of blocked) {
      console.warn(
        `Ignoring internally managed environment variable from ${this.path}: ${key}`,
      );
    }
    const bootstrap: Record<string, string> = {};
    for (const [k, v] of Object.entries(envs)) {
      if (!isBootstrapProtectedEnvKey(k)) bootstrap[k] = v;
    }
    this.applyToEnviron(bootstrap, true);
    return envs;
  }
}
