// Credential header references shared by the browser tool and
// web_fetch: model code names a header and a reference; the value is
// resolved host-side from QWENPAW_BROWSER_HEADER_<REF> so the secret
// never appears in model code or transcripts. (It still travels in
// fcb's argv for web_fetch, the only channel fcb offers.)
export const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
export const HEADER_REF_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const MAX_HEADER_REFS = 8;

export type HeaderRefErrorCode =
  | "too_many"
  | "invalid_name"
  | "invalid_ref"
  | "not_configured"
  | "invalid_value";

export class HeaderRefError extends Error {
  readonly code: HeaderRefErrorCode;
  readonly headerName?: string;
  readonly ref?: string;
  readonly envKey?: string;

  constructor(
    code: HeaderRefErrorCode,
    message: string,
    fields: { headerName?: string; ref?: string; envKey?: string } = {},
  ) {
    super(message);
    this.code = code;
    this.headerName = fields.headerName;
    this.ref = fields.ref;
    this.envKey = fields.envKey;
  }
}

export function headerRefEnvKey(ref: string): string {
  return `QWENPAW_BROWSER_HEADER_${ref.toUpperCase().replace(/-/g, "_")}`;
}

export function resolveHeaderRefs(
  refs: Record<string, string>,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const entries = Object.entries(refs);
  if (entries.length > MAX_HEADER_REFS) {
    throw new HeaderRefError(
      "too_many",
      `too many header references (max ${MAX_HEADER_REFS})`,
    );
  }
  const resolved: Record<string, string> = {};
  for (const [name, ref] of entries) {
    if (!HEADER_NAME_RE.test(name)) {
      throw new HeaderRefError(
        "invalid_name",
        `invalid header name "${name}"`,
        { headerName: name },
      );
    }
    if (!HEADER_REF_RE.test(ref)) {
      throw new HeaderRefError(
        "invalid_ref",
        `invalid header reference "${ref}"`,
        {
          headerName: name,
          ref,
        },
      );
    }
    const envKey = headerRefEnvKey(ref);
    const value = env[envKey]?.trim();
    if (value === undefined || value === "") {
      throw new HeaderRefError(
        "not_configured",
        `header reference "${ref}" is not configured`,
        { headerName: name, ref, envKey },
      );
    }
    if (/[\0\r\n]/.test(value)) {
      throw new HeaderRefError(
        "invalid_value",
        `header reference "${ref}" has an invalid value`,
        { headerName: name, ref, envKey },
      );
    }
    resolved[name] = value;
  }
  return resolved;
}
