import { getRuntimeBasePath } from "../utils/runtimeBasePath";

declare const VITE_API_BASE_URL: string;

const AUTH_TOKEN_KEY = "qwenpaw_auth_token";

export function getApiBaseUrl(): string {
  const buildBase =
    typeof VITE_API_BASE_URL !== "undefined" ? VITE_API_BASE_URL : "";
  return buildBase || getRuntimeBasePath();
}

let authCleanup: Promise<unknown> = Promise.resolve();
let fileAccessToken = "";
let fileAccessExpiresAt = 0;
let browserSessionCleanupEnabled = false;

export function setBrowserSessionCleanupEnabled(enabled: boolean): void {
  browserSessionCleanupEnabled = enabled;
}

/** Serialize cookie updates so a late old-account response cannot win. */
export function updateBrowserSession<T>(
  operation: () => Promise<T>,
): Promise<T> {
  const result = authCleanup.then(operation);
  authCleanup = result.catch(() => undefined);
  return result;
}

function clearBrowserSessions(): void {
  if (!browserSessionCleanupEnabled) return;
  void updateBrowserSession(() =>
    fetch(getApiUrl("/hub/pawapps/sessions"), {
      method: "DELETE",
      credentials: "include",
    }),
  ).catch(() => undefined);
}

/**
 * Get the full API URL with /api prefix
 * @param path - API path (e.g., "/models", "/skills")
 * @returns Full API URL (e.g., "http://localhost:8088/api/models" or "/api/models")
 */
export function getApiUrl(path: string): string {
  const base = getApiBaseUrl();
  const apiPrefix = "/api";
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  return `${base}${apiPrefix}${normalizedPath}`;
}

/**
 * Get the API token from localStorage (set at login). No
 * build-time credential is baked into the bundle.
 * @returns API token string or empty string
 */
export function getApiToken(): string {
  return localStorage.getItem(AUTH_TOKEN_KEY) ?? "";
}

export function setAuthToken(token: string): void {
  if (getApiToken() !== token) clearBrowserSessions();
  localStorage.setItem(AUTH_TOKEN_KEY, token);
  window.dispatchEvent(new Event("qwenpaw:auth-changed"));
}

export function clearAuthToken(): void {
  localStorage.removeItem(AUTH_TOKEN_KEY);
  fileAccessToken = "";
  fileAccessExpiresAt = 0;
  clearBrowserSessions();
  window.dispatchEvent(new Event("qwenpaw:auth-changed"));
}

export function setFileAccessToken(
  token: string,
  expiresInSeconds: number,
): void {
  if (!token || !Number.isFinite(expiresInSeconds) || expiresInSeconds <= 0) {
    fileAccessToken = "";
    fileAccessExpiresAt = 0;
    return;
  }
  fileAccessToken = token;
  fileAccessExpiresAt = Date.now() + expiresInSeconds * 1000;
}

export function getFileAccessToken(): string {
  return fileAccessToken && Date.now() < fileAccessExpiresAt
    ? fileAccessToken
    : "";
}
