import { startServer, type StartOptions } from "./app/start.ts";
import type { HealthState } from "./health.ts";

let readyHealth: HealthState | null = null;

const started = startServer();
readyHealth = started.health;
export const server = started.server;

const stopBackground = () => {
  void started.closeBackground().catch(() => undefined);
};
process.once("SIGINT", stopBackground);
process.once("SIGTERM", stopBackground);

export function markReady(agents: string[]): void {
  if (readyHealth) {
    readyHealth.listLoadedAgents = () => agents;
    readyHealth.startupReady = true;
  }
}

export type { StartOptions };
