// Port of installation_origin.py (registry-facing subset): validated
// platform provenance records. Never infer provenance from names.

const PLATFORM = "https://platform.agentscope.io";
const PART_RE = /^[A-Za-z0-9_.-]+$/;
const UUID_RE = /^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$/;

export type ResourceType = "plugin" | "app" | "skill";

export interface InstallationOrigin {
  provider: "agentscope-platform";
  resourceId: string;
  resourceType: ResourceType;
  installedVersion?: string;
  sourceUrl: string;
}

function validPart(value: string): boolean {
  return value !== "" && value !== "." && value !== ".." && PART_RE.test(value);
}

// urllib.parse.unquote: %XX bytes decoded as UTF-8, invalid sequences
// left as-is (lenient, unlike decodeURIComponent).
export function lenientUnquote(s: string): string {
  const bytes: number[] = [];
  let out = "";
  const flush = (): void => {
    if (bytes.length > 0) {
      out += new TextDecoder("utf-8").decode(new Uint8Array(bytes));
      bytes.length = 0;
    }
  };
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i] as string;
    if (
      ch === "%" &&
      i + 2 < s.length &&
      /^[0-9a-fA-F]{2}$/.test(s.slice(i + 1, i + 3))
    ) {
      bytes.push(parseInt(s.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      flush();
      out += ch;
    }
  }
  flush();
  return out;
}

function quotePart(s: string): string {
  // urllib.parse.quote with default safe='/': keep unreserved + '/'.
  return encodeURIComponent(s).replace(/%2F/gi, "/");
}

export function originFromPlatformUrl(
  sourceUrl: string,
  resourceType: ResourceType,
  installedVersion: string | null = null,
): Record<string, unknown> | null {
  let parsed: URL;
  try {
    parsed = new URL(sourceUrl);
  } catch {
    return null;
  }
  const pathTrimmed = parsed.pathname.replace(/^\/+|\/+$/g, "");
  const parts =
    pathTrimmed === "" ? [""] : pathTrimmed.split("/").map(lenientUnquote);
  const collection = resourceType === "skill" ? "skills" : "plugins";
  if (
    parsed.protocol !== "https:" ||
    parsed.host.toLowerCase() !== "platform.agentscope.io" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    parts[0] !== collection
  ) {
    return null;
  }
  let resourceId: string;
  let canonicalPath: string;
  if (parts.length === 2 && UUID_RE.test(parts[1] as string)) {
    resourceId = parts[1] as string;
    canonicalPath = `/${collection}/${resourceId}`;
  } else if (parts.length === 3 || parts.length === 6) {
    const owner = (parts[1] as string).replace(/^@/, "");
    const name = parts[2] as string;
    if (!validPart(owner) || !validPart(name)) return null;
    if (
      parts.length === 6 &&
      (!(parts[3] === "archive" && parts[4] === "zip") ||
        !validPart(parts[5] as string))
    ) {
      return null;
    }
    resourceId = `@${owner}/${name}`;
    canonicalPath = `/${collection}/@${quotePart(owner)}/${quotePart(name)}`;
  } else {
    return null;
  }
  const origin: Record<string, unknown> = {
    provider: "agentscope-platform",
    resource_id: resourceId,
    resource_type: resourceType,
  };
  if (installedVersion) origin["installed_version"] = installedVersion;
  origin["source_url"] = `${PLATFORM}${canonicalPath}`;
  return origin;
}

export function validatedOrigin(
  value: unknown,
): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return null;
  const obj = value as Record<string, unknown>;
  const allowed = new Set([
    "provider",
    "resource_id",
    "resource_type",
    "installed_version",
    "source_url",
  ]);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return null;
  }
  const provider = obj["provider"] ?? "agentscope-platform";
  if (provider !== "agentscope-platform") return null;
  const resourceType = obj["resource_type"];
  if (
    resourceType !== "plugin" &&
    resourceType !== "app" &&
    resourceType !== "skill"
  ) {
    return null;
  }
  const resourceId = obj["resource_id"];
  const sourceUrl = obj["source_url"];
  const installedVersion = obj["installed_version"];
  if (typeof resourceId !== "string" || typeof sourceUrl !== "string")
    return null;
  if (
    installedVersion !== null &&
    installedVersion !== undefined &&
    typeof installedVersion !== "string"
  ) {
    return null;
  }
  const canonical = originFromPlatformUrl(
    sourceUrl,
    resourceType,
    typeof installedVersion === "string" ? installedVersion : null,
  );
  if (canonical === null || canonical["resource_id"] !== resourceId)
    return null;
  return canonical;
}
