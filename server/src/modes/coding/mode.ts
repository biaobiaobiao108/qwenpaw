// Port of modes/coding/__init__.py CodingMode.is_active only.
// The run_code worker toolkit port lives in coding/code-mode.ts and
// is wired by the builder when coding mode is enabled.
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

export function isCodingModeEnabled(profile: unknown): boolean {
  if (typeof profile !== "object" || profile === null) return false;
  const cm = (profile as { coding_mode?: { enabled?: unknown } }).coding_mode;
  return Boolean(cm && cm.enabled === true);
}
