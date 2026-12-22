// Port of runtime/prompt_manager.py.
import type { HookContext } from "./hooks.ts";
import { occupancyConflict } from "./occupancy.ts";

export const PROMPT_SEPARATOR = "\n\n";

export abstract class PromptContributor {
  name = "";
  priority = 100;
  owner_plugin_id = "";
  constructor(args?: {
    name?: string;
    priority?: number;
    ownerPluginId?: string;
  }) {
    if (args?.name !== undefined) (this as { name: string }).name = args.name;
    if (args?.priority !== undefined) this.priority = args.priority;
    if (args?.ownerPluginId !== undefined)
      this.owner_plugin_id = args.ownerPluginId;
  }
  abstract contribute(ctx: HookContext): Promise<string | null> | string | null;
}

export abstract class SyncPromptContributor extends PromptContributor {
  override async contribute(ctx: HookContext): Promise<string | null> {
    return this.contributeSync(ctx);
  }
  abstract contributeSync(ctx: HookContext): string | null;
}

export class PromptManager {
  private contributors: PromptContributor[] = [];

  register(contributor: PromptContributor): void {
    if (!(contributor instanceof PromptContributor)) {
      throw new TypeError(
        `register() requires a PromptContributor, got ${typeof contributor}`,
      );
    }
    if (!contributor.name)
      throw new Error("PromptContributor.name must be a non-empty string");
    const occupant = this.contributors.find((c) => c.name === contributor.name);
    if (occupant) {
      throw new Error(
        occupancyConflict(
          "prompt contributor",
          contributor.name,
          occupant.owner_plugin_id || "",
        ),
      );
    }
    this.contributors.push(contributor);
    this.contributors.sort((a, b) => a.priority - b.priority);
  }

  unregister(name: string, expected?: PromptContributor | null): boolean {
    const before = this.contributors.length;
    this.contributors = this.contributors.filter((c) => {
      if (c.name !== name) return true;
      if (expected !== undefined && expected !== null && c !== expected)
        return true;
      return false;
    });
    return this.contributors.length < before;
  }

  names(): string[] {
    return this.contributors.map((c) => c.name);
  }

  list(): PromptContributor[] {
    return [...this.contributors];
  }

  get length(): number {
    return this.contributors.length;
  }

  async build(ctx: HookContext): Promise<string> {
    const parts: string[] = [];
    for (const c of this.contributors) {
      let fragment: string | null;
      try {
        fragment = await c.contribute(ctx);
      } catch (exc) {
        console.error(
          `prompt contributor ${c.name} failed; skipping: ${exc instanceof Error ? exc.message : String(exc)}`,
          exc,
        );
        continue;
      }
      if (fragment) parts.push(fragment.trim());
    }
    return parts.join(PROMPT_SEPARATOR);
  }

  buildSync(ctx: HookContext): string {
    const parts: string[] = [];
    for (const c of this.contributors) {
      let fragment: string | null;
      try {
        if (c instanceof SyncPromptContributor) {
          fragment = c.contributeSync(ctx);
        } else {
          const raw: unknown = c.contribute(ctx);
          fragment = raw instanceof Promise ? null : (raw as string | null);
        }
      } catch (exc) {
        console.error(
          `prompt contributor ${c.name} failed; skipping: ${exc instanceof Error ? exc.message : String(exc)}`,
          exc,
        );
        continue;
      }
      if (fragment) parts.push(fragment.trim());
    }
    return parts.join(PROMPT_SEPARATOR);
  }
}
