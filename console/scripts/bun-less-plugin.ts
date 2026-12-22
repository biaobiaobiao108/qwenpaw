import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import less from "less";

// Bun.build has no Less compiler and its CSS loader treats *.module.css
// specially, but a plugin onLoad returning loader "css" for a .less path
// yields an empty class map. Compiled Less CSS therefore goes through
// virtual namespaces: plain .less becomes css directly, and
// *.module.less becomes a JS module whose import of "<path>?scoped"
// carries the scoped CSS. Class names get a path+name hash suffix and
// camelCase keys, mirroring Vite's localsConvention.

const camel = (name: string) =>
  name.replace(/-([a-zA-Z0-9])/g, (_m, c: string) => c.toUpperCase());

const scopedName = (path: string, cls: string) =>
  `${cls}_${createHash("sha1").update(`${path}:${cls}`).digest("base64url").slice(0, 6)}`;

async function compileLess(path: string): Promise<string> {
  const source = await Bun.file(path).text();
  const out = await less.render(source, {
    javascriptEnabled: true,
    filename: path,
  });
  // Absolute /public/ URLs are served from the dist root (public dir is
  // copied verbatim); keep them absolute so Bun's CSS loader does not try
  // to resolve them as public-asset imports. BASE_URL is applied by the
  // host page via <base href>, and the leading slash in the emitted URL
  // was already the Vite behavior for this one asset; rewrite to a
  // relative name resolved against the CSS file location instead.
  return out.css.replace(
    /url\((["']?)\/public\/([^)"']+)\1\)/g,
    (_m: string, _q: string, rest: string) => `url("data:qp-public,${rest}")`,
  );
}

export function scopeModuleCss(
  css: string,
  path: string,
): { css: string; mapping: Record<string, string> } {
  // :global(...) contents must pass through unscoped (CSS Modules
  // semantics); park them behind placeholders before class rewriting.
  const globals: string[] = [];
  let working = css.replace(
    /:global\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g,
    (_m, inner: string) => {
      globals.push(inner);
      return `:global(\u0001${globals.length - 1}\u0002)`;
    },
  );
  const classes = [
    ...new Set(
      [...working.matchAll(/\.(-?[_a-zA-Z][_a-zA-Z0-9-]*)/g)].map(
        (m) => m[1] as string,
      ),
    ),
  ];
  let scopedCss = working;
  for (const cls of [...classes].sort((a, b) => b.length - a.length)) {
    // Boundary-aware replacement: a plain substring replace corrupts
    // longer class names that start with a shorter one (".compat"
    // inside ".compatContent_<hash>"), and re-matches the "<cls>_<hash>"
    // produced by earlier iterations.
    const boundary = new RegExp(
      `\\.${cls.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&")}(?![_a-zA-Z0-9-])`,
      "g",
    );
    scopedCss = scopedCss.replace(boundary, `.${scopedName(path, cls)}`);
  }
  scopedCss = scopedCss.replace(
    /:global\(\u0001(\d+)\u0002\)/g,
    (_m, i: string) => globals[Number(i)] ?? "",
  );
  const mapping: Record<string, string> = {};
  for (const cls of classes) mapping[camel(cls)] = scopedName(path, cls);
  return { css: scopedCss, mapping };
}

type Filter = { filter: RegExp };

interface BuildApi {
  onResolve: (
    args: Filter,
    cb: (a: {
      path: string;
      importer?: string;
    }) => { path: string; namespace: string } | undefined,
  ) => void;
  onLoad: (
    args: Filter & { namespace?: string },
    cb: (a: {
      path: string;
    }) =>
      | Promise<{ contents: string; loader: string }>
      | { contents: string; loader: string },
  ) => void;
}

export function rawPlugin() {
  return {
    name: "qwenpaw-raw",
    setup(build: BuildApi) {
      build.onResolve({ filter: /\?raw$/ }, (args) => {
        const clean = args.path.replace(/\?raw$/, "");
        const resolved = clean.startsWith(".")
          ? join(args.importer ? dirname(args.importer) : process.cwd(), clean)
          : clean;
        return { path: resolved, namespace: "raw-text" };
      });
      build.onLoad({ filter: /.*/, namespace: "raw-text" }, async (args) => {
        const text = await Bun.file(args.path).text();
        return {
          contents: `export default ${JSON.stringify(text)};`,
          loader: "js",
        };
      });
    },
  };
}

export function lessPlugin() {
  return {
    name: "qwenpaw-less",
    setup(build: BuildApi) {
      build.onResolve({ filter: /\.less(\?scoped)?$/ }, (args) => {
        const scoped = args.path.endsWith("?scoped");
        const clean = scoped
          ? args.path.slice(0, -"?scoped".length)
          : args.path;
        let resolved = clean;
        if (clean.startsWith(".")) {
          const base = args.importer ? dirname(args.importer) : process.cwd();
          resolved = join(base, clean);
        }
        const kind = scoped
          ? "less-scoped"
          : /\.module\.less$/.test(clean)
            ? "less-module"
            : "less-plain";
        return {
          path: scoped ? `${resolved}?scoped` : resolved,
          namespace: kind,
        };
      });
      build.onLoad({ filter: /.*/, namespace: "less-plain" }, async (args) => ({
        contents: await compileLess(args.path),
        loader: "css",
      }));
      build.onLoad({ filter: /.*/, namespace: "less-scoped" }, async (args) => {
        const realPath = args.path.replace(/\?scoped$/, "");
        const { css } = scopeModuleCss(await compileLess(realPath), realPath);
        return { contents: css, loader: "css" };
      });
      build.onLoad({ filter: /.*/, namespace: "less-module" }, async (args) => {
        const { mapping } = scopeModuleCss(
          await compileLess(args.path),
          args.path,
        );
        const entries = Object.entries(mapping)
          .map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v)}`)
          .join(",");
        return {
          contents: `import ${JSON.stringify(`${args.path}?scoped`)};\nexport default {${entries}};`,
          loader: "js",
        };
      });
    },
  };
}

export function resolveDirOf(path: string): string {
  return dirname(path);
}
