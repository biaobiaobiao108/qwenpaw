import { existsSync } from "node:fs";
import { dirname, join, resolve as pathJoin } from "node:path";
import { packageJsonVersion, resourceRoot } from "../config/resource-root.ts";
import type { HealthState } from "../health.ts";

export function createHealthState(
  listLoadedAgents: () => string[] = () => [],
): HealthState {
  return {
    startupReady: false,
    startedAt: performance.now() / 1000,
    listLoadedAgents,
  };
}

export function defaultStaticDir(): string {
  const envRoot = process.env.CLIENT_ROOT?.trim();
  if (envRoot) return envRoot;
  // resourceRoot is server/src (source) or dist/server (bundle);
  // two levels up is the repo root.
  const repoRoot = dirname(dirname(resourceRoot()));
  const distClient = join(repoRoot, "dist", "client");
  if (existsSync(join(distClient, "index.html"))) return distClient;
  return join(repoRoot, "console", "dist");
}

export function expandHomePath(path: string): string {
  if (path === "~") return process.env.HOME ?? path;
  if (path.startsWith("~/"))
    return pathJoin(process.env.HOME ?? "~", path.slice(2));
  return path;
}

export function serverVersion(): string {
  return packageJsonVersion() ?? "2.3.2b1";
}
