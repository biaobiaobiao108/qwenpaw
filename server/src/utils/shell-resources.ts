// Port of utils/shell_resources.py, trimmed to what the TS shell tool
// uses: the env parsing and the opt-in ShellGuard monitor. Python's
// guard runs on a thread with psutil; this port polls on an interval
// and reads RSS from /proc on Linux (memory monitoring is skipped on
// other platforms). ShellOutputBuffer/communicate_shell_process only
// served Python's sandbox pipe draining and have no TS counterpart
// because the TS sandbox seam receives temp-file based stdout/stderr.
import { readdirSync, readFileSync } from "node:fs";
import { totalmem, freemem } from "node:os";

export const SHELL_OUTPUT_CAPTURE_BYTES = 1024 * 1024;

export function parseShellMemoryLimit(value: string): number | null {
  if (value === "auto") return null;
  if (/^\d+$/.test(value)) return Number.parseInt(value, 10);
  throw new Error("Use 0, auto, or a positive integer for the memory limit");
}

function readRssBytes(pid: number): number | null {
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const m = /^VmRSS:\s*(\d+)\s*kB/m.exec(status);
    return m ? Number.parseInt(m[1] as string, 10) * 1024 : null;
  } catch {
    return null;
  }
}

function descendantPids(rootPid: number, known: Set<number>): Set<number> {
  const children = new Map<number, number[]>();
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return known;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      // comm may contain spaces/parens; ppid follows the last ")" + state.
      const closeIdx = stat.lastIndexOf(")");
      const rest = stat.slice(closeIdx + 2).split(" ");
      const ppid = Number.parseInt(rest[1] ?? "", 10);
      const pid = Number.parseInt(entry, 10);
      if (Number.isNaN(ppid)) continue;
      const list = children.get(ppid) ?? [];
      list.push(pid);
      children.set(ppid, list);
    } catch {
      continue;
    }
  }
  const queue = [rootPid];
  while (queue.length > 0) {
    const pid = queue.shift() as number;
    for (const child of children.get(pid) ?? []) {
      if (!known.has(child)) {
        known.add(child);
        queue.push(child);
      }
    }
  }
  return known;
}

export class ShellGuard {
  readonly memoryLimit: number;
  readonly outputLimit: number;
  failure = "";
  warning = "";
  private outputBytes = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private processes = new Set<number>();
  private rootPid: number | null = null;
  private outputSizeFn: (() => number) | null = null;
  private killTreeFn: ((pid: number) => void) | null = null;

  constructor(memoryLimit: number, outputLimit: number) {
    this.memoryLimit = memoryLimit;
    this.outputLimit = outputLimit;
  }

  static fromEnvironment(outputLimit: number): ShellGuard | null {
    const requested = parseShellMemoryLimit(
      process.env.QWENPAW_SHELL_MEMORY_LIMIT_MB ?? "0",
    );
    if (requested === 0) return null;
    const available = freemem();
    const limit = Math.min(
      (requested === null ? 4096 : requested) * 1024 * 1024,
      Math.floor((available > 0 ? available : totalmem()) / 2),
    );
    if (limit <= 0) {
      throw new Error("No available memory for shell execution");
    }
    return new ShellGuard(limit, outputLimit);
  }

  watch(
    pid: number,
    outputSize: (() => number) | null,
    killTree: (pid: number) => void,
  ): void {
    this.rootPid = pid;
    this.processes.add(pid);
    this.outputSizeFn = outputSize;
    this.killTreeFn = killTree;
    this.timer = setInterval(() => this.monitorOnce(), 250);
    this.timer.unref?.();
  }

  fail(reason: string): void {
    if (!this.failure) this.failure = reason;
  }

  accountOutput(size: number): void {
    this.outputBytes += size;
    if (this.outputBytes > this.outputLimit && !this.failure) {
      this.failure = `Shell output limit exceeded (${this.outputLimit} bytes)`;
    }
  }

  private monitorOnce(): void {
    if (this.rootPid !== null && process.platform === "linux") {
      descendantPids(this.rootPid, this.processes);
      let rss = 0;
      for (const pid of [...this.processes]) {
        const value = readRssBytes(pid);
        if (value === null) this.processes.delete(pid);
        else rss += value;
      }
      if (rss > this.memoryLimit) {
        this.fail(
          `Shell memory limit exceeded (RSS ${rss} bytes > ${this.memoryLimit} bytes)`,
        );
      }
    }
    if (this.outputSizeFn) {
      try {
        if (this.outputSizeFn() > this.outputLimit) {
          this.fail(`Shell output limit exceeded (${this.outputLimit} bytes)`);
        }
      } catch {
        // Output size probe failures are non-fatal.
      }
    }
    if (this.failure) this.killNow();
  }

  private killNow(): void {
    if (this.rootPid !== null && this.killTreeFn) {
      try {
        this.killTreeFn(this.rootPid);
      } catch {
        // Process already gone.
      }
    }
  }

  close(terminate = false): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.failure || terminate) this.killNow();
  }
}
