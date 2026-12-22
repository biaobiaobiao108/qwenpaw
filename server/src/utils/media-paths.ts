// Port of utils/media_paths.py: pure media URL/path parsing helpers.
const REMOTE_MEDIA_SCHEMES = new Set([
  "data",
  "ftp",
  "gs",
  "http",
  "https",
  "oss",
  "s3",
]);

function isAlpha(ch: string): boolean {
  return ch !== undefined && /\p{L}/u.test(ch);
}

export function percentDecode(text: string): string {
  // Python urllib.parse.unquote: %XX bytes decoded as UTF-8, invalid
  // sequences replaced.
  try {
    return decodeURIComponent(text);
  } catch {
    const bytes: number[] = [];
    for (let i = 0; i < text.length; i++) {
      if (
        text[i] === "%" &&
        /^[0-9A-Fa-f]{2}$/.test(text.slice(i + 1, i + 3))
      ) {
        bytes.push(Number.parseInt(text.slice(i + 1, i + 3), 16));
        i += 2;
      } else {
        for (const b of new TextEncoder().encode(text[i] as string)) {
          bytes.push(b);
        }
      }
    }
    return new TextDecoder("utf-8").decode(Uint8Array.from(bytes));
  }
}

export function fileUrlToPath(url: string): string {
  if (!url.startsWith("file://")) return percentDecode(url);
  let value = url.slice(7);
  if (value.startsWith("localhost/")) value = value.slice(9);
  if (
    value.length >= 3 &&
    value.startsWith("/") &&
    isAlpha(value[1] as string) &&
    value[2] === ":"
  ) {
    value = value.slice(1);
  } else if (
    value.length >= 2 &&
    isAlpha(value[0] as string) &&
    value[1] === ":"
  ) {
    // Windows drive form "C:/...": keep as is.
  } else if (value.startsWith("\\\\")) {
    // UNC form: keep as is.
  } else if (!value.startsWith("/")) {
    value = `//${value}`;
  }
  return percentDecode(value);
}

function parseScheme(path: string): string {
  const match = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(path);
  return match ? (match[1] as string).toLowerCase() : "";
}

export function localMediaPath(url: string): string | null {
  const path = fileUrlToPath(url);
  const scheme = parseScheme(path);
  if (REMOTE_MEDIA_SCHEMES.has(scheme)) return null;
  const isWindowsDrive =
    path.length >= 2 && isAlpha(path[0] as string) && path[1] === ":";
  if (scheme && !isWindowsDrive) return null;
  return path || null;
}

function ntBasename(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const idx = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

function posixBasename(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

export function mediaBasename(path: string): string {
  let value = path;
  if (value.startsWith("file://")) value = fileUrlToPath(value);
  const windowsPath =
    (value.length >= 2 && isAlpha(value[0] as string) && value[1] === ":") ||
    value.startsWith("\\\\") ||
    value.startsWith("//") ||
    value.startsWith(".\\") ||
    value.startsWith("..\\");
  return windowsPath ? ntBasename(value) : posixBasename(value);
}
