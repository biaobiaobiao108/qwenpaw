import { statSync } from "node:fs";
import { join } from "node:path";
import { expandHome } from "../config/agent-config.ts";
import {
  emptyJobState,
  type CronExecutionRecord,
  type CronJobSpec,
  type CronJobState,
} from "./models.ts";
import {
  nextIntervalFire,
  nextJobFire,
  parseCronExpression,
} from "./schedule.ts";
import { JobsStore } from "./store.ts";
export const CRON_HISTORY_LIMIT = 50;
export class PermissionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermissionError";
  }
}
export interface CronExecuteContext {
  job: CronJobSpec;
  trigger: "scheduled" | "manual";
  signal: AbortSignal;
  slot: number;
}
export interface CronManagerDeps {
  workspaceDir: string;
  agentId: string;
  timezone?: string;
  executeJob?: (ctx: CronExecuteContext) => Promise<{
    delivery_status?: string;
    delivery_error?: string | null;
    final_text?: string;
    run_id?: string | null;
    session_id?: string;
  }>;
  onInboxEvent?: (event: {
    agentId: string;
    sourceType: "cron" | "heartbeat";
    sourceId: string;
    eventType: string;
    status: "success" | "error";
    severity: "info" | "error";
    title: string;
    body: string;
    payload: Record<string, unknown>;
  }) => void;
  heartbeatConfig?: () => {
    enabled: boolean;
    every: string;
    timeoutSeconds: number;
    target: string;
    activeHours: { start: string; end: string } | null;
  };
  runHeartbeat?: (agentId: string) => Promise<void>;
}
function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function portabilityCandidates(
  job: CronJobSpec,
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const container of [job.meta, job.dispatch.meta]) {
    const p = asRecord(container).portability;
    if (
      typeof p === "object" &&
      p !== null &&
      !out.includes(p as Record<string, unknown>)
    )
      out.push(p as Record<string, unknown>);
  }
  return out;
}
function hasImportedProvenance(p: Record<string, unknown>): boolean {
  return (
    typeof p.source === "string" &&
    p.source.trim().length > 0 &&
    typeof p.source_id === "string" &&
    p.source_id.trim().length > 0
  );
}
function requestContext(job: CronJobSpec): Record<string, unknown> {
  const ctx = asRecord(job.request).request_context;
  return asRecord(ctx);
}
export function requiresPortabilityReview(job: CronJobSpec): boolean {
  const candidates = portabilityCandidates(job);
  const marker = requestContext(job).portability_review_required;
  if (candidates.length === 0) return marker === true;
  if (
    candidates.some(
      (p) =>
        p.requires_review === true ||
        p.safety === "disabled_until_explicit_promotion",
    )
  ) {
    return true;
  }
  const imported = candidates.some(hasImportedProvenance);
  if (!imported) return marker === true;
  const promoted =
    marker === false &&
    candidates.every(
      (p) =>
        p.requires_review === false &&
        p.safety === "reviewed_disabled" &&
        typeof p.promoted_at === "string" &&
        p.promoted_at.trim().length > 0,
    );
  return !promoted;
}
export function withPortabilityReview(
  job: CronJobSpec,
  pending: boolean,
  actor?: string,
): CronJobSpec {
  const updated: CronJobSpec = structuredClone(job);
  const candidates = portabilityCandidates(updated);
  const portability: Record<string, unknown> = candidates[0]
    ? structuredClone(candidates[0])
    : {};
  portability.requires_review = pending;
  portability.safety = pending
    ? "disabled_until_explicit_promotion"
    : "reviewed_disabled";
  if (pending) {
    delete portability.promoted_at;
    delete portability.promoted_by;
  } else {
    portability.promoted_at = new Date().toISOString().replace(/Z$/, "+00:00");
    if (actor) portability.promoted_by = actor;
  }
  updated.meta = { ...updated.meta, portability: structuredClone(portability) };
  updated.dispatch.meta = {
    ...updated.dispatch.meta,
    portability: structuredClone(portability),
  };
  if (updated.request) {
    updated.request = {
      ...updated.request,
      request_context: {
        ...requestContext(updated),
        portability_review_required: pending,
      },
    };
  }
  updated.enabled = false;
  return updated;
}
function assertPromotionWorkspaceLocal(job: CronJobSpec): void {
  const candidates = portabilityCandidates(job);
  const portability = candidates[0] ?? {};
  const requiresMapping =
    portability.source_cwd_remote_or_unverified === true ||
    portability.source_cwd_binding === "omitted_remote_or_unverified";
  if (!requiresMapping) return;
  const projectDir = requestContext(job).project_dir;
  if (typeof projectDir !== "string" || !projectDir.trim())
    throw new PermissionError(
      "Remote or unverified imported cron jobs require an explicit local project_dir before promotion",
    );
  let isDir: boolean;
  try {
    isDir = statSync(expandHome(projectDir)).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir)
    throw new PermissionError(
      "The explicit local project_dir must be an existing directory before promotion",
    );
}
class JobRuns {
  revision = 0;
  active = new Map<number, AbortController>();
  private waiters: Array<() => void> = [];
  async acquire(limit: number) {
    const revision = this.revision;
    while (this.active.size >= limit) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
      if (revision !== this.revision) return null;
    }
    let slot = 0;
    while (this.active.has(slot)) slot++;
    const controller = new AbortController();
    this.active.set(slot, controller);
    return { slot, controller, revision };
  }
  release(slot: number) {
    this.active.delete(slot);
    this.waiters.shift()?.();
  }
  invalidate(cancel = false) {
    this.revision++;
    for (const wake of this.waiters.splice(0)) wake();
    if (cancel)
      for (const controller of this.active.values()) controller.abort();
  }
}
interface TimerEntry {
  timer: ReturnType<typeof setTimeout> | null;
  jobId: string;
  fireAt: number | null;
  paused: boolean;
}
export class CronManager {
  readonly store: JobsStore;
  private deps: CronManagerDeps;
  private timers = new Map<string, TimerEntry>();
  private states = new Map<string, CronJobState>();
  private historyCache = new Map<string, CronExecutionRecord[]>();
  private runs = new Map<string, JobRuns>();
  private started = false;
  private heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  constructor(deps: CronManagerDeps) {
    this.deps = deps;
    this.store = new JobsStore(join(deps.workspaceDir, "jobs.json"));
  }
  get agentId(): string {
    return this.deps.agentId;
  }
  get workspaceDir(): string {
    return this.deps.workspaceDir;
  }
  start(): void {
    if (this.started) return;
    this.started = true;
    const data = this.store.load();
    const validIds = new Set(
      data.jobs
        .map((j) => j.id)
        .filter((v): v is string => typeof v === "string"),
    );
    this.store.pruneOrphanHistory(validIds);
    for (const job of data.jobs) {
      try {
        let current = job;
        if (requiresPortabilityReview(job)) {
          const repaired = withPortabilityReview(job, true);
          if (JSON.stringify(repaired) !== JSON.stringify(job)) {
            current = repaired;
            this.store.upsertJob(repaired);
          }
        }
        this.register(current);
      } catch (exc) {
        console.warn(
          "Skipping invalid cron job during startup: " +
            String(job.id) +
            " error=" +
            String(exc),
        );
        if (job.enabled && job.id) {
          this.store.upsertJob({ ...job, enabled: false });
        }
      }
    }
    this.scheduleHeartbeat();
  }
  stop(): void {
    this.started = false;
    for (const entry of this.timers.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    this.timers.clear();
    if (this.heartbeatTimer) clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = null;
    for (const runs of this.runs.values()) runs.invalidate(true);
    this.runs.clear();
  }
  rescheduleHeartbeat(): void {
    if (this.heartbeatTimer) clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = null;
    if (!this.started) return;
    this.scheduleHeartbeat();
  }
  private scheduleHeartbeat(): void {
    const hb = this.deps.heartbeatConfig?.();
    if (!hb || !hb.enabled) return;
    const tz = this.deps.timezone ?? "UTC";
    const next = nextIntervalFire(hb.every, tz, new Date());
    if (!next) return;
    const delay = Math.max(0, next.getTime() - Date.now());
    this.heartbeatTimer = setTimeout(() => {
      this.heartbeatTimer = null;
      void this.runHeartbeatNow();
      this.scheduleHeartbeat();
    }, delay);
    this.heartbeatTimer.unref?.();
  }
  async runHeartbeatNow(): Promise<void> {
    if (this.deps.runHeartbeat) {
      await this.deps.runHeartbeat(this.deps.agentId);
      return;
    }
    console.warn(
      "Heartbeat runner is not wired for agent " + this.deps.agentId,
    );
  }
  listJobs(): CronJobSpec[] {
    return this.store.load().jobs;
  }
  getJob(jobId: string): CronJobSpec | null {
    return this.store.getJob(jobId);
  }
  getState(jobId: string): CronJobState {
    const state = this.states.get(jobId) ?? emptyJobState();
    const entry = this.timers.get(jobId);
    return {
      ...state,
      last_status: this.runs.get(jobId)?.active.size
        ? "running"
        : state.last_status,
      next_run_at:
        entry && !entry.paused && entry.fireAt !== null
          ? new Date(entry.fireAt).toISOString().replace(/Z$/, "+00:00")
          : null,
    };
  }
  getHistory(jobId: string): CronExecutionRecord[] {
    let cached = this.historyCache.get(jobId);
    if (!cached) {
      cached = this.store.getHistory(jobId);
      this.historyCache.set(jobId, cached);
    }
    return cached;
  }
  validateJobSpec(spec: CronJobSpec): void {
    if (!spec.id) throw new Error("Job must have an id before registration");
    this.buildTrigger(spec);
  }
  private buildTrigger(spec: CronJobSpec): void {
    if (spec.schedule.type === "once") {
      if (!spec.schedule.run_at) throw new Error("run_at is required");
      return;
    }
    if (!spec.schedule.cron) throw new Error("cron is required");
    parseCronExpression(spec.schedule.cron);
  }
  createOrReplaceJob(spec: CronJobSpec): CronJobSpec {
    this.validateJobSpec(spec);
    const jobId = spec.id!;
    const previous = this.store.getJob(jobId);
    const next = structuredClone(spec);
    if (
      previous &&
      !("share_session" in (spec.runtime as Record<string, unknown>))
    ) {
      next.runtime = {
        ...next.runtime,
        share_session: previous.runtime.share_session,
      };
    }
    this.validateReviewGateUpdate(previous, next, false);
    this.store.upsertJob(next);
    try {
      if (this.started) this.register(next);
    } catch (exc) {
      if (previous) this.store.upsertJob(previous);
      else this.store.deleteJob(jobId);
      if (this.started && previous) this.register(previous);
      throw exc;
    }
    this.runs.get(jobId)?.invalidate();
    return next;
  }
  deleteJob(jobId: string): boolean {
    if (!this.store.deleteJob(jobId)) return false;
    this.runs.get(jobId)?.invalidate(true);
    const entry = this.timers.get(jobId);
    if (entry?.timer) clearTimeout(entry.timer);
    this.timers.delete(jobId);
    this.states.delete(jobId);
    this.historyCache.delete(jobId);
    this.store.deleteHistory(jobId);
    this.runs.delete(jobId);
    return true;
  }
  pauseJob(jobId: string): void {
    const job = this.store.getJob(jobId);
    if (!job) throw new Error("Job not found: " + jobId);
    this.store.upsertJob({ ...job, enabled: false });
    const entry = this.timers.get(jobId);
    if (entry) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = null;
      entry.paused = true;
      entry.fireAt = null;
    }
    const state = this.states.get(jobId) ?? emptyJobState();
    state.next_run_at = null;
    this.states.set(jobId, state);
  }
  resumeJob(jobId: string): void {
    const job = this.store.getJob(jobId);
    if (!job) throw new Error("Job not found: " + jobId);
    if (requiresPortabilityReview(job))
      throw new PermissionError(
        `Imported cron job requires explicit promotion before execution or enablement: ${job.id}`,
      );
    const enabled = { ...job, enabled: true };
    this.store.upsertJob(enabled);
    if (this.started) this.register(enabled);
  }
  promoteImportedJob(jobId: string, actor = "cron-api"): CronJobSpec {
    const job = this.store.getJob(jobId);
    if (!job) throw new Error("not_found:" + jobId);
    if (!requiresPortabilityReview(job))
      throw new Error(`Job does not require promotion: ${jobId}`);
    assertPromotionWorkspaceLocal(job);
    const promoted = withPortabilityReview(job, false, actor);
    this.validateJobSpec(promoted);
    this.store.upsertJob(promoted);
    if (this.started) this.register(promoted);
    return promoted;
  }
  private validateReviewGateUpdate(
    previous: CronJobSpec | null,
    replacement: CronJobSpec,
    allowGateClear: boolean,
  ): void {
    if (allowGateClear) return;
    if (requiresPortabilityReview(replacement)) {
      if (replacement.enabled)
        throw new PermissionError(
          `Imported cron jobs must remain disabled until explicit promotion: ${replacement.id}`,
        );
      if (
        previous &&
        requiresPortabilityReview(previous) &&
        JSON.stringify(withPortabilityReview(replacement, true)) !==
          JSON.stringify(replacement)
      ) {
        throw new PermissionError(
          "The portability review gate can only be cleared by promote_imported_job: " +
            previous.id,
        );
      }
      return;
    }
    if (previous && requiresPortabilityReview(previous)) {
      throw new PermissionError(
        "The portability review gate can only be cleared by promote_imported_job: " +
          previous.id,
      );
    }
  }
  private register(spec: CronJobSpec): void {
    if (!spec.id) throw new Error("Job must have an id");
    this.buildTrigger(spec);
    const existing = this.timers.get(spec.id);
    if (existing?.timer) clearTimeout(existing.timer);
    const paused = !spec.enabled || requiresPortabilityReview(spec);
    const entry: TimerEntry = {
      timer: null,
      jobId: spec.id,
      fireAt: null,
      paused,
    };
    this.timers.set(spec.id, entry);
    if (!paused) this.arm(spec, entry, new Date());
  }
  private arm(spec: CronJobSpec, entry: TimerEntry, after: Date): void {
    const next = nextJobFire(spec, after);
    if (!next) {
      entry.fireAt = null;
      return;
    }
    entry.fireAt = next.getTime();
    const wait = () => {
      entry.timer = setTimeout(
        () => {
          entry.timer = null;
          if (this.timers.get(entry.jobId) !== entry || entry.paused) return;
          if (Date.now() < next.getTime()) {
            wait();
            return;
          }
          void this.onFire(entry, next).catch((error) =>
            console.error("Scheduled job failed", entry.jobId, error),
          );
        },
        Math.min(2_147_483_647, Math.max(0, next.getTime() - Date.now())),
      );
      entry.timer.unref?.();
    };
    wait();
  }
  private async onFire(entry: TimerEntry, scheduledAt: Date): Promise<void> {
    const { jobId } = entry;
    const job = this.store.getJob(jobId);
    if (!job?.enabled || requiresPortabilityReview(job)) return;
    const parallel = job.runtime.max_concurrency > 1;
    if (parallel) this.arm(job, entry, scheduledAt);
    try {
      await this.executeOnce(job, "scheduled", scheduledAt);
    } finally {
      if (!parallel && this.timers.get(jobId) === entry && !entry.paused)
        this.arm(job, entry, scheduledAt);
    }
  }
  private async recordSkipped(
    job: CronJobSpec,
    errorMsg: string,
  ): Promise<void> {
    if (!job.id) return;
    console.warn(
      `cron job skipped: job_id=${job.id} name=${job.name} ${errorMsg}`,
    );
    const state = this.states.get(job.id) ?? emptyJobState();
    state.last_status = "skipped";
    state.last_error = errorMsg;
    this.states.set(job.id, state);
    const record: CronExecutionRecord = {
      run_at: this.nowInJobTimezone(job),
      status: "skipped",
      error: errorMsg,
      trigger: "scheduled",
    };
    const records = this.store.appendHistory(
      job.id,
      record,
      CRON_HISTORY_LIMIT,
    );
    this.historyCache.set(job.id, records);
  }
  private nowInJobTimezone(job: CronJobSpec): string {
    const tz = job.schedule.timezone || "UTC";
    try {
      return (
        new Intl.DateTimeFormat("sv-SE", {
          timeZone: tz,
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
        })
          .format(new Date())
          .replace(" ", "T") + this.offsetSuffix(tz)
      );
    } catch {
      return new Date().toISOString().replace(/Z$/, "+00:00");
    }
  }
  private offsetSuffix(timeZone: string): string {
    const now = new Date();
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      timeZoneName: "longOffset",
    }).formatToParts(now);
    const name = parts.find((p) => p.type === "timeZoneName")?.value ?? "";
    const m = /GMT([+-]\d{2}):(\d{2})/.exec(name);
    return m ? `${m[1]}:${m[2]}` : "+00:00";
  }
  async runJob(jobId: string): Promise<void> {
    const job = this.store.getJob(jobId);
    if (!job) throw new Error("not_found:" + jobId);
    if (requiresPortabilityReview(job))
      throw new PermissionError(
        `Imported cron job requires explicit promotion before execution or enablement: ${job.id}`,
      );
    void this.executeOnce(job, "manual").catch((exc) => {
      console.error(`cron background task ${jobId} failed: ${String(exc)}`);
    });
  }
  hasRunner(): boolean {
    return typeof this.deps.executeJob === "function";
  }
  private async executeOnce(
    jobIn: CronJobSpec,
    trigger: "scheduled" | "manual",
    scheduledAt?: Date,
  ): Promise<void> {
    const jobId = jobIn.id!;
    if (requiresPortabilityReview(jobIn))
      throw new PermissionError(
        `Imported cron job requires explicit promotion before execution or enablement: ${jobId}`,
      );
    let runs = this.runs.get(jobId);
    if (!runs) {
      runs = new JobRuns();
      this.runs.set(jobId, runs);
    }
    const run = await runs.acquire(jobIn.runtime.max_concurrency);
    if (!run) return;
    try {
      if (run.revision !== runs.revision) return;
      if (trigger === "scheduled" && !this.store.getJob(jobId)?.enabled) return;
      if (scheduledAt) {
        const job = jobIn;
        const now = Date.now();
        const lateSeconds = Math.max(
          0,
          Math.floor((now - scheduledAt.getTime()) / 1000),
        );
        const grace = job.runtime.misfire_grace_seconds;
        if (lateSeconds > grace) {
          await this.recordSkipped(
            job,
            `missed scheduled run at ${scheduledAt.toISOString().replace(/Z$/, "+00:00")}: late by ${lateSeconds}s, grace=${grace}s`,
          );
          return;
        }
      }
      await this.runAcquired(jobIn, trigger, run.slot, run.controller);
    } finally {
      runs.release(run.slot);
    }
  }
  private async runAcquired(
    jobIn: CronJobSpec,
    trigger: "scheduled" | "manual",
    slot: number,
    controller: AbortController,
  ): Promise<void> {
    const jobId = jobIn.id!;
    const state = emptyJobState();

    let resultBody = jobIn.text?.trim() ?? "";
    let trace: Record<string, unknown> = {};
    let executionSucceeded = false;
    let deliveryFailed = false;
    let deliveryError: string | null = null;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    try {
      if (!this.deps.executeJob)
        throw new Error("Cron executor is not available yet");
      const executePromise = this.deps.executeJob({
        job: jobIn,
        trigger,
        slot,
        signal: controller.signal,
      });
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => {
          const err = new Error(
            `TimeoutError: timed out after ${jobIn.runtime.timeout_seconds}s`,
          );
          (err as Error & { cronTimeout?: boolean }).cronTimeout = true;
          reject(err);
          controller.abort(err);
        }, jobIn.runtime.timeout_seconds * 1000);
      });
      const result = await Promise.race([executePromise, timeoutPromise]);
      resultBody = result.final_text?.trim() || resultBody;
      if (result.run_id)
        trace = { run_id: result.run_id, run_session_id: result.session_id };
      executionSucceeded = true;
      deliveryFailed = result?.delivery_status === "failed";
      deliveryError = result?.delivery_error ?? null;
      if (deliveryFailed) {
        state.last_status = "error";
        state.last_error = `delivery failed: ${deliveryError ?? "delivery failed"}`;
      } else {
        state.last_status = "success";
        state.last_error = null;
      }
    } catch (exc) {
      const isTimeout = (exc as { cronTimeout?: boolean }).cronTimeout === true;
      const isAbort =
        exc instanceof Error && exc.name === "AbortError" && !isTimeout;
      if (isTimeout) {
        state.last_status = "error";
        state.last_error = `TimeoutError: timed out after ${jobIn.runtime.timeout_seconds}s`;
        this.deps.onInboxEvent?.({
          agentId: this.deps.agentId,
          sourceType: "cron",
          sourceId: jobId,
          eventType: "cron_timeout",
          status: "error",
          severity: "error",
          title: `Cron task timed out: ${jobIn.name}`,
          body: `Task execution timed out after ${jobIn.runtime.timeout_seconds}s. The task did not finish.`,
          payload: {
            job_id: jobId,
            job_name: jobIn.name,
            task_type: jobIn.task_type,
            trigger,
            timeout_seconds: jobIn.runtime.timeout_seconds,
            error: state.last_error,
          },
        });
        throw exc;
      }
      if (isAbort) {
        state.last_status = "cancelled";
        state.last_error = "Job was cancelled";
        throw exc;
      }
      state.last_status = "error";
      state.last_error = exc instanceof Error ? exc.message : String(exc);
      throw exc;
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
      if (this.runs.get(jobId)?.active.get(slot) === controller) {
        state.last_run_at = this.nowInJobTimezone(jobIn);
        this.states.set(jobId, state);
        const record: CronExecutionRecord = {
          run_at: state.last_run_at,
          status: state.last_status ?? "error",
          error: state.last_error,
          trigger,
        };
        try {
          const records = this.store.appendHistory(
            jobId,
            record,
            CRON_HISTORY_LIMIT,
          );
          this.historyCache.set(jobId, records);
        } catch (error) {
          console.error(`Failed to save history for cron job ${jobId}`, error);
        }
        if (executionSucceeded) {
          if (deliveryFailed) {
            this.deps.onInboxEvent?.({
              agentId: this.deps.agentId,
              sourceType: "cron",
              sourceId: jobId,
              eventType: "cron_delivery_failed_fallback",
              status: "error",
              severity: "error",
              title: `Cron result not delivered: ${jobIn.name}`,
              body:
                resultBody ||
                "Task executed successfully, but channel delivery failed.",
              payload: {
                ...trace,
                job_id: jobId,
                job_name: jobIn.name,
                task_type: jobIn.task_type,
                trigger,
                delivery_error: deliveryError,
              },
            });
          } else if (jobIn.save_result_to_inbox) {
            const body =
              resultBody || "Agent cron task finished without a text response.";
            this.deps.onInboxEvent?.({
              agentId: this.deps.agentId,
              sourceType: "cron",
              sourceId: jobId,
              eventType: "cron_result",
              status: "success",
              severity: "info",
              title: `Cron result: ${jobIn.name}`,
              body,
              payload: {
                ...trace,
                job_id: jobId,
                job_name: jobIn.name,
                task_type: jobIn.task_type,
                trigger,
                save_result_to_inbox: true,
              },
            });
          }
        }
      }
    }
  }
}
export function cronJobsPath(workspaceDir: string): string {
  return join(workspaceDir, "jobs.json");
}
