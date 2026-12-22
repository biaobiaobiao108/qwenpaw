// Port of runtime/_state_utils.py.
export class StateProxy {
  data: Record<string, unknown> = {};
  stateDict(): Record<string, unknown> {
    return this.data;
  }
  loadStateDict(d: Record<string, unknown>): void {
    this.data = d;
  }
}
