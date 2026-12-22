import { join } from "node:path";
import { buildConsole } from "./bun-build-lib";

const outdir = join(import.meta.dir, "..", "dist");
const mode = process.env.QWENPAW_CONSOLE_MODE ?? "production";
await buildConsole({ outdir, mode });
