// 后端生产构建：Bun.build 多入口打包到 dist/server，runtime 资源树按源码
// 相对路径镜像（channels/builtin/*/channel.json、security/tool-guard/rules、
// agents/md-files、agents/skills、providers JSON），server/assets 拷到
// dist/server/assets。入口布局：
//   cli/main.ts        -> cli.js        （Docker entrypoint 与 CLI）
//   index.ts           -> index.js      （程序化入口）
//   browser/worker.ts  -> browser-worker.js
//   modes/coding/worker.ts -> code-worker.js（host 读源码写临时沙箱执行）
//   mail/mcp/index.ts  -> mail-mcp.js   （stdio MCP 子进程）
// playwright-core 外置：kernel 在 worker 子进程里加载，bundle 内嵌会破坏
// 其驱动路径解析；node_modules 随镜像安装（--production）。
import { cp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const outdir = join(root, "dist", "server");

await rm(outdir, { recursive: true, force: true });
await mkdir(outdir, { recursive: true });

const entries: Array<[string, string]> = [
  ["server/src/cli/main.ts", "cli.js"],
  ["server/src/index.ts", "index.js"],
  ["server/src/browser/worker.ts", "browser-worker.js"],
  ["server/src/modes/coding/worker.ts", "code-worker.js"],
  ["server/src/mail/mcp/index.ts", "mail-mcp.js"],
];

for (const [entry, name] of entries) {
  const result = await Bun.build({
    entrypoints: [join(root, entry)],
    outdir,
    target: "bun",
    format: "esm",
    naming: name,
    minify: true,
    external: ["playwright-core"],
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    throw new Error("Server bundle failed: " + entry);
  }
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

console.log("Built server -> " + outdir + " (" + entries.length + " entries)");
