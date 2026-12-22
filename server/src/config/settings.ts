import { join } from "node:path";

// Port of the settings.json handling in routers/settings.py: global
// UI settings persisted in WORKING_DIR/settings.json, atomic writes,
// tolerate missing/corrupt files.

export const VALID_LANGUAGES = new Set(["en", "zh"]);

export function settingsPath(workingDir: string): string {
  return join(workingDir, "settings.json");
}

export async function loadSettings(
  path: string,
): Promise<Record<string, unknown>> {
  const file = Bun.file(path);
  if (!(await file.exists())) return {};
  try {
    const data = (await file.json()) as unknown;
    if (typeof data !== "object" || data === null || Array.isArray(data))
      return {};
    return data as Record<string, unknown>;
  } catch {
    return {};
  }
}

export async function saveSettings(
  path: string,
  data: Record<string, unknown>,
): Promise<void> {
  const dir = join(path, "..");
  await Bun.$`mkdir -p ${dir}`.quiet();
  const tmp = `${path}.tmp-${process.pid}`;
  await Bun.write(tmp, JSON.stringify(data, null, 2));
  const { rename, chmod } = await import("node:fs/promises");
  await rename(tmp, path);
  try {
    await chmod(path, 0o644);
  } catch {
    // Best effort on filesystems without POSIX modes.
  }
}

export function uploadMaxSizeMb(
  env: NodeJS.ProcessEnv = process.env,
): number | null {
  const raw = (env.QWENPAW_UPLOAD_MAX_SIZE_MB ?? "").trim();
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * Cheap pre-check before the body is buffered: when the client
 * declares a Content-Length above the configured upload limit,
 * reject without reading the payload. Chunked bodies without a
 * length are still bounded by Bun.serve's maxRequestBodySize and
 * by the post-buffer checks at each route. `slackBytes` covers
 * multipart framing around the file(s).
 */
export function declaredUploadTooLarge(
  req: Request,
  limitMb: number | null,
  slackBytes: number = 1024 * 1024,
): boolean {
  if (limitMb === null) return false;
  const raw = req.headers.get("content-length");
  if (!raw) return false;
  const declared = Number(raw);
  return (
    Number.isFinite(declared) && declared > limitMb * 1024 * 1024 + slackBytes
  );
}
