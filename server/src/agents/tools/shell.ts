// POSIX host path only (Linux containers; no Windows host path).
// Sandbox execution is an injected seam (ctx.sandboxExecutor):
// requesting a sandbox without one fails closed instead of
// silently running unsandboxed. shell_execution_path (venv PATH
// injection) has no Bun equivalent and is skipped.
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync, readSync, statSync, unlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import {
  ToolResultError,
  type Tool,
  type ToolContext,
} from "../../agentscope/toolkit.ts";
import { resolveWorkingDir } from "../../config/root-config.ts";
import { defineToolDescriptor } from "../../runtime/tool-registry.ts";
import { ShellGuard } from "../../utils/shell-resources.ts";
import { normalizePosixLineContinuations } from "../../utils/shell-normalization.ts";
import { filterEnvForChild } from "../../utils/child-env.ts";

export const SHELL_OUTPUT_MAX_BYTES = 1024 * 1024;

function shellMaxDiskBytes(): number {
  const raw = process.env.QWENPAW_SHELL_MAX_OUTPUT_BYTES;
  if (raw !== undefined && /^\d+$/.test(raw.trim())) {
    return Number.parseInt(raw.trim(), 10);
  }
  return 10 * 1024 * 1024;
}

export function pythonFloat(value: number): string {
  return Number.isInteger(value) ? `${value}.0` : String(value);
}

export function collapseEmbeddedNewlines(
  cmd: string,
  _shellExecutable?: string | null,
): string {
  if (!cmd.includes("\n")) return cmd;
  return normalizePosixLineContinuations(cmd);
}

export function ensureUserBinsOnPath(
  env: Record<string, string>,
  userHome?: string,
): Record<string, string> {
  const home = userHome ?? homedir();
  const sep = ":";
  const candidateDirs: string[] = [
    join(home, ".local", "bin"),
    join(home, ".local", "share", "fnm"),
    join(home, ".nvm"),
  ];
  const existingPath = env.PATH ?? "";
  const existingLower = new Set(
    (existingPath ? existingPath.split(sep) : []).map((p) =>
      p.replace(/\/+$/, "").toLowerCase(),
    ),
  );
  const additions: string[] = [];
  for (const d of candidateDirs) {
    if (!d) continue;
    const normalized = d.replace(/\/+$/, "");
    if (existingLower.has(normalized.toLowerCase())) continue;
    try {
      if (!statSync(normalized).isDirectory()) continue;
    } catch {
      continue;
    }
    additions.push(normalized);
  }
  if (additions.length === 0) return env;
  const existingFirst = existingPath ? existingPath.split(sep) : [];
  return { ...env, PATH: [...additions, ...existingFirst].join(sep) };
}

export function smartDecode(data: Uint8Array): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    text = new TextDecoder("utf-8").decode(data);
  }
  return text.replace(/^[\r\n]+/, "").replace(/[\r\n]+$/, "");
}

export function readOutputSnapshot(
  path: string,
  maxBytes: number = SHELL_OUTPUT_MAX_BYTES,
): string {
  let snapshotSize: number;
  let data: Buffer;
  try {
    snapshotSize = statSync(path).size;
    const captureLimit = Math.max(0, maxBytes);
    const captureSize = Math.min(snapshotSize, captureLimit);
    const fd = openSync(path, "r");
    try {
      data = Buffer.alloc(captureSize);
      const read = readSync(fd, data, 0, captureSize, 0);
      data = data.subarray(0, read);
    } finally {
      closeSync(fd);
    }
  } catch {
    return "";
  }
  const text = smartDecode(data);
  if (snapshotSize > data.length) {
    const notice =
      `⚠️ Output truncated: captured the first ${data.length} bytes ` +
      `from a ${snapshotSize}-byte snapshot (limit: ${maxBytes} bytes).`;
    return text ? `${text}\n${notice}` : notice;
  }
  return text;
}

function openTempOutput(prefix: string): [number, string] {
  for (let attempt = 0; attempt < 100; attempt++) {
    const path = join(
      tmpdir(),
      `${prefix}${randomBytes(8).toString("hex")}.tmp`,
    );
    try {
      const fd = openSync(path, "wx", 0o600);
      return [fd, path];
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw err;
    }
  }
  throw new Error("Unable to allocate a temp output file");
}

function checkOutputDiskSize(outPath: string, errPath: string): number {
  let total = 0;
  for (const p of [outPath, errPath]) {
    try {
      total += statSync(p).size;
    } catch {
      // Ignore missing temp files.
    }
  }
  return total;
}

const DANGER_NAMES = new Set([
  "python",
  "pythonw",
  "cmd",
  "powershell",
  "pwsh",
  "conhost",
  "bun",
  "qwenpaw",
]);
const KILL_FAMILY = new Set([
  "kill",
  "killall",
  "pkill",
  "taskkill",
  "stop-process",
]);
const KILL_WRAPPERS = new Set([
  "sudo",
  "doas",
  "command",
  "env",
  "exec",
  "time",
  "nohup",
  "nice",
  "setsid",
]);
const SHELL_PID_VARS = ["$$", "$ppid", "$pid"];

function splitShellSegments(cmd: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i] as string;
    if (quote !== null) {
      current += ch;
      if (ch === quote && cmd[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === ";" || ch === "|" || ch === "&" || ch === "\n") {
      segments.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  segments.push(current);
  return segments;
}

function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: string | null = null;
  const flush = () => {
    if (current !== "") tokens.push(current);
    current = "";
  };
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i] as string;
    if (quote !== null) {
      if (ch === quote && segment[i - 1] !== "\\") quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (/\s/.test(ch)) flush();
    else current += ch;
  }
  flush();
  return tokens;
}

function baseCommandName(token: string): string {
  const lower = token.toLowerCase();
  const parts = lower.split(/[\\/]/);
  return parts[parts.length - 1] as string;
}

// Returns the tokens after the kill-family command word in a segment,
// skipping leading env assignments and wrapper commands such as
// sudo/env/command. Returns null when the segment does not run one.
function killCommandArgs(tokens: string[]): string[] | null {
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i] as string;
    if (/^[a-z_][a-z0-9_]*=/i.test(token)) {
      i += 1;
      continue;
    }
    const name = baseCommandName(token);
    if (KILL_WRAPPERS.has(name)) {
      i += 1;
      while (i < tokens.length && (tokens[i] as string).startsWith("-")) i += 1;
      continue;
    }
    return KILL_FAMILY.has(name) ? tokens.slice(i + 1) : null;
  }
  return null;
}

function isDangerousTarget(token: string, protectedPids: Set<number>): boolean {
  const lower = token.toLowerCase();
  if (SHELL_PID_VARS.some((v) => lower.includes(v))) return true;
  if (/^-?\d+$/.test(token)) {
    const value = Number.parseInt(token, 10);
    // -1 as a target is the process-group broadcast form.
    return value === -1 || protectedPids.has(Math.abs(value));
  }
  const name = baseCommandName(token).replace(/\.exe$/, "");
  return DANGER_NAMES.has(name);
}

function killTargets(command: string, args: string[]): string[] {
  if (command === "taskkill") {
    const targets: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const lower = (args[i] as string).toLowerCase();
      if (lower === "/pid" && args[i + 1] !== undefined)
        targets.push(args[++i] as string);
      else if (lower.startsWith("/pid:"))
        targets.push((args[i] as string).slice(5));
      else if (lower === "/im" && args[i + 1] !== undefined)
        targets.push(args[++i] as string);
      else if (lower.startsWith("/im:"))
        targets.push((args[i] as string).slice(4));
    }
    return targets;
  }
  if (command === "stop-process") {
    const targets: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const lower = (args[i] as string).toLowerCase();
      if ((lower === "-id" || lower === "-name") && args[i + 1] !== undefined)
        targets.push(args[++i] as string);
      else if (!lower.startsWith("-")) targets.push(args[i] as string);
    }
    return targets;
  }
  const argOptions =
    command === "pkill"
      ? new Set([
          "-u",
          "--user",
          "-U",
          "-s",
          "--signal",
          "-t",
          "--terminal",
          "-G",
          "-P",
          "-d",
          "--delimiter",
        ])
      : command === "killall"
        ? new Set(["-u", "-s", "-signal"])
        : new Set(["-s", "-n", "--signal"]);
  const targets: string[] = [];
  let seenSignal = false;
  for (let i = 0; i < args.length; i++) {
    const token = args[i] as string;
    if (token === "--") {
      targets.push(...args.slice(i + 1));
      break;
    }
    if (argOptions.has(token.toLowerCase())) {
      seenSignal = true;
      i += 1;
      continue;
    }
    if (token.startsWith("-") && token !== "-") {
      // The first dash token is a signal or flag (-9, -TERM, -l,
      // -f, ...), so a later -<digits> token is a negative group
      // target (kill -TERM -1), not another signal (kill -1 pid).
      if (seenSignal && /^-\d+$/.test(token)) targets.push(token);
      seenSignal = true;
      continue;
    }
    targets.push(token);
  }
  return targets;
}

// Hard guard, independent of the approval guardian: refuse only
// commands that would signal QwenPaw, its parent, a protected
// process name, or the whole process group. Ordinary numeric kills
// (own children, stale pids) pass through here.
export function isDangerousSelfKill(cmd: string): boolean {
  const protectedPids = new Set([process.pid, process.ppid]);
  for (const segment of splitShellSegments(cmd)) {
    const tokens = tokenizeSegment(segment);
    if (tokens.length === 0) continue;
    const args = killCommandArgs(tokens);
    if (args === null) continue;
    const commandIndex = tokens.length - args.length - 1;
    const command = baseCommandName(tokens[commandIndex] as string);
    for (const target of killTargets(command, args)) {
      if (isDangerousTarget(target, protectedPids)) return true;
    }
  }
  return false;
}

export function cancelStderrMessage(timeout: number, reason: unknown): string {
  if (typeof reason === "string") {
    if (reason === "timeout") {
      return (
        `⚠️ TimeoutError: The command execution exceeded ` +
        `the timeout of ${pythonFloat(timeout)} seconds. ` +
        "Please consider increasing the timeout value if this " +
        "command requires more time to complete."
      );
    }
    if (reason === "task_timeout") {
      return (
        "⚠️ Command execution was cancelled because the task timed out. " +
        "Do not retry this command unless a new task is started."
      );
    }
    if (reason === "user") {
      return (
        "⚠️ Command execution was cancelled by the user. " +
        "Do not retry this command unless the user explicitly asks."
      );
    }
  }
  return "⚠️ Command execution was cancelled.";
}

export function resolveShellCommandTimeout(
  input: unknown,
  ctx: ToolContext,
): number {
  let timeout: number;
  if (typeof input === "string") {
    const parsed = Number.parseFloat(input);
    timeout = Number.isNaN(parsed) ? 60.0 : parsed;
  } else if (typeof input === "number" && Number.isFinite(input)) {
    timeout = input;
  } else if (input === undefined || input === null) {
    timeout = 60.0;
  } else {
    timeout = 60.0;
  }
  if (timeout === 60.0) {
    const configured = ctx.shellCommandTimeout;
    if (configured !== null && configured !== undefined) {
      timeout = configured;
    }
  }
  return timeout;
}

function killProcessTree(
  child: ChildProcess,
  pid: number,
  force: boolean,
): void {
  try {
    process.kill(-pid, force ? "SIGKILL" : "SIGTERM");
  } catch {
    try {
      child.kill(force ? "SIGKILL" : "SIGTERM");
    } catch {
      // Already gone.
    }
  }
}

async function cleanupProc(
  child: ChildProcess,
  exited: Promise<{ code: number | null; signal: string | null }>,
): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) return;
  killProcessTree(child, pid, false);
  const graceful = await Promise.race([
    exited.then(() => true),
    Bun.sleep(2000).then(() => false),
  ]);
  if (!graceful) {
    killProcessTree(child, pid, true);
    await Promise.race([exited, Bun.sleep(2000)]);
  }
}

const SIGNAL_NUMBERS: Record<string, number> = {
  SIGTERM: 15,
  SIGKILL: 9,
  SIGINT: 2,
  SIGHUP: 1,
  SIGQUIT: 3,
  SIGABRT: 6,
  SIGSEGV: 11,
};

interface HostResult {
  returncode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

async function executeSpawnHost(
  argv: string[],
  opts: {
    cwd: string;
    env: Record<string, string>;
    timeout: number;
    ctx: ToolContext;
    guard: ShellGuard | null;
  },
): Promise<HostResult> {
  const [outFd, outPath] = openTempOutput("qwenpaw_out_");
  const [errFd, errPath] = openTempOutput("qwenpaw_err_");
  let child: ChildProcess;
  try {
    child = spawn(argv[0] as string, argv.slice(1), {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["ignore", outFd, errFd],
      detached: true,
    });
    closeSync(outFd);
    closeSync(errFd);
    const childRef = child;

    let spawnError: Error | null = null;
    const exited = new Promise<{ code: number | null; signal: string | null }>(
      (resolveExit) => {
        childRef.once("error", (err) => {
          spawnError = err;
          resolveExit({ code: null, signal: null });
        });
        childRef.once("exit", (code, signal) => {
          resolveExit({ code, signal });
        });
      },
    );
    // Let a spawn error surface before registering the guard.
    await Promise.resolve();
    if (spawnError) throw spawnError;
    if (childRef.pid === undefined)
      throw new Error("failed to spawn shell process");

    const pid = childRef.pid;
    const killTree = (p: number): void => {
      killProcessTree(childRef, p, true);
    };
    opts.guard?.watch(
      pid,
      () => checkOutputDiskSize(outPath, errPath),
      killTree,
    );

    const deadline = Date.now() + Math.max(0, opts.timeout) * 1000;
    let timedOut = false;
    let aborted = false;
    let exitInfo: { code: number | null; signal: string | null } | null = null;

    while (exitInfo === null) {
      const remaining = deadline - Date.now();
      if (opts.ctx.signal?.aborted) {
        aborted = true;
        break;
      }
      if (remaining <= 0) {
        timedOut = true;
        break;
      }
      const waitMs = Math.min(200, remaining);
      exitInfo = await Promise.race([
        exited,
        Bun.sleep(waitMs).then(() => null),
      ]);
      if (exitInfo !== null) break;
      if (opts.ctx.signal?.aborted) {
        aborted = true;
        break;
      }
    }
    if (spawnError) throw spawnError;

    let stderrSuffix = "";
    let returncode: number;
    if (timedOut || aborted) {
      await cleanupProc(childRef, exited);
      exitInfo = await exited.catch(() => exitInfo);
      returncode = -1;
      if (timedOut) {
        stderrSuffix =
          `⚠️ TimeoutError: The command execution exceeded ` +
          `the timeout of ${pythonFloat(opts.timeout)} seconds. ` +
          "Please consider increasing the timeout value if this " +
          "command requires more time to complete.";
      } else if (aborted) {
        stderrSuffix = cancelStderrMessage(
          opts.timeout,
          opts.ctx.signal?.reason,
        );
      }
    } else {
      const info = exitInfo as { code: number | null; signal: string | null };
      if (info.signal && SIGNAL_NUMBERS[info.signal] !== undefined) {
        returncode = -SIGNAL_NUMBERS[info.signal]!;
      } else {
        returncode = info.code ?? -1;
      }
    }

    const stdoutStr = readOutputSnapshot(outPath);
    let stderrStr = readOutputSnapshot(errPath);
    if (stderrSuffix) {
      stderrStr = stderrStr ? `${stderrStr}\n${stderrSuffix}` : stderrSuffix;
    }
    return { returncode, stdout: stdoutStr, stderr: stderrStr, timedOut };
  } finally {
    for (const p of [outPath, errPath]) {
      try {
        unlinkSync(p);
      } catch {
        // Temp cleanup is best-effort.
      }
    }
  }
}

function formatShellResult(
  returncode: number,
  stdoutStr: string,
  stderrStr: string,
  timedOut = false,
  timeoutSeconds?: number,
): string {
  if (returncode === 0) {
    let text = stdoutStr || "Command executed successfully (no output).";
    if (stderrStr) text += `\n[stderr]\n${stderrStr}`;
    return text;
  }
  if (timedOut) {
    let text = `Command failed with timeout after ${pythonFloat(timeoutSeconds ?? 0)} seconds and was killed. [timeout=true]`;
    if (stdoutStr) text += `\n[stdout]\n${stdoutStr}`;
    if (stderrStr) text += `\n[stderr]\n${stderrStr}`;
    return text;
  }
  let text = `Command failed with exit code ${returncode}.`;
  if (stdoutStr) text += `\n[stdout]\n${stdoutStr}`;
  if (stderrStr) text += `\n[stderr]\n${stderrStr}`;
  return text;
}

async function executeShellCommandInner(
  input: Record<string, unknown>,
  ctx: ToolContext,
  guard: ShellGuard | null,
): Promise<string> {
  const shellExecutable =
    ctx.shellExecutable ?? (process.env.SHELL || undefined);
  const command = typeof input.command === "string" ? input.command : "";
  const cmd = collapseEmbeddedNewlines(command.trim(), shellExecutable);

  if (isDangerousSelfKill(cmd)) {
    throw new ToolResultError(
      "Blocked: this command would terminate the QwenPaw process or its parent. Refusing to execute.",
    );
  }

  const timeout = resolveShellCommandTimeout(input.timeout ?? 60.0, ctx);

  let workingDir: string;
  if (typeof input.cwd === "string" && input.cwd) {
    const roots = ctx.projectDirs?.length
      ? ctx.projectDirs
      : [ctx.workspaceDir ?? resolveWorkingDir()];
    workingDir = resolve(roots[0] as string, input.cwd);
  } else {
    workingDir =
      ctx.projectDirs?.[0] ?? ctx.workspaceDir ?? resolveWorkingDir();
  }

  const env = ensureUserBinsOnPath(filterEnvForChild(process.env));

  if (ctx.sandboxConfig !== undefined && ctx.sandboxConfig !== null) {
    if (!ctx.sandboxExecutor) {
      throw new ToolResultError(
        "Error: Shell command execution failed due to \nSandbox execution requested but no sandbox executor is configured",
      );
    }
    let result;
    try {
      result = await ctx.sandboxExecutor({
        command: cmd,
        cwd: workingDir,
        timeoutSeconds: Math.trunc(timeout),
        env,
        ...(shellExecutable ? { shellExecutable } : {}),
      });
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        const stderrMsg = cancelStderrMessage(timeout, ctx.signal?.reason);
        if (ctx.signal?.reason === "timeout") {
          return (
            `Command failed with timeout after ${pythonFloat(timeout)} seconds and was killed. [timeout=true]\n` +
            `[stderr]\n${stderrMsg}`
          );
        }
        return `Command failed with exit code -1.\n[stderr]\n${stderrMsg}`;
      }
      throw err;
    }
    if (result.sandboxViolation) {
      throw new ToolResultError(
        `Sandbox violation: ${result.sandboxViolation}\nCommand was blocked by sandbox security policy.`,
      );
    }
    return formatShellResult(result.exitCode, result.stdout, result.stderr);
  }

  try {
    const argv: string[] = [shellExecutable || "/bin/sh", "-c", cmd];
    const { returncode, stdout, stderr, timedOut } = await executeSpawnHost(
      argv,
      {
        cwd: workingDir,
        env,
        timeout,
        ctx,
        guard,
      },
    );
    return formatShellResult(returncode, stdout, stderr, timedOut, timeout);
  } catch (err) {
    if (err instanceof ToolResultError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    return `Error: Shell command execution failed due to \n${message}`;
  }
}

export async function executeShellCommandTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<string> {
  let guard: ShellGuard | null;
  try {
    guard = ShellGuard.fromEnvironment(shellMaxDiskBytes());
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (
      message.startsWith("Use 0, auto") ||
      message.startsWith("No available memory")
    ) {
      throw new ToolResultError(message);
    }
    console.warn(message);
    guard = null;
  }
  if (guard === null) return executeShellCommandInner(input, ctx, null);
  let completed = false;
  try {
    const result = await executeShellCommandInner(input, ctx, guard);
    completed = true;
    if (guard.failure) {
      throw new ToolResultError(
        `${result}\n[resource protection] ${guard.failure}`,
      );
    }
    return result;
  } finally {
    guard.close(!completed);
  }
}

export const executeShellCommandToolDef: Tool = {
  name: "execute_shell_command",
  description:
    "Execute a shell command and return its output. Each call runs in a fresh subprocess — cd, export, source, etc. do NOT persist. Pass cwd= or chain in one call. The title is display-only. Do not use nohup or other commands to start long-running background processes.",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string" },
      title: { type: "string" },
      timeout: { type: "number" },
      cwd: { type: "string" },
    },
    required: ["command"],
  },
  execute: executeShellCommandTool,
};

defineToolDescriptor(executeShellCommandTool, {
  name: "execute_shell_command",
  side_effect: "external",
  module: "server/src/agents/tools/shell.ts",
  tool_type: "shell",
  target_param: "command",
  policy_name: "Bash",
  requires_sandbox: ["shell_exec"],
  async_execution: true,
  ui_description: "Execute shell commands",
  ui_icon: "💻",
});
