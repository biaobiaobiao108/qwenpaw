import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

// On-disk format is the Fernet token (AES-128-CBC + HMAC-SHA256,
// "ENC:" prefix) keyed by the same 32-byte master key, so values
// encrypted by the previous build decrypt here and vice versa. The
// OS keychain is reached through the platform secret-tool/
// security CLIs because Bun has no keyring API; containers/CI/
// headless Linux skip it.

export const ENC_PREFIX = "ENC:";
export const KEYRING_ACCOUNT_ENV = "QWENPAW_KEYRING_ACCOUNT";

const KEYRING_SERVICE = "qwenpaw";
const KEYRING_SERVICE_LEGACY = "copaw";
const KEYRING_ACCOUNT = "master_key";
const KEYRING_TIMEOUT_MS = 10_000;

function envBool(env: NodeJS.ProcessEnv, key: string): boolean {
  const v = (env[key] ?? "").trim().toLowerCase();
  return v === "true" || v === "1" || v === "yes" || v === "on";
}

export function shouldSkipKeyring(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (envBool(env, "QWENPAW_DISABLE_KEYRING")) return true;
  if (envBool(env, "QWENPAW_RUNNING_IN_CONTAINER")) return true;
  if (process.platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY) {
    return true;
  }
  const ci = (env.CI ?? "").toLowerCase();
  return ci === "true" || ci === "1";
}

function runSecretCli(args: string[]): string | null {
  try {
    const proc = Bun.spawnSync([args[0]!, ...args.slice(1)], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: KEYRING_TIMEOUT_MS,
    });
    if (proc.exitCode !== 0) return null;
    const out = new TextDecoder().decode(proc.stdout).trim();
    return out ? out : null;
  } catch {
    return null;
  }
}

// Linux containers only: the macOS `security` keychain CLI
// branch is deleted; secret-tool is the sole keyring backend.
function keyringGet(service: string, account: string): string | null {
  return runSecretCli([
    "secret-tool",
    "lookup",
    "service",
    service,
    "account",
    account,
  ]);
}

function keyringSet(service: string, account: string, value: string): boolean {
  try {
    const proc = Bun.spawnSync(
      [
        "secret-tool",
        "store",
        "--label=qwenpaw",
        "service",
        service,
        "account",
        account,
      ],
      {
        stdin: new Blob([value]),
        stdout: "pipe",
        stderr: "pipe",
        timeout: KEYRING_TIMEOUT_MS,
      },
    );
    return proc.exitCode === 0;
  } catch {
    return false;
  }
}

function base64UrlDecode(text: string): Buffer {
  let normalized = text.replace(/-/g, "+").replace(/_/g, "/");
  while (normalized.length % 4) normalized += "=";
  return Buffer.from(normalized, "base64");
}

function base64UrlEncode(data: Buffer): string {
  return data.toString("base64").replace(/\+/g, "-").replace(/\//g, "_");
}

interface FernetParts {
  signingKey: Buffer;
  encryptionKey: Buffer;
}

export class SecretStore {
  private secretDir: string;
  private env: NodeJS.ProcessEnv;
  private cachedKey: Buffer | null = null;

  constructor(secretDir: string, env: NodeJS.ProcessEnv = process.env) {
    this.secretDir = secretDir;
    this.env = env;
  }

  account(): string {
    const explicit = (this.env[KEYRING_ACCOUNT_ENV] ?? "").trim();
    if (explicit) return explicit;
    const relocated = Boolean(
      this.env.QWENPAW_WORKING_DIR || this.env.QWENPAW_SECRET_DIR,
    );
    if (!relocated) return KEYRING_ACCOUNT;
    const digest = createHash("sha256")
      .update(this.secretDir, "utf8")
      .digest("hex")
      .slice(0, 16);
    return `${KEYRING_ACCOUNT}:${digest}`;
  }

  private masterKeyFile(): string {
    return join(this.secretDir, ".master_key");
  }

  private readKeyFile(): string | null {
    const path = this.masterKeyFile();
    if (!existsSync(path)) return null;
    let content: string;
    try {
      content = readFileSync(path, "utf8").trim();
    } catch (exc) {
      console.error(`Failed to read master key file ${path}: ${String(exc)}`);
      throw new Error(
        `Master key file ${path} exists but could not be read. Repair it or restore it from backup; refusing to generate a replacement over encrypted secrets.`,
        { cause: exc },
      );
    }
    if (!content || !/^[0-9a-fA-F]{64}$/.test(content)) {
      throw new Error(
        `Master key file ${path} is corrupt. Repair it or restore it from backup; refusing to generate a replacement over encrypted secrets.`,
      );
    }
    try {
      const mode = statSync(path).mode & 0o777;
      if (mode & 0o077) chmodSync(path, mode & 0o600);
    } catch {
      // Keep using the existing key.
    }
    return content;
  }

  private writeKeyFile(keyHex: string): void {
    mkdirSync(this.secretDir, { recursive: true });
    writeFileSync(this.masterKeyFile(), keyHex, "utf8");
    try {
      chmodSync(this.masterKeyFile(), 0o600);
    } catch {
      // Best effort.
    }
  }

  reloadMasterKeyFromDisk(): void {
    this.cachedKey = null;
    let keyHex: string | null;
    try {
      keyHex = this.readKeyFile();
    } catch (exc) {
      console.error(`Failed to reload master key from disk: ${String(exc)}`);
      return;
    }
    if (!keyHex) return;
    if (!shouldSkipKeyring(this.env)) {
      keyringSet(KEYRING_SERVICE, this.account(), keyHex);
    }
  }

  masterKey(): Buffer {
    if (this.cachedKey) return this.cachedKey;
    const account = this.account();
    const skip = shouldSkipKeyring(this.env);
    let keyHex: string | null = null;
    if (!skip) {
      keyHex =
        keyringGet(KEYRING_SERVICE, account) ??
        keyringGet(KEYRING_SERVICE_LEGACY, account);
      if (keyHex && !/^[0-9a-fA-F]{64}$/.test(keyHex)) keyHex = null;
    }
    if (!keyHex) {
      keyHex = this.readKeyFile();
      if (keyHex && !skip) keyringSet(KEYRING_SERVICE, account, keyHex);
    }
    if (!keyHex) {
      keyHex = randomBytes(32).toString("hex");
      if (!skip) keyringSet(KEYRING_SERVICE, account, keyHex);
      this.writeKeyFile(keyHex);
    }
    this.cachedKey = Buffer.from(keyHex, "hex");
    return this.cachedKey;
  }

  private fernetKeys(): FernetParts {
    const raw = this.masterKey();
    // Fernet(base64.urlsafe_b64encode(raw[:32])); Fernet splits
    // the 32 bytes into signing (first 16) and encryption (last 16).
    return {
      signingKey: raw.subarray(0, 16),
      encryptionKey: raw.subarray(16, 32),
    };
  }

  encrypt(plaintext: string): string {
    if (!plaintext) return plaintext;
    const { signingKey, encryptionKey } = this.fernetKeys();
    const iv = randomBytes(16);
    const cipher = createCipheriv("aes-128-cbc", encryptionKey, iv);
    const ciphertext = Buffer.concat([
      cipher.update(Buffer.from(plaintext, "utf8")),
      cipher.final(),
    ]);
    const timestamp = Buffer.alloc(8);
    timestamp.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000)));
    const body = Buffer.concat([
      Buffer.from([0x80]),
      timestamp,
      iv,
      ciphertext,
    ]);
    const sig = createHmac("sha256", signingKey).update(body).digest();
    return ENC_PREFIX + base64UrlEncode(Buffer.concat([body, sig]));
  }

  decrypt(value: string): string {
    if (!value || !value.startsWith(ENC_PREFIX)) return value;
    const token = base64UrlDecode(value.slice(ENC_PREFIX.length));
    if (token.length < 57 || token[0] !== 0x80)
      throw new Error("bad fernet token");
    const { signingKey, encryptionKey } = this.fernetKeys();
    const body = token.subarray(0, token.length - 32);
    const sig = token.subarray(token.length - 32);
    const expected = createHmac("sha256", signingKey).update(body).digest();
    if (sig.length !== expected.length || !timingSafeEqual(sig, expected)) {
      throw new Error("fernet signature mismatch");
    }
    const iv = body.subarray(9, 25);
    const ciphertext = body.subarray(25);
    const decipher = createDecipheriv("aes-128-cbc", encryptionKey, iv);
    const plain = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]);
    return plain.toString("utf8");
  }

  isEncrypted(value: string): boolean {
    return Boolean(value) && value.startsWith(ENC_PREFIX);
  }

  encryptValueIfNeeded(value: string): string {
    return value && !this.isEncrypted(value) ? this.encrypt(value) : value;
  }

  encryptDictFields(
    data: Record<string, unknown>,
    fields: Iterable<string>,
  ): Record<string, unknown> {
    const out = { ...data };
    for (const f of fields) {
      const v = out[f];
      if (typeof v === "string" && v && !this.isEncrypted(v))
        out[f] = this.encrypt(v);
    }
    return out;
  }

  decryptDictFields(
    data: Record<string, unknown>,
    fields: Iterable<string>,
  ): Record<string, unknown> {
    const out = { ...data };
    for (const f of fields) {
      const v = out[f];
      if (typeof v === "string" && v) out[f] = this.decrypt(v);
    }
    return out;
  }
}

export const PROVIDER_SECRET_FIELDS = new Set(["api_key"]);
export const AUTH_SECRET_FIELDS = new Set(["jwt_secret"]);

export function maskSecretValue(value: string): string {
  if (!value) return value;
  const length = value.length;
  if (length <= 8) return "*".repeat(length);
  if (length <= 12) {
    return `${value.slice(0, 1)}${"*".repeat(Math.max(length - 2, 4))}${value.slice(-1)}`;
  }
  const prefixLen = length > 2 && value[2] === "-" ? 3 : 2;
  const prefix = value.slice(0, prefixLen);
  const suffixLen = length >= 16 ? 4 : 2;
  const suffix = value.slice(-suffixLen);
  const maskedLen = Math.max(length - prefixLen - suffixLen, 4);
  return `${prefix}${"*".repeat(maskedLen)}${suffix}`;
}

export function restoreMaskedSecretValue(
  incoming: string,
  existing: string,
): string {
  if (existing && incoming === maskSecretValue(existing)) return existing;
  return incoming;
}
