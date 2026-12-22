#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { startServer } from "../app/start.ts";
import {
  configPath,
  defaultRootConfig,
  resolveWorkingDir,
  saveRootConfig,
} from "../config/root-config.ts";

// TypeScript CLI entry. The terminal TUI was deleted in the Bun
// migration: bare invocation prints help, `app` starts the server.
// Remaining Python subcommands (agents/channels/skills/...) gain TS
// implementations incrementally behind this parser.

const HELP = `QwenPaw CLI

Usage:
  qwenpaw app [--host <host>] [--port <port>]   Start the server
  qwenpaw init [--defaults] [--accept-security] [--force]
                                                Create config.json if missing
  qwenpaw --help                                Show this help

Environment:
  QWENPAW_HOST            Bind host (default 127.0.0.1)
  QWENPAW_PORT            Bind port (default 8088)
  QWENPAW_WORKING_DIR     Working directory (default ~/.qwenpaw)
`;

export async function main(argv: string[]): Promise<number> {
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
    console.log(HELP);
    return 0;
  }
  if (argv[0] === "--version" || argv[0] === "-V") {
    console.log("qwenpaw-server (typescript)");
    return 0;
  }
  if (argv[0] === "init") {
    const { values } = parseArgs({
      args: argv.slice(1),
      options: {
        defaults: { type: "boolean", default: false },
        "accept-security": { type: "boolean", default: false },
        force: { type: "boolean", default: false },
      },
      allowPositionals: false,
    });
    // Docker entrypoint passes --defaults --accept-security: no
    // interactive prompts in that mode. Interactive init is not
    // implemented; the defaults file is what the server boots from.
    const workingDir = resolveWorkingDir();
    const path = configPath(workingDir);
    const file = Bun.file(path);
    if ((await file.exists()) && !values.force) {
      console.log(`Config already exists: ${path}`);
      return 0;
    }
    await saveRootConfig(path, defaultRootConfig(workingDir));
    console.log(`Initialized config: ${path}`);
    return 0;
  }
  if (argv[0] === "app") {
    const { values } = parseArgs({
      args: argv.slice(1),
      options: {
        host: {
          type: "string",
          default: process.env.QWENPAW_HOST ?? "127.0.0.1",
        },
        port: { type: "string", default: process.env.QWENPAW_PORT ?? "8088" },
      },
      allowPositionals: false,
    });
    const { server, closePlatformConnection } = startServer({
      hostname: values.host,
      port: Number(values.port),
    });
    await new Promise<void>((resolve) => {
      const stop = () => {
        void closePlatformConnection().catch(() => undefined);
        server.stop(true);
        resolve();
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
    });
    return 0;
  }
  console.error(`Unknown command: ${argv[0]}\n\n${HELP}`);
  return 1;
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
