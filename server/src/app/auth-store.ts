import {
  createHash,
  createHmac,
  randomBytes,
  scryptSync,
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
import { isIP } from "node:net";
import { dirname, join } from "node:path";
import {
  AUTH_SECRET_FIELDS,
  type SecretStore,
} from "../security/secret-store.ts";

// Single-user auth.json in the secret dir, scrypt password hashes
// (legacy salted SHA-256 hashes verify and migrate on login),
// HMAC-signed tokens (base64url(payload).hex-signature), jti
// revocation list, jwt_secret encrypted through the Fernet secret
// store. Tokens minted by the previous build verify here because
// the signature covers the encoded payload string as transmitted.

export const TOKEN_EXPIRY_SECONDS = 7 * 24 * 3600;
export const TOKEN_EXPIRY_MAX = 30 * 24 * 3600;
export const FILE_ACCESS_SCOPE = "file-read";
export const FILE_ACCESS_MAX_SECONDS = 15 * 60;

export const PUBLIC_PATHS = new Set([
  "/api/auth/login",
  "/api/auth/status",
  "/api/auth/register",
  "/api/version",
  // Docker HEALTHCHECK, compose healthcheck and probes run without a
  // token; the body only exposes startup state, agent ids and uptime.
  "/api/healthz",
  "/api/settings/language",
  "/api/settings/upload-limit",
  "/api/mcp/oauth/callback",
]);

export const PUBLIC_PREFIXES = ["/assets/", "/logo.png", "/qwenpaw-symbol.svg"];

export function envFlagEnabled(env: NodeJS.ProcessEnv, key: string): boolean {
  const v = (env[key] ?? "").trim().toLowerCase();
  return v === "true" || v === "1" || v === "yes";
}

export function isAuthEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return envFlagEnabled(env, "QWENPAW_AUTH_ENABLED");
}

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 32;
const SCRYPT_PREFIX = "scrypt$";

function isLegacyHash(storedHash: string): boolean {
  return !storedHash.startsWith(SCRYPT_PREFIX);
}

export function hashPassword(
  password: string,
  salt?: string,
): { hash: string; salt: string } {
  const actualSalt = salt ?? randomBytes(16).toString("hex");
  const derived = scryptSync(
    password,
    Buffer.from(actualSalt, "hex"),
    SCRYPT_KEYLEN,
    { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P },
  );
  const hash = `${SCRYPT_PREFIX}${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${actualSalt}$${derived.toString("hex")}`;
  return { hash, salt: actualSalt };
}

export function verifyPassword(
  password: string,
  storedHash: string,
  salt: string,
): boolean {
  try {
    if (storedHash.startsWith(SCRYPT_PREFIX)) {
      const parts = storedHash.split("$");
      if (parts.length !== 6) return false;
      const n = Number(parts[1]);
      const r = Number(parts[2]);
      const p = Number(parts[3]);
      const saltHex = parts[4]!;
      const expectedHex = parts[5]!;
      if (
        !Number.isInteger(n) ||
        !Number.isInteger(r) ||
        !Number.isInteger(p) ||
        n <= 1 ||
        r <= 0 ||
        p <= 0 ||
        !/^[0-9a-f]*$/i.test(saltHex) ||
        !/^[0-9a-f]+$/i.test(expectedHex) ||
        expectedHex.length % 2 !== 0
      ) {
        return false;
      }
      const derived = scryptSync(
        password,
        Buffer.from(saltHex, "hex"),
        expectedHex.length / 2,
        { N: n, r, p },
      );
      const expected = Buffer.from(expectedHex, "hex");
      return (
        derived.length === expected.length && timingSafeEqual(derived, expected)
      );
    }
    const legacy = createHash("sha256")
      .update(salt + password, "utf8")
      .digest("hex");
    return (
      legacy.length === storedHash.length &&
      timingSafeEqual(Buffer.from(legacy), Buffer.from(storedHash))
    );
  } catch {
    return false;
  }
}

interface AuthUser {
  username: string;
  password_hash: string;
  password_salt: string;
}

type AuthData = {
  user?: AuthUser;
  jwt_secret?: string;
  revoked_tokens?: string[];
  revoked_tokens_meta?: Record<string, number>;
  _auth_load_error?: boolean;
  [k: string]: unknown;
};

function authFileCacheKey(path: string): string | null {
  try {
    const st = statSync(path);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return null;
  }
}

export class AuthStore {
  readonly file: string;
  private secrets: SecretStore;

  constructor(secretDir: string, secrets: SecretStore) {
    this.file = join(secretDir, "auth.json");
    this.secrets = secrets;
  }

  private load(): AuthData {
    if (!existsSync(this.file)) return {};
    const cacheKey = authFileCacheKey(this.file);
    if (cacheKey !== null && this.cached?.key === cacheKey) {
      return structuredClone(this.cached.data) as AuthData;
    }
    try {
      const text = readFileSync(this.file, "utf8");
      const parsed = JSON.parse(text) as Record<string, unknown>;
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        throw new Error("auth.json root must be an object");
      }
      const needsRewrite = [...AUTH_SECRET_FIELDS].some((field) => {
        const v = parsed[field];
        return (
          typeof v === "string" && Boolean(v) && !this.secrets.isEncrypted(v)
        );
      });
      const data = this.secrets.decryptDictFields(
        parsed,
        AUTH_SECRET_FIELDS,
      ) as AuthData;
      if (needsRewrite) {
        try {
          this.save(data);
        } catch {
          // Deferred migration; Python logs at debug level.
        }
      }
      const key = authFileCacheKey(this.file);
      if (key !== null) {
        this.cached = { key, data: structuredClone(data) as AuthData };
      }
      return data;
    } catch (exc) {
      console.error(`Failed to load auth file ${this.file}: ${String(exc)}`);
      if (cacheKey !== null) {
        this.cached = { key: cacheKey, data: { _auth_load_error: true } };
      }
      return { _auth_load_error: true };
    }
  }

  private cached: { key: string; data: AuthData } | null = null;

  // Read-only view of load(): returns the cached object itself instead
  // of a structuredClone. Hot per-request callers (token verification)
  // must not mutate the result. Cache misses delegate to load(), which
  // populates the cache; a missing file reads as an empty record.
  private loadReadonly(): AuthData {
    const cacheKey = authFileCacheKey(this.file);
    if (cacheKey === null) return {};
    if (this.cached?.key === cacheKey) return this.cached.data;
    return this.load();
  }

  hasLoadError(): boolean {
    return this.loadReadonly()._auth_load_error === true;
  }

  private save(data: AuthData): void {
    if (data._auth_load_error) {
      throw new Error(
        "Refusing to overwrite unreadable auth data. Repair auth.json first.",
      );
    }
    mkdirSync(dirname(this.file), { recursive: true });
    try {
      chmodSync(dirname(this.file), 0o700);
    } catch {
      // Best effort.
    }
    const encrypted = this.secrets.encryptDictFields(
      data as Record<string, unknown>,
      AUTH_SECRET_FIELDS,
    );
    writeFileSync(this.file, JSON.stringify(encrypted, null, 2), "utf8");
    const key = authFileCacheKey(this.file);
    this.cached =
      key !== null ? { key, data: structuredClone(data) as AuthData } : null;
    try {
      chmodSync(this.file, 0o600);
    } catch {
      // Best effort.
    }
  }

  hasRegisteredUsers(): boolean {
    return Boolean(this.loadReadonly().user);
  }

  registeredUsername(): string | null {
    const data = this.loadReadonly();
    if (data._auth_load_error) {
      throw new Error(
        "Failed to read auth data. Check auth.json for corruption.",
      );
    }
    return data.user ? data.user.username || "<unknown>" : null;
  }

  private jwtSecret(): string {
    const data = this.load();
    if (data._auth_load_error) {
      // Never mint a fresh secret over a corrupt file: that would
      // silently destroy the registered user. Callers must fail
      // closed until auth.json is repaired.
      throw new Error(
        "Failed to read auth data. Check auth.json for corruption.",
      );
    }
    let secret = typeof data.jwt_secret === "string" ? data.jwt_secret : "";
    if (!secret) {
      secret = randomBytes(32).toString("hex");
      data.jwt_secret = secret;
      this.save(data);
    }
    return secret;
  }

  // jwtSecret without the clone on the steady-state path: the cached
  // secret is returned directly; only a missing secret falls back to
  // jwtSecret(), which mints and persists one via a mutable copy.
  private jwtSecretCached(): string {
    const data = this.loadReadonly();
    if (data._auth_load_error) {
      throw new Error(
        "Failed to read auth data. Check auth.json for corruption.",
      );
    }
    const secret = typeof data.jwt_secret === "string" ? data.jwt_secret : "";
    return secret || this.jwtSecret();
  }

  createToken(username: string, expirySeconds?: number | null): string {
    let expiry: number;
    if (expirySeconds === null || expirySeconds === undefined) {
      expiry = TOKEN_EXPIRY_SECONDS;
    } else if (!Number.isFinite(expirySeconds) || expirySeconds <= 0) {
      expiry = TOKEN_EXPIRY_SECONDS;
    } else {
      expiry = Math.min(expirySeconds, TOKEN_EXPIRY_MAX);
    }
    const now = Math.floor(Date.now() / 1000);
    const payload = JSON.stringify({
      sub: username,
      exp: now + expiry,
      iat: now,
      jti: randomBytes(16).toString("hex"),
    });
    // Match the existing encoder exactly (padding retained) so the
    // payload segment is byte-identical for the same payload.
    const payloadB64 = Buffer.from(payload, "utf8")
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_");
    const sig = createHmac("sha256", this.jwtSecret())
      .update(payloadB64)
      .digest("hex");
    return `${payloadB64}.${sig}`;
  }

  createFileAccessToken(expirySeconds?: number | null): string {
    const now = Math.floor(Date.now() / 1000);
    const expiry =
      typeof expirySeconds === "number" &&
      Number.isFinite(expirySeconds) &&
      expirySeconds > 0
        ? Math.min(Math.trunc(expirySeconds), FILE_ACCESS_MAX_SECONDS)
        : FILE_ACCESS_MAX_SECONDS;
    const payload = JSON.stringify({
      scope: FILE_ACCESS_SCOPE,
      exp: now + expiry,
      iat: now,
      jti: randomBytes(16).toString("hex"),
    });
    const payloadB64 = Buffer.from(payload, "utf8")
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_");
    const sig = createHmac("sha256", this.jwtSecret())
      .update(payloadB64)
      .digest("hex");
    return `${payloadB64}.${sig}`;
  }

  verifyFileAccessToken(token: string): boolean {
    try {
      const dot = token.indexOf(".");
      if (dot < 0) return false;
      const payloadB64 = token.slice(0, dot);
      const sig = token.slice(dot + 1);
      const expected = createHmac("sha256", this.jwtSecretCached())
        .update(payloadB64)
        .digest("hex");
      if (sig.length !== expected.length) return false;
      if (!timingSafeEqual(Buffer.from(sig), Buffer.from(expected)))
        return false;
      const payload = JSON.parse(
        Buffer.from(payloadB64, "base64url").toString("utf8"),
      ) as { scope?: unknown; exp?: unknown; jti?: unknown };
      if (payload.scope !== FILE_ACCESS_SCOPE) return false;
      if (typeof payload.exp !== "number" || payload.exp < Date.now() / 1000)
        return false;
      return !(
        typeof payload.jti === "string" &&
        payload.jti &&
        this.isTokenRevoked(payload.jti)
      );
    } catch {
      return false;
    }
  }

  verifyToken(token: string): string | null {
    try {
      const dot = token.indexOf(".");
      if (dot < 0) return null;
      const payloadB64 = token.slice(0, dot);
      const sig = token.slice(dot + 1);
      const expected = createHmac("sha256", this.jwtSecretCached())
        .update(payloadB64)
        .digest("hex");
      if (sig.length !== expected.length) return null;
      if (!timingSafeEqual(Buffer.from(sig), Buffer.from(expected)))
        return null;
      const payload = JSON.parse(
        Buffer.from(payloadB64, "base64url").toString("utf8"),
      ) as {
        sub?: unknown;
        exp?: unknown;
        jti?: unknown;
      };
      if (typeof payload.exp !== "number" || payload.exp < Date.now() / 1000)
        return null;
      if (
        typeof payload.jti === "string" &&
        payload.jti &&
        this.isTokenRevoked(payload.jti)
      ) {
        return null;
      }
      return typeof payload.sub === "string" ? payload.sub : null;
    } catch {
      return null;
    }
  }

  private isTokenRevoked(jti: string): boolean {
    const meta = this.loadReadonly().revoked_tokens_meta ?? {};
    return jti in meta;
  }

  private addToRevocationList(jti: string, exp: number): void {
    const data = this.load();
    if (data._auth_load_error) return;
    data.revoked_tokens_meta ??= {};
    if (!(jti in data.revoked_tokens_meta)) {
      data.revoked_tokens_meta[jti] = exp;
      data.revoked_tokens ??= [];
      data.revoked_tokens.push(jti);
    }
    this.save(data);
  }

  private cleanExpiredRevocations(): void {
    const data = this.load();
    if (data._auth_load_error) return;
    const revoked = data.revoked_tokens ?? [];
    const meta = data.revoked_tokens_meta ?? {};
    const now = Math.floor(Date.now() / 1000);
    const cleaned = revoked.filter((jti) => (meta[jti] ?? 0) > now);
    if (cleaned.length < revoked.length) {
      const cleanedMeta: Record<string, number> = {};
      for (const jti of cleaned) cleanedMeta[jti] = meta[jti] ?? 0;
      data.revoked_tokens = cleaned;
      data.revoked_tokens_meta = cleanedMeta;
      this.save(data);
    }
  }

  registerUser(
    username: string,
    password: string,
    expirySeconds?: number | null,
  ): string | null {
    const data = this.load();
    if (data.user) return null;
    const { hash, salt } = hashPassword(password);
    data.user = { username, password_hash: hash, password_salt: salt };
    if (!data.jwt_secret) data.jwt_secret = randomBytes(32).toString("hex");
    this.save(data);
    return this.createToken(username, expirySeconds);
  }

  autoRegisterFromEnv(env: NodeJS.ProcessEnv = process.env): void {
    if (!isAuthEnabled(env) || this.hasRegisteredUsers()) return;
    const username = (env.QWENPAW_AUTH_USERNAME ?? "").trim();
    const password = (env.QWENPAW_AUTH_PASSWORD ?? "").trim();
    if (!username || !password) return;
    if (this.registerUser(username, password)) {
      console.log(
        `Auto-registered user '${username}' from environment variables`,
      );
    }
  }

  authenticate(
    username: string,
    password: string,
    expirySeconds?: number | null,
  ): string | null {
    const data = this.load();
    const user = data.user;
    if (!user || user.username !== username) return null;
    if (
      user.password_hash &&
      user.password_salt &&
      verifyPassword(password, user.password_hash, user.password_salt)
    ) {
      if (isLegacyHash(user.password_hash)) {
        const { hash, salt } = hashPassword(password);
        user.password_hash = hash;
        user.password_salt = salt;
        data.user = user;
        try {
          this.save(data);
        } catch {
          // Migration is best-effort; a failed save keeps the legacy
          // hash verifiable on the next login.
        }
      }
      return this.createToken(username, expirySeconds);
    }
    return null;
  }

  updateCredentials(opts: {
    currentPassword: string;
    newUsername?: string | null;
    newPassword?: string | null;
    expirySeconds?: number | null;
  }): string | null {
    const data = this.load();
    const user = data.user;
    if (!user) return null;
    if (
      !verifyPassword(
        opts.currentPassword,
        user.password_hash ?? "",
        user.password_salt ?? "",
      )
    ) {
      return null;
    }
    if (opts.newUsername && opts.newUsername.trim()) {
      user.username = opts.newUsername.trim();
    }
    if (opts.newPassword) {
      const { hash, salt } = hashPassword(opts.newPassword);
      user.password_hash = hash;
      user.password_salt = salt;
      data.jwt_secret = randomBytes(32).toString("hex");
    }
    data.user = user;
    this.save(data);
    return this.createToken(user.username, opts.expirySeconds);
  }

  resetPassword(newPassword: string): boolean {
    if (!newPassword || !newPassword.trim()) {
      throw new Error("Password cannot be empty.");
    }
    const data = this.load();
    if (data._auth_load_error) {
      throw new Error(
        "Failed to read auth data. Check auth.json for corruption.",
      );
    }
    if (!data.user) return false;
    const { hash, salt } = hashPassword(newPassword);
    data.user.password_hash = hash;
    data.user.password_salt = salt;
    data.jwt_secret = randomBytes(32).toString("hex");
    this.save(data);
    return true;
  }

  revokeToken(token: string): boolean {
    try {
      const dot = token.indexOf(".");
      if (dot < 0) return false;
      const payload = JSON.parse(
        Buffer.from(token.slice(0, dot), "base64url").toString("utf8"),
      ) as { jti?: unknown; exp?: unknown };
      if (typeof payload.jti !== "string" || !payload.jti) return false;
      this.addToRevocationList(
        payload.jti,
        typeof payload.exp === "number" ? payload.exp : 0,
      );
      this.cleanExpiredRevocations();
      return true;
    } catch (exc) {
      console.error(`Failed to revoke token: ${String(exc)}`);
      return false;
    }
  }

  revokeAllTokens(): boolean {
    try {
      const data = this.load();
      if (data._auth_load_error) return false;
      data.jwt_secret = randomBytes(32).toString("hex");
      data.revoked_tokens = [];
      data.revoked_tokens_meta = {};
      this.save(data);
      return true;
    } catch (exc) {
      console.error(`Failed to revoke tokens: ${String(exc)}`);
      return false;
    }
  }
}

export function unmapV4(ip: string): string {
  const lower = ip.toLowerCase();
  if (lower.startsWith("::ffff:")) {
    const rest = ip.slice(7);
    if (isIP(rest) === 4) return rest;
  }
  return ip;
}

export function normalizeIp(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let s = raw.trim();
  const bracketed = s.match(/^\[([^\]]+)\](?::\d+)?$/);
  const v4Port = s.match(/^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/);
  if (bracketed) s = bracketed[1]!;
  else if (v4Port) s = v4Port[1]!;
  const pct = s.indexOf("%");
  if (pct >= 0) s = s.slice(0, pct);
  if (!isIP(s)) return null;
  // A dual-stack bind (::) reports IPv4 peers as ::ffff:a.b.c.d.
  // Normalize so loopback checks, allowlists and limiter keys do
  // not split one peer into two identities.
  return unmapV4(s);
}

function ipv4ToBigInt(ip: string): bigint {
  return ip
    .split(".")
    .reduce<bigint>((acc, part) => (acc << 8n) | BigInt(part), 0n);
}

function ipv6ToBigInt(ip: string): bigint {
  let addr = ip.toLowerCase();
  if (addr.startsWith("::ffff:") && isIP(addr.slice(7)) === 4) {
    addr = `::ffff:${addr.slice(7)}`;
  }
  const halves = addr.split("::");
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right =
    halves.length > 1 && halves[1] ? halves[1]!.split(":").filter(Boolean) : [];
  const missing = 8 - left.length - right.length;
  const groups = [...left, ...Array(Math.max(missing, 0)).fill("0"), ...right];
  // Embedded IPv4 (rare here) expands through the group parser below.
  let value = 0n;
  for (const group of groups.slice(0, 8)) {
    if (group.includes(".")) {
      const v4 = ipv4ToBigInt(group);
      value = (value << 32n) | v4;
    } else {
      value = (value << 16n) | BigInt(parseInt(group, 16) || 0);
    }
  }
  return value;
}

export function ipInNetwork(ip: string, cidr: string): boolean {
  const unmappedIp = unmapV4(ip.trim());
  const version = isIP(unmappedIp);
  if (!version) return false;
  const slash = cidr.indexOf("/");
  const rawNetwork = (slash >= 0 ? cidr.slice(0, slash) : cidr).trim();
  const network = unmapV4(rawNetwork);
  const prefixLenRaw =
    slash >= 0 ? Number(cidr.slice(slash + 1)) : version === 4 ? 32 : 128;
  if (!Number.isInteger(prefixLenRaw)) return false;
  const netVersion = isIP(network);
  if (network !== rawNetwork && version === 4 && netVersion === 4) {
    // IPv4-mapped IPv6 CIDR (e.g. ::ffff:127.0.0.0/120) with an IPv4
    // address: fold the prefix by the 96-bit mapped offset.
    const effective = prefixLenRaw - 96;
    if (effective < 0 || effective > 32) return false;
    if (effective === 0) return true;
    const shift = BigInt(32 - effective);
    return ipv4ToBigInt(unmappedIp) >> shift === ipv4ToBigInt(network) >> shift;
  }
  if (netVersion !== version) {
    // ipaddress rejects cross-version membership.
    return false;
  }
  const bits = version === 4 ? 32 : 128;
  if (prefixLenRaw < 0 || prefixLenRaw > bits) return false;
  const toInt = version === 4 ? ipv4ToBigInt : ipv6ToBigInt;
  if (prefixLenRaw === 0) return true;
  const shift = BigInt(bits - prefixLenRaw);
  return toInt(unmappedIp) >> shift === toInt(network) >> shift;
}

export function parseNetworks(entries: string[]): string[] {
  const out: string[] = [];
  for (const entry of entries) {
    const trimmed = entry.trim();
    const slash = trimmed.indexOf("/");
    const network = slash >= 0 ? trimmed.slice(0, slash) : trimmed;
    if (!isIP(network)) continue;
    out.push(trimmed);
  }
  return out;
}

export const LOOPBACK_IPS = new Set(["127.0.0.1", "::1"]);

export function isLoopbackIp(value: string): boolean {
  return value === "localhost" || LOOPBACK_IPS.has(normalizeIp(value) ?? "");
}

export function resolveClientIp(opts: {
  peerIp: string | null;
  xForwardedFor?: string | null;
  xRealIp?: string | null;
  trustedProxies: string[];
}): string {
  const directIp = normalizeIp(opts.peerIp) ?? opts.peerIp ?? "";
  const networks = parseNetworks(opts.trustedProxies);
  const trusted =
    networks.length > 0 && networks.some((n) => ipInNetwork(directIp, n));
  if (!trusted) return directIp;
  const xff = opts.xForwardedFor ?? "";
  if (xff) {
    const tokens = xff
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
    for (let i = tokens.length - 1; i >= 0; i--) {
      const norm = normalizeIp(tokens[i]!);
      if (norm === null) break;
      if (!networks.some((n) => ipInNetwork(norm, n))) return norm;
    }
  }
  return normalizeIp(opts.xRealIp) ?? directIp;
}

export class LoginRateLimiter {
  private ipAttempts = new Map<
    string,
    Array<{ ts: number; success: boolean; username: string }>
  >();
  private userAttempts = new Map<
    string,
    Array<{ ts: number; success: boolean }>
  >();
  private lockedIps = new Map<string, number>();
  private lockedUsers = new Map<string, number>();
  private now: () => number;

  readonly userMaxFailedAttempts = 5;
  readonly userLockSeconds = 15 * 60;
  readonly ipMaxFailedPerMinute = 50;
  readonly ipMaxTotalPerMinute = 200;
  readonly ipMaxUsernamesPerMinute = 30;
  readonly ipLockSeconds = 15 * 60;

  constructor(now: () => number = () => Date.now() / 1000) {
    this.now = now;
  }

  private cleanupOld(attempts: Array<{ ts: number }>): void {
    const cutoff = this.now() - 60;
    while (attempts.length && attempts[0]!.ts < cutoff) attempts.shift();
  }

  isIpLocked(ip: string): boolean {
    const until = this.lockedIps.get(ip);
    if (until === undefined) return false;
    if (this.now() < until) return true;
    this.lockedIps.delete(ip);
    return false;
  }

  isUserLocked(username: string): boolean {
    const until = this.lockedUsers.get(username);
    if (until === undefined) return false;
    if (this.now() < until) return true;
    this.lockedUsers.delete(username);
    return false;
  }

  isIpRateLimited(ip: string): boolean {
    const attempts = this.ipAttempts.get(ip) ?? [];
    this.cleanupOld(attempts);
    this.ipAttempts.set(ip, attempts);
    if (!attempts.length) return false;
    const failed = attempts.filter((a) => !a.success).length;
    if (failed >= this.ipMaxFailedPerMinute) return true;
    if (attempts.length >= this.ipMaxTotalPerMinute) return true;
    const usernames = new Set(attempts.map((a) => a.username));
    return usernames.size >= this.ipMaxUsernamesPerMinute;
  }

  recordLoginAttempt(ip: string, username: string, success: boolean): void {
    this.sweep();
    const ts = this.now();
    const ipList = this.ipAttempts.get(ip) ?? [];
    ipList.push({ ts, success, username });
    while (ipList.length > 300) ipList.shift();
    this.ipAttempts.set(ip, ipList);
    const userList = this.userAttempts.get(username) ?? [];
    userList.push({ ts, success });
    while (userList.length > 100) userList.shift();
    this.userAttempts.set(username, userList);
    if (success) {
      this.cleanupOld(userList);
      this.userAttempts.set(
        username,
        userList.filter((a) => a.success),
      );
      this.lockedUsers.delete(username);
      return;
    }
    this.cleanupOld(userList);
    const recentFailed = userList.filter((a) => !a.success).length;
    if (recentFailed >= this.userMaxFailedAttempts) {
      this.lockedUsers.set(username, ts + this.userLockSeconds);
    }
    if (this.isIpRateLimited(ip)) {
      this.lockedIps.set(ip, ts + this.ipLockSeconds);
    }
  }

  private lastSweep = 0;

  // Attempt/lock entries are keyed by attacker-controlled strings
  // (rotating usernames) and are otherwise only touched on access,
  // so without a sweep the maps grow for the life of the process.
  sweep(): void {
    const now = this.now();
    if (now - this.lastSweep < 60) return;
    this.lastSweep = now;
    for (const [ip, attempts] of this.ipAttempts) {
      this.cleanupOld(attempts);
      if (attempts.length === 0) this.ipAttempts.delete(ip);
      else if (attempts.length > 1000)
        attempts.splice(0, attempts.length - 1000);
    }
    for (const [username, attempts] of this.userAttempts) {
      this.cleanupOld(attempts);
      if (attempts.length === 0) this.userAttempts.delete(username);
      else if (attempts.length > 1000)
        attempts.splice(0, attempts.length - 1000);
    }
    for (const [ip, until] of this.lockedIps) {
      if (now >= until) this.lockedIps.delete(ip);
    }
    for (const [username, until] of this.lockedUsers) {
      if (now >= until) this.lockedUsers.delete(username);
    }
  }
}

export function runtimeTokenMatches(
  expected: string,
  supplied: string,
): boolean {
  if (!expected || !supplied) return false;
  const eh = createHash("sha256").update(expected).digest();
  const sh = createHash("sha256").update(supplied).digest();
  return timingSafeEqual(eh, sh);
}
