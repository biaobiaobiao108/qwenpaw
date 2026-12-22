// Port of the daemon-adapter portion of runtime/builtin_commands.py.
// Control, conversation and skill adapters land with their handler
// slices; collectDaemonCommandSpecs covers /daemon + short names.
import { textMsg, type Msg } from "../agentscope/message.ts";
import { ApprovalCommandHandler } from "./commands/control/approval-handler.ts";
import type {
  BaseControlCommandHandler,
  ControlContext,
  ControlWorkspaceLike,
} from "./commands/control/base.ts";
import type { ControlCommandRegistry } from "./commands/control/registry.ts";
import { ControlCommandState } from "./control-state.ts";
import type { HookContext } from "./hooks.ts";
import {
  handleDaemonCommand,
  parseDaemonQuery,
  type DaemonContext,
} from "./commands/daemon.ts";
import type { CommandSpec } from "./slash-command-registry.ts";

export interface DaemonAdapterDeps {
  loadAgentConfig?: (agentId: string) => { name?: string } | null;
  loadConfigFnForAgent?: (agentId: string) => () => unknown;
  modelMaxInputLengthForAgent?: (agentId: string) => () => unknown;
}

function makeDaemonContext(
  ctx: HookContext,
  deps: DaemonAdapterDeps,
): DaemonContext {
  const agentId = ctx.agent_id || "default";
  const workspace = ctx.workspace as Record<string, unknown> | null;
  let agentName = "QwenPaw";
  try {
    const cfg = deps.loadAgentConfig?.(agentId);
    if (cfg?.name) agentName = cfg.name;
  } catch {
    agentName = "QwenPaw";
  }
  return {
    loadConfigFn: deps.loadConfigFnForAgent?.(agentId),
    memoryManager: workspace?.["memory_manager"],
    manager: (workspace?.["_manager"] as DaemonContext["manager"]) ?? null,
    agentId,
    sessionId: ctx.session_id || "",
    agentName,
    modelMaxInputLength: deps.modelMaxInputLengthForAgent?.(agentId),
  };
}

function makeDaemonAdapter(
  subcommand: string,
  deps: DaemonAdapterDeps,
): CommandSpec {
  return {
    name: subcommand,
    category: "daemon",
    handler: async (ctx: HookContext, args: string): Promise<Msg | null> => {
      const fullQuery = `/${subcommand} ${args}`.trim();
      return handleDaemonCommand(fullQuery, makeDaemonContext(ctx, deps));
    },
  };
}

function makeDaemonCompoundAdapter(deps: DaemonAdapterDeps): CommandSpec {
  return {
    name: "daemon",
    category: "daemon",
    handler: async (ctx: HookContext, args: string): Promise<Msg | null> => {
      const fullQuery = `/daemon ${args}`.trim();
      if (!parseDaemonQuery(fullQuery)) {
        return textMsg("assistant", "Unknown daemon command.");
      }
      return handleDaemonCommand(fullQuery, makeDaemonContext(ctx, deps));
    },
  };
}

export function collectDaemonCommandSpecs(
  deps: DaemonAdapterDeps = {},
): CommandSpec[] {
  const specs = [
    makeDaemonAdapter("restart", deps),
    makeDaemonAdapter("status", deps),
    makeDaemonAdapter("version", deps),
    makeDaemonAdapter("logs", deps),
  ];
  const rc = makeDaemonAdapter("reload-config", deps);
  specs.push({ ...rc, aliases: ["reload_config"] });
  specs.push(makeDaemonCompoundAdapter(deps));
  return specs;
}

function makeControlAdapter(
  registry: ControlCommandRegistry,
  handler: BaseControlCommandHandler,
  commandName: string,
  helpText: string,
): CommandSpec {
  const owner = registry.commandOwner(commandName);
  const pluginOwner = owner && owner !== "core" ? owner : "";
  return {
    name: commandName,
    category: "control",
    helpText,
    handler: async (ctx: HookContext, args: string): Promise<Msg | null> => {
      const workspace = ctx.workspace as ControlWorkspaceLike | null;
      const request = ctx.request as Record<string, unknown> | null;
      if (workspace === null || workspace === undefined) {
        return textMsg(
          "assistant",
          "**Error**\n\nControl command unavailable (workspace not initialized)",
        );
      }
      let channel: ControlContext["channel"] = null;
      const channelManager = workspace.channelManager as
        | { getChannel?: (id: string) => Promise<ControlContext["channel"]> }
        | undefined;
      if (channelManager && typeof channelManager.getChannel === "function") {
        const channelId = String(request?.["channel"] ?? "console");
        try {
          channel = await channelManager.getChannel(channelId);
        } catch {
          channel = null;
        }
      }
      const fullQuery = args ? `/${commandName} ${args}` : `/${commandName}`;
      const parsedArgs = registry.parseArgs(fullQuery, `/${commandName}`);
      const ctrlCtx: ControlContext = {
        workspace,
        payload: request,
        channel,
        sessionId: ctx.session_id || "",
        userId: request ? String(request["user_id"] ?? "") : "",
        agentId: ctx.agent_id || "",
        args: parsedArgs,
      };
      let text: string;
      try {
        if (
          pluginOwner &&
          (registry.commandOwner(commandName) !== pluginOwner ||
            !registry.iterCommands().includes(handler))
        ) {
          text =
            "**Command unavailable**\n\nPlugin command was replaced or unloaded.";
        } else {
          text = await handler.handle(ctrlCtx);
        }
      } catch (exc) {
        console.error(`Control command failed: /${commandName}`, exc);
        text = `**Command Failed**\n\n${exc instanceof Error ? exc.message : String(exc)}`;
      }
      // Bind approval resolutions to the host-created channel state
      // only when every identity field verifies together.
      const state = request?.["_channel_control_state"];
      const result = ctrlCtx.approvalResolution;
      const isApprovalHandler =
        handler instanceof ApprovalCommandHandler ||
        handler.commandName === "/approve" ||
        handler.commandName === "/deny";
      if (isApprovalHandler && state instanceof ControlCommandState && result) {
        const actor = ApprovalCommandHandler.actorOf(ctrlCtx);
        const b = state.binding;
        if (
          b.channelKey === actor.channel &&
          b.userId === actor.userId &&
          b.sessionId === actor.sessionId &&
          b.rootSessionId === actor.rootSessionId &&
          b.agentId === actor.agentId &&
          (!b.sourceRequestId || b.sourceRequestId === result.requestId)
        ) {
          try {
            state.setResolution(result);
          } catch {
            console.warn("Control confirmation binding invalid");
          }
        }
      }
      return textMsg("assistant", text);
    },
  };
}

export function collectControlCommandSpecs(
  registry: ControlCommandRegistry,
): CommandSpec[] {
  const specs: CommandSpec[] = [];
  const seen = new Set<string>();
  for (const handler of registry.iterCommands()) {
    const name = handler.commandName.replace(/^\/+/, "");
    if (seen.has(name)) continue;
    seen.add(name);
    specs.push(
      makeControlAdapter(registry, handler, name, handler.description ?? ""),
    );
  }
  return specs;
}

export function registerDefaultControlCommands(
  registry: ControlCommandRegistry,
  handlers: BaseControlCommandHandler[],
): void {
  for (const handler of handlers) registry.registerCommand(handler);
}
