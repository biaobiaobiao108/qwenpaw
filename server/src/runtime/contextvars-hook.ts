// Port of hooks/request_setup/contextvars_hook.py. Python seeds
// ambient ContextVars; in TS the same facts travel on
// ctx.extras and the builder consumes the resolved project dirs
// when constructing the tool context. Project-dir resolution is
// the single resolver: fork worktree -> mode pin -> trusted
// request override -> session list -> agent default -> workspace.
import { existsSync, statSync } from "node:fs";
import {
  HookBase,
  HookAction,
  continueResult,
  type HookContext,
  type HookResult,
} from "./hooks.ts";
import { Phase } from "./phases.ts";
import {
  SOURCE_INHERITED,
  SOURCE_SESSION,
  agentProjectDirsFromConfig,
  isWorkspaceFallback,
  normalizeProjectDirList,
  primaryOf,
  resolveEffectiveProjectDirs,
  sessionProjectDirsRawFromMeta,
  type ResolvedProjectDirs,
} from "../services/project-directory.ts";
import type { Msg } from "../agentscope/message.ts";
import { textMsg } from "../agentscope/message.ts";

type JsonRecord = Record<string, unknown>;

export class SessionProjectDirsUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionProjectDirsUnavailable";
  }
}

export interface AgentContextConfigLike {
  projectDir?: string | null | undefined;
  projectDirs?: unknown;
  recentMaxBytes?: number | null | undefined;
  shellCommandTimeout?: number | string | null | undefined;
  shellCommandExecutable?: string | null | undefined;
}

export interface ContextVarsSetupSeams {
  // Agent config facts resolved ahead of dispatch (profile running
  // config). Null return means "no config readable": tools then see
  // defaults, mirroring Python's logged warning path.
  loadAgentContext?: (
    agentId: string,
  ) => Promise<AgentContextConfigLike | null>;
  // Persisted per-chat override, unnormalized. Return null when
  // there is legitimately no override; throw
  // SessionProjectDirsUnavailable when the read itself failed.
  sessionProjectDirs?: (args: {
    sessionId: string;
    channel: string;
    userId: string | null;
  }) => Promise<unknown[] | null>;
  // Fork worktree validation (fork slice). Absent: no fork dir until
  // the request carries one the resolver in the fork slice accepts.
  resolveForkProjectDir?: (
    raw: unknown,
    workspaceDir: string,
    allowedDirs: string[],
  ) => string | null;
  // Mission loop config read (modes slice). Absent: no mode pin.
  readModeConfig?: (loopDir: string) => JsonRecord | null;
  // Mail F1 registry deactivation (mail monitor slice seam).
  deactivateF1ForSession?: (sessionId: string) => void;
}

export const ACP_PROJECT_DIR_META_KEY = "qwenpaw.project_dir";

export function backgroundTaskId(requestContext: unknown): string | null {
  if (typeof requestContext !== "object" || requestContext === null) {
    return null;
  }
  const taskId = (requestContext as JsonRecord)["_background_task_id"];
  if (typeof taskId !== "string") return null;
  const trimmed = taskId.trim();
  return trimmed || null;
}

function asRecord(value: unknown): JsonRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

function entryPathStrings(entries: unknown): string[] {
  if (!Array.isArray(entries)) return [];
  const paths: string[] = [];
  for (const entry of entries) {
    let raw: unknown = entry;
    if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
      raw = (entry as JsonRecord)["path"];
    } else if (Array.isArray(entry)) {
      raw = entry.length > 0 ? entry[0] : null;
    }
    if (typeof raw === "string" && raw.trim()) paths.push(raw);
  }
  return paths;
}

export function trustedRequestProjectDir(
  requestContext: JsonRecord,
): string | null {
  const acp = requestContext[ACP_PROJECT_DIR_META_KEY];
  if (typeof acp === "string" && acp.trim()) return acp.trim();
  const value = requestContext["project_dir"];
  if (typeof value === "string" && value.trim()) return value.trim();
  return null;
}

function validatedDirEntries(
  raw: unknown[],
  kind: string,
): Array<{ path: string; label: string | null }> | null {
  const entries: Array<{ path: string; label: string | null }> = [];
  for (const { path, label } of normalizeProjectDirList(raw)) {
    let isDir!: boolean;
    try {
      isDir = existsSync(path) && statSync(path).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) {
      console.warn(
        `Ignoring ${kind} project dir that is not a directory: ${path}`,
      );
      continue;
    }
    entries.push({ path, label });
  }
  return entries.length > 0 ? entries : null;
}

function inheritedProjectDirs(
  requestContext: JsonRecord,
): Array<{ path: string; label: string | null }> | null {
  const raw = requestContext["inherited_project_dirs"];
  if (!Array.isArray(raw) || raw.length === 0) return null;
  return validatedDirEntries(raw, "inherited");
}

function pendingProjectDirs(
  requestContext: JsonRecord,
): Array<{ path: string; label: string | null }> | null {
  let raw: unknown[] | null = null;
  const pendingList = requestContext["session_project_dirs"];
  if (Array.isArray(pendingList) && pendingList.length > 0) {
    raw = pendingList;
  } else {
    const pendingSingle = requestContext["session_project_dir"];
    if (typeof pendingSingle === "string" && pendingSingle.trim()) {
      raw = [pendingSingle];
    }
  }
  if (raw === null) return null;
  return validatedDirEntries(raw, "pending");
}

export interface ResolvedTurnExtras {
  dirs: Array<{
    path: string;
    label: string | null;
    exists: boolean;
    key: string;
  }>;
  primaryPath: string;
  source: string;
  isWorkspaceFallback: boolean;
}

export const PROJECT_DIRS_RESOLVED_KEY = "project_dirs_resolved";

interface ResolveTurnArgs {
  workspaceDir: string;
  agentProjectDir: string | null;
  agentProjectDirs: unknown;
  sessionProjectDirs: unknown[] | null;
  requestContext: JsonRecord | null;
  missionLoopDir: string | null;
  seams: ContextVarsSetupSeams;
}

export function resolveTurnProjectDirs(
  args: ResolveTurnArgs,
): ResolvedProjectDirs | null {
  let sessionProjectDirs: unknown[] | null = args.sessionProjectDirs;
  let inherited = false;
  const requestContext = args.requestContext;
  let forkDir: string | null = null;
  let requestOverride: string | null = null;
  if (requestContext) {
    const allowedDirs: string[] = [];
    const agentEntries = args.agentProjectDirs;
    if (Array.isArray(agentEntries) && agentEntries.length > 0) {
      allowedDirs.push(...entryPathStrings(agentEntries));
    } else if (args.agentProjectDir) {
      allowedDirs.push(args.agentProjectDir);
    }
    allowedDirs.push(...entryPathStrings(sessionProjectDirs));
    if (args.seams.resolveForkProjectDir) {
      forkDir = args.seams.resolveForkProjectDir(
        requestContext["fork_project_dir"],
        args.workspaceDir,
        allowedDirs,
      );
    }
    requestOverride = trustedRequestProjectDir(requestContext);
    if (sessionProjectDirs === null) {
      const inheritedDirs = inheritedProjectDirs(requestContext);
      if (inheritedDirs !== null) {
        sessionProjectDirs = inheritedDirs;
        inherited = true;
      } else {
        sessionProjectDirs = pendingProjectDirs(requestContext);
      }
    }
  }
  let modeOverride: unknown = undefined;
  if (args.missionLoopDir && args.seams.readModeConfig) {
    const missionConfig = args.seams.readModeConfig(args.missionLoopDir);
    if (missionConfig) {
      const pinned = missionConfig["source_project_dirs"];
      if (Array.isArray(pinned) && pinned.length > 0) {
        modeOverride = pinned;
      } else {
        const value = missionConfig["source_project_dir"];
        if (typeof value === "string" && value) modeOverride = [value];
      }
    }
  }
  let resolved: ResolvedProjectDirs;
  try {
    resolved = resolveEffectiveProjectDirs({
      workspaceDir: args.workspaceDir,
      agentProjectDir: args.agentProjectDir,
      agentProjectDirs: args.agentProjectDirs,
      sessionProjectDirs: sessionProjectDirs ?? undefined,
      requestOverride: requestOverride ?? undefined,
      modeOverride,
      forkProjectDir: forkDir ?? undefined,
    });
  } catch {
    console.warn("contextvars_setup: could not resolve project dirs");
    return null;
  }
  if (inherited && resolved.source === SOURCE_SESSION) {
    resolved = { ...resolved, source: SOURCE_INHERITED };
  }
  const primary = primaryOf(resolved);
  if (!primary.exists && !isWorkspaceFallback(resolved)) {
    console.warn(
      `Effective primary project dir does not exist: ${primary.path} (source=${resolved.source})`,
    );
  }
  console.debug(
    `contextvars_setup: project dirs resolved source=${resolved.source} dirs=${JSON.stringify(resolved.dirs.map((d) => d.path))}`,
  );
  return resolved;
}

export function projectDirsUnavailableMsg(): Msg {
  const msg = textMsg(
    "system",
    "This chat's project directories could not be read, so the turn was stopped rather than run somewhere else. Retry in a moment; if it keeps failing, re-pick the directories for this chat.",
    "system",
  );
  return msg;
}

export class ContextVarsSetupHook extends HookBase {
  private readonly seams: ContextVarsSetupSeams;
  constructor(seams: ContextVarsSetupSeams = {}) {
    super({
      phase: Phase.PreDispatch,
      name: "contextvars_setup",
      priority: 10,
    });
    this.seams = seams;
  }

  async run(ctx: HookContext): Promise<HookResult> {
    const request = ctx.request as JsonRecord;
    const requestContextRaw = request["request_context"];
    const requestContext = asRecord(requestContextRaw);
    ctx.extras["current_agent_id"] = ctx.agent_id || "default";
    ctx.extras["current_session_id"] = ctx.session_id || "";
    ctx.extras["current_root_session_id"] =
      ctx.root_session_id || ctx.session_id || "";
    ctx.extras["computer_use_turn_id"] = crypto.randomUUID().replace(/-/g, "");
    ctx.extras["current_user_id"] = request["user_id"] ?? null;
    ctx.extras["current_channel"] = request["channel"] ?? null;
    ctx.extras["current_task_id"] = backgroundTaskId(requestContextRaw);

    let approvalRoute: JsonRecord;
    if (requestContext && requestContext["_spawn_subagent"]) {
      approvalRoute = {
        root_session_id: requestContext["root_session_id"],
        user_id: requestContext["user_id"],
        channel: requestContext["channel"],
        channel_meta: requestContext["channel_meta"],
      };
    } else {
      approvalRoute = {
        root_session_id: ctx.root_session_id || ctx.session_id || "",
        user_id: request["user_id"] ?? "",
        channel: request["channel"] ?? "",
        channel_meta: request["channel_meta"] ?? null,
      };
    }
    if (requestContext && requestContext["approval_level"]) {
      approvalRoute["approval_level"] = requestContext["approval_level"];
    }
    ctx.extras["current_approval_route"] = approvalRoute;

    let agentProjectDir: string | null = null;
    let agentProjectDirs: unknown = undefined;
    if (this.seams.loadAgentContext) {
      try {
        const cfg = await this.seams.loadAgentContext(ctx.agent_id);
        if (cfg) {
          ctx.extras["current_recent_max_bytes"] = cfg.recentMaxBytes ?? null;
          ctx.extras["current_shell_command_timeout"] =
            cfg.shellCommandTimeout ?? null;
          ctx.extras["current_shell_command_executable"] =
            cfg.shellCommandExecutable ?? null;
          agentProjectDir = cfg.projectDir ?? null;
          const dirs = agentProjectDirsFromConfig({
            project_dirs: cfg.projectDirs,
            project_dir: cfg.projectDir,
          });
          agentProjectDirs = dirs.length > 0 ? dirs : undefined;
        }
      } catch (exc) {
        console.warn(
          `contextvars_setup: config-derived vars failed; tools may see defaults: ${exc instanceof Error ? exc.message : String(exc)}`,
        );
      }
    }

    const workspaceDir = ctx.workspace_dir ?? "";
    ctx.extras["current_workspace_dir"] = workspaceDir;

    let sessionDirs: unknown[] | null = null;
    if (this.seams.sessionProjectDirs && ctx.session_id) {
      const channel =
        (typeof request["channel"] === "string" && request["channel"]) ||
        "console";
      const userId =
        typeof request["user_id"] === "string" ? request["user_id"] : null;
      try {
        sessionDirs = await this.seams.sessionProjectDirs({
          sessionId: ctx.session_id,
          channel,
          userId,
        });
      } catch (exc) {
        if (exc instanceof SessionProjectDirsUnavailable) {
          console.warn(
            `contextvars_setup: session project dirs unreadable; refusing to run the turn in a different directory: ${exc.message}`,
          );
          return {
            action: HookAction.ShortCircuit,
            payload: projectDirsUnavailableMsg(),
          };
        }
        throw exc;
      }
    }

    // Mission pin: only the loop dir path is read here (mode_state);
    // the config read itself is a seam concern.
    const modeState = asRecord(ctx.mode_state["mission"]);
    let missionLoopDir: string | null = null;
    if (modeState && modeState["active"]) {
      const loopDir = modeState["loop_dir"];
      if (typeof loopDir === "string" && loopDir) missionLoopDir = loopDir;
    }

    const resolved = resolveTurnProjectDirs({
      workspaceDir,
      agentProjectDir,
      agentProjectDirs,
      sessionProjectDirs: sessionDirs,
      requestContext,
      missionLoopDir,
      seams: this.seams,
    });
    if (resolved !== null) {
      const primary = primaryOf(resolved);
      const extrasValue: ResolvedTurnExtras = {
        dirs: resolved.dirs.map((d) => ({
          path: d.path,
          label: d.label,
          exists: d.exists,
          key: d.key,
        })),
        primaryPath: primary.path,
        source: resolved.source,
        isWorkspaceFallback: isWorkspaceFallback(resolved),
      };
      ctx.extras[PROJECT_DIRS_RESOLVED_KEY] = extrasValue;
      ctx.extras["current_project_dirs"] = extrasValue.dirs;
      ctx.extras["current_project_dir"] = primary.path;
      ctx.extras["current_project_dir_source"] = resolved.source;
    }
    return continueResult();
  }
}

export class MailF1CleanupHook extends HookBase {
  private readonly deactivate: ((sessionId: string) => void) | null;
  constructor(
    opts: {
      deactivateF1ForSession?: ((sessionId: string) => void) | null;
    } = {},
  ) {
    super({ phase: Phase.Finally, name: "mail_f1_cleanup", priority: 30 });
    this.deactivate = opts.deactivateF1ForSession ?? null;
  }
  async run(ctx: HookContext): Promise<HookResult> {
    if (this.deactivate) this.deactivate(ctx.session_id || "");
    return continueResult();
  }
}

// Re-exported for callers that read chat meta directly.
export { sessionProjectDirsRawFromMeta };
export type { ResolvedProjectDirs };
