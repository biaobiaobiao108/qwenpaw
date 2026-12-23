import { isInternalEnvKey } from "../envs/registry.ts";

// Environment passed to model-controlled child processes (shell tool,
// sandbox, MCP stdio servers, browser worker). The server process
// environment carries credentials files' worth of secrets (auth
// password from compose env, runtime boundary token), so children
// get the variables a command needs to run plus the operator's own
// entries from envs.json, minus QwenPaw's credential and internal
// keys and minus host variables whose names look like credentials.
// An operator entry synced into process.env by EnvStore whose name
// looks like a credential is dropped here too; pass credentials to
// a specific child through explicit extra bindings instead.
const ALWAYS_KEYS = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "TZ",
  "TERM",
  "TMPDIR",
  "TEMP",
  "TMP",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "NODE_ENV",
  "HOSTNAME",
]);

const BLOCKED_ANYWHERE = new Set([
  "QWENPAW_AUTH_ENABLED",
  "QWENPAW_AUTH_USERNAME",
  "QWENPAW_AUTH_PASSWORD",
  "QWENPAW_RUNTIME_INTERNAL_TOKEN",
  "QWENPAW_WORKING_DIR",
  "QWENPAW_SECRET_DIR",
  "QWENPAW_BACKUP_DIR",
  "QWENPAW_MASTER_KEY",
  "QWENPAW_KEYRING_ACCOUNT",
]);

// Host variables whose names look like credentials stay out of
// model-controlled children even though unrelated host variables
// pass through. An operator who deliberately wants a credential
// in a specific child passes it through the explicit extra
// bindings (MCP env, sandbox envVars), which bypass this list.
const SECRET_NAME =
  /(SECRET|TOKEN|PASSWORD|PASSWD|API[_-]?KEY|ACCESS[_-]?KEY|PRIVATE[_-]?KEY|CREDENTIAL)/;

export function isSecretEnvKey(key: string): boolean {
  return SECRET_NAME.test(key.toUpperCase());
}

export function isAllowedChildEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (BLOCKED_ANYWHERE.has(upper)) return false;
  if (isInternalEnvKey(key)) return false;
  if (ALWAYS_KEYS.has(upper)) return true;
  if (isSecretEnvKey(key)) return false;
  if (upper.startsWith("LC_")) return true;
  if (upper.startsWith("XDG_")) return true;
  return false;
}

export function filterEnvForChild(
  source: Record<string, string | undefined>,
  extra: Record<string, string> = {},
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (BLOCKED_ANYWHERE.has(upper)) continue;
    if (isInternalEnvKey(k)) continue;
    if (
      isAllowedChildEnvKey(k) ||
      (!upper.startsWith("QWENPAW_") && !isSecretEnvKey(k))
    ) {
      out[k] = v;
    }
  }
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (BLOCKED_ANYWHERE.has(upper)) continue;
    if (isInternalEnvKey(k)) continue;
    out[k] = v;
  }
  return out;
}
