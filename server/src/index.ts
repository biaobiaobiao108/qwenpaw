import { startServer, type StartOptions } from "./app/start.ts";
import type { HealthState } from "./health.ts";

let readyHealth: HealthState | null = null;

const started = startServer();
readyHealth = started.health;
export const server = started.server;

const stopPlatform = () => {
  void started.closePlatformConnection().catch(() => undefined);
};
process.once("SIGINT", stopPlatform);
process.once("SIGTERM", stopPlatform);

export function markReady(agents: string[]): void {
  if (readyHealth) {
    readyHealth.listLoadedAgents = () => agents;
    readyHealth.startupReady = true;
  }
}

export type { StartOptions };
