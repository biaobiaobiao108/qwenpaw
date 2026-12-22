import { readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

// Initial-bundle measurement for the Bun.build output. Bun has no Vite
// manifest, so the static closure is derived from index.html: the
// module entry script plus any stylesheet links, then every static
// import specifier ("./chunk-xyz.js") reachable from those scripts.
// Dynamic import() edges are excluded, matching the Vite behavior.

const STATIC_IMPORT =
  /(?:^|[\s;{(,])import\s+(?:[^'"]*?\sfrom\s*)?["'](\.\/[^"']+\.js)["']/g;
const SCRIPT_SRC = /<script[^>]+type="module"[^>]+src="([^"]+)"/g;
const LINK_CSS = /<link[^>]+rel="stylesheet"[^>]+href="([^"]+)"/g;

async function readAsset(outputDirectory, rel) {
  const path = join(outputDirectory, rel);
  const rawBytes = (await stat(path)).size;
  let brotliBytes = rawBytes;
  let compressed = false;
  try {
    brotliBytes = (await stat(`${path}.br`)).size;
    compressed = true;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  return { file: rel, rawBytes, brotliBytes, compressed };
}

export async function measureInitialBundle(outputDirectory) {
  const html = await readFile(join(outputDirectory, "index.html"), "utf8");
  const assets = new Map();
  const queue = [];
  const entryScripts = [...html.matchAll(SCRIPT_SRC)].map((m) => m[1]);
  const entryCss = [...html.matchAll(LINK_CSS)].map((m) => m[1]);
  if (entryScripts.length === 0) {
    throw new Error("No module entry script in dist/index.html");
  }
  for (const href of [...entryScripts, ...entryCss]) {
    const rel = href.replace(/^\.\//, "").replace(/^\//, "");
    if (!assets.has(rel)) {
      assets.set(rel, await readAsset(outputDirectory, rel));
      if (rel.endsWith(".js")) queue.push(rel);
    }
  }
  const visited = new Set(queue);
  const active = [];
  async function visit(rel) {
    const cycleAt = active.indexOf(rel);
    if (cycleAt >= 0) {
      throw new Error(
        `Initial JavaScript import cycle: ${[...active.slice(cycleAt), rel].join(" -> ")}`,
      );
    }
    active.push(rel);
    const source = await readFile(join(outputDirectory, rel), "utf8");
    const dir = dirname(rel);
    for (const match of source.matchAll(STATIC_IMPORT)) {
      const dep = join(dir, match[1]).replace(/\\/g, "/");
      if (!assets.has(dep)) {
        assets.set(dep, await readAsset(outputDirectory, dep));
      }
      if (!visited.has(dep)) {
        visited.add(dep);
        await visit(dep);
      }
    }
    active.pop();
  }
  for (const rel of [...visited]) {
    if (!active.length) await visit(rel);
  }
  const sizes = [...assets.values()].sort((a, b) => b.rawBytes - a.rawBytes);
  return {
    assets: sizes,
    rawBytes: sizes.reduce((sum, a) => sum + a.rawBytes, 0),
    brotliBytes: sizes.reduce((sum, a) => sum + a.brotliBytes, 0),
  };
}

export function checkInitialBundle(report, budgets) {
  const failures = [];
  if (report.rawBytes > budgets.rawBytes) {
    failures.push("Initial raw bundle exceeds budget.");
  }
  if (report.brotliBytes > budgets.brotliBytes) {
    failures.push("Initial Brotli bundle exceeds budget.");
  }
  for (const asset of report.assets) {
    if (asset.file.endsWith(".js") && asset.rawBytes > budgets.chunkRawBytes) {
      failures.push(`${asset.file} exceeds the JavaScript chunk raw budget.`);
    }
    if (
      asset.file.endsWith(".js") &&
      asset.brotliBytes > budgets.chunkBrotliBytes
    ) {
      failures.push(
        `${asset.file} exceeds the JavaScript chunk Brotli budget.`,
      );
    }
    if (
      budgets.lazyOnly.some((name) => asset.file.startsWith(`assets/${name}`))
    ) {
      failures.push(`${asset.file} must remain outside the initial bundle.`);
    }
  }
  return failures;
}
