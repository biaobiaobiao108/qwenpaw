import { existsSync } from "node:fs";
import { join } from "node:path";
import { expandHome } from "../config/agent-config.ts";
import {
  getAgentStatsSummary,
  getGlobalLlmToolByDate,
  shiftDate,
} from "../agent-stats/service.ts";
import { TokenUsageStore, tokenUsagePath } from "../token-usage/store.ts";
import {
  jsonResponse as json,
  profilesOf,
  resolveAgent,
  rootConfig,
} from "./feature-routes.ts";
export interface AgentStatsRouteDeps {
  workingDir?: string;
  tokenUsageStore?: TokenUsageStore;
}
function parseDate(value: string | null): string | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const d = new Date(value + "T00:00:00Z");
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10) === value ? value : null;
}
function localToday(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}
function resolvedRange(url: URL): [string, string] {
  let end = parseDate(url.searchParams.get("end_date")) ?? localToday();
  let start =
    parseDate(url.searchParams.get("start_date")) ?? shiftDate(end, -30);
  if (start > end) [start, end] = [end, start];
  return [start, end];
}
export async function handleAgentStatsRoute(
  req: Request,
  deps: AgentStatsRouteDeps,
  pathname: string,
): Promise<Response | null> {
  const workingDir = deps.workingDir;
  if (!workingDir) return null;
  if (!pathname.startsWith("/api/agent-stats")) return null;
  const url = new URL(req.url);
  const [start, end] = resolvedRange(url);
  if (pathname === "/api/agent-stats" && req.method === "GET") {
    const resolved = await resolveAgent(req, workingDir);
    if (resolved instanceof Response) return resolved;
    const workspaceDir =
      typeof resolved.profile.workspace_dir === "string"
        ? expandHome(resolved.profile.workspace_dir)
        : "";
    const backend =
      typeof resolved.profile.backend === "string" && resolved.profile.backend
        ? resolved.profile.backend
        : "qwenpaw";
    const store =
      deps.tokenUsageStore ?? new TokenUsageStore(tokenUsagePath(workingDir));
    return json(
      getAgentStatsSummary(workspaceDir, start, end, {
        backend,
        tokenUsageStore: store,
      }),
    );
  }
  if (pathname === "/api/agent-stats/llm-tool-trend" && req.method === "GET") {
    const root = await rootConfig(workingDir);
    const dirs: string[] = [];
    for (const profile of Object.values(profilesOf(root))) {
      if (typeof profile.workspace_dir !== "string") continue;
      const workspaceDir = expandHome(profile.workspace_dir);
      if (
        existsSync(workspaceDir) &&
        existsSync(join(workspaceDir, "agent.json"))
      ) {
        dirs.push(workspaceDir);
      }
    }
    return json(getGlobalLlmToolByDate(dirs, start, end));
  }
  return null;
}
