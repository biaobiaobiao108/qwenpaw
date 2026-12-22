// Port of loop/gates/configured.py: binds one built-in gate to a
// user-defined instance id and order.
import {
  StopGate,
  type StopGateContext,
  type StopHandlerResult,
} from "./base.ts";

export class ConfiguredGate extends StopGate {
  override readonly priority: number;
  private readonly instanceId: string;
  private readonly gate: StopGate;

  constructor(args: { instanceId: string; order: number; gate: StopGate }) {
    super();
    this.instanceId = args.instanceId;
    this.priority = args.order;
    this.gate = args.gate;
  }

  get name(): string {
    return this.instanceId;
  }

  override async check(
    ctx: StopGateContext,
  ): Promise<StopHandlerResult | null> {
    return this.gate.check(ctx);
  }

  override buildContinuation(): string {
    return this.gate.buildContinuation();
  }

  override resetTurn(): void {
    this.gate.resetTurn();
  }

  override resetSession(): void {
    this.gate.resetSession();
  }
}
