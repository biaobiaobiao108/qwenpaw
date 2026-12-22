// Port of backup/orchestration.py. Trust validation runs before
// any agent is stopped; stopped agents preload in the background
// after the restore gate releases. All agent-runtime hooks are
// optional because the TS runtime hosts no live agents yet.
import { expandHome } from "../config/agent-config.ts";
import { configPath, loadRootConfig } from "../config/root-config.ts";
import type { BackupMeta, RestoreBackupRequest } from "./models.ts";
import {
  preflightRestore,
  restoreBackup,
  type RestoreDeps,
} from "./restore.ts";
import { getBackup } from "./storage.ts";
export interface RestoreHooks {
  stopAgent?: (agentId: string) => Promise<boolean>;
  stopBrowsers?: (workspaceDirs: string[]) => Promise<void>;
  preloadAgent?: (agentId: string) => Promise<boolean>;
  listRunningAgentIds?: () => string[];
}
export class BackupNotFoundError extends Error {
  constructor(backupId: string) {
    super(`Backup not found: ${backupId}`);
    this.name = "BackupNotFoundError";
  }
}
async function workspaceDirsForAgents(
  workingDir: string,
  agentIds: string[],
): Promise<string[]> {
  const root = await loadRootConfig(configPath(workingDir));
  const profiles = root.agents.profiles as Record<
    string,
    { workspace_dir?: string }
  >;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const aid of agentIds) {
    const ref = profiles[aid];
    const dir = ref?.workspace_dir;
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    out.push(expandHome(dir));
  }
  return out;
}
export async function executeRestore(opts: {
  deps: RestoreDeps;
  backupId: string;
  req: RestoreBackupRequest;
  hooks?: RestoreHooks;
}): Promise<BackupMeta> {
  const detail = await getBackup(opts.deps.backupDir, opts.backupId);
  if (!detail) throw new BackupNotFoundError(opts.backupId);
  await preflightRestore({
    deps: opts.deps,
    backupId: opts.backupId,
    req: opts.req,
  });
  const req = opts.req;
  const affectedAgents = req.include_agents
    ? Object.keys(detail.workspace_stats).filter((aid) =>
        req.agent_ids.includes(aid),
      )
    : [];
  let agentsToStop = [...affectedAgents];
  const stoppedAgents: string[] = [];
  const blockAll = Boolean(req.include_secrets || req.include_skill_pool);
  const hooks = opts.hooks ?? {};
  try {
    if (blockAll && hooks.listRunningAgentIds) {
      const running = hooks.listRunningAgentIds();
      const extra = running.filter((aid) => !agentsToStop.includes(aid));
      if (extra.length > 0) agentsToStop = [...agentsToStop, ...extra];
    }
    if (hooks.stopAgent) {
      for (const aid of agentsToStop) {
        stoppedAgents.push(aid);
        await hooks.stopAgent(aid);
      }
    }
    if (affectedAgents.length > 0 && hooks.stopBrowsers) {
      const dirs = await workspaceDirsForAgents(
        opts.deps.workingDir,
        agentsToStop,
      );
      await hooks.stopBrowsers(dirs);
    }
    return await restoreBackup({
      deps: opts.deps,
      backupId: opts.backupId,
      req,
    });
  } finally {
    const toPreload = hooks.stopAgent ? stoppedAgents : agentsToStop;
    if (hooks.preloadAgent && toPreload.length > 0) {
      const preload = hooks.preloadAgent;
      void (async () => {
        for (const aid of toPreload) {
          try {
            await preload(aid);
          } catch (exc) {
            console.warn(
              `Background preload failed for '${aid}' after restore: ${String(exc)}`,
            );
          }
        }
      })();
    }
  }
}
