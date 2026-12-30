// Linux containers only: the only modes are bubblewrap (probed on
// PATH) and none.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";

export type SandboxMode = "bubblewrap" | "none";

// Default-on: only an explicit `sandbox_enabled: false` in the root
// config turns the sandbox off. The capability probe still gates
// effectiveness; callers fail closed when it is unavailable.
export function isSandboxEnabled(security: unknown): boolean {
  if (typeof security !== "object" || security === null) return true;
  return (security as Record<string, unknown>)["sandbox_enabled"] !== false;
}

export interface MountSpec {
  path: string;
  writable: boolean;
  executable: boolean;
}

export interface PortRule {
  port: number;
  direction: "connect" | "bind";
  allow: boolean;
}

export interface SandboxConfig {
  mode: SandboxMode;
  workspaceDir: string;
  mounts: MountSpec[];
  allowReadAll: boolean;
  denyPaths: string[];
  networkAllow: string[];
  networkPorts: PortRule[] | null;
  maxProcesses: number | null;
  maxMemoryMb: number | null;
  timeoutSeconds: number;
  envVars: Record<string, string>;
  envMode: string;
  shellExecutable: string | null;
  platformHints: Record<string, unknown>;
}

export function defaultSandboxConfig(partial: {
  mode: SandboxMode;
  workspaceDir: string;
}): SandboxConfig {
  return {
    mode: partial.mode,
    workspaceDir: partial.workspaceDir,
    mounts: [],
    allowReadAll: true,
    denyPaths: [],
    networkAllow: [],
    networkPorts: null,
    maxProcesses: null,
    maxMemoryMb: null,
    timeoutSeconds: 30,
    envVars: {},
    envMode: "inject",
    shellExecutable: null,
    platformHints: {},
  };
}

export interface SandboxCapability {
  supported: boolean;
  mode: SandboxMode;
  reason: string;
}

export function isVolumeRoot(path: string): boolean {
  if (!path) return false;
  const normalized = resolve(expandHome(path));
  return dirname(normalized) === normalized;
}

export function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return `${homedir()}/${path.slice(2)}`;
  return path;
}

export function volumeRootPaths(config: SandboxConfig): string[] {
  const found: string[] = [];
  if (isVolumeRoot(config.workspaceDir)) found.push(config.workspaceDir);
  for (const mount of config.mounts) {
    if (isVolumeRoot(mount.path)) found.push(mount.path);
  }
  for (const denyPath of config.denyPaths) {
    const expanded = expandHome(denyPath);
    if (isVolumeRoot(expanded)) found.push(expanded);
  }
  return found;
}

export interface ExecutionResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
  sandboxViolation: string | null;
}

const SECURITY_BOUNDARY_FIELDS = new Set([
  "mounts",
  "deny_paths",
  "network_allow",
  "network_ports",
  "max_processes",
  "max_memory_mb",
  "env_mode",
  "platform_hints",
]);

function requestedConstraints(config: SandboxConfig): Map<string, string> {
  const requested = new Map<string, string>();
  if (config.mounts.length > 0) {
    requested.set("mounts", `${config.mounts.length} path(s)`);
  }
  if (config.denyPaths.length > 0) {
    requested.set("deny_paths", config.denyPaths.join(", "));
  }
  const onlyStar =
    config.networkAllow.length === 1 && config.networkAllow[0] === "*";
  if (!onlyStar) {
    requested.set(
      "network_allow",
      config.networkAllow.length === 0
        ? "block all"
        : config.networkAllow.join(", "),
    );
  }
  if (config.networkPorts !== null && config.networkPorts.length > 0) {
    requested.set("network_ports", `${config.networkPorts.length} rule(s)`);
  }
  if (config.maxProcesses !== null) {
    requested.set("max_processes", String(config.maxProcesses));
  }
  if (config.maxMemoryMb !== null) {
    requested.set("max_memory_mb", String(config.maxMemoryMb));
  }
  if (config.envMode !== "inject") requested.set("env_mode", config.envMode);
  if (config.shellExecutable) {
    requested.set("shell_executable", config.shellExecutable);
  }
  const hintKeys = Object.keys(config.platformHints);
  if (hintKeys.length > 0) {
    requested.set("platform_hints", [...hintKeys].sort().join(", "));
  }
  return requested;
}

export function reportUnenforcedConfig(
  config: SandboxConfig,
  backend: string,
  enforced: ReadonlySet<string>,
  hints: Record<string, string> = {},
): void {
  for (const [name, value] of requestedConstraints(config)) {
    if (enforced.has(name)) continue;
    const hint = hints[name] ?? "";
    const level = SECURITY_BOUNDARY_FIELDS.has(name) ? "warning" : "debug";
    const line = `${backend} does not enforce ${name}=${value}; the constraint is IGNORED.${hint ? ` ${hint}` : ""}`;
    if (level === "warning") console.warn(line);
    else console.debug(line);
  }
  if (!enforced.has("mounts")) return;
  const missing = config.mounts
    .filter((m) => !existsSync(m.path))
    .map((m) => m.path);
  if (missing.length > 0) {
    console.warn(
      `${backend}: mount path(s) absent and therefore NOT bound: ${missing.join(", ")}. ` +
        "A path is bound only if it exists when the sandbox starts; " +
        "create it first if the sandboxed command must write there.",
    );
  }
}

function probeLinuxBubblewrap(): SandboxCapability {
  const bwrap = findOnPath("bwrap");
  if (bwrap === null) {
    return {
      supported: false,
      mode: "none",
      reason: "bwrap not found on PATH",
    };
  }
  try {
    execFileSync(
      bwrap,
      [
        "--ro-bind",
        "/",
        "/",
        "--dev",
        "/dev",
        "--unshare-user",
        "--unshare-pid",
        "--proc",
        "/proc",
        "--",
        "/bin/true",
      ],
      { timeout: 5000, stdio: "pipe" },
    );
    return {
      supported: true,
      mode: "bubblewrap",
      reason: "bubblewrap available with user namespaces",
    };
  } catch (exc) {
    const err = exc as { status?: number; stderr?: Buffer };
    if (err.status !== undefined) {
      const stderr = err.stderr?.toString("utf8") ?? "";
      return {
        supported: false,
        mode: "none",
        reason: `bwrap probe failed (rc=${err.status}): ${stderr.slice(0, 200)}`,
      };
    }
    return {
      supported: false,
      mode: "none",
      reason: `bwrap probe error: ${exc instanceof Error ? exc.message : String(exc)}`,
    };
  }
}

export function findOnPath(name: string): string | null {
  if (name.includes("/")) return existsSync(name) ? name : null;
  const pathEnv = process.env["PATH"] ?? "";
  for (const dir of pathEnv.split(":")) {
    if (!dir) continue;
    const candidate = `${dir}/${name}`;
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

let cachedCapability: SandboxCapability | null = null;
let cachedCapabilityAtMs = 0;
const UNSUPPORTED_PROBE_TTL_MS = 30_000;

export function probeSandboxSupport(): SandboxCapability {
  // A supported result is stable for the process lifetime; an
  // unsupported result is re-probed periodically so installing
  // bubblewrap (or fixing user namespaces) recovers without restart.
  if (
    cachedCapability !== null &&
    (cachedCapability.supported ||
      Date.now() - cachedCapabilityAtMs < UNSUPPORTED_PROBE_TTL_MS)
  ) {
    return cachedCapability;
  }
  // Docker-only deployment: the target platform is always Linux.
  const cap = probeLinuxBubblewrap();
  cachedCapability = cap;
  cachedCapabilityAtMs = Date.now();
  return cap;
}

export function detectPlatformMode(): SandboxMode {
  return probeSandboxSupport().mode;
}

/** Test seam: clear the probe cache. */
export function resetSandboxProbeForTests(): void {
  cachedCapability = null;
  cachedCapabilityAtMs = 0;
}
