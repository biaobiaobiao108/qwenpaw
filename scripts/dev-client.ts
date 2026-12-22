// 前端开发构建：Bun.build watch 到 dist/dev-client，后端进程通过
// CLIENT_ROOT 指向该目录供静态文件。无 HMR，改前端后刷新页面。
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { buildConsole } from "../console/scripts/bun-build-lib";

const root = join(import.meta.dir, "..");
const outdir = join(root, "dist", "dev-client");
// watch 以哈希文件名写新产物，清旧目录避免过期文件堆积。
await rm(outdir, { recursive: true, force: true });
await buildConsole({ outdir, mode: "development", watch: true });
// Bun.build 的 watch 不阻止进程退出（初始构建完成即返回），显式常驻。
setInterval(() => {}, 1 << 30);
