// 前端生产构建入口：产物到 dist/client（server 从该目录供静态文件）。
// QWENPAW_CONSOLE_MODE=test 时非生产模式构建（不压缩、无 sourcemap 抑制），
// QWENPAW_SKIP_GATES=1 跳过 Monaco CSS 与首屏体积门禁。
import { join } from "node:path";
import { buildConsole } from "../console/scripts/bun-build-lib";

const root = join(import.meta.dir, "..");
const mode = process.env.QWENPAW_CONSOLE_MODE ?? "production";
await buildConsole({ outdir: join(root, "dist", "client"), mode });

if (process.env.QWENPAW_SKIP_GATES === "1") {
  console.log("Skipped bundle gates (QWENPAW_SKIP_GATES=1).");
  process.exit(0);
}

function gate(script: string, arg: string): void {
  const result = Bun.spawnSync(
    ["bun", "run", join(root, "console/scripts", script), arg],
    { stdout: "inherit", stderr: "inherit" },
  );
  if (result.exitCode !== 0) process.exit(result.exitCode ?? 1);
}

gate("verify-monaco-css.mjs", join(root, "dist/client"));
gate("precompress-assets.mjs", join(root, "dist/client"));
gate("verify-bun-initial-bundle.mjs", join(root, "dist/client"));
