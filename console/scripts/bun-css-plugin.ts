import { createHash } from "node:crypto";
import { dirname, join } from "node:path";

// Styles are plain CSS now (formerly Less, compiled by this module).
// Bun's loader "css" flattens native nesting, so the pipeline is:
// scoped source -> "?scoped" sub-import -> loader "css" for entry
// styles (Bun emits them into the entry stylesheet) or an injected
// <style> module for lazy chunks. Scoped class names keep the former
// scheme (sha1(path:name) suffix, camelCase keys) so the class map
// is unchanged. Two source transforms run before scoping:
//   1. Block-form `:global { <rules> }` (56 call sites) is hoisted
//      to `:global(<rules>)`; every block contains rules, never
//      bare declarations, so the hoist is always valid. Bun passes
//      the block form through unflattened in a custom namespace.
//   2. :global(...) contents pass through unscoped.
const camel = (name: string) =>
  name.replace(/-([a-zA-Z0-9])/g, (_m, c: string) => c.toUpperCase());

const scopedName = (path: string, cls: string) =>
  `${cls}_${createHash("sha1").update(`${path}:${cls}`).digest("base64url").slice(0, 6)}`;

export function styleInjectionId(key: string): string {
  return (
    "qp-css-" + createHash("sha1").update(key).digest("base64url").slice(0, 10)
  );
}

export function styleModuleSource(css: string, id: string): string {
  // Injected styles resolve url() against the document (<base href>),
  // unlike linked stylesheets in assets/. The /public placeholder must
  // therefore become a bare relative name, not "../".
  const safeCss = css
    .replace(/<\/style/gi, "<\\/style")
    .replace(/url\("data:qp-public,([^"]+)"\)/g, 'url("$1")');
  return [
    `const css = ${JSON.stringify(safeCss)};`,
    `if (typeof document !== "undefined" && !document.getElementById(${JSON.stringify(id)})) {`,
    `  const el = document.createElement("style");`,
    `  el.id = ${JSON.stringify(id)};`,
    `  el.textContent = css;`,
    `  document.head.appendChild(el);`,
    `}`,
    `export default css;`,
  ].join("\n");
}

export const ENTRY_STYLE_SOURCES: ReadonlySet<string> = new Set([
  "console/src/styles/tokens.css",
  "console/src/styles/layout.css",
  "console/src/styles/form-override.css",
  "console/src/styles/workspace.css",
  "console/src/layouts/index.module.css",
  "console/src/layouts/sidebarA.module.css",
  "console/src/layouts/dockableSidebar.module.css",
  "console/src/layouts/sidebarSessionList.module.css",
  "console/src/layouts/sidebarSettingsPanel.module.css",
  "console/src/layouts/localAvatarPicker.module.css",
  "console/src/components/SessionItem/sessionItem.module.css",
  "console/src/components/SessionItem/SessionActions.module.css",
  "console/src/components/SessionGroupHeader/index.module.css",
  "console/src/components/AgentSelector/index.module.css",
  "console/src/components/PageShell/index.module.css",
  "console/src/components/PageHeader/index.module.css",
  "console/src/components/LanguageSwitcher/index.module.css",
  "console/src/components/ThemeToggleButton/index.module.css",
  "console/src/components/ConsolePollService/index.module.css",
  "console/src/components/interaction/PressFeedback.module.css",
  "console/src/components/interaction/SharedModal.module.css",
  "console/src/components/interaction/SettingsDrawer.module.css",
]);

const ENTRY_STYLE_BASENAMES: ReadonlySet<string> = new Set([
  "tokens.css",
  "layout.css",
  "form-override.css",
  "workspace.css",
]);

// Modules the entry graph loads with the JS bundle (not <link>): the
// startup errors page inlining and the chat landing styles. Detection
// is by directory so new shell components under layouts/ are entry
// styles by default and lazy pages (files-workspace, pages/*) are not.
const ENTRY_STYLE_DIRS: ReadonlyArray<string> = [
  "/console/src/layouts/",
  "/console/src/styles/",
  "/console/src/components/SessionItem/",
  "/console/src/components/SessionGroupHeader/",
  "/console/src/components/AgentSelector/",
  "/console/src/components/PageShell/",
  "/console/src/components/PageHeader/",
  "/console/src/components/LanguageSwitcher/",
  "/console/src/components/ThemeToggleButton/",
  "/console/src/components/ConsolePollService/",
  "/console/src/components/interaction/",
  "/console/src/contexts/",
];

export function isEntryStylePath(path: string): boolean {
  const normalized = path.split("\\").join("/");
  for (const entry of ENTRY_STYLE_SOURCES) {
    if (normalized.endsWith("/" + entry) || normalized === entry) return true;
  }
  if (ENTRY_STYLE_BASENAMES.has(normalized.split("/").pop() ?? "")) {
    return normalized.includes("/styles/");
  }
  return ENTRY_STYLE_DIRS.some((dir) => normalized.includes(dir));
}

// Hoist block-form `:global { <rules> }` to `:global(<rules>)` by
// pairing each opener with its matching close. Strings and comments
// are skipped so braces inside them do not unbalance the pairing.
// The inner text is transformed recursively first.
function hoistGlobalBlocks(input: string): string {
  let out = "";
  let i = 0;
  const n = input.length;
  while (i < n) {
    const at = input.indexOf(":global", i);
    if (at < 0) {
      out += input.slice(i);
      break;
    }
    const after = at + ":global".length;
    const next = input[after] ?? "";
    const isBlockForm =
      !input.startsWith(":global(", at) &&
      !/[-_a-zA-Z0-9]/.test(next) &&
      /^\s*\{/.test(input.slice(after));
    if (!isBlockForm) {
      out += input.slice(i, after);
      i = after;
      continue;
    }
    out += input.slice(i, at);
    const braceIdx = input.indexOf("{", after);
    let depth = 0;
    let j = braceIdx;
    let mode: "normal" | "string" | "comment" = "normal";
    let quote = "";
    while (j < n) {
      const ch = input[j] as string;
      if (mode === "string") {
        if (ch === "\\") j += 1;
        else if (ch === quote) mode = "normal";
        j += 1;
        continue;
      }
      if (mode === "comment") {
        if (ch === "*" && input[j + 1] === "/") {
          mode = "normal";
          j += 2;
          continue;
        }
        j += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        mode = "string";
        quote = ch;
      } else if (ch === "/" && input[j + 1] === "*") {
        mode = "comment";
        j += 1;
      } else if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) break;
      }
      j += 1;
    }
    const inner = input.slice(braceIdx + 1, j);
    out += `:global(${hoistGlobalBlocks(inner)})`;
    i = j + 1;
  }
  return out;
}

export function scopeModuleCss(
  css: string,
  path: string,
): { css: string; mapping: Record<string, string> } {
  css = hoistGlobalBlocks(css);
  // url(...) contents (data URIs, /public placeholders) contain dots that
  // the class-name rewrite below would corrupt (e.g. turning
  // "qwenpawBack.png" into a scoped class). Park them first.
  const urls: string[] = [];
  let working0 = css.replace(/url\([^)]*\)/g, (m) => {
    urls.push(m);
    return `url(\u0003${urls.length - 1}\u0004)`;
  });
  // Comments are parked next: an apostrophe inside a comment
  // (e.g. "sender's width") would otherwise be read as a string
  // opener by the parking below and swallow every following class.
  const comments: string[] = [];
  working0 = working0.replace(/\/\*[\s\S]*?\*\//g, (m) => {
    comments.push(m);
    return `\u0007${comments.length - 1}\u0008`;
  });
  // Quoted strings (content values, attribute selector values) must
  // not have their dots rewritten as class names either.
  const strings: string[] = [];
  working0 = working0.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, (m) => {
    strings.push(m);
    return `\u0005${strings.length - 1}\u0006`;
  });
  // :global(...) contents must pass through unscoped (CSS Modules
  // semantics); park them behind placeholders before class rewriting.
  // The parked span is found by paren-depth scanning, not a regex:
  // hoisted blocks contain whole rules whose bodies use parentheses
  // (calc(), :is(), :not()), which a flat regex cannot pair.
  const globals: string[] = [];
  let working = "";
  {
    let gi = 0;
    for (;;) {
      const at = working0.indexOf(":global(", gi);
      if (at < 0) {
        working += working0.slice(gi);
        break;
      }
      working += working0.slice(gi, at);
      const open = at + ":global(".length;
      let depth = 1;
      let j = open;
      while (j < working0.length && depth > 0) {
        const ch = working0[j] as string;
        if (ch === "(") depth += 1;
        else if (ch === ")") depth -= 1;
        j += 1;
      }
      // j is one past the matching close paren (or end of input).
      const inner = working0.slice(open, depth === 0 ? j - 1 : j);
      globals.push(inner);
      working += `:global(\u0001${globals.length - 1}\u0002)`;
      gi = j;
    }
  }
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
  scopedCss = scopedCss.replace(
    /url\(\u0003(\d+)\u0004\)/g,
    (_m, i: string) => urls[Number(i)] ?? "",
  );
  scopedCss = scopedCss.replace(
    /\u0007(\d+)\u0008/g,
    (_m, i: string) => comments[Number(i)] ?? "",
  );
  scopedCss = scopedCss.replace(
    /\u0005(\d+)\u0006/g,
    (_m, i: string) => strings[Number(i)] ?? "",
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

export function cssModulesPlugin() {
  return {
    name: "qwenpaw-css-modules",
    setup(build: BuildApi) {
      build.onResolve(
        { filter: /\.module\.css(\?scoped)?$/ },
        (args: { path: string; importer?: string }) => {
          const scoped = args.path.endsWith("?scoped");
          const clean = scoped
            ? args.path.slice(0, -"?scoped".length)
            : args.path;
          const resolved = clean.startsWith(".")
            ? join(
                args.importer ? dirname(args.importer) : process.cwd(),
                clean,
              )
            : clean;
          return {
            path: scoped ? `${resolved}?scoped` : resolved,
            namespace: scoped ? "qp-css-scoped" : "qp-css-module",
          };
        },
      );
      build.onLoad(
        { filter: /.*/, namespace: "qp-css-scoped" },
        async (args) => {
          const realPath = args.path.replace(/\?scoped$/, "");
          const raw = await Bun.file(realPath).text();
          const { css: scopedCss } = scopeModuleCss(raw, realPath);
          const css = scopedCss.replace(
            /url\((["']?)\/public\/([^)"']+)\1\)/g,
            (_m: string, _q: string, rest: string) =>
              `url("data:qp-public,${rest}")`,
          );
          if (isEntryStylePath(realPath)) {
            return { contents: css, loader: "css" };
          }
          return {
            contents: styleModuleSource(
              css,
              styleInjectionId(`module:${realPath}`),
            ),
            loader: "js",
          };
        },
      );
      build.onLoad(
        { filter: /.*/, namespace: "qp-css-module" },
        async (args) => {
          const raw = await Bun.file(args.path).text();
          const { mapping } = scopeModuleCss(raw, args.path);
          const entries = Object.entries(mapping)
            .map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v)}`)
            .join(",");
          return {
            contents: `import ${JSON.stringify(`${args.path}?scoped`)};\nexport default {${entries}};`,
            loader: "js",
          };
        },
      );
    },
  };
}

// Plain .css and third-party stylesheet imports: entry-graph files stay
// native CSS (aggregated into the entry stylesheet); lazy-graph files
// become style-injection JS modules id'd by package+path (or source
// path). Vendor CSS in node_modules keeps its url() references resolved
// relative to document.baseURI — see fixVendorFontUrls in bun-build-lib.
const VENDOR_CSS_INJECT = new Set([
  "/node_modules/monaco-editor/",
  "/node_modules/@xterm/",
  "/node_modules/katex/",
]);

export function isVendorInjectCss(path: string): boolean {
  const normalized = path.split("\\").join("/");
  return [...VENDOR_CSS_INJECT].some((prefix) => normalized.includes(prefix));
}

const FONT_MIME: Record<string, string> = {
  woff2: "font/woff2",
  woff: "font/woff",
  ttf: "font/ttf",
  otf: "font/otf",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

// Vendor stylesheets reference fonts/assets by relative url(); inside a
// JS-injected <style> they would resolve against the document instead
// of the stylesheet. Inline them as data URIs like Bun's CSS loader.
export async function inlineVendorUrls(
  css: string,
  cssPath: string,
): Promise<string> {
  const dir = dirname(cssPath);
  const matches = [...css.matchAll(/url\(([^)]+)\)/g)];
  let out = css;
  for (const m of matches.reverse()) {
    const raw = (m[1] ?? "").trim().replace(/^["']|["']$/g, "");
    if (
      raw.startsWith("data:") ||
      raw.startsWith("http://") ||
      raw.startsWith("https://") ||
      raw.startsWith("/") ||
      raw.startsWith("#")
    ) {
      continue;
    }
    const clean = raw.split(/[?#]/)[0] ?? raw;
    const ext = clean.split(".").pop()?.toLowerCase() ?? "";
    const mime = FONT_MIME[ext];
    if (!mime) continue;
    const file = Bun.file(join(dir, clean));
    if (!(await file.exists())) continue;
    const b64 = Buffer.from(await file.arrayBuffer()).toString("base64");
    out =
      out.slice(0, m.index) +
      `url("data:${mime};base64,${b64}")` +
      out.slice(m.index + m[0].length);
  }
  return out;
}

export function cssPlugin() {
  return {
    name: "qwenpaw-css",
    setup(build: BuildApi) {
      build.onLoad({ filter: /\.css$/ }, async (args) => {
        const raw = await Bun.file(args.path).text();
        const css = isVendorInjectCss(args.path)
          ? await inlineVendorUrls(raw, args.path)
          : raw.replace(
              /url\((["']?)\/public\/([^)"']+)\1\)/g,
              (_m: string, _q: string, rest: string) =>
                `url("data:qp-public,${rest}")`,
            );
        if (isEntryStylePath(args.path)) {
          return { contents: css, loader: "css" };
        }
        const key = args.path.split("\\").join("/");
        const idKey = key.includes("/node_modules/")
          ? `vendor:${key.split("/node_modules/")[1]}`
          : `css:${key}`;
        return {
          contents: styleModuleSource(css, styleInjectionId(idKey)),
          loader: "js",
        };
      });
    },
  };
}
