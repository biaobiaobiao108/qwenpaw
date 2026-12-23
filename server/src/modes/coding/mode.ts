import type { HookContext } from "../../runtime/hooks.ts";
import { AgentMode } from "../base.ts";

export class CodingMode extends AgentMode {
  override readonly name = "coding";

  override isActive(ctx: HookContext): boolean {
    const cfg = ctx.agent_config as {
      coding_mode?: { enabled?: unknown };
    } | null;
    if (!cfg) return false;
    const cm = cfg.coding_mode;
    return Boolean(cm && cm.enabled === true);
  }
}
