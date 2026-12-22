// Port of ResourceGovernor.compile_sandbox_config's mount
// compilation (governance/resource_governor.py) with the
// DEFAULT_SANDBOX_DENY_PATHS table from governance/policy.py.
// User-rule mounts are absent (the governance policy layer is
// not ported), so mounts are workspace + project dirs, all
// read-write, matching Python's always-granted entries.
import { resolve } from "node:path";
import { dirKey } from "../services/project-directory.ts";
import {
  defaultSandboxConfig,
  detectPlatformMode,
  type MountSpec,
  type SandboxConfig,
} from "./config.ts";

export const DEFAULT_SANDBOX_DENY_PATHS: string[] = [
  "~/.ssh",
  "~/.aws",
  "~/.gnupg",
  "~/.kube",
  "~/.config/gcloud",
  "~/.azure",
  "~/.docker/config.json",
  "~/.env",
  "~/.claude",
  "~/Library/Keychains",
  "~/Library/Application Support/Google/Chrome/Default/Login Data",
  "~/Library/Application Support/Firefox/Profiles",
  "~/.git-credentials",
  "~/.gitconfig",
  "~/.terraformrc",
  "~/.vault-token",
  "~/.npmrc",
  "~/.yarnrc",
  "~/.pypirc",
  "~/.config/nix",
  "~/.netrc",
];

export function compileSandboxConfig(args: {
  workspaceDir: string;
  projectDir?: string | null;
  extraProjectDirs?: string[];
  envBlacklist?: string[];
}): SandboxConfig {
  const ws = args.workspaceDir;
  const mounts: MountSpec[] = [{ path: ws, writable: true, executable: true }];
  const seen = new Set([dirKey(ws)]);
  const addMount = (raw: string | null | undefined) => {
    if (!raw) return;
    const key = dirKey(raw);
    if (seen.has(key)) return;
    seen.add(key);
    mounts.push({ path: resolve(raw), writable: true, executable: true });
  };
  addMount(args.projectDir ?? null);
  for (const extra of args.extraProjectDirs ?? []) addMount(extra);
  const envVars: Record<string, string> = {};
  for (const name of args.envBlacklist ?? []) envVars[name] = "";
  return {
    ...defaultSandboxConfig({ mode: detectPlatformMode(), workspaceDir: ws }),
    mounts,
    denyPaths: [...DEFAULT_SANDBOX_DENY_PATHS],
    networkAllow: ["*"],
    timeoutSeconds: 60,
    envVars,
  };
}
