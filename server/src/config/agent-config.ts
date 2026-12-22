import { join } from "node:path";
import {
  configPath,
  defaultRootConfig,
  invalidateRootConfigCache,
  loadRootConfig,
  sanitizeForSave,
  type RootConfig,
} from "./root-config.ts";

// Agent profile config (workspace/agent.json) access, mirroring
// load_agent_config/build_fallback_agent_profile_config in
// src/qwenpaw/config/config.py for the fields the HTTP layer reads.
// The full profile document round-trips opaquely; only summary fields
// are interpreted here.

export interface AgentProfileRef {
  id: string;
  workspace_dir: string;
  enabled?: boolean;
  pinned?: boolean;
  [k: string]: unknown;
}

export interface AgentProfile {
  id: string;
  name: string;
  description: string;
  workspace_dir: string;
  backend: string;
  backend_settings?: Record<string, unknown>;
  active_model?: unknown;
  template_id?: string;
  [k: string]: unknown;
}

export function titleCaseId(id: string): string {
  return id
    .split(/[\s_-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export function fallbackAgentProfile(
  agentId: string,
  workspaceDir: string,
): AgentProfile {
  return {
    id: agentId,
    name: titleCaseId(agentId),
    description: `${agentId} agent`,
    workspace_dir: workspaceDir,
    backend: "qwenpaw",
  };
}

export async function loadAgentProfile(
  workingDir: string,
  agentId: string,
): Promise<{ profile: AgentProfile; root: RootConfig } | null> {
  const root = await loadRootConfig(configPath(workingDir));
  const ref = (root.agents.profiles as Record<string, AgentProfileRef>)[
    agentId
  ];
  if (!ref) return null;
  const workspaceDir = expandHome(ref.workspace_dir);
  const file = Bun.file(join(workspaceDir, "agent.json"));
  if (!(await file.exists())) {
    return { profile: fallbackAgentProfile(agentId, workspaceDir), root };
  }
  const raw = (await file.json()) as AgentProfile;
  return {
    root,
    profile: {
      ...raw,
      id: agentId,
      name:
        typeof raw.name === "string" && raw.name
          ? raw.name
          : titleCaseId(agentId),
      description: typeof raw.description === "string" ? raw.description : "",
      workspace_dir: workspaceDir,
      backend: typeof raw.backend === "string" ? raw.backend : "qwenpaw",
      backend_settings: (raw.backend_settings as Record<string, unknown>) ?? {},
      active_model: raw.active_model ?? null,
      template_id: typeof raw.template_id === "string" ? raw.template_id : "",
    },
  };
}

export function expandHome(path: string): string {
  return path.replace(/^~(?=$|\/)/, process.env.HOME ?? "");
}

export function displayAgentOrder(root: RootConfig): string[] {
  const profiles = root.agents.profiles as Record<string, AgentProfileRef>;
  const order = (root.agents.agent_order as string[] | undefined) ?? [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of [...order, ...Object.keys(profiles)]) {
    if (id in profiles && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

export async function readProfileDescription(
  workspaceDir: string,
): Promise<string> {
  // Mirrors _read_profile_description: PROFILE.md, lines under the
  // "## Identity" / "## 身份" heading until the next heading.
  const file = Bun.file(join(expandHome(workspaceDir), "PROFILE.md"));
  if (!(await file.exists())) return "";
  const text = (await file.text()).trim();
  const lines: string[] = [];
  let inIdentity = false;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("## 身份") || line.startsWith("## Identity")) {
      inIdentity = true;
      continue;
    }
    if (inIdentity) {
      if (line.startsWith("##")) break;
      if (line && !line.startsWith("#")) lines.push(line);
    }
  }
  return lines.length ? lines.join(" ").slice(0, 200) : "";
}

export async function saveRootConfigFile(
  workingDir: string,
  root: RootConfig,
): Promise<void> {
  const path = configPath(workingDir);
  const tmp = `${path}.tmp-${process.pid}`;
  await Bun.write(tmp, JSON.stringify(sanitizeForSave(root), null, 2));
  const { rename } = await import("node:fs/promises");
  await rename(tmp, path);
  invalidateRootConfigCache(path);
}

export async function mutateRootConfig(
  workingDir: string,
  mutate: (root: RootConfig) => void,
): Promise<RootConfig> {
  const root = await loadRootConfig(configPath(workingDir));
  mutate(root);
  await saveRootConfigFile(workingDir, root);
  return root;
}

export { defaultRootConfig };
