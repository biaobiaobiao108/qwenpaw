// Port of app/task_runtime.py: in-process registry of background
// tasks that own a live runner. The persistent store is the source
// of truth for state; this registry only remembers which runner is
// executing in this process so cancellation can reach it.
export interface RunningTaskEntry {
  taskId: string;
  callerSessionId?: string | null;
  targetSessionId?: string | null;
  targetChatId?: string | null;
  targetAgentId?: string | null;
  parentTaskId?: string | null;
  cancelReason?: string | null;
  abort: () => void;
  done: Promise<void>;
}

export class TaskRuntimeRegistry {
  private entries = new Map<string, RunningTaskEntry>();

  register(entry: RunningTaskEntry): void {
    this.entries.set(entry.taskId, entry);
  }

  unregister(taskId: string): void {
    this.entries.delete(taskId);
  }

  get(taskId: string): RunningTaskEntry | undefined {
    return this.entries.get(taskId);
  }

  snapshot(): Map<string, RunningTaskEntry> {
    return new Map(this.entries);
  }

  clear(): void {
    this.entries.clear();
  }
}
