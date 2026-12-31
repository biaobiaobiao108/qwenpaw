// One Bun subprocess worker per (workspaceId, sessionId) key with
// serialized execution. Exec deadlines, idle worker discard, idle
// session expiry, response-cycle page release, and a background sweep
// bound resource use even when no later browser call arrives.
import { spawn, type ChildProcess } from "node:child_process";
import { filterEnvForChild } from "../utils/child-env.ts";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildBwrapPrefix } from "../sandbox/sandbox.ts";
import {
  expandHome,
  findOnPath,
  type SandboxConfig,
} from "../sandbox/config.ts";
import type {
  ExecRequestPayload,
  ExecResultPayload,
} from "./browser-worker.ts";
import {
  createValidationProxy,
  type ValidationProxy,
} from "./validation-proxy.ts";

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

const SWEEP_INTERVAL_MS = 60_000;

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
  sandboxSignature: string;
  pending: Map<string, (result: ExecResultPayload) => void>;
}

const PKG_DIR = dirname(fileURLToPath(import.meta.url));

export interface BrowserExecRequest {
  requestId: string;
  code: string;
  ownerWorkspaceId: string;
  ownerSessionId: string;
  workspaceDir: string;
  executablePath?: string | null;
  sandbox?: SandboxConfig | null;
}

function sandboxSignature(sandbox: SandboxConfig | null | undefined): string {
  if (!sandbox || sandbox.mode !== "bubblewrap") return "none";
  return JSON.stringify({
    mode: sandbox.mode,
    allowReadAll: sandbox.allowReadAll,
    workspaceDir: sandbox.workspaceDir,
    mounts: sandbox.mounts
      .map(
        (mount) =>
          `${mount.path}\0${mount.writable ? "w" : "r"}${mount.executable ? "x" : "-"}`,
      )
      .sort(),
    denyPaths: [...sandbox.denyPaths].sort(),
  });
}

function buildSpawnSpec(sandbox: SandboxConfig | null): {
  command: string;
  args: string[];
  cwd: string;
} {
  const workerPath = join(
    PKG_DIR,
    existsSync(join(PKG_DIR, "browser-worker.js"))
      ? "browser-worker.js"
      : "browser-worker.ts",
  );
  if (sandbox === null || sandbox.mode !== "bubblewrap") {
    return { command: process.execPath, args: [workerPath], cwd: PKG_DIR };
  }
  const bwrap = findOnPath("bwrap");
  if (bwrap === null) {
    throw new Error("bubblewrap (bwrap) not found on PATH");
  }
  return {
    command: bwrap,
    args: [
      ...buildBwrapPrefix(sandbox, sandbox.workspaceDir),
      "--",
      process.execPath,
      workerPath,
    ],
    cwd: sandbox.workspaceDir,
  };
}

function errorResult(
  requestId: string,
  category: string,
  reason: string,
  detail: string,
  teaching: string,
): ExecResultPayload {
  return {
    request_id: requestId,
    value: null,
    stdout: "",
    error: { category, reason, detail, teaching },
  };
}

export class BrowserKernel {
  private readonly workers = new Map<string, WorkerEntry>();
  private readonly ownerLastUsed = new Map<string, number>();
  private readonly config: BrowserKernelConfig;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private proxy: ValidationProxy | null = null;
  private proxyUrl: string | null = null;

  constructor(
    config: BrowserKernelConfig = DEFAULT_BROWSER_KERNEL_CONFIG,
    sweepIntervalMs: number = SWEEP_INTERVAL_MS,
  ) {
    this.config = config;
    if (this.proxyEnabled()) {
      this.proxy = createValidationProxy();
      void this.proxy.ready.then(() => {
        if (this.proxy !== null && this.proxy.port > 0) {
          this.proxyUrl = this.proxy.url;
        }
      });
    }
    this.sweepTimer = setInterval(() => {
      void this.sweepIdle();
    }, sweepIntervalMs);
    (this.sweepTimer as { unref?: () => void }).unref?.();
  }

  // The validation proxy closes a DNS-rebinding TOCTOU on the way to
  // cloud metadata endpoints. On a LAN-only deployment (NAS, home
  // network) there is no metadata service to protect, and operators
  // can turn it off: QWENPAW_BROWSER_PROXY=off makes Chromium resolve
  // DNS itself. The engine-side navigation guards stay either way.
  private proxyEnabled(): boolean {
    return process.env["QWENPAW_BROWSER_PROXY"] !== "off";
  }

  private async ensureProxyUrl(): Promise<string | null> {
    if (!this.proxyEnabled()) return "";
    if (this.proxy === null) {
      this.proxy = createValidationProxy();
      this.proxyUrl = null;
    }
    await this.proxy.ready;
    if (this.proxy.port <= 0) return null;
    this.proxyUrl = this.proxy.url;
    return this.proxyUrl;
  }

  private closeProxy(): void {
    this.proxy?.close();
    this.proxy = null;
    this.proxyUrl = null;
  }

  private async sweepIdle(): Promise<void> {
    try {
      await this.discardIdleWorkers();
      await this.sweepIdleSessions();
    } catch (err) {
      console.warn(
        `browser idle sweep failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private spawnWorker(
    key: string,
    sandbox: SandboxConfig | null,
    signature: string,
  ): WorkerEntry {
    const spec = buildSpawnSpec(sandbox);
    const headerEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (
        value !== undefined &&
        /^QWENPAW_BROWSER_HEADER_[A-Za-z0-9_]+$/.test(key)
      ) {
        headerEnv[key] = value;
      }
    }
    const proc = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: filterEnvForChild(process.env, {
        ...(sandbox?.envVars ?? {}),
        // Browser header secrets are forwarded explicitly: the
        // generic child-env filter drops QWENPAW_* names. Only the
        // worker host process receives them; the cell runner env is
        // scrubbed again before spawn.
        ...headerEnv,
        // The worker runs inside the outer bubblewrap sandbox when
        // one is configured. Nested bubblewrap is impossible there
        // (the outer sandbox drops the capability bounding set), so
        // the marker tells the worker to run the cell runner
        // directly under the outer sandbox instead.
        ...(sandbox?.mode === "bubblewrap"
          ? { QWENPAW_BROWSER_IN_SANDBOX: "1" }
          : {}),
      }),
      stdio: ["pipe", "pipe", "pipe"],
    });
    const entry: WorkerEntry = {
      proc,
      buffer: "",
      queue: Promise.resolve(),
      lastUsedMs: Date.now(),
      sandboxSignature: signature,
      pending: new Map(),
    };
    proc.stdout?.setEncoding("utf8");
    proc.stdout?.on("data", (chunk: string) => {
      entry.buffer += chunk;
      // A conforming worker emits one JSON line per result, bounded by
      // the worker's own frame guard. Anything far beyond that without
      // a newline is protocol corruption (e.g. model code writing raw
      // stdout); cap the buffer instead of growing server memory.
      if (
        entry.buffer.length > 16 * 1024 * 1024 &&
        !entry.buffer.includes("\n")
      ) {
        entry.buffer = "";
        try {
          proc.kill("SIGKILL");
        } catch {
          // already gone
        }
        return;
      }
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
    proc.stderr?.on("data", (chunk: string) => {
      process.stderr.write(`[browser-worker] ${chunk}`);
    });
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
      resolvePending(
        errorResult(
          requestId,
          "RETRYABLE",
          "browser worker terminated unexpectedly",
          detail,
          "The browser worker crashed and its session was reset. Run browser = await Browser.connect() and reopen the page; variables from the old worker no longer exist.",
        ),
      );
    }
    entry.pending.clear();
  }

  private async discard(key: string): Promise<void> {
    const entry = this.workers.get(key);
    if (entry === undefined) return;
    this.failPending(key, "browser worker discarded");
    this.workers.delete(key);
    try {
      entry.proc.stdin?.end();
    } catch {
      // already gone
    }
    entry.proc.kill("SIGTERM");
    if (entry.proc.exitCode !== null || entry.proc.signalCode !== null) {
      return;
    }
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

  private workerFor(
    key: string,
    sandbox: SandboxConfig | null,
    signature: string,
  ): WorkerEntry {
    const existing = this.workers.get(key);
    if (
      existing !== undefined &&
      !existing.proc.killed &&
      existing.proc.exitCode === null
    ) {
      return existing;
    }
    if (existing !== undefined) this.workers.delete(key);
    return this.spawnWorker(key, sandbox, signature);
  }

  async execute(request: BrowserExecRequest): Promise<ExecResultPayload> {
    await this.discardIdleWorkers();
    await this.sweepIdleSessions();
    const proxyUrl = await this.ensureProxyUrl();
    if (proxyUrl === null) {
      return errorResult(
        request.requestId,
        "RETRYABLE",
        "browser validation proxy unavailable",
        "loopback validation proxy failed to start",
        "Retry Browser.connect(); if it persists, check that loopback TCP listen is allowed.",
      );
    }
    const key = workerKey(request.ownerWorkspaceId, request.ownerSessionId);
    const sandbox = request.sandbox ?? null;
    const signature = sandboxSignature(sandbox);
    const existing = this.workers.get(key);
    if (existing !== undefined && existing.sandboxSignature !== signature) {
      await this.discard(key);
    }
    let entry: WorkerEntry;
    try {
      entry = this.workerFor(key, sandbox, signature);
    } catch (err) {
      return errorResult(
        request.requestId,
        "RETRYABLE",
        "browser worker launch failed",
        err instanceof Error ? err.message : String(err),
        "Check bubblewrap and Chromium availability, then retry Browser.connect().",
      );
    }
    const run = async (): Promise<ExecResultPayload> => {
      this.ownerLastUsed.set(key, Date.now());
      const payload: ExecRequestPayload = {
        request_id: request.requestId,
        code: request.code,
        owner_workspace_id: request.ownerWorkspaceId,
        owner_session_id: request.ownerSessionId,
        workspace_dir: request.workspaceDir,
        proxy_server: proxyUrl === "" ? null : proxyUrl,
        deny_paths:
          sandbox !== null
            ? sandbox.denyPaths.map((p) => resolve(expandHome(p)))
            : [],
        ...(request.executablePath !== undefined
          ? { executable_path: request.executablePath }
          : {}),
      };
      const resultPromise = new Promise<ExecResultPayload>((resolveResult) => {
        entry.pending.set(request.requestId, resolveResult);
      });
      const failRequest = (detail: string): void => {
        const resolvePending = entry.pending.get(request.requestId);
        if (resolvePending === undefined) return;
        entry.pending.delete(request.requestId);
        resolvePending(
          errorResult(
            request.requestId,
            "RETRYABLE",
            "browser worker terminated unexpectedly",
            detail,
            "The browser worker crashed and its session was reset. Run browser = await Browser.connect() and reopen the page; variables from the old worker no longer exist.",
          ),
        );
      };
      if (entry.proc.exitCode !== null || entry.proc.stdin === null) {
        failRequest("worker process is not running");
      }
      try {
        entry.proc.stdin?.write(`${JSON.stringify(payload)}\n`, (err) => {
          if (err) failRequest(err.message);
        });
      } catch (err) {
        failRequest(err instanceof Error ? err.message : String(err));
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<ExecResultPayload>((resolveDeadline) => {
        timer = setTimeout(() => {
          resolveDeadline(
            errorResult(
              request.requestId,
              "TIMEOUT",
              "browser execution exceeded deadline",
              `browser execution exceeded ${this.config.execTimeoutSeconds}s`,
              "Your browser program ran past the time limit and the worker was stopped, resetting the browser session. Run browser = await Browser.connect() and reopen the page; variables from the old worker no longer exist.",
            ),
          );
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
      if (entry.pending.size > 0) continue;
      if (now - entry.lastUsedMs > this.config.idleTtlSeconds * 1000) {
        await this.discard(key);
      }
    }
  }

  workerCount(): number {
    return this.workers.size;
  }

  async discardAllWorkers(): Promise<void> {
    for (const key of [...this.workers.keys()]) {
      await this.discard(key);
    }
  }

  async dispose(): Promise<void> {
    if (this.sweepTimer !== null) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    await this.discardAllWorkers();
    this.closeProxy();
  }

  discardAllWorkersSync(): void {
    if (this.sweepTimer !== null) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    this.closeProxy();
    for (const entry of this.workers.values()) {
      try {
        entry.proc.kill("SIGTERM");
      } catch {
        // shutting down
      }
    }
    this.workers.clear();
  }

  async sweepIdleSessions(): Promise<void> {
    const now = Date.now();
    for (const [key, lastUsed] of [...this.ownerLastUsed]) {
      if (now - lastUsed > this.config.sessionIdleTtlSeconds * 1000) {
        const entry = this.workers.get(key);
        if (entry !== undefined && entry.pending.size > 0) continue;
        await this.discard(key);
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
    await Promise.all(
      [...this.workers.keys()]
        .filter((key) => key.startsWith(prefix))
        .map((key) => this.discard(key)),
    );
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
