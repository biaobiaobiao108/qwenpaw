import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { cssPlugin, lessPlugin, rawPlugin } from "./bun-less-plugin";
import { sdkPatchPlugin } from "./bun-sdk-patch-plugin";
import { buildStartupMonitorScript } from "./startup-monitor-plugin";

const consoleDir = join(dirname(fileURLToPath(import.meta.url)), "..");

const workers = [
  "monaco-editor/esm/vs/editor/editor.worker.js",
  "monaco-editor/esm/vs/language/json/json.worker.js",
  "monaco-editor/esm/vs/language/css/css.worker.js",
  "monaco-editor/esm/vs/language/html/html.worker.js",
  "monaco-editor/esm/vs/language/typescript/ts.worker.js",
];

export interface ConsoleBuildOptions {
  outdir: string;
  mode: string;
  watch?: boolean;
}

function basenameOf(raw: string | undefined): string {
  if (!raw) return "";
  const trimmed = raw.replace(/^\/+|\/+$/g, "");
  return trimmed ? "/" + trimmed : "";
}

async function buildWorkers(outdir: string, minify: boolean): Promise<void> {
  // Resolve monaco-editor from the install that actually serves the
  // build (repo root in CI/Docker; a stale console/node_modules copy
  // on maintainer machines must not shadow it).
  const monacoPkg = Bun.resolveSync("monaco-editor/package.json", consoleDir);
  const monacoRoot = dirname(monacoPkg);
  const result = await Bun.build({
    entrypoints: workers.map((w) =>
      join(monacoRoot, w.slice("monaco-editor/".length)),
    ),
    target: "browser",
    format: "esm",
    naming: "[name].js",
    outdir: join(outdir, "assets"),
    minify,
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    throw new Error("Monaco worker build failed");
  }
}

async function generateHtml(
  outdir: string,
  entryJs: string,
  entryCss: string | undefined,
  monitor: string,
  basename: string,
): Promise<void> {
  const template = await readFile(join(consoleDir, "index.html"), "utf8");
  const base = basename ? basename + "/" : "./";
  const baseTag =
    base === "./" ? '<base href="/" />' : '<base href="' + base + '">';
  let html = template
    .replace('<base href="/" />', baseTag)
    .replace(
      '<meta name="qwenpaw-base-path" content="" />',
      '<meta name="qwenpaw-base-path" content="' +
        basename +
        '" />\n    <meta name="qwenpaw-console-protocol" content="1">',
    )
    .replace(/<script type="module" src="\.?\/src\/main\.tsx"><\/script>/, "");
  const headInsert = [
    monitor ? "<script>" + monitor + "</script>" : "",
    entryCss ? '<link rel="stylesheet" href="' + entryCss + '">' : "",
  ]
    .filter(Boolean)
    .join("\n    ");
  html = html.replace("</head>", "    " + headInsert + "\n  </head>");
  html = html.replace(
    "</body>",
    '    <script type="module" src="' + entryJs + '"></script>\n  </body>',
  );
  await writeFile(join(outdir, "index.html"), html);
}

async function rewriteCss(dir: string): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await rewriteCss(full);
    } else if (entry.name.endsWith(".css")) {
      const css = await readFile(full, "utf8");
      if (css.includes("data:qp-public,")) {
        await writeFile(
          full,
          css.replace(
            /url\("data:qp-public,([^"]+)"\)/g,
            (_m, rest) => 'url("../' + rest + '")',
          ),
        );
      }
    }
  }
}

// Bun.build emits per-chunk CSS assets that no JS references (lazy
// styles now ride JS injection), plus the single entry CSS that
// index.html links. Delete every chunk CSS so dist ships only styles
// that are actually loaded.
async function pruneChunkCss(
  outdir: string,
  entryCss: string | undefined,
): Promise<void> {
  const assetsDir = join(outdir, "assets");
  for (const entry of await readdir(assetsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".css")) continue;
    const rel = `assets/${entry.name}`;
    if (entryCss && rel === entryCss) continue;
    await rm(join(assetsDir, entry.name), { force: true });
  }
}

export async function buildConsole(opts: ConsoleBuildOptions) {
  const { outdir, mode, watch = false } = opts;
  const production = mode === "production";
  const apiBaseUrl = process.env.VITE_API_BASE_URL ?? "";
  const consoleBasenameRaw = process.env.VITE_CONSOLE_BASENAME?.trim();
  const basename = basenameOf(consoleBasenameRaw);

  await rm(join(outdir, "assets"), { recursive: true, force: true });
  await rm(join(outdir, "index.html"), { force: true });
  await mkdir(join(outdir, "assets"), { recursive: true });

  let workersBuilt = false;
  const finishBuild = async (result: Awaited<ReturnType<typeof Bun.build>>) => {
    if (!result.success) {
      for (const log of result.logs) console.error(log);
      throw new Error("Console bundle failed");
    }
    const entry = result.outputs.find((o) => o.kind === "entry-point");
    if (!entry) throw new Error("No entry output from Bun.build");
    const entryRel = relative(outdir, entry.path).split(/[\\/]/).join("/");
    const entryCssOutput = result.outputs.find(
      (o) =>
        o.kind === "asset" &&
        o.path.endsWith(".css") &&
        !o.path.includes("chunk-"),
    );
    const entryCss = entryCssOutput
      ? relative(outdir, entryCssOutput.path).split(/[\\/]/).join("/")
      : undefined;
    if (!workersBuilt) {
      await buildWorkers(outdir, production);
      workersBuilt = true;
    }
    await cp(join(consoleDir, "public"), outdir, { recursive: true });
    await rewriteCss(join(outdir, "assets"));
    await pruneChunkCss(outdir, entryCss);
    const monitor = await buildStartupMonitorScript(apiBaseUrl);
    await generateHtml(outdir, entryRel, entryCss, monitor, basename);
    console.log("Built console (" + mode + ") -> " + entryRel);
    return result;
  };

  type BuildResult = Awaited<ReturnType<typeof Bun.build>>;
  // watch/onRebuild 是 Bun.build 的运行时选项，bun-types 1.3 的
  // BuildConfig 未声明，单独并入类型。
  type ConsoleBuildConfig = Parameters<typeof Bun.build>[0] & {
    watch?: boolean;
    onRebuild?: (error: Error | null, result: BuildResult) => void;
  };
  const buildConfig: ConsoleBuildConfig = {
    entrypoints: [join(consoleDir, "src/main.tsx")],
    target: "browser",
    format: "esm",
    splitting: true,
    outdir: join(outdir, "assets"),
    naming: "[name]-[hash].[ext]",
    minify: production,
    sourcemap: production ? "none" : "external",
    watch,
    onRebuild: (_error: Error | null, rebuild: BuildResult) => {
      void finishBuild(rebuild).catch((err) => console.error(err));
    },
    define: {
      // Bare identifier used by console/src/api/config.ts (former Vite
      // define). Defining only the import.meta.env form leaves a free
      // identifier in the bundle that throws ReferenceError at runtime.
      VITE_API_BASE_URL: JSON.stringify(apiBaseUrl),
      "import.meta.env.VITE_API_BASE_URL": JSON.stringify(apiBaseUrl),
      "import.meta.env.VITE_CONSOLE_BASENAME": JSON.stringify(
        consoleBasenameRaw ?? "",
      ),
      "import.meta.env.BASE_URL": JSON.stringify(
        basename ? basename + "/" : "/",
      ),
      TOKEN: JSON.stringify(process.env.TOKEN ?? ""),
      MOBILE: "false",
      "process.env.NODE_ENV": JSON.stringify(
        production ? "production" : "development",
      ),
    },
    plugins: [
      rawPlugin() as never,
      lessPlugin() as never,
      cssPlugin() as never,
      sdkPatchPlugin() as never,
    ],
  };
  const result = await Bun.build(buildConfig);
  return finishBuild(result);
}
