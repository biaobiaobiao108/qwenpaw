// Minimal task tracking for the agent-status endpoint: counters and
// last run/finish timestamps, mirroring task_tracker.get_global_status.
// The full Python tracker (replay queues, subscribers) lands with the
// chat runner port.

export type AgentRunStatus = "idle" | "running" | "disabled";

export interface GlobalStatus {
  status: "idle" | "running";
  running_task_count: number;
  last_run_at: string | null;
  last_finish_at: string | null;
}

function isoUtc(d: Date | null): string | null {
  if (!d) return null;
  // Python datetime.isoformat() renders the UTC offset as +00:00.
  return d.toISOString().replace(/Z$/, "+00:00");
}

export class TaskTracker {
  private runs = new Set<string>();
  private globalLastRunAt: Date | null = null;
  private globalLastFinishAt: Date | null = null;

  start(runKey: string, at: Date = new Date()): void {
    this.runs.add(runKey);
    this.globalLastRunAt = at;
  }

  finish(runKey: string, at: Date = new Date()): void {
    this.runs.delete(runKey);
    this.globalLastFinishAt = at;
  }

  getGlobalStatus(): GlobalStatus {
    const count = this.runs.size;
    return {
      status: count > 0 ? "running" : "idle",
      running_task_count: count,
      last_run_at: isoUtc(this.globalLastRunAt),
      last_finish_at: isoUtc(this.globalLastFinishAt),
    };
  }
}
