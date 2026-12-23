// Entry point: run the qwenpawmail MCP server over stdio. The server
// starts even without credentials so create_mailbox can be used for
// registration guidance; credential-requiring tools return a friendly
// error when invoked without valid configuration.
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createMailMcpServer } from "./server.ts";

const handle = serveStdio(() => createMailMcpServer(), {
  legacy: "reject",
});

function shutdown(): void {
  void handle.close().finally(() => process.exit(0));
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
