// Entry point: run the qwenpawmail MCP server over stdio. The server
// starts even without credentials so create_mailbox can be used for
// registration guidance; credential-requiring tools return a friendly
// error when invoked without valid configuration.
import { createMailServer, serveStdio } from "./server.ts";

function shutdown(): void {
  process.exit(0);
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

await serveStdio(createMailServer());
