import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// 源码布局 server/src 与 bundle 布局 dist/server 同级镜像同一棵资源树：
// agents/skills、agents/md-files、channels/builtin/*/channel.json、
// security/tool-guard/rules 都在该根下按原相对路径存放，server/assets
// 整体拷到根下的 assets/。向上查找根下存在 agents/skills 的目录即资源根，
// 源码运行与 bundle 运行共用同一套相对路径。
export function resourceRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (existsSync(join(dir, "agents", "skills"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return dir;
    dir = parent;
  }
}

// server/assets 在源码布局中位于资源根的父目录（server/assets），bundle
// 布局拷到资源根内的 assets/（dist/server/assets）。
export function resourceAssetsDir(): string {
  const root = resourceRoot();
  const inside = join(root, "assets");
  return existsSync(inside) ? inside : join(root, "..", "assets");
}

// 根 package.json 的 version：源码布局在 server/package.json，bundle
// 布局在仓库根 package.json；从资源根的父目录向上找 name 为 qwenpaw 的。
export function packageJsonVersion(): string | null {
  let dir = dirname(resourceRoot());
  for (let depth = 0; depth < 3; depth += 1) {
    try {
      const pkg = JSON.parse(
        readFileSync(join(dir, "package.json"), "utf8"),
      ) as {
        name?: string;
        version?: string;
      };
      if (pkg.name === "qwenpaw" && typeof pkg.version === "string") {
        return pkg.version;
      }
    } catch {
      // keep walking up
    }
    dir = dirname(dir);
  }
  return null;
}
