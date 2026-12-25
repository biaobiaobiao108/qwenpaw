import { authApi, type AuthStatusResponse } from "../api/modules/auth";
import {
  clearAuthToken,
  getApiToken,
  getApiUrl,
  setBrowserSessionCleanupEnabled,
  setFileAccessToken,
} from "../api/config";

export type AuthGateState = "ok" | "auth-required";
export type BackendMode = "standard" | "hub";

export interface BackendInfo {
  mode: BackendMode;
  authStatus: AuthStatusResponse;
}

let fileAccessRefresh: ReturnType<typeof setTimeout> | null = null;

function scheduleFileAccessRefresh(expiresInSeconds: number): void {
  if (fileAccessRefresh !== null) clearTimeout(fileAccessRefresh);
  fileAccessRefresh = null;
  fileAccessRefresh = setTimeout(
    () => void refreshFileAccess(),
    Math.max(30_000, Math.floor(expiresInSeconds * 400)),
  );
  (fileAccessRefresh as unknown as { unref?: () => void }).unref?.();
}

async function refreshFileAccess(): Promise<void> {
  const current = getApiToken();
  if (!current) return;
  try {
    const response = await fetch(getApiUrl("/auth/verify"), {
      headers: { Authorization: `Bearer ${current}` },
    });
    if (getApiToken() !== current) return;
    if (response.ok) {
      applyFileAccessResponse(await response.json().catch(() => null));
    } else if (response.status === 401 || response.status === 403) {
      clearAuthToken();
    } else {
      scheduleFileAccessRefresh(30);
    }
  } catch {
    scheduleFileAccessRefresh(30);
  }
}

export function applyFileAccessResponse(value: unknown): void {
  const record =
    typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)
      : {};
  const token = typeof record.file_token === "string" ? record.file_token : "";
  const expires =
    typeof record.file_access_expires_in === "number"
      ? record.file_access_expires_in
      : 0;
  setFileAccessToken(token, expires);
  if (token && expires > 0) scheduleFileAccessRefresh(expires);
  else if (fileAccessRefresh !== null) {
    clearTimeout(fileAccessRefresh);
    fileAccessRefresh = null;
  }
}

export async function resolveBackendInfo(): Promise<BackendInfo> {
  const authStatus = await authApi.getStatus();
  setBrowserSessionCleanupEnabled(authStatus.mode === "hub");
  return {
    mode: authStatus.mode === "hub" ? "hub" : "standard",
    authStatus,
  };
}

export async function resolveBackendMode(): Promise<BackendMode> {
  return (await resolveBackendInfo()).mode;
}

export async function resolveAuthGate(
  knownStatus?: AuthStatusResponse,
): Promise<AuthGateState> {
  const status = knownStatus ?? (await authApi.getStatus());
  setBrowserSessionCleanupEnabled(status.mode === "hub");
  if (!status.enabled) {
    applyFileAccessResponse(null);
    return "ok";
  }

  const token = getApiToken();
  if (!token) {
    return "auth-required";
  }

  const response = await fetch(getApiUrl("/auth/verify"), {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (getApiToken() !== token) return "auth-required";
  if (response.ok) {
    applyFileAccessResponse(await response.json().catch(() => null));
    return "ok";
  }
  if (response.status === 401 || response.status === 403) {
    clearAuthToken();
    return "auth-required";
  }
  throw new Error(`Authentication service returned ${response.status}`);
}
