// Port of backup/manager.py: application-owned creation jobs with
// cooperative cancellation, latest-snapshot subscribers, and the
// create/restore operation mutex the router maps to 409.
import { resolveSecretDir } from "../envs/store.ts";
import {
  BackupCancelled,
  createBackupArchive,
  generateBackupId,
  getSystemInfo,
  type CreateBackupDeps,
} from "./create.ts";
import {
  BackupOperationConflict,
  formatUtcStamp,
  type BackupJobSnapshot,
  type BackupMeta,
  type CreateBackupRequest,
} from "./models.ts";
import { RestoreProcessLock } from "./safe-swap.ts";
import type { RestoreDeps } from "./restore.ts";
const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled"]);
export interface BackupManagerDeps {
  workingDir: string;
  backupDir: string;
  secretDir?: string;
  skillPoolDir?: string;
  version: string;
  onSecretsCommitted?: () => void;
}
interface BackupJob {
  request: CreateBackupRequest;
  snapshot: BackupJobSnapshot;
  cancelled: boolean;
  subscribers: Set<(snapshot: BackupJobSnapshot) => void>;
  task: Promise<void> | null;
}
export class BackupManager {
  readonly deps: BackupManagerDeps;
  readonly processLock: RestoreProcessLock;
  private jobs = new Map<string, BackupJob>();
  private activeJobId: string | null = null;
  private operation: string | null = null;
  private maxRetainedJobs = 20;
  constructor(deps: BackupManagerDeps) {
    this.deps = deps;
    this.processLock = new RestoreProcessLock(deps.workingDir);
  }
  get workingDir(): string {
    return this.deps.workingDir;
  }
  get backupDir(): string {
    return this.deps.backupDir;
  }
  get secretDir(): string {
    return this.deps.secretDir ?? resolveSecretDir(this.deps.workingDir);
  }
  get skillPoolDir(): string {
    return this.deps.skillPoolDir ?? `${this.deps.workingDir}/skill_pool`;
  }
  createDeps(): CreateBackupDeps {
    return {
      workingDir: this.deps.workingDir,
      backupDir: this.deps.backupDir,
      secretDir: this.secretDir,
      skillPoolDir: this.skillPoolDir,
      version: this.deps.version,
    };
  }
  restoreDeps(): RestoreDeps {
    return {
      workingDir: this.deps.workingDir,
      backupDir: this.deps.backupDir,
      secretDir: this.secretDir,
      skillPoolDir: this.skillPoolDir,
      processLock: this.processLock,
      ...(this.deps.onSecretsCommitted
        ? { onSecretsCommitted: this.deps.onSecretsCommitted }
        : {}),
    };
  }
  startJob(request: CreateBackupRequest): BackupJobSnapshot {
    this.reserveOperation("create");
    const meta: BackupMeta = {
      id: generateBackupId(this.deps.version),
      name: request.name,
      description: request.description,
      created_at: formatUtcStamp(new Date()),
      version: "1",
      scope: request.scope,
      agent_count: 0,
      qwenpaw_version: "",
      system_info: {},
      signature: null,
      accepted_via_trust: null,
    };
    void getSystemInfo;
    const jobId = crypto.randomUUID().replaceAll("-", "");
    const snapshot: BackupJobSnapshot = {
      job_id: jobId,
      backup_id: meta.id,
      status: "pending",
      phase: "preparing",
      percent: 0,
      current_agent: null,
      agent_index: 0,
      total_agents: request.agents.length,
      result: null,
      error: null,
    };
    const job: BackupJob = {
      request,
      snapshot,
      cancelled: false,
      subscribers: new Set(),
      task: null,
    };
    this.jobs.set(jobId, job);
    this.activeJobId = jobId;
    job.task = this.runJob(job, meta).catch((exc) => {
      console.error(`backup job ${jobId} failed: ${String(exc)}`);
    });
    this.trimJobs();
    return structuredClone(snapshot);
  }
  getJob(jobId: string): BackupJobSnapshot | null {
    const job = this.jobs.get(jobId);
    return job ? structuredClone(job.snapshot) : null;
  }
  getActiveJob(): BackupJobSnapshot | null {
    if (this.activeJobId === null) return null;
    return this.getJob(this.activeJobId);
  }
  cancelJob(jobId: string): BackupJobSnapshot | null {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    if (TERMINAL_STATUSES.has(job.snapshot.status)) {
      return structuredClone(job.snapshot);
    }
    job.cancelled = true;
    this.updateJob(job, { status: "cancel_requested" });
    return structuredClone(job.snapshot);
  }
  subscribe(
    jobId: string,
    cb: (snapshot: BackupJobSnapshot) => void,
  ): (() => void) | null {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    job.subscribers.add(cb);
    try {
      cb(structuredClone(job.snapshot));
    } catch {
      void 0;
    }
    return () => {
      job.subscribers.delete(cb);
    };
  }
  private reserveOperation(operation: string): void {
    if (this.operation !== null) {
      throw new BackupOperationConflict(this.operation);
    }
    this.operation = operation;
  }
  private releaseOperation(operation: string): void {
    if (this.operation === operation) this.operation = null;
  }
  async withRestore<T>(fn: () => Promise<T>): Promise<T> {
    this.reserveOperation("restore");
    try {
      return await fn();
    } finally {
      this.releaseOperation("restore");
    }
  }
  async shutdown(timeoutMs = 5000): Promise<void> {
    const activeId = this.activeJobId;
    if (activeId === null) return;
    const job = this.jobs.get(activeId);
    if (!job || job.task === null) return;
    this.cancelJob(activeId);
    const timedOut = await Promise.race([
      job.task.then(() => false),
      new Promise<boolean>((resolvePromise) =>
        setTimeout(() => resolvePromise(true), timeoutMs),
      ),
    ]);
    if (timedOut) {
      console.warn(`Timed out waiting for backup job ${activeId}`);
    }
  }
  private async runJob(job: BackupJob, meta: BackupMeta): Promise<void> {
    const jobId = job.snapshot.job_id;
    try {
      if (job.cancelled) throw new BackupCancelled();
      this.updateJob(job, { status: "running" });
      const result = await createBackupArchive({
        deps: this.createDeps(),
        meta,
        reqAgents: job.request.agents,
        onProgress: (event) => this.handleProgress(jobId, event),
        isCancelled: () => job.cancelled,
      });
      this.updateJob(job, {
        status: "completed",
        phase: "finalizing",
        percent: 100,
        result,
      });
    } catch (exc) {
      if (exc instanceof BackupCancelled) {
        this.updateJob(job, { status: "cancelled" });
      } else {
        console.error(`Backup creation failed for ${meta.id}: ${String(exc)}`);
        this.updateJob(job, {
          status: "failed",
          error: exc instanceof Error ? exc.message : String(exc),
        });
      }
    } finally {
      if (this.activeJobId === jobId) this.activeJobId = null;
      this.releaseOperation("create");
    }
  }
  private handleProgress(
    jobId: string,
    event:
      | { type: "start"; total_agents: number; percent: number }
      | {
          type: "agent";
          agent_id: string;
          index: number;
          total: number;
          percent: number;
        }
      | { type: "saving"; percent: number },
  ): void {
    const job = this.jobs.get(jobId);
    if (!job || TERMINAL_STATUSES.has(job.snapshot.status)) return;
    const status =
      job.snapshot.status === "cancel_requested"
        ? "cancel_requested"
        : "running";
    if (event.type === "start") {
      this.updateJob(job, {
        status,
        phase: "agents",
        percent: Math.trunc(event.percent),
        total_agents: Math.trunc(event.total_agents),
      });
    } else if (event.type === "agent") {
      this.updateJob(job, {
        status,
        phase: "agents",
        percent: Math.trunc(event.percent),
        current_agent: event.agent_id || null,
        agent_index: Math.trunc(event.index),
        total_agents: Math.trunc(event.total),
      });
    } else {
      this.updateJob(job, {
        status,
        phase: "finalizing",
        percent: Math.trunc(event.percent),
      });
    }
  }
  private updateJob(job: BackupJob, updates: Partial<BackupJobSnapshot>): void {
    job.snapshot = { ...job.snapshot, ...updates };
    const snapshot = structuredClone(job.snapshot);
    for (const cb of [...job.subscribers]) {
      try {
        cb(snapshot);
      } catch {
        void 0;
      }
    }
  }
  private trimJobs(): void {
    while (this.jobs.size > this.maxRetainedJobs) {
      let removed = false;
      for (const [jobId, job] of this.jobs) {
        if (
          jobId !== this.activeJobId &&
          TERMINAL_STATUSES.has(job.snapshot.status)
        ) {
          this.jobs.delete(jobId);
          removed = true;
          break;
        }
      }
      if (!removed) break;
    }
  }
}
