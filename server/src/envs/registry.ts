// Port of src/qwenpaw/envs/registry.py plus the two helpers it depends on
// (runtime_environment.user_environment_key_allowed and
// shell_resources.parse_shell_memory_limit) and base_path normalization.

export type EnvValueType = "string" | "float" | "integer" | "boolean";
export type EnvMutability = "hot_runtime" | "startup_only";
export type EnvReadonlyReason = "startup" | "initial_default";

export interface EnvVarSpec {
  key: string;
  default: string;
  mutability: EnvMutability;
  valueType: EnvValueType;
  readonlyReasonCode: EnvReadonlyReason | null;
  validate?: (value: string) => void;
}

export function specEditable(spec: EnvVarSpec): boolean {
  return spec.mutability === "hot_runtime";
}

export function parseShellMemoryLimit(value: string): void {
  if (value === "auto") return;
  if (/^\d+$/.test(value)) return;
  throw new Error("Use 0, auto, or a positive integer for the memory limit");
}

function spec(
  key: string,
  def: string,
  mutability: EnvMutability,
  valueType: EnvValueType = "string",
  readonlyReasonCode: EnvReadonlyReason | null = null,
  validate?: (value: string) => void,
): EnvVarSpec {
  return {
    key,
    default: def,
    mutability,
    valueType,
    readonlyReasonCode,
    ...(validate ? { validate } : {}),
  };
}

export const ENV_VAR_SPECS: EnvVarSpec[] = [
  spec(
    "QWENPAW_SHELL_MEMORY_LIMIT_MB",
    "0",
    "hot_runtime",
    "string",
    null,
    parseShellMemoryLimit,
  ),
  spec(
    "QWENPAW_LLM_STREAM_FIRST_CONTENT_TIMEOUT",
    "30",
    "hot_runtime",
    "float",
  ),
  spec("QWENPAW_LLM_STREAM_IDLE_TIMEOUT", "30", "hot_runtime", "float"),
  spec(
    "QWENPAW_LLM_MAX_RETRIES",
    "3",
    "startup_only",
    "integer",
    "initial_default",
  ),
  spec(
    "QWENPAW_LLM_BACKOFF_BASE",
    "1",
    "startup_only",
    "float",
    "initial_default",
  ),
  spec(
    "QWENPAW_LLM_BACKOFF_CAP",
    "10",
    "startup_only",
    "float",
    "initial_default",
  ),
  spec(
    "QWENPAW_LLM_MAX_CONCURRENT",
    "10",
    "startup_only",
    "integer",
    "initial_default",
  ),
  spec(
    "QWENPAW_LLM_MAX_QPM",
    "600",
    "startup_only",
    "integer",
    "initial_default",
  ),
  spec(
    "QWENPAW_LLM_RATE_LIMIT_PAUSE",
    "5",
    "startup_only",
    "float",
    "initial_default",
  ),
  spec(
    "QWENPAW_LLM_RATE_LIMIT_JITTER",
    "1",
    "startup_only",
    "float",
    "initial_default",
  ),
  spec(
    "QWENPAW_LLM_ACQUIRE_TIMEOUT",
    "300",
    "startup_only",
    "float",
    "initial_default",
  ),
  spec(
    "QWENPAW_WORKING_DIR",
    "~/.qwenpaw",
    "startup_only",
    "string",
    "startup",
  ),
  spec(
    "QWENPAW_SECRET_DIR",
    "~/.qwenpaw.secret",
    "startup_only",
    "string",
    "startup",
  ),
  spec(
    "QWENPAW_CONFIG_FILE",
    "config.json",
    "startup_only",
    "string",
    "startup",
  ),
  spec("QWENPAW_JOBS_FILE", "jobs.json", "startup_only", "string", "startup"),
  spec("QWENPAW_CHATS_FILE", "chats.json", "startup_only", "string", "startup"),
  spec("QWENPAW_OPENAPI_DOCS", "false", "startup_only", "boolean", "startup"),
  spec(
    "QWENPAW_RUNNING_IN_CONTAINER",
    "false",
    "startup_only",
    "boolean",
    "startup",
  ),
];

export const ENV_VAR_SPECS_BY_KEY: Map<string, EnvVarSpec> = new Map(
  ENV_VAR_SPECS.map((s) => [s.key, s]),
);

const INTERNAL_KEYS = new Set([
  "QWENPAW_DEPENDENCY_STATE_DIR",
  "QWENPAW_RUNTIME_INTERNAL_TOKEN",
  "QWENPAW_RUNTIME_READY_FILE",
  "QWENPAW_INTERNAL_HOST_API_PORT",
  "QWENPAW_INTERNAL_HOST_API_BASE_PATH",
]);

const PROTECTED_BOOTSTRAP_KEYS = new Set([
  "QWENPAW_WORKING_DIR",
  "QWENPAW_SECRET_DIR",
  ...INTERNAL_KEYS,
]);

export function envKeyIdentity(key: string): string {
  return key.toUpperCase();
}

export function isInternalEnvKey(key: string): boolean {
  return INTERNAL_KEYS.has(envKeyIdentity(key));
}

export function isBootstrapProtectedEnvKey(key: string): boolean {
  return PROTECTED_BOOTSTRAP_KEYS.has(envKeyIdentity(key));
}

export function validateUniqueEnvKeys(keys: Iterable<string>): void {
  const seen = new Map<string, string>();
  for (const key of keys) {
    const identity = envKeyIdentity(key);
    const existing = seen.get(identity);
    if (existing !== undefined && existing !== key) {
      throw new Error(
        `Environment variable names conflict: ${existing}, ${key}`,
      );
    }
    seen.set(identity, key);
  }
}

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function validateEnvKey(key: string): void {
  if (!ENV_KEY_RE.test(key)) {
    throw new Error(`Invalid environment variable name: ${key}`);
  }
  const identity = envKeyIdentity(key);
  if (identity.startsWith("QWENPAW_") && key !== identity) {
    throw new Error(`QwenPaw environment variable must be uppercase: ${key}`);
  }
  if (isInternalEnvKey(key) || isManagedControlKey(key)) {
    throw new Error(`Environment variable is managed internally: ${key}`);
  }
  const specFound = ENV_VAR_SPECS_BY_KEY.get(identity);
  if (specFound && !specEditable(specFound)) {
    throw new Error(`Environment variable is read-only: ${key}`);
  }
}

export function normalizeBasePath(value: string | null | undefined): string {
  const rawPath = value ?? "";
  const hasControl = [...rawPath].some((ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f;
  });
  if (hasControl) {
    throw new Error("QWENPAW_BASE_PATH must not contain control characters");
  }
  const path = rawPath.trim();
  if (!path || path === "/") return "";
  if (!path.startsWith("/")) {
    throw new Error("QWENPAW_BASE_PATH must start with '/'");
  }
  if (path.includes("?") || path.includes("#") || path.includes("\\")) {
    throw new Error(
      "QWENPAW_BASE_PATH must be a URL path without query or fragment",
    );
  }
  if (path.includes("%")) {
    throw new Error(
      "QWENPAW_BASE_PATH must use decoded path segments, not percent encoding",
    );
  }
  const trimmed = path.replace(/\/+$/, "");
  if (trimmed && /\s$/.test(trimmed)) {
    throw new Error(
      "QWENPAW_BASE_PATH must not end with whitespace after removing trailing slashes",
    );
  }
  for (const segment of trimmed.split("/").slice(1)) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new Error("QWENPAW_BASE_PATH contains an invalid path segment");
    }
  }
  return trimmed;
}

export function validateEnvValue(key: string, value: unknown): void {
  if (typeof value !== "string") {
    throw new Error(`Environment variable value must be text: ${key}`);
  }
  if (key === "QWENPAW_BASE_PATH") {
    normalizeBasePath(value);
    return;
  }
  const found = ENV_VAR_SPECS_BY_KEY.get(key);
  if (!found) return;
  if (found.validate) found.validate(value);
  try {
    if (found.valueType === "float") {
      const parsed = Number(value);
      if (!Number.isFinite(parsed) || parsed < 0 || value.trim() === "") {
        throw new Error("invalid float");
      }
    } else if (found.valueType === "integer") {
      if (!/^[+-]?\d+$/.test(value.trim())) throw new Error("invalid int");
    }
  } catch {
    throw new Error(`Invalid ${found.valueType} value for ${key}`);
  }
}

const CONTROL_NAMES = new Set([
  "BASH_ENV",
  "BASHOPTS",
  "COMSPEC",
  "ENV",
  "HOME",
  "HOMEDRIVE",
  "HOMEPATH",
  "PATH",
  "PATHEXT",
  "PSMODULEPATH",
  "SHELL",
  "SHELLOPTS",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "TEMP",
  "TMP",
  "TMPDIR",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "VIRTUAL_ENV",
  "WINDIR",
  "ZDOTDIR",
]);
const CONTROL_PREFIXES = [
  "CONDA_",
  "DYLD_",
  "LD_",
  "PIP_",
  "PYTHON",
  "UV_",
  "QWENPAW_",
  "BASH_FUNC_",
];

export function userEnvironmentKeyAllowed(name: string): boolean {
  const identity = name.toUpperCase();
  return (
    !CONTROL_NAMES.has(identity) &&
    !CONTROL_PREFIXES.some((p) => identity.startsWith(p))
  );
}

export function isManagedControlKey(
  key: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!env.QWENPAW_RUNTIME_ID) return false;
  const found = ENV_VAR_SPECS_BY_KEY.get(envKeyIdentity(key));
  return !(
    userEnvironmentKeyAllowed(key) ||
    (found !== undefined && specEditable(found))
  );
}
