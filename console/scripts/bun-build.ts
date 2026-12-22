import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { lessPlugin, rawPlugin } from "./bun-less-plugin";
import { sdkPatchPlugin } from "./bun-sdk-patch-plugin";
import { startupMonitorPlugin } from "./startup-monitor-plugin";

// Bun.build replacement for the Vite production build. Dev remains Vite
// (HMR + /api proxy); production bundles go through Bun.build with the
// same defines, SDK patches, Less handling, startup monitor inlining
// and worker entries as the Vite path. The HTML shell is generated
// here because Bun.build does not transform index.html.

const here = dirname(fileURLToPath(import.meta.url));
const consoleDir = join(here, "..");
const outdir = join(consoleDir, "dist");

const mode = process.env.QWENPAW_CONSOLE_MODE ?? "production";
const apiBaseUrl = process.env.VITE_API_BASE_URL ?? "";
const consoleBasenameRaw = process.env.VITE_CONSOLE_BASENAME?.trim();
const basename = consoleBasenameRaw
  ? `/${consoleBasenameRaw.replace(/^\/+|\/+$/g, "")}`
  : "";
const base = basename ? `${basename}/` : "./";

const workers = [
  "monaco-editor/esm/vs/editor/editor.worker.js",
  "monaco-editor/esm/vs/language/json/json.worker.js",
  "monaco-editor/esm/vs/language/css/css.worker.js",
  "monaco-editor/esm/vs/language/html/html.worker.js",
  "monaco-editor/esm/vs/language/typescript/ts.worker.js",
];

async function buildWorkers() {
  const result = await Bun.build({
    entrypoints: workers.map((w) => join(consoleDir, "node_modules", w)),
    target: "browser",
    format: "esm",
    naming: "[name].js",
    outdir: join(outdir, "assets"),
    minify: mode === "production",
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    throw new Error("Monaco worker build failed");
  }
}

async function buildMonitorScript(): Promise<string> {
  const plugin = startupMonitorPlugin(apiBaseUrl);
  const handler = (
    plugin.transformIndexHtml as {
      handler: (
        html: string,
        ctx: { filename: string; path: string },
      ) => Promise<unknown>;
    }
  ).handler;
  const tags = (await handler("", {
    filename: "index.html",
    path: "/",
  })) as Array<{ children: string }>;
  return tags[0]?.children ?? "";
}

async function generateHtml(
  entryJs: string,
  entryCss: string | undefined,
  monitor: string,
) {
  const template = await readFile(join(consoleDir, "index.html"), "utf8");
  const baseTag = base === "./" ? '<base href="/" />' : `<base href="${base}">`;
  let html = template
    .replace('<base href="/" />', baseTag)
    .replace(
      '<meta name="qwenpaw-base-path" content="" />',
      `<meta name="qwenpaw-base-path" content="${basename}" />\n    <meta name="qwenpaw-console-protocol" content="1">`,
    )
    .replace(/<script type="module" src="\.?\/src\/main\.tsx"><\/script>/, "");
  const headInsert = [
    monitor ? `<script>${monitor}</script>` : "",
    entryCss ? `<link rel="stylesheet" href="${entryCss}">` : "",
  ]
    .filter(Boolean)
    .join("\n    ");
  html = html.replace("</head>", `    ${headInsert}\n  </head>`);
  html = html.replace(
    "</body>",
    `    <script type="module" src="${entryJs}"></script>\n  </body>`,
  );
  await writeFile(join(outdir, "index.html"), html);
}

async function main() {
  await rm(join(outdir, "assets"), { recursive: true, force: true });
  await rm(join(outdir, "index.html"), { force: true });
  await mkdir(join(outdir, "assets"), { recursive: true });
  const result = await Bun.build({
    entrypoints: [join(consoleDir, "src/main.tsx")],
    target: "browser",
    format: "esm",
    splitting: true,
    outdir: join(outdir, "assets"),
    naming: "[name]-[hash].[ext]",
    chunkNaming: "[name]-[hash].[ext]",
    minify: mode === "production",
    sourcemap: mode === "production" ? "none" : "external",
    define: {
      "import.meta.env.VITE_API_BASE_URL": JSON.stringify(apiBaseUrl),
      "import.meta.env.VITE_CONSOLE_BASENAME": JSON.stringify(
        consoleBasenameRaw ?? "",
      ),
      "import.meta.env.BASE_URL": JSON.stringify(
        basename ? `${basename}/` : "/",
      ),
      TOKEN: JSON.stringify(process.env.TOKEN ?? ""),
      MOBILE: "false",
      "process.env.NODE_ENV": JSON.stringify(
        mode === "production" ? "production" : "development",
      ),
    },
    plugins: [
      rawPlugin() as never,
      lessPlugin() as never,
      sdkPatchPlugin() as never,
    ],
  });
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

  await buildWorkers();

  // Public assets (icons, png) are copied verbatim, as Vite does.
  await cp(join(consoleDir, "public"), outdir, { recursive: true });

  // Resolve public asset placeholders emitted by the Less plugin:
  // url("data:qp-public,<path>") -> url("../<path>") relative to the
  // CSS files under dist/assets/.
  const {
    readdir,
    readFile: rf,
    writeFile: wf,
  } = await import("node:fs/promises");
  async function rewriteCss(dir: string) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await rewriteCss(full);
      else if (entry.name.endsWith(".css")) {
        const css = await rf(full, "utf8");
        if (css.includes("data:qp-public,")) {
          await wf(
            full,
            css.replace(
              /url\("data:qp-public,([^"]+)"\)/g,
              (_m, rest) => `url("../${rest}")`,
            ),
          );
        }
      }
    }
  }
  await rewriteCss(join(outdir, "assets"));

  // CSS chunk files emitted for lazy chunks: link them from a runtime
  // manifest the host page cannot know about, so instead inline a
  // style-loader shim: Bun emits per-chunk CSS assets without DOM
  // injection, so lazy chunk CSS would be lost without this. The shim
  // below is injected by the less plugin at runtime instead; here we
  // only ensure entry CSS is linked.
  const monitor = await buildMonitorScript();
  await generateHtml(entryRel, entryCss, monitor);
  console.log(`Built console (${mode}) -> ${entryRel}`);
}

await main();
