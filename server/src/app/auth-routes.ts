import { statSync } from "node:fs";
import { configPath, loadRootConfig } from "../config/root-config.ts";
import { jsonResponse as json } from "./json-file.ts";
import {
  FILE_ACCESS_MAX_SECONDS,
  isAuthEnabled,
  isLoopbackIp,
  LoginRateLimiter,
  normalizeIp,
  PUBLIC_PATHS,
  PUBLIC_PREFIXES,
  resolveClientIp,
  LOOPBACK_IPS,
  type AuthStore,
} from "./auth-store.ts";

export interface AuthDeps {
  workingDir?: string;
  authStore?: AuthStore;
  rateLimiter?: LoginRateLimiter;
}

function detail(message: string, status: number): Response {
  return json({ detail: message }, status);
}

interface SecuritySettings {
  allowNoAuthHosts: string[];
  trustedProxies: string[];
}

const securityCache = new Map<
  string,
  { key: string; settings: SecuritySettings }
>();
const warnedUntrustedIps = new Set<string>();

async function securitySettings(workingDir: string): Promise<SecuritySettings> {
  const path = configPath(workingDir);
  let key: string;
  try {
    const st = statSync(path);
    key = `${st.mtimeMs}:${st.size}`;
  } catch {
    key = "missing";
  }
  const cached = securityCache.get(path);
  if (cached && cached.key === key) return cached.settings;
  const root = await loadRootConfig(path);
  const security = (root.security ?? {}) as Record<string, unknown>;
  const allowRaw = security.allow_no_auth_hosts;
  const trustedRaw = security.trusted_proxies;
  const settings: SecuritySettings = {
    allowNoAuthHosts: Array.isArray(allowRaw)
      ? allowRaw
          .filter((v): v is string => typeof v === "string")
          .map((v) => normalizeIp(v) ?? v)
      : ["127.0.0.1", "::1"],
    trustedProxies: Array.isArray(trustedRaw)
      ? trustedRaw.filter((v): v is string => typeof v === "string")
      : [],
  };
  securityCache.set(path, { key, settings });
  return settings;
}

export function extractBearerToken(req: Request): string {
  const auth = req.headers.get("authorization") ?? "";
  if (auth.startsWith("Bearer ")) return auth.slice(7).trim();
  return "";
}

export function extractRequestToken(req: Request): string | null {
  const bearer = extractBearerToken(req);
  return bearer || null;
}

function isFilePreviewPath(pathname: string): boolean {
  return (
    pathname.startsWith("/api/files/preview/") ||
    pathname === "/api/workspace/file-download"
  );
}

function fileAccessTokenFor(store: AuthStore): Record<string, unknown> {
  if (!isAuthEnabled()) return { file_token: "", file_access_expires_in: 0 };
  return {
    file_token: store.createFileAccessToken(),
    file_access_expires_in: FILE_ACCESS_MAX_SECONDS,
  };
}

function resolveClientIpFor(
  req: Request,
  peerIp: string | null,
  settings: SecuritySettings | null,
): string {
  if (!settings) return normalizeIp(peerIp) ?? peerIp ?? "";
  const directIp = normalizeIp(peerIp) ?? peerIp ?? "";
  const networks = settings.trustedProxies;
  const hasProxyHeader = Boolean(
    req.headers.get("x-forwarded-for") || req.headers.get("x-real-ip"),
  );
  if (
    networks.length === 0 &&
    hasProxyHeader &&
    !warnedUntrustedIps.has(directIp)
  ) {
    if (warnedUntrustedIps.size < 1024) {
      warnedUntrustedIps.add(directIp);
      console.warn(
        `Ignoring proxy headers from untrusted source ${directIp} (add to security.trusted_proxies if legitimate)`,
      );
    }
  }
  return resolveClientIp({
    peerIp,
    xForwardedFor: req.headers.get("x-forwarded-for"),
    xRealIp: req.headers.get("x-real-ip"),
    trustedProxies: networks,
  });
}

export async function clientIpFor(
  req: Request,
  deps: AuthDeps,
  peerIp: string | null,
): Promise<string> {
  if (!deps.workingDir) return normalizeIp(peerIp) ?? peerIp ?? "";
  const settings = await securitySettings(deps.workingDir);
  return resolveClientIpFor(req, peerIp, settings);
}

// Returns a 401 Response when the request must be rejected, null when allowed.
export async function checkAuth(
  req: Request,
  deps: AuthDeps,
  pathname: string,
  peerIp: string | null,
): Promise<Response | null> {
  const store = deps.authStore;
  if (!store || !deps.workingDir) return null;
  if (!isAuthEnabled()) return null;
  if (store.hasLoadError()) {
    // Fail closed: a corrupt auth.json must not silently disable
    // authentication or let anyone re-register as the owner.
    return detail("Authentication data is unavailable", 503);
  }
  if (!store.hasRegisteredUsers()) {
    // No owner yet: only the auth bootstrap/status surface stays
    // reachable (those paths are in PUBLIC_PATHS below). Every other
    // API request needs a token, which cannot exist until someone
    // registers, so the service fails closed except for loopback
    // peers, which may drive the first-run setup flow.
    const peer = normalizeIp(peerIp);
    if (peer && LOOPBACK_IPS.has(peer)) {
      const foreign = foreignOrigin(req);
      if (foreign) return detail("Cross-origin requests are not allowed", 403);
      return null;
    }
    if (
      req.method === "GET" &&
      (pathname === "/api/auth/status" || pathname === "/api/healthz")
    ) {
      return null;
    }
    if (req.method === "POST" && pathname === "/api/auth/register") {
      // Let the route handler return its own 403 for remote peers.
      return null;
    }
    return detail("No user registered", 401);
  }
  if (pathname === "/api/config/theme" && req.method === "GET") return null;
  if (
    req.method === "OPTIONS" ||
    PUBLIC_PATHS.has(pathname) ||
    PUBLIC_PREFIXES.some((p) => pathname.startsWith(p)) ||
    !pathname.startsWith("/api/")
  ) {
    return null;
  }
  // One securitySettings lookup per request: it stats config.json, and
  // checkAuth needs both the allowlist and the resolved client IP.
  const settings = await securitySettings(deps.workingDir);
  const clientIp = resolveClientIpFor(req, peerIp, settings);
  const norm = normalizeIp(clientIp) ?? clientIp;
  if (settings.allowNoAuthHosts.includes(norm)) {
    if (LOOPBACK_IPS.has(norm)) {
      const peer = normalizeIp(peerIp);
      if (!peer || !LOOPBACK_IPS.has(peer)) {
        console.warn(
          `Auth skip blocked: client_ip=${norm} but direct peer ${peerIp ?? ""} is not loopback`,
        );
        return requireToken(req, store);
      }
    }
    const foreign = foreignOrigin(req);
    if (foreign) return detail("Cross-origin requests are not allowed", 403);
    return null;
  }
  if (req.method === "GET" && isFilePreviewPath(pathname)) {
    const ticket = new URL(req.url).searchParams.get("ticket") ?? "";
    if (ticket && store.verifyFileAccessToken(ticket)) return null;
  }
  return requireToken(req, store);
}

function requireToken(req: Request, store: AuthStore): Response | null {
  const token = extractRequestToken(req);
  if (!token) return detail("Not authenticated", 401);
  if (store.verifyToken(token) === null) {
    return detail("Invalid or expired token", 401);
  }
  return null;
}

// Exempted (no-token) paths are reachable from any local process,
// including a browser tab on a malicious site. A cross-origin
// browser request carries an Origin that differs from the request
// URL, so reject it before the exemption applies. Non-browser
// callers send no Origin and keep working.
function foreignOrigin(req: Request): string | null {
  const origin = req.headers.get("origin");
  if (!origin) return null;
  try {
    if (new URL(origin).origin === new URL(req.url).origin) return null;
  } catch {
    return origin;
  }
  return origin;
}

async function readBody(req: Request): Promise<Record<string, unknown>> {
  try {
    const value = (await req.json()) as unknown;
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // Empty body.
  }
  return {};
}

function stringField(body: Record<string, unknown>, key: string): string {
  const v = body[key];
  return typeof v === "string" ? v : "";
}

function expiryField(body: Record<string, unknown>): number | null {
  const v = body.expires_in;
  return typeof v === "number" ? v : null;
}

// Mirrors src/qwenpaw/app/routers/auth.py. peerIp feeds rate limiting.
export async function handleAuthRoute(
  req: Request,
  deps: AuthDeps,
  pathname: string,
  peerIp: string | null,
): Promise<Response | null> {
  const store = deps.authStore;
  if (!store || !deps.workingDir) return null;
  const method = req.method;
  const limiter = deps.rateLimiter ?? defaultLimiter;

  if (pathname === "/api/auth/status" && method === "GET") {
    const hasUsers = store.hasRegisteredUsers();
    const peerIsLoopback = isLoopbackIp(peerIp ?? "");
    const bootstrapOpen = isAuthEnabled() && !hasUsers && peerIsLoopback;
    return json({
      enabled: isAuthEnabled(),
      has_users: hasUsers,
      bootstrap_open: bootstrapOpen,
    });
  }

  if (pathname === "/api/auth/login" && method === "POST") {
    const body = await readBody(req);
    const username = stringField(body, "username");
    const password = stringField(body, "password");
    if (!isAuthEnabled())
      return json({ token: "", username: "", ...fileAccessTokenFor(store) });
    const clientIp = await clientIpFor(req, deps, peerIp);
    if (limiter.isUserLocked(username)) {
      return detail("Account temporarily locked. Please try again later", 423);
    }
    if (limiter.isIpLocked(clientIp)) {
      return detail("Too many login attempts. Please try again later", 423);
    }
    if (limiter.isIpRateLimited(clientIp)) {
      return detail("Too many requests. Please slow down", 429);
    }
    const token = store.authenticate(username, password, expiryField(body));
    if (token === null) {
      limiter.recordLoginAttempt(clientIp, username, false);
      return detail("Invalid username or password", 401);
    }
    limiter.recordLoginAttempt(clientIp, username, true);
    return json({ token, username, ...fileAccessTokenFor(store) });
  }

  if (pathname === "/api/auth/register" && method === "POST") {
    const body = await readBody(req);
    if (!isAuthEnabled()) return detail("Authentication is not enabled", 403);
    if (store.hasRegisteredUsers())
      return detail("User already registered", 403);
    const clientIp = await clientIpFor(req, deps, peerIp);
    if (limiter.isIpLocked(clientIp)) {
      return detail("Too many attempts. Please try again later", 423);
    }
    if (limiter.isIpRateLimited(clientIp)) {
      return detail("Too many requests. Please slow down", 429);
    }
    const peerIsLoopback = isLoopbackIp(peerIp ?? "");
    if (!peerIsLoopback) {
      limiter.recordLoginAttempt(clientIp, "", false);
      return detail(
        "Registration is only available from the local console",
        403,
      );
    }
    const usernameRaw = stringField(body, "username");
    const password = stringField(body, "password");
    if (!usernameRaw.trim() || !password.trim()) {
      return detail("Username and password are required", 400);
    }
    const token = store.registerUser(
      usernameRaw.trim(),
      password,
      expiryField(body),
    );
    if (token === null) return detail("Registration failed", 409);
    return json({
      token,
      username: usernameRaw.trim(),
      ...fileAccessTokenFor(store),
    });
  }

  if (pathname === "/api/auth/verify" && method === "GET") {
    if (!isAuthEnabled())
      return json({
        valid: true,
        username: "",
        ...fileAccessTokenFor(store),
      });
    const token = extractBearerToken(req);
    if (!token) return detail("No token provided", 401);
    const username = store.verifyToken(token);
    if (username === null) return detail("Invalid or expired token", 401);
    return json({ valid: true, username, ...fileAccessTokenFor(store) });
  }

  if (pathname === "/api/auth/update-profile" && method === "POST") {
    const body = await readBody(req);
    if (!isAuthEnabled()) return detail("Authentication is not enabled", 403);
    if (!store.hasRegisteredUsers()) return detail("No user registered", 403);
    const callerToken = extractBearerToken(req);
    if (!callerToken || store.verifyToken(callerToken) === null) {
      return detail("Not authenticated", 401);
    }
    const newUsernameRaw = body.new_username;
    const newPasswordRaw = body.new_password;
    const newUsername =
      typeof newUsernameRaw === "string" ? newUsernameRaw : null;
    const newPassword =
      typeof newPasswordRaw === "string" ? newPasswordRaw : null;
    if (!newUsername && !newPassword) return detail("Nothing to update", 400);
    if (newUsername !== null && !newUsername.trim()) {
      return detail("Username cannot be empty", 400);
    }
    if (newPassword !== null && !newPassword.trim()) {
      return detail("Password cannot be empty", 400);
    }
    const token = store.updateCredentials({
      currentPassword: stringField(body, "current_password"),
      newUsername,
      newPassword,
      expirySeconds: expiryField(body),
    });
    if (token === null) return detail("Current password is incorrect", 401);
    return json({
      token,
      username: newUsername ? newUsername.trim() : "",
      ...fileAccessTokenFor(store),
    });
  }

  if (pathname === "/api/auth/revoke-token" && method === "POST") {
    const body = await readBody(req);
    if (!isAuthEnabled()) return detail("Authentication is not enabled", 403);
    const callerToken = extractBearerToken(req);
    if (!callerToken || store.verifyToken(callerToken) === null) {
      return detail("Not authenticated", 401);
    }
    const requested = typeof body.token === "string" ? body.token : "";
    const tokenToRevoke = requested || callerToken;
    const isCurrent = tokenToRevoke === callerToken;
    if (!store.revokeToken(tokenToRevoke)) {
      return detail("Failed to revoke token", 500);
    }
    return json({
      message: isCurrent
        ? "Current token has been revoked. Please login again."
        : "Specified token has been revoked.",
      revoked: true,
      revoked_current_token: isCurrent,
    });
  }

  if (pathname === "/api/auth/revoke-all-tokens" && method === "POST") {
    if (!isAuthEnabled()) return detail("Authentication is not enabled", 403);
    const callerToken = extractBearerToken(req);
    if (!callerToken || store.verifyToken(callerToken) === null) {
      return detail("Not authenticated", 401);
    }
    if (!store.revokeAllTokens()) return detail("Failed to revoke tokens", 500);
    return json({
      message: "All tokens have been revoked. Please login again.",
      revoked: true,
    });
  }

  return null;
}

const defaultLimiter = new LoginRateLimiter();
