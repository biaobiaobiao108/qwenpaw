// Port of remote_access/run_state.py: keep completion reports
// until the Relay acknowledges them.

export class RelayRuns {
  private running = new Map<string, Promise<unknown>>();
  private finished = new Set<string>();
  private changedResolvers: Array<() => void> = [];
  private changedPromise: Promise<void> | null = null;

  private signalChanged(): void {
    const resolvers = this.changedResolvers;
    this.changedResolvers = [];
    this.changedPromise = null;
    for (const resolve of resolvers) resolve();
  }

  waitChanged(): Promise<void> {
    this.changedPromise ??= new Promise<void>((resolve) => {
      this.changedResolvers.push(resolve);
    });
    return this.changedPromise;
  }

  clearChanged(): void {
    this.changedResolvers = [];
    this.changedPromise = null;
  }

  selectNode(nodeId: string): void {
    const prefix = `${nodeId}.`;
    for (const key of [...this.running.keys()]) {
      if (!key.startsWith(prefix)) this.running.delete(key);
    }
    this.finished = new Set(
      [...this.finished].filter((k) => k.startsWith(prefix)),
    );
  }

  track(runId: string, task: Promise<unknown> | null): void {
    if (task === null) {
      this.finished.add(runId);
      this.signalChanged();
      return;
    }
    if (this.running.get(runId) === task) return;
    this.running.set(runId, task);
    this.finished.delete(runId);
    const done = () => {
      if (this.running.get(runId) === task) {
        this.running.delete(runId);
        this.finished.add(runId);
        this.signalChanged();
      }
    };
    task.then(done, done);
    this.signalChanged();
  }

  report(): { runs: string[]; finished: string[] } {
    const runs: string[] = [];
    for (const key of this.running.keys()) runs.push(key);
    return {
      runs,
      finished: [...this.finished].sort().slice(0, 128),
    };
  }

  acknowledge(finished: string[]): void {
    for (const key of finished) this.finished.delete(key);
    if (this.finished.size > 0) this.signalChanged();
  }
}
