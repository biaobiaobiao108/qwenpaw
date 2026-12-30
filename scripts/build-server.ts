// 后端生产构建：Bun.build 一次多入口分包到 dist/server，共享图进同一
// chunk，避免逐入口打包重复 emit 2.8 MB 服务端图。runtime 资源树按源码
// 相对路径镜像（channels/builtin/*/channel.json、security/tool-guard/rules、
// agents/md-files、agents/skills、providers JSON），server/assets 拷到
// dist/server/assets。入口源文件名即产物名：
//   cli/cli.ts              -> cli.js            （Docker entrypoint 与 CLI）
//   index.ts                -> index.js          （程序化入口）
//   browser/browser-worker.ts -> browser-worker.js
//   mail/mcp/mail-mcp.ts    -> mail-mcp.js       （stdio MCP 子进程）
// playwright-core 外置：kernel 在 worker 子进程里加载，bundle 内嵌会破坏
// 其驱动路径解析；node_modules 随镜像安装（--production）。
import { cp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const outdir = join(root, "dist", "server");

await rm(outdir, { recursive: true, force: true });
await mkdir(outdir, { recursive: true });

const entries = [
  "server/src/cli/cli.ts",
  "server/src/index.ts",
  "server/src/browser/browser-worker.ts",
  "server/src/browser/runner.ts",
  "server/src/mail/mcp/mail-mcp.ts",
];

const result = await Bun.build({
  entrypoints: entries.map((entry) => join(root, entry)),
  outdir,
  target: "bun",
  format: "esm",
  splitting: true,
  naming: { entry: "[name].js", chunk: "chunk-[hash].js" },
  minify: true,
  external: ["playwright-core"],
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  throw new Error("Server bundle failed");
}

// 资源文件按源码布局相对路径复制，resourceRoot() 在 bundle 里解析到
// dist/server。
const copies: Array<[string, string]> = [
  ["server/src/channels/builtin", "channels/builtin"],
  ["server/src/security/tool-guard/rules", "security/tool-guard/rules"],
  ["server/src/agents/md-files", "agents/md-files"],
  ["server/src/agents/skills", "agents/skills"],
  ["server/src/providers/catalog", "providers/catalog"],
  ["server/assets", "assets"],
];
for (const [from, to] of copies) {
  await cp(join(root, from), join(outdir, to), { recursive: true });
}
await mkdir(join(outdir, "providers"), { recursive: true });
for (const file of [
  "catalog-index.json",
  "model-capabilities.json",
  "model-rankings.json",
]) {
  await cp(
    join(root, "server/src/providers", file),
    join(outdir, "providers", file),
  );
}

console.log(
  "Built server -> " +
    outdir +
    " (" +
    entries.length +
    " entries, " +
    result.outputs.length +
    " outputs)",
);
