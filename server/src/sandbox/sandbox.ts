// Deployment is Linux containers only; the only backends are bubblewrap and
// none.
import { spawn } from "node:child_process";
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { constants as osConstants } from "node:os";
import {
  expandHome,
  findOnPath,
  isVolumeRoot,
  reportUnenforcedConfig,
  volumeRootPaths,
  type ExecutionResult,
  type SandboxConfig,
} from "./config.ts";
import { filterEnvForChild } from "../utils/child-env.ts";
import type {
  SandboxExecutionResult,
  SandboxExecutor,
} from "../agentscope/toolkit.ts";

function platformDefaultShell(): string {
  return process.env["SHELL"] ?? "/bin/bash";
}

function resolveShell(candidate: string): string | null {
  if (candidate.includes("/")) return existsSync(candidate) ? candidate : null;
  return findOnPath(candidate);
}

function shellArgv(shell: string, cmd: string): string[] {
  return [shell, "-c", cmd];
}

interface RunOutcome {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

// Retained output per stream; the pipe keeps draining past the cap
// so the child never blocks on a full pipe, excess is discarded.
// Matches the shell tool's capture limit.
const MAX_CAPTURE_BYTES = 1024 * 1024;

async function runProcess(args: {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
}): Promise<RunOutcome> {
  const start = Date.now();
  return await new Promise<RunOutcome>((resolvePromise) => {
    const child = spawn(args.argv[0] as string, args.argv.slice(1), {
      cwd: args.cwd,
      env: args.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    const stdoutParts: string[] = [];
    const stderrParts: string[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let settled = false;
    const finish = (exitCode: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      let stdout = stdoutParts.join("");
      let stderr = stderrParts.join("");
      if (stdoutTruncated)
        stdout += `\n[output truncated at ${MAX_CAPTURE_BYTES} bytes]`;
      if (stderrTruncated)
        stderr += `\n[output truncated at ${MAX_CAPTURE_BYTES} bytes]`;
      resolvePromise({
        exitCode,
        stdout,
        stderr,
        timedOut,
        durationMs: Date.now() - start,
      });
    };
    const killGroup = (signal: NodeJS.Signals) => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, signal);
      } catch {
        try {
          child.kill(signal);
        } catch {
          // already gone
        }
      }
    };
    const timer = setTimeout(
      () => {
        timedOut = true;
        killGroup("SIGKILL");
      },
      Math.max(0, args.timeoutMs),
    );
    timer.unref?.();
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdoutBytes >= MAX_CAPTURE_BYTES) {
        stdoutTruncated = true;
        return;
      }
      const room = MAX_CAPTURE_BYTES - stdoutBytes;
      const kept = chunk.length <= room ? chunk : chunk.slice(0, room);
      stdoutParts.push(kept);
      stdoutBytes += kept.length;
      if (kept.length < chunk.length) stdoutTruncated = true;
    });
    child.stderr?.on("data", (chunk: string) => {
      if (stderrBytes >= MAX_CAPTURE_BYTES) {
        stderrTruncated = true;
        return;
      }
      const room = MAX_CAPTURE_BYTES - stderrBytes;
      const kept = chunk.length <= room ? chunk : chunk.slice(0, room);
      stderrParts.push(kept);
      stderrBytes += kept.length;
      if (kept.length < chunk.length) stderrTruncated = true;
    });
    child.on("error", (err) => {
      stderrParts.push(err.message);
      finish(-1);
    });
    child.on("close", (code, signal) => {
      if (timedOut) {
        stdoutParts.length = 0;
        stderrParts.length = 0;
        stdoutTruncated = false;
        stderrTruncated = false;
        stderrParts.push("Command timed out");
        finish(-1);
        return;
      }
      if (code !== null) {
        finish(code);
        return;
      }
      const signum =
        signal !== null
          ? (osConstants.signals[signal as NodeJS.Signals] ?? 0)
          : 0;
      finish(signum > 0 ? -signum : -1);
    });
  });
}

function mergedEnv(config: SandboxConfig): Record<string, string> {
  return filterEnvForChild(process.env, config.envVars);
}

export abstract class LocalSandbox {
  protected readonly config: SandboxConfig;

  constructor(config: SandboxConfig, backendName: string) {
    this.config = config;
    reportUnenforcedConfig(
      config,
      backendName,
      this.enforcedFieldsFor(config),
      this.enforcementHintsFor(),
    );
  }

  // Method (not a field) so subclass values exist during super().
  protected abstract enforcedFieldsFor(
    config: SandboxConfig,
  ): ReadonlySet<string>;
  protected enforcementHintsFor(): Record<string, string> {
    return {};
  }

  abstract execute(cmd: string, cwd?: string): Promise<ExecutionResult>;
}

export class NoneSandbox extends LocalSandbox {
  protected override enforcedFieldsFor(): ReadonlySet<string> {
    return new Set(["shell_executable"]);
  }

  constructor(config: SandboxConfig) {
    super(config, "NoneSandbox");
  }

  async execute(cmd: string, cwd?: string): Promise<ExecutionResult> {
    const dir = cwd ?? this.config.workspaceDir;
    const configured = this.config.shellExecutable;
    let shell = configured ? resolveShell(configured) : null;
    if (configured && shell === null) {
      console.warn(
        `NoneSandbox: shell_executable=${configured} could not be resolved; falling back to the platform default.`,
      );
    }
    if (shell === null) {
      const def = platformDefaultShell();
      shell = resolveShell(def) ?? def;
    }
    const outcome = await runProcess({
      argv: shellArgv(shell, cmd),
      cwd: dir,
      env: mergedEnv(this.config),
      timeoutMs: this.config.timeoutSeconds * 1000,
    });
    return { ...outcome, sandboxViolation: null };
  }
}

const BWRAP_VIOLATION_RE =
  /\bPermission denied\b|^bwrap:\s|\bOperation not permitted\b|\bEACCES\b/im;

export function buildBwrapPrefix(config: SandboxConfig, cwd: string): string[] {
  const args: string[] = ["--new-session", "--die-with-parent"];
  const exists = (p: string) => existsSync(p);
  if (config.allowReadAll) {
    args.push("--ro-bind", "/", "/");
  } else {
    args.push("--tmpfs", "/");
    for (const sp of [
      "/usr",
      "/lib",
      "/lib64",
      "/bin",
      "/sbin",
      "/etc",
      "/proc",
      "/sys",
      "/run",
    ]) {
      if (exists(sp)) args.push("--ro-bind", sp, sp);
    }
    for (const mount of config.mounts) {
      if (!mount.writable && exists(mount.path)) {
        args.push("--ro-bind", mount.path, mount.path);
      }
    }
  }
  args.push("--dev", "/dev");
  const alwaysWritable = ["/tmp"];
  if (exists("/dev/shm")) alwaysWritable.push("/dev/shm");
  for (const p of alwaysWritable) {
    if (exists(p)) args.push("--bind", p, p);
  }
  for (const mount of config.mounts) {
    if (mount.writable && exists(mount.path)) {
      args.push("--bind", mount.path, mount.path);
    }
  }
  const deniedTargets = new Set<string>();
  for (const denyPath of config.denyPaths) {
    const expanded = expandHome(denyPath);
    let target = expanded;
    try {
      if (lstatSync(expanded).isSymbolicLink()) target = realpathSync(expanded);
    } catch {
      continue;
    }
    if (!exists(target)) continue;
    if (deniedTargets.has(target)) continue;
    deniedTargets.add(target);
    let isDir: boolean;
    try {
      isDir = statSync(target).isDirectory();
    } catch {
      isDir = false;
    }
    if (isDir) args.push("--tmpfs", target);
    else args.push("--ro-bind", "/dev/null", target);
  }
  args.push("--unshare-user", "--uid", "0", "--gid", "0");
  args.push("--unshare-pid");
  args.push("--proc", "/proc");
  if (cwd && exists(cwd)) args.push("--chdir", cwd);
  return args;
}

export function buildBwrapArgs(
  config: SandboxConfig,
  cmd: string,
  cwd: string,
  shell: string = "/bin/sh",
): string[] {
  return [...buildBwrapPrefix(config, cwd), "--", shell, "-c", cmd];
}

export class BubblewrapSandbox extends LocalSandbox {
  protected override enforcedFieldsFor(): ReadonlySet<string> {
    return new Set(["mounts", "deny_paths", "shell_executable"]);
  }

  constructor(config: SandboxConfig) {
    super(config, "BubblewrapSandbox");
  }

  async execute(cmd: string, cwd?: string): Promise<ExecutionResult> {
    let cwdResolved = cwd ?? this.config.workspaceDir;
    if (!existsSync(cwdResolved)) cwdResolved = this.config.workspaceDir;
    const bwrap = findOnPath("bwrap");
    if (bwrap === null) {
      return {
        exitCode: -1,
        stdout: "",
        stderr:
          "bubblewrap (bwrap) not found on PATH; install bubblewrap in the deployment image",
        timedOut: false,
        durationMs: 0,
        sandboxViolation: null,
      };
    }
    // Honor shell_executable like NoneSandbox does; the path is
    // interpreted inside the sandbox, so only use values that also
    // resolve on the host (same resolution rule as NoneSandbox).
    const configured = this.config.shellExecutable;
    const shell = configured
      ? (resolveShell(configured) ?? configured)
      : "/bin/sh";
    if (configured && resolveShell(configured) === null) {
      console.warn(
        `BubblewrapSandbox: shell_executable=${configured} could not be resolved on the host; using it as-is inside the sandbox.`,
      );
    }
    const outcome = await runProcess({
      argv: [bwrap, ...buildBwrapArgs(this.config, cmd, cwdResolved, shell)],
      cwd: cwdResolved,
      env: mergedEnv(this.config),
      timeoutMs: this.config.timeoutSeconds * 1000,
    });
    let violation: string | null = null;
    if (outcome.exitCode !== 0 && BWRAP_VIOLATION_RE.test(outcome.stderr)) {
      violation = outcome.stderr.trim();
    }
    return { ...outcome, sandboxViolation: violation };
  }
}

export function createSandbox(config: SandboxConfig): LocalSandbox {
  let effective = config;
  const roots = volumeRootPaths(effective);
  if (roots.length > 0) {
    console.warn(
      `Sandbox disabled for this session: ${roots.join(", ")} is a volume root, and granting a sandbox ACE there can make the whole volume inaccessible. Use a subdirectory to keep the sandbox on.`,
    );
    effective = { ...effective, mode: "none" };
  }
  switch (effective.mode) {
    case "none":
      return new NoneSandbox(effective);
    case "bubblewrap":
      return new BubblewrapSandbox(effective);
    default:
      throw new Error(`Unknown sandbox mode: ${effective.mode}`);
  }
}

export function createSandboxExecutor(config: SandboxConfig): SandboxExecutor {
  return async (req): Promise<SandboxExecutionResult> => {
    const sandboxEnv: Record<string, string> = { ...config.envVars };
    const hasPath = Object.keys(sandboxEnv).some(
      (k) => k.toUpperCase() === "PATH",
    );
    if (!hasPath) {
      const pathKey =
        Object.keys(req.env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
      if (req.env[pathKey] !== undefined)
        sandboxEnv[pathKey] = req.env[pathKey] as string;
    }
    const effective: SandboxConfig = {
      ...config,
      timeoutSeconds: req.timeoutSeconds,
      envVars: sandboxEnv,
      ...(req.shellExecutable !== undefined
        ? { shellExecutable: req.shellExecutable }
        : {}),
    };
    const sandbox = createSandbox(effective);
    const result = await sandbox.execute(req.command, req.cwd);
    return {
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      sandboxViolation: result.sandboxViolation,
      timedOut: result.timedOut,
    };
  };
}

export { isVolumeRoot };
