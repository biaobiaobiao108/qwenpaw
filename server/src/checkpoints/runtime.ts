// Port of checkpoints/runtime.py: workspace service cache plus
// debounced automatic snapshots. TS service construction is cheap
// and synchronous, so initialization is single-flight by cache
// insertion instead of asyncio tasks.
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { expandUser } from "../security/tool-guard/shell-words.ts";
import { DEFAULT_AUTO_DEBOUNCE_SECONDS, sessionKey } from "./policy.ts";
import { CheckpointService } from "./service.ts";

const AUTO_GC_INTERVAL_SECONDS = 15 * 60;

export class Debouncer {
  private delaySeconds: number;
  private pending = new Map<string, ReturnType<typeof setTimeout>>();
  private tasks = new Set<Promise<unknown>>();
  private tasksByKey = new Map<string, Set<Promise<unknown>>>();

  constructor(delayTime = DEFAULT_AUTO_DEBOUNCE_SECONDS) {
    this.delaySeconds = delayTime;
  }

  schedule(key: string, factory: () => Promise<unknown>, delay?: number): void {
    const existing = this.pending.get(key);
    if (existing !== undefined) clearTimeout(existing);
    const handle = setTimeout(
      () => {
        this.pending.delete(key);
        const task = Promise.resolve().then(factory);
        this.tasks.add(task);
        const keyed = this.tasksByKey.get(key) ?? new Set();
        keyed.add(task);
        this.tasksByKey.set(key, keyed);
        const done = () => {
          this.tasks.delete(task);
          const set = this.tasksByKey.get(key);
          if (!set) return;
          set.delete(task);
          if (!set.size) this.tasksByKey.delete(key);
        };
        void task.then(done, done);
      },
      (delay ?? this.delaySeconds) * 1000,
    );
    this.pending.set(key, handle);
  }

  cancelPending(key: string): Array<Promise<unknown>> {
    const handle = this.pending.get(key);
    if (handle !== undefined) {
      clearTimeout(handle);
      this.pending.delete(key);
    }
    return [...(this.tasksByKey.get(key) ?? [])];
  }

  cancelAll(): void {
    for (const handle of this.pending.values()) clearTimeout(handle);
    this.pending.clear();
  }

  async waitAll(): Promise<void> {
    await Promise.allSettled([...this.tasks]);
  }
}

export interface WorkspaceLike {
  workspaceDir: string;
  [key: string]: unknown;
}

function workspaceKey(workspaceDir: string): string {
  return resolve(expandUser(workspaceDir));
}

export class CheckpointRuntime {
  private services = new Map<string, CheckpointService>();
  private generation = 0;
  private lastAutoGc = new Map<string, number>();
  readonly debouncer = new Debouncer();

  getForWorkspaceDir(workspaceDir: string): CheckpointService {
    const key = workspaceKey(workspaceDir);
    let service = this.services.get(key);
    if (!service) {
      service = new CheckpointService({ workspaceDir: key });
      this.services.set(key, service);
      this.lastAutoGc.set(key, Date.now() / 1000);
    }
    return service;
  }

  getForWorkspace(workspace: WorkspaceLike): CheckpointService {
    const service = this.getForWorkspaceDir(workspace.workspaceDir);
    (service as unknown as Record<string, unknown>)["workspace"] = workspace;
    return service;
  }

  async getForWorkspaceAsync(
    workspace: WorkspaceLike,
  ): Promise<CheckpointService> {
    return this.getForWorkspace(workspace);
  }

  async getExistingForWorkspaceAsync(
    workspace: WorkspaceLike,
  ): Promise<CheckpointService | null> {
    return this.services.get(workspaceKey(workspace.workspaceDir)) ?? null;
  }

  async getForWorkspaceDirAsync(
    workspaceDir: string,
  ): Promise<CheckpointService> {
    return this.getForWorkspaceDir(workspaceDir);
  }

  findByWorkspace(workspace: WorkspaceLike): CheckpointService | null {
    for (const service of this.services.values()) {
      if (
        (service as unknown as Record<string, unknown>)["workspace"] ===
        workspace
      )
        return service;
    }
    return null;
  }

  async scheduleAutoSnapshot(
    workspace: WorkspaceLike,
    opts: {
      sessionId: string;
      userId: string;
      channel: string;
      queryText?: string | null;
    },
  ): Promise<void> {
    if (!opts.sessionId) return;
    const service = await this.getForWorkspaceAsync(workspace);
    const [autoEnabled, debounceSeconds] = await service.autoSettings();
    if (!autoEnabled) return;
    const key = sessionKey({
      channel: opts.channel,
      user_id: opts.userId,
      session_id: opts.sessionId,
    });
    const debounceKey = `${service.workspaceDir}:${key}`;
    const wsKey = String(service.workspaceDir);
    const generation = this.generation;
    const snapshot = async (): Promise<void> => {
      try {
        if (!(await service.autoSettings())[0]) return;
        if (
          generation !== this.generation ||
          this.services.get(wsKey) !== service
        )
          return;
        await service.makeSnapshot({
          kind: "auto",
          session_id: opts.sessionId,
          user_id: opts.userId,
          channel: opts.channel,
          message: "Auto checkpoint after response",
          query: opts.queryText ?? null,
        });
        const now = Date.now() / 1000;
        const lastGc = this.lastAutoGc.get(wsKey) ?? 0;
        const shouldGc = now - lastGc >= AUTO_GC_INTERVAL_SECONDS;
        if (shouldGc) {
          this.lastAutoGc.set(wsKey, now);
          await service.gc({
            session_id: opts.sessionId,
            user_id: opts.userId,
            channel: opts.channel,
          });
        }
      } catch (exc) {
        console.error(
          `Checkpoint auto snapshot failed: ${exc instanceof Error ? exc.message : String(exc)}`,
          exc,
        );
      }
    };
    this.debouncer.schedule(debounceKey, snapshot, debounceSeconds);
  }

  async flushAndCloseAll(): Promise<void> {
    this.debouncer.cancelAll();
    this.generation += 1;
    await this.debouncer.waitAll();
    this.services.clear();
    this.lastAutoGc.clear();
  }

  async deleteSessionCheckpoints(
    workspace: WorkspaceLike,
    sessions: Array<[string, string, string]>,
  ): Promise<string[]> {
    let service = this.findByWorkspace(workspace);
    let wsKey: string;
    if (service) {
      wsKey = workspaceKey(service.workspaceDir);
    } else {
      wsKey = workspaceKey(workspace.workspaceDir);
      service = this.services.get(wsKey) ?? null;
    }
    if (!service) {
      const shadow = `${wsKey}/checkpoints/shadow.git`;
      let storageExists: boolean;
      try {
        storageExists = existsSync(shadow) && statSync(shadow).isDirectory();
      } catch {
        storageExists = false;
      }
      if (!storageExists) return [];
      service = this.getForWorkspaceDir(wsKey);
    }
    (service as unknown as Record<string, unknown>)["workspace"] = workspace;
    const active: Array<Promise<unknown>> = [];
    for (const [sessionId, userId, channel] of sessions) {
      const key = sessionKey({
        channel,
        user_id: userId,
        session_id: sessionId,
      });
      active.push(
        ...this.debouncer.cancelPending(`${service.workspaceDir}:${key}`),
      );
    }
    await Promise.allSettled(active);
    return service.deleteSessions(sessions);
  }
}

export const CHECKPOINT_RUNTIME = new CheckpointRuntime();
