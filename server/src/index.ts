import { startServer, type StartOptions } from "./app/start.ts";

const started = startServer();
export const server = started.server;

const stopBackground = () => {
  void started.closeBackground().catch(() => undefined);
};
process.once("SIGINT", stopBackground);
process.once("SIGTERM", stopBackground);

export type { StartOptions };
