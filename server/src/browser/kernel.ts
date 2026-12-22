// Port of browser/execution/kernel.py + subprocess_plane.py run
// semantics: one Bun subprocess worker per
// (workspaceId, sessionId) key, serialized execution per worker,
// exec deadline with worker discard, idle worker discard (600s),
// idle session sweep (900s), handoff pin (1800s), response-cycle
// page release, and wire spill sweep. The Python socket wire and
// approval broker are not ported: workers run headless Chromium
// in-process of the worker, so no control calls cross a wire.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resourceRoot } from "../config/resource-root.ts";
import type { ExecRequestPayload, ExecResultPayload } from "./worker.ts";

export interface BrowserKernelConfig {
  idleTtlSeconds: number;
  sessionIdleTtlSeconds: number;
  execTimeoutSeconds: number;
}

export const DEFAULT_BROWSER_KERNEL_CONFIG: BrowserKernelConfig = {
  idleTtlSeconds: 600,
  sessionIdleTtlSeconds: 900,
  execTimeoutSeconds: 120,
};

const HANDOFF_PIN_SECONDS = 1800;
const MAX_FRAME_BYTES = 1024 * 1024;

export function workerKey(workspaceId: string, sessionId: string): string {
  return `${workspaceId}/${sessionId}`;
}

export function deriveWorkspaceId(workspaceDir: string | null): string {
  if (workspaceDir === null) return "default";
  return createHash("sha256")
    .update(resolve(workspaceDir))
    .digest("hex")
    .slice(0, 16);
}

interface WorkerEntry {
  proc: ChildProcess;
  buffer: string;
  queue: Promise<unknown>;
  lastUsedMs: number;
  pinnedUntilMs: number;
  pending: Map<string, (result: ExecResultPayload) => void>;
}

const PKG_DIR = dirname(fileURLToPath(import.meta.url));

function spillDir(): string {
  const directory = join(dirname(resourceRoot()), ".browser-wire");
  mkdirSync(directory, { recursive: true });
  return directory;
}

export function sweepSpill(maxAgeSeconds = 3600): number {
  const directory = spillDir();
  let deleted = 0;
  const cutoff = Date.now() - maxAgeSeconds * 1000;
  let entries: string[];
  try {
    entries = readdirSync(directory);
  } catch {
    return 0;
  }
  for (const name of entries) {
    const path = join(directory, name);
    try {
      if (statSync(path).isFile() && statSync(path).mtimeMs < cutoff) {
        unlinkSync(path);
        deleted += 1;
      }
    } catch {
      continue;
    }
  }
  return deleted;
}

export interface BrowserExecRequest {
  requestId: string;
  code: string;
  ownerWorkspaceId: string;
  ownerSessionId: string;
  workspaceDir: string;
  executablePath?: string | null;
}

export class BrowserKernel {
  private readonly workers = new Map<string, WorkerEntry>();
  private readonly ownerLastUsed = new Map<string, number>();

  private readonly config: BrowserKernelConfig;

  constructor(config: BrowserKernelConfig = DEFAULT_BROWSER_KERNEL_CONFIG) {
    this.config = config;
  }

  private spawnWorker(key: string): WorkerEntry {
    const proc = spawn(
      process.execPath,
      [
        join(
          PKG_DIR,
          existsSync(join(PKG_DIR, "browser-worker.js"))
            ? "browser-worker.js"
            : "worker.ts",
        ),
      ],
      {
        cwd: PKG_DIR,
        env: process.env,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    const entry: WorkerEntry = {
      proc,
      buffer: "",
      queue: Promise.resolve(),
      lastUsedMs: Date.now(),
      pinnedUntilMs: 0,
      pending: new Map(),
    };
    proc.stdout?.setEncoding("utf8");
    proc.stdout?.on("data", (chunk: string) => {
      entry.buffer += chunk;
      for (;;) {
        const newline = entry.buffer.indexOf("\n");
        if (newline < 0) break;
        const line = entry.buffer.slice(0, newline);
        entry.buffer = entry.buffer.slice(newline + 1);
        if (!line.trim()) continue;
        let packet: ExecResultPayload;
        try {
          packet = JSON.parse(line) as ExecResultPayload;
        } catch {
          continue;
        }
        const resolvePending = entry.pending.get(packet.request_id);
        if (resolvePending !== undefined) {
          entry.pending.delete(packet.request_id);
          resolvePending(packet);
        }
      }
    });
    proc.stderr?.setEncoding("utf8");
    proc.stderr?.on("data", () => undefined);
    proc.on("error", () => {
      this.failPending(key, "worker process error");
    });
    proc.on("exit", () => {
      this.failPending(key, "worker process exited");
    });
    this.workers.set(key, entry);
    return entry;
  }

  private failPending(key: string, detail: string): void {
    const entry = this.workers.get(key);
    if (entry === undefined) return;
    for (const [requestId, resolvePending] of entry.pending) {
      resolvePending({
        request_id: requestId,
        value: null,
        stdout: "",
        error: {
          category: "RETRYABLE",
          reason: "browser worker terminated unexpectedly",
          detail,
          teaching:
            "The browser worker crashed mid-execution. The session and pages are preserved; re-run your last step against the current page state.",
        },
        handoff: null,
      });
    }
    entry.pending.clear();
  }

  private async discard(key: string): Promise<void> {
    const entry = this.workers.get(key);
    if (entry === undefined) return;
    this.workers.delete(key);
    this.failPending(key, "browser worker discarded");
    try {
      entry.proc.stdin?.end();
    } catch {
      // already gone
    }
    entry.proc.kill("SIGTERM");
    const exited = new Promise<void>((resolveExited) => {
      entry.proc.once("exit", () => resolveExited());
    });
    await Promise.race([
      exited,
      Bun.sleep(2000).then(() => {
        try {
          entry.proc.kill("SIGKILL");
        } catch {
          // already gone
        }
      }),
    ]);
    await exited.catch(() => undefined);
  }

  private workerFor(key: string): WorkerEntry {
    const existing = this.workers.get(key);
    if (
      existing !== undefined &&
      !existing.proc.killed &&
      existing.proc.exitCode === null
    ) {
      return existing;
    }
    if (existing !== undefined) this.workers.delete(key);
    return this.spawnWorker(key);
  }

  async execute(request: BrowserExecRequest): Promise<ExecResultPayload> {
    await this.discardIdleWorkers();
    await this.sweepIdleSessions();
    const key = workerKey(request.ownerWorkspaceId, request.ownerSessionId);
    const entry = this.workerFor(key);
    const run = async (): Promise<ExecResultPayload> => {
      entry.pinnedUntilMs = 0;
      const payload: ExecRequestPayload = {
        request_id: request.requestId,
        code: request.code,
        owner_workspace_id: request.ownerWorkspaceId,
        owner_session_id: request.ownerSessionId,
        workspace_dir: request.workspaceDir,
        ...(request.executablePath !== undefined
          ? { executable_path: request.executablePath }
          : {}),
      };
      const resultPromise = new Promise<ExecResultPayload>((resolveResult) => {
        entry.pending.set(request.requestId, resolveResult);
      });
      try {
        entry.proc.stdin?.write(`${JSON.stringify(payload)}\n`);
      } catch (err) {
        entry.pending.delete(request.requestId);
        await this.discard(key);
        return {
          request_id: request.requestId,
          value: null,
          stdout: "",
          error: {
            category: "RETRYABLE",
            reason: "browser worker terminated unexpectedly",
            detail: err instanceof Error ? err.message : String(err),
            teaching:
              "The browser worker crashed mid-execution. The session and pages are preserved; re-run your last step against the current page state.",
          },
          handoff: null,
        };
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<ExecResultPayload>((resolveDeadline) => {
        timer = setTimeout(() => {
          resolveDeadline({
            request_id: request.requestId,
            value: null,
            stdout: "",
            error: {
              category: "TIMEOUT",
              reason: "browser execution exceeded deadline",
              detail: `browser execution exceeded ${this.config.execTimeoutSeconds}s`,
              teaching:
                "Your browser program ran past the time limit and was stopped. The session and pages are preserved but the page may be stuck: take a snapshot to re-assess; if it is truly wedged, break out explicitly with closePage() or close the session.",
            },
            handoff: null,
          });
        }, this.config.execTimeoutSeconds * 1000);
      });
      try {
        const winner = await Promise.race([
          resultPromise.then((result) => ({ kind: "result" as const, result })),
          deadline.then((result) => ({ kind: "timeout" as const, result })),
        ]);
        if (winner.kind === "timeout") {
          entry.pending.delete(request.requestId);
          await this.discard(key);
          return winner.result;
        }
        return winner.result;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        const now = Date.now();
        entry.lastUsedMs = now;
        this.ownerLastUsed.set(key, now);
      }
    };
    const queued = entry.queue.then(run, run);
    entry.queue = queued.then(
      () => undefined,
      () => undefined,
    );
    return queued;
  }

  async discardIdleWorkers(): Promise<void> {
    const now = Date.now();
    for (const [key, entry] of [...this.workers]) {
      if (entry.pinnedUntilMs > now) continue;
      if (now - entry.lastUsedMs > this.config.idleTtlSeconds * 1000) {
        await this.discard(key);
      }
    }
  }

  async discardAllWorkers(): Promise<void> {
    for (const key of [...this.workers.keys()]) {
      await this.discard(key);
    }
  }

  discardAllWorkersSync(): void {
    for (const entry of this.workers.values()) {
      try {
        entry.proc.kill("SIGTERM");
      } catch {
        // shutting down
      }
    }
    this.workers.clear();
  }

  pin(workspaceId: string, sessionId: string): void {
    const entry = this.workers.get(workerKey(workspaceId, sessionId));
    if (entry !== undefined) {
      entry.pinnedUntilMs = Date.now() + HANDOFF_PIN_SECONDS * 1000;
    }
  }

  async sweepIdleSessions(): Promise<void> {
    const now = Date.now();
    for (const [key, lastUsed] of [...this.ownerLastUsed]) {
      if (now - lastUsed > this.config.sessionIdleTtlSeconds * 1000) {
        const entry = this.workers.get(key);
        if (entry !== undefined && entry.pinnedUntilMs <= now) {
          await this.discard(key);
        }
        this.ownerLastUsed.delete(key);
      }
    }
  }

  async onResponseCycleEnd(
    workspaceId: string,
    sessionId: string,
  ): Promise<void> {
    const entry = this.workers.get(workerKey(workspaceId, sessionId));
    if (entry === undefined) return;
    const requestId = `ctrl-${randomUUID()}`;
    const payload: ExecRequestPayload = {
      request_id: requestId,
      code: "",
      owner_workspace_id: workspaceId,
      owner_session_id: sessionId,
      workspace_dir: PKG_DIR,
      control: "cycle_end",
    };
    const resultPromise = new Promise<ExecResultPayload>((resolveResult) => {
      entry.pending.set(requestId, resolveResult);
    });
    try {
      entry.proc.stdin?.write(`${JSON.stringify(payload)}\n`);
    } catch {
      entry.pending.delete(requestId);
      return;
    }
    await Promise.race([resultPromise, Bun.sleep(5000)]);
    entry.pending.delete(requestId);
  }

  async closeSession(workspaceId: string, sessionId: string): Promise<void> {
    await this.discard(workerKey(workspaceId, sessionId));
    this.ownerLastUsed.delete(workerKey(workspaceId, sessionId));
  }

  async closeWorkspace(workspaceId: string): Promise<void> {
    const prefix = `${workspaceId}/`;
    for (const key of [...this.workers.keys()]) {
      if (key.startsWith(prefix)) await this.discard(key);
    }
    for (const key of [...this.ownerLastUsed.keys()]) {
      if (key.startsWith(prefix)) this.ownerLastUsed.delete(key);
    }
  }
}

let defaultKernel: BrowserKernel | null = null;

export function getDefaultKernel(
  config: BrowserKernelConfig = DEFAULT_BROWSER_KERNEL_CONFIG,
): BrowserKernel {
  if (defaultKernel === null) defaultKernel = new BrowserKernel(config);
  return defaultKernel;
}

export function resetDefaultKernelForTests(): void {
  defaultKernel?.discardAllWorkersSync();
  defaultKernel = null;
}

/** Move worker-staged overflow stdout into the workspace (Python parity). */
export function relocateOverflowOutput(
  error: Record<string, unknown>,
  workspaceDir: string,
): Record<string, unknown> {
  const resolved = { ...error };
  const stagedValue = resolved["overflow_stdout_path"];
  delete resolved["overflow_stdout_path"];
  if (typeof stagedValue !== "string" || !stagedValue) return resolved;
  const teaching = String(resolved["teaching"] ?? "").trim();
  try {
    const contents = readFileSync(stagedValue);
    mkdirSync(workspaceDir, { recursive: true });
    const digest = createHash("sha256").update(contents).digest("hex");
    const target = join(
      resolve(workspaceDir),
      `browser_output_${digest.slice(0, 8)}.txt`,
    );
    writeFileSync(target, contents);
    try {
      unlinkSync(stagedValue);
    } catch {
      // swept later
    }
    resolved["teaching"] =
      `${teaching} Full output saved to ${target}; read it with Read or Grep.`.trim();
  } catch {
    resolved["teaching"] =
      `${teaching} The full output was lost; re-run this step.`.trim();
  }
  return resolved;
}

export function renderErrorText(
  error: Record<string, unknown>,
  stdout: string,
): string {
  const parts = [
    `[${String(error["category"] ?? "")}] ${String(error["reason"] ?? "")}`,
  ];
  const detail = String(error["detail"] ?? "").trim();
  const teaching = String(error["teaching"] ?? "").trim();
  if (detail && detail !== teaching) parts.push(detail);
  if (teaching) parts.push(teaching);
  let text = parts.join("\n");
  if (stdout) text = `${text}\n\n[stdout]\n${stdout}`;
  return text;
}

export { MAX_FRAME_BYTES };
