// Port of runtime/commands/control/__init__.py registry and
// dispatch. Python registers defaults at import time; TS takes the
// handler set explicitly so wiring decides which slices are live.
import { CheckpointError } from "../../../checkpoints/models.ts";
import { occupancyConflict } from "../../occupancy.ts";
import { BaseControlCommandHandler, type ControlContext } from "./base.ts";

function commandKey(commandName: string): string {
  return String(commandName ?? "")
    .replace(/^\/+/, "")
    .toLowerCase();
}

function registryKey(commandName: string): string {
  const wanted = commandKey(commandName);
  return wanted ? `/${wanted}` : "";
}

export class ControlCommandRegistry {
  private handlers = new Map<string, BaseControlCommandHandler>();
  private owners = new Map<string, string>();

  commandOwner(commandName: string): string | null {
    const wanted = commandKey(commandName);
    for (const stored of this.handlers.keys()) {
      if (commandKey(stored) === wanted)
        return this.owners.get(stored) ?? "core";
    }
    return null;
  }

  registerCommand(
    handler: BaseControlCommandHandler,
    owner?: string | null,
  ): void {
    if (!handler.commandName) {
      throw new Error(
        `Handler ${handler.constructor.name} has empty command_name`,
      );
    }
    const command = registryKey(handler.commandName);
    if (!command) {
      throw new Error(
        `Handler ${handler.constructor.name} has empty command_name`,
      );
    }
    const existing = this.handlers.get(command);
    if (existing) {
      const existingOwner = this.owners.get(command);
      if (owner !== undefined && owner !== null) {
        const occupant = existingOwner ?? "core";
        if (occupant !== owner) {
          throw new Error(
            occupancyConflict("control_command", commandKey(command), occupant),
          );
        }
      } else {
        console.warn(`Overriding existing handler for command: ${command}`);
      }
    }
    this.handlers.set(command, handler);
    if (owner !== undefined && owner !== null) this.owners.set(command, owner);
  }

  unregisterCommand(
    commandName: string,
    opts: {
      expected?: BaseControlCommandHandler | null;
      owner?: string | null;
    } = {},
  ): boolean {
    const key = registryKey(commandName);
    const current = this.handlers.get(key);
    if (!current) {
      console.warn(
        `unregister_command: '${commandName}' not found in registry`,
      );
      return false;
    }
    if (
      opts.expected !== undefined &&
      opts.expected !== null &&
      current !== opts.expected
    )
      return false;
    if (
      opts.owner !== undefined &&
      opts.owner !== null &&
      this.owners.get(key) !== opts.owner
    )
      return false;
    this.handlers.delete(key);
    this.owners.delete(key);
    console.info(`Unregistered control command: /${key.replace(/^\//, "")}`);
    return true;
  }

  extractCommandToken(query: string | null): string | null {
    if (!query || typeof query !== "string") return null;
    const parts = query.trim().toLowerCase().split(/\s+/, 1)[0] ?? "";
    return parts === "" ? null : parts;
  }

  isControlCommand(query: string | null): boolean {
    const token = this.extractCommandToken(query);
    return token !== null && this.handlers.has(token);
  }

  iterCommands(): BaseControlCommandHandler[] {
    return [...this.handlers.values()];
  }

  parseArgs(query: string, commandPrefix: string): Record<string, unknown> {
    const args: Record<string, unknown> = {};
    const argsStr = query.slice(commandPrefix.length).trim();
    args["_raw_args"] = argsStr;
    if (!argsStr) return args;
    const parts = argsStr.split(/\s+/).filter((s) => s !== "");
    if (commandPrefix.toLowerCase() === "/approval" && parts.length) {
      args["action"] = (parts[0] as string).toLowerCase();
      if (args["action"] === "list" && parts.length > 1) {
        for (const part of parts.slice(1)) {
          if (part === "--all" || part === "-a") args["all"] = true;
        }
      }
      if (args["action"] === "approve" && parts.length > 1) {
        for (const part of parts.slice(1)) {
          if (part === "--exact") args["exact"] = true;
          else if (part === "--pattern") args["pattern"] = true;
        }
      }
      if (parts.length > 1 && !(parts[1] as string).startsWith("-")) {
        args["request_id"] = parts[1];
      }
      if (parts.length > 2 && args["action"] === "deny") {
        args["reason"] = parts.slice(2).join(" ");
      }
      return args;
    }
    for (const part of parts) {
      const eq = part.indexOf("=");
      if (eq !== -1) {
        args[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
      }
    }
    return args;
  }

  async handleControlCommand(
    query: string,
    context: ControlContext,
  ): Promise<string> {
    const token = this.extractCommandToken(query);
    if (token === null) throw new Error(`Unknown control command: ${query}`);
    const handler = this.handlers.get(token);
    if (!handler) throw new Error(`Unknown control command: ${query}`);
    const args = this.parseArgs(query, token);
    context.args = args;
    console.info(
      `Handling control command: ${token} args=${JSON.stringify(args)}`,
    );
    try {
      return await handler.handle(context);
    } catch (exc) {
      if (exc instanceof CheckpointError) {
        console.info(`Checkpoint command rejected: ${exc.message}`);
        return `**Checkpoint error**\n\n${exc.message}`;
      }
      console.error(`Control command failed: ${token}`, exc);
      return `**Command Failed**\n\n${exc instanceof Error ? exc.message : String(exc)}`;
    }
  }
}
