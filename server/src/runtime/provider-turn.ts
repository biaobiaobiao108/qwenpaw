// Port of runtime/provider_turn.py. asyncio tasks become tracked
// promises; custody stop_task has no TS equivalent, so close()
// waits for producers to settle and then runs the admissions'
// disposers, rethrowing the first producer failure.
import { currentProviderTurn } from "./turn-context.ts";

export class StaleContextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StaleContextError";
  }
}

export interface Admission {
  close: () => void | Promise<void>;
}

export class ProviderTurn {
  private readonly admissions: Admission[] = [];
  private readonly contexts = new Set<unknown>();
  readonly producers = new Set<Promise<unknown>>();
  closed = false;

  bind<T>(fn: () => T): T {
    return currentProviderTurn.run(this, fn);
  }

  guard(): void {
    if (this.closed) {
      throw new StaleContextError("The owning Agent turn has ended");
    }
  }

  retain(context: unknown, admission: Admission): void {
    this.guard();
    if (!this.contexts.has(context)) {
      this.admissions.push(admission);
      this.contexts.add(context);
    }
  }

  trackProducer(task: Promise<unknown>): Promise<unknown> {
    this.producers.add(task);
    const cleanup = () => {
      this.producers.delete(task);
    };
    void task.then(cleanup, cleanup);
    return task;
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.producers.size === 0 && this.contexts.size === 0) return;
    let firstError: unknown = null;
    try {
      const results = await Promise.allSettled([...this.producers]);
      for (const result of results) {
        if (result.status === "rejected" && firstError === null) {
          firstError = result.reason;
        }
      }
    } finally {
      for (const admission of [...this.admissions].reverse()) {
        try {
          await admission.close();
        } catch (exc) {
          if (firstError === null) firstError = exc;
        }
      }
      this.admissions.length = 0;
      this.contexts.clear();
    }
    if (firstError !== null) throw firstError;
  }
}

export function currentProviderTurnValue(): ProviderTurn | null {
  return currentProviderTurn.getStore() ?? null;
}
