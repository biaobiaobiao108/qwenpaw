// Port of runtime/slash_command_registry.py.
import type { Msg } from "../agentscope/message.ts";
import { occupancyConflict } from "./occupancy.ts";
import type { HookContext } from "./hooks.ts";

export type CommandHandler = (
  ctx: HookContext,
  args: string,
) => Promise<Msg | null>;
export type FallbackHandler = (
  rawText: string,
  ctx: HookContext,
) => Promise<Msg | null>;

export interface CommandSpec {
  name: string;
  handler: CommandHandler;
  aliases?: readonly string[];
  category?: string;
  helpText?: string;
  metadata?: Record<string, unknown>;
  ownerPluginId?: string;
}

export class SlashCommandRegistry {
  private byName = new Map<string, CommandSpec>();
  private fallback: FallbackHandler | null = null;

  private validateRegistration(spec: CommandSpec): string[] {
    const names = [spec.name, ...(spec.aliases ?? [])];
    const keys = names.map((n) => n.toLowerCase());
    if (keys.some((k) => !k))
      throw new Error(
        `command spec has empty name in ${JSON.stringify(names)}`,
      );
    if (new Set(keys).size !== keys.length)
      throw new Error(
        `command spec has duplicate names in ${JSON.stringify(names)}`,
      );
    for (const key of keys) {
      const existing = this.byName.get(key);
      if (existing) {
        throw new Error(
          occupancyConflict("command", `/${key}`, existing.ownerPluginId ?? ""),
        );
      }
    }
    return keys;
  }

  validate(spec: CommandSpec): void {
    this.validateRegistration(spec);
  }

  register(spec: CommandSpec): void {
    const keys = this.validateRegistration(spec);
    for (const key of keys) this.byName.set(key, spec);
  }

  unregister(name: string, expected?: CommandSpec | null): boolean {
    const key = name.toLowerCase();
    const spec = this.byName.get(key);
    if (!spec) return false;
    if (expected !== undefined && expected !== null && spec !== expected)
      return false;
    for (const nm of [spec.name, ...(spec.aliases ?? [])]) {
      this.byName.delete(nm.toLowerCase());
    }
    return true;
  }

  registerFallback(handler: FallbackHandler): void {
    if (this.fallback !== null)
      throw new Error("fallback handler already registered; only one allowed");
    this.fallback = handler;
  }

  resolve(rawText: string): [CommandSpec, string] | null {
    if (!rawText) return null;
    const text = rawText.replace(/^\s+/, "");
    if (!text.startsWith("/")) return null;
    const body = text.slice(1);
    if (!body) return null;
    const sp = body.indexOf(" ");
    const name = sp === -1 ? body : body.slice(0, sp);
    const rest = sp === -1 ? "" : body.slice(sp + 1);
    const spec = this.byName.get(name.toLowerCase());
    if (!spec) return null;
    return [spec, rest.replace(/^\s+/, "")];
  }

  names(): string[] {
    return [...this.byName.keys()].sort();
  }

  specs(): CommandSpec[] {
    return [...new Set(this.byName.values())];
  }

  advertisableCommands(
    opts: {
      excludeCategories?: ReadonlySet<string> | null;
      excludeNames?: ReadonlySet<string> | null;
    } = {},
  ): Array<[string, string]> {
    const excludeCategories = opts.excludeCategories ?? new Set();
    const excludeNames = opts.excludeNames ?? new Set();
    const seen = new Set<CommandSpec>();
    const result: Array<[string, string]> = [];
    for (const [name, spec] of this.byName) {
      if (seen.has(spec)) continue;
      if (excludeCategories.has(spec.category ?? "user")) continue;
      if (excludeNames.has(name)) continue;
      if (!spec.helpText) continue;
      seen.add(spec);
      result.push([name, spec.helpText]);
    }
    return result;
  }

  async dispatch(rawText: string, ctx: HookContext): Promise<Msg | null> {
    const match = this.resolve(rawText);
    if (match) {
      const [spec, args] = match;
      return spec.handler(ctx, args);
    }
    if (
      this.fallback !== null &&
      rawText &&
      rawText.replace(/^\s+/, "").startsWith("/")
    ) {
      return this.fallback(rawText, ctx);
    }
    return null;
  }
}
