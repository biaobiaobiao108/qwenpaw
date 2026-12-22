// Port of app/routers/loops.py: loop discovery, gate catalog, and
// custom mode persistence APIs under /api/loops.
import { compileLoopMode } from "../loop/compiler.ts";
import { getGateCatalog } from "../loop/catalog.ts";
import type { HookContext } from "../runtime/hooks.ts";
import {
  buildLoopCatalog,
  serializeLoopModeInfo,
  type LoopModeInfo,
} from "../modes/catalog.ts";
import type {
  ModeWorkspace,
  WorkspacePlugins,
} from "../modes/workspace-plugins.ts";
import {
  loopConfigFromProfile,
  normalizeCustomLoopModeName,
  parseCustomLoopModeConfig,
  serializeCustomLoopModeConfig,
  type CustomLoopModeConfig,
} from "../modes/loop-config.ts";
import { currentSessionId } from "../runtime/turn-context.ts";
import {
  jsonResponse as json,
  readJsonBody,
  resolveAgent,
} from "./feature-routes.ts";

export interface LoopsWorkspaceInfo {
  agentId: string;
  workspaceDir: string;
  plugins: WorkspacePlugins;
  profile: Record<string, unknown>;
}

export interface LoopsRouteDeps {
  workingDir: string;
  pluginsFor: (
    agentId: string,
    workspaceDir: string,
    profile: Record<string, unknown>,
  ) => WorkspacePlugins;
  saveCustomModes: (
    agentId: string,
    modes: CustomLoopModeConfig[],
  ) => Promise<void>;
  onModesChanged?: (agentId: string) => void;
  getChat?: (
    agentId: string,
    chatId: string,
  ) => Promise<{
    id: string;
    sessionId: string;
    userId: string;
    channel: string;
  } | null>;
  getRunStatus?: (agentId: string, chatId: string) => Promise<string>;
  getSessionStateDict?: (
    agentId: string,
    sessionId: string,
    userId: string,
    channel: string,
  ) => Promise<Record<string, unknown> | null>;
}

function detail(message: string, status: number): Response {
  return json({ detail: message }, status);
}

async function workspaceFor(
  req: Request,
  deps: LoopsRouteDeps,
): Promise<LoopsWorkspaceInfo | Response> {
  const resolved = await resolveAgent(req, deps.workingDir);
  if (resolved instanceof Response) return resolved;
  const profile = resolved.profile as unknown as Record<string, unknown>;
  const workspaceDir =
    typeof profile["workspace_dir"] === "string"
      ? (profile["workspace_dir"] as string)
      : "";
  const plugins = deps.pluginsFor(resolved.agentId, workspaceDir, profile);
  return {
    agentId: resolved.agentId,
    workspaceDir,
    plugins,
    profile,
  };
}

function asModeWorkspace(info: LoopsWorkspaceInfo): ModeWorkspace {
  return {
    plugins: info.plugins,
    config: { loopConfig: loopConfigFromProfile(info.profile) },
    agent_id: info.agentId,
    workspace_dir: info.workspaceDir,
  };
}

function uniqueValue(
  base: string,
  existing: Set<string>,
  opts: { maxLength: number; normalize?: (v: string) => string },
): string {
  const normalize = opts.normalize ?? ((v: string) => v);
  let candidate = base.slice(0, opts.maxLength);
  let suffix = 2;
  while (existing.has(normalize(candidate))) {
    const suffixText = `-${suffix}`;
    candidate = `${base.slice(0, opts.maxLength - suffixText.length)}${suffixText}`;
    suffix += 1;
  }
  return candidate;
}

function findModeIndex(modes: CustomLoopModeConfig[], modeId: string): number {
  return modes.findIndex((m) => m.id === modeId);
}

function validateMode(
  mode: CustomLoopModeConfig,
  info: LoopsWorkspaceInfo,
  otherModes: CustomLoopModeConfig[],
  ignoredSlashCommand?: string,
): Response | null {
  try {
    compileLoopMode(mode);
  } catch (err) {
    return detail(err instanceof Error ? err.message : String(err), 422);
  }
  if (otherModes.some((item) => item.slash_command === mode.slash_command)) {
    return detail("Slash command exists", 409);
  }
  const normalizedName = normalizeCustomLoopModeName(mode.name);
  if (
    otherModes.some(
      (item) => normalizeCustomLoopModeName(item.name) === normalizedName,
    )
  ) {
    return detail("Mode name exists", 409);
  }
  const registered = new Set(info.plugins.slashCommandRegistry.names());
  if (ignoredSlashCommand !== undefined) {
    registered.delete(ignoredSlashCommand);
  }
  if (registered.has(mode.slash_command)) {
    return detail("Slash command exists", 409);
  }
  return null;
}

async function persistModes(
  deps: LoopsRouteDeps,
  info: LoopsWorkspaceInfo,
  modes: CustomLoopModeConfig[],
): Promise<void> {
  await deps.saveCustomModes(info.agentId, modes);
  deps.onModesChanged?.(info.agentId);
}

function sessionContextState(
  savedState: Record<string, unknown> | null,
): [Record<string, unknown>, Record<string, unknown>] {
  let agentState: Record<string, unknown> = savedState ?? {};
  const nested = agentState["agent"];
  if (typeof nested === "object" && nested !== null && !Array.isArray(nested)) {
    agentState = nested as Record<string, unknown>;
  }
  const modeState = agentState["mode_state"];
  return [
    agentState,
    typeof modeState === "object" &&
    modeState !== null &&
    !Array.isArray(modeState)
      ? (modeState as Record<string, unknown>)
      : {},
  ];
}

export async function handleLoopsRoute(
  req: Request,
  deps: LoopsRouteDeps,
  pathname: string,
): Promise<Response | null> {
  const method = req.method;

  if (pathname === "/api/loops/gates/catalog" && method === "GET") {
    return json(getGateCatalog().describe());
  }

  if (pathname === "/api/loops" && method === "GET") {
    const info = await workspaceFor(req, deps);
    if (info instanceof Response) return info;
    const [catalog] = buildLoopCatalog(asModeWorkspace(info));
    return json(catalog.map(serializeLoopModeInfo));
  }

  if (pathname === "/api/loops/status" && method === "GET") {
    const info = await workspaceFor(req, deps);
    if (info instanceof Response) return info;
    const url = new URL(req.url);
    let sessionId = url.searchParams.get("session_id") ?? "";
    const chatId = url.searchParams.get("chat_id") ?? "";
    let sessionState: Record<string, unknown> | null = null;
    let executionPhase: "running" | "awaiting_user" = "awaiting_user";
    if (chatId) {
      const chat = (await deps.getChat?.(info.agentId, chatId)) ?? null;
      if (chat === null && !sessionId) {
        return detail("Chat not found", 404);
      }
      if (chat !== null) {
        sessionId = chat.sessionId;
        const runStatus =
          (await deps.getRunStatus?.(info.agentId, chat.id)) ?? "";
        if (runStatus === "running") executionPhase = "running";
        sessionState =
          (await deps.getSessionStateDict?.(
            info.agentId,
            chat.sessionId,
            chat.userId,
            chat.channel,
          )) ?? null;
      }
    }
    if (!sessionId) {
      return json({ state: "idle", mode: null });
    }
    const workspace = asModeWorkspace(info);
    const [catalog, runtimeModes] = buildLoopCatalog(workspace);
    const byId = new Map(catalog.map((m) => [m.id, m]));
    const [agentState, modeState] = sessionContextState(sessionState);
    const ctx = {
      session_id: sessionId,
      session_state: agentState,
      mode_state: modeState,
      workspace,
      agent_config: info.profile,
      agent: null,
    } as unknown as HookContext;
    const active: LoopModeInfo[] = [];
    await currentSessionId.run(sessionId, async () => {
      for (const mode of info.plugins.modes) {
        const descriptorId = runtimeModes[mode.name];
        if (descriptorId === undefined || descriptorId === "default") continue;
        try {
          if (mode.isActive(ctx)) {
            const descriptor = byId.get(descriptorId);
            if (descriptor) active.push(descriptor);
          }
        } catch (err) {
          console.warn(`Failed to inspect loop mode '${mode.name}'`, err);
        }
      }
    });
    if (active.length === 0) {
      return json({ state: "idle", mode: null });
    }
    if (active.length > 1) {
      console.warn(
        `Multiple loop modes active for session '${sessionId}': ${active.map((m) => m.id).join(", ")}`,
      );
    }
    return json({
      state: executionPhase,
      mode: serializeLoopModeInfo(active[0]!),
    });
  }

  if (pathname === "/api/loops/custom" && method === "GET") {
    const info = await workspaceFor(req, deps);
    if (info instanceof Response) return info;
    const modes = loopConfigFromProfile(info.profile).customModes;
    return json(modes.map(serializeCustomLoopModeConfig));
  }

  if (pathname === "/api/loops/custom" && method === "POST") {
    const info = await workspaceFor(req, deps);
    if (info instanceof Response) return info;
    let mode: CustomLoopModeConfig;
    try {
      mode = parseCustomLoopModeConfig(await readJsonBody(req));
    } catch (err) {
      return detail(err instanceof Error ? err.message : String(err), 422);
    }
    const modes = [...loopConfigFromProfile(info.profile).customModes];
    if (modes.some((item) => item.id === mode.id)) {
      return detail("Mode ID already exists", 409);
    }
    const invalid = validateMode(mode, info, modes);
    if (invalid) return invalid;
    modes.push(mode);
    await persistModes(deps, info, modes);
    return json(serializeCustomLoopModeConfig(mode), 201);
  }

  const customMatch = pathname.match(
    /^\/api\/loops\/custom\/([^/]+)(\/duplicate)?$/,
  );
  if (customMatch) {
    const modeId = decodeURIComponent(customMatch[1]!);
    const isDuplicate = customMatch[2] !== undefined;
    const info = await workspaceFor(req, deps);
    if (info instanceof Response) return info;
    const modes = [...loopConfigFromProfile(info.profile).customModes];
    const index = findModeIndex(modes, modeId);

    if (isDuplicate && method === "POST") {
      if (index === -1) return detail("Custom mode not found", 404);
      const source = modes[index]!;
      const payload = serializeCustomLoopModeConfig(source) as Record<
        string,
        unknown
      >;
      payload["id"] = uniqueValue(
        `${source.id}-copy`,
        new Set(modes.map((m) => m.id)),
        { maxLength: 64 },
      );
      payload["name"] = uniqueValue(
        `${source.name} Copy`,
        new Set(modes.map((m) => normalizeCustomLoopModeName(m.name))),
        { maxLength: 80, normalize: normalizeCustomLoopModeName },
      );
      payload["slash_command"] = uniqueValue(
        `${source.slash_command}-copy`,
        new Set(modes.map((m) => m.slash_command)),
        { maxLength: 64 },
      );
      payload["enabled"] = source.gates.some((g) => g.enabled);
      let copy: CustomLoopModeConfig;
      try {
        copy = parseCustomLoopModeConfig(payload);
      } catch (err) {
        return detail(err instanceof Error ? err.message : String(err), 422);
      }
      const invalidCopy = validateMode(copy, info, modes);
      if (invalidCopy) return invalidCopy;
      modes.push(copy);
      await persistModes(deps, info, modes);
      return json(serializeCustomLoopModeConfig(copy), 201);
    }

    if (method === "PUT") {
      let mode: CustomLoopModeConfig;
      try {
        mode = parseCustomLoopModeConfig(await readJsonBody(req));
      } catch (err) {
        return detail(err instanceof Error ? err.message : String(err), 422);
      }
      if (mode.id !== modeId) {
        return detail("Mode ID cannot change", 422);
      }
      if (index === -1) return detail("Custom mode not found", 404);
      const others = modes.filter((item) => item.id !== modeId);
      const invalid = validateMode(
        mode,
        info,
        others,
        modes[index]!.slash_command,
      );
      if (invalid) return invalid;
      modes[index] = mode;
      await persistModes(deps, info, modes);
      return json(serializeCustomLoopModeConfig(mode));
    }

    if (method === "DELETE") {
      if (index === -1) return detail("Custom mode not found", 404);
      modes.splice(index, 1);
      await persistModes(deps, info, modes);
      return new Response(null, { status: 204 });
    }
    return null;
  }

  return null;
}
