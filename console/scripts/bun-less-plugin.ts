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

// CSS delivery: Bun.build emits one entry CSS asset containing the CSS
// of every chunk (splitting does not split CSS), so first-load CSS cost
// grows with every lazy page. Instead, every style module is compiled
// to a JS module that injects a <style> element on evaluation: styles
// then ride the normal JS code splitting and load with the chunk that
// needs them. Only the entry graph's styles are extracted back into the
// linked entry stylesheet by finishBuild (see bun-build-lib) so first
// paint stays render-blocking CSS, not JS-injected styles. Injection
// is deduped by an id derived from the source path (or package name),
// and textContent keeps `</style>`/comment handling to a single escape.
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

// Modules whose styles belong to the initial entry graph stay in the
// linked entry stylesheet. Everything else is injected by its chunk.
// Keep this list to what the shell (App/MainLayout/Chat landing) needs
// for first paint; an incorrectly listed lazy page only costs bytes.
export const ENTRY_STYLE_SOURCES: ReadonlySet<string> = new Set([
  "console/src/styles/tokens.css",
  "console/src/styles/layout.css",
  "console/src/styles/form-override.css",
  "console/src/styles/workspace.css",
  "console/src/layouts/index.module.less",
  "console/src/layouts/sidebarA.module.less",
  "console/src/layouts/dockableSidebar.module.less",
  "console/src/layouts/sidebarSessionList.module.less",
  "console/src/layouts/sidebarSettingsPanel.module.less",
  "console/src/layouts/localAvatarPicker.module.less",
  "console/src/components/SessionItem/sessionItem.module.less",
  "console/src/components/SessionItem/SessionActions.module.less",
  "console/src/components/SessionGroupHeader/index.module.less",
  "console/src/components/AgentSelector/index.module.less",
  "console/src/components/PageShell/index.module.less",
  "console/src/components/PageHeader/index.module.less",
  "console/src/components/LanguageSwitcher/index.module.less",
  "console/src/components/ThemeToggleButton/index.module.less",
  "console/src/components/ConsolePollService/index.module.less",
  "console/src/components/interaction/PressFeedback.module.less",
  "console/src/components/interaction/SharedModal.module.less",
  "console/src/components/interaction/SettingsDrawer.module.less",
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
  // Less compiles block-form `:global { ... }` (55+ call sites) to a
  // bare `:global` combinator (`.a :global .b`), which browsers reject
  // as an invalid selector, silently dropping the whole rule. Rewrite
  // it to the functional form the parking step below already handles:
  // everything after a bare `:global` up to the end of that selector
  // is global. A selector list (`,` at depth 0) or the declaration
  // block (`{`) ends the bare scope. Strings, attribute brackets,
  // parens and comments are tracked so delimiters inside them do not
  // end the scope early.
  const normalizeBareGlobal = (input: string): string => {
    let out = "";
    let i = 0;
    // Stack of open blocks: "at" for grouping at-rules (@media,
    // @supports, @keyframes, ...) whose contents are again selector
    // preludes, "rule" for style/declaration blocks. A bare :global
    // can only appear in a selector prelude: at the top level or
    // directly inside a grouping at-rule. The previous boolean flag
    // lost the first rule inside every @media block.
    const blockStack: Array<"at" | "rule"> = [];
    let prelude = "";
    const inSelector = () =>
      blockStack.length === 0 || blockStack[blockStack.length - 1] === "at";
    let paren = 0;
    let bracket = 0;
    type Mode = "normal" | "string" | "comment";
    let mode: Mode = "normal";
    let quote = "";
    const bareAt = (pos: number) =>
      input.startsWith(":global", pos) &&
      !input.startsWith(":global(", pos) &&
      !/[-_a-zA-Z0-9]/.test(input[pos + 7] ?? " ");
    while (i < input.length) {
      const ch = input[i] as string;
      if (mode === "string") {
        out += ch;
        if (ch === "\\") {
          if (i + 1 < input.length) {
            out += input[i + 1];
            i += 2;
            continue;
          }
        } else if (ch === quote) {
          mode = "normal";
        }
        i += 1;
        continue;
      }
      if (mode === "comment") {
        out += ch;
        if (ch === "*" && input[i + 1] === "/") {
          out += "/";
          i += 2;
          mode = "normal";
          continue;
        }
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        mode = "string";
        quote = ch;
        out += ch;
        i += 1;
        continue;
      }
      if (ch === "/" && input[i + 1] === "*") {
        mode = "comment";
        out += "/*";
        i += 2;
        continue;
      }
      if (ch === "{") {
        const head = prelude.trimStart();
        blockStack.push(
          /^@(?:media|supports|container|layer|scope|document|-moz-document|keyframes|-webkit-keyframes|-moz-keyframes)\b/.test(
            head,
          )
            ? "at"
            : "rule",
        );
        prelude = "";
        paren = 0;
        bracket = 0;
        out += ch;
        i += 1;
        continue;
      }
      if (ch === "}") {
        blockStack.pop();
        prelude = "";
        paren = 0;
        bracket = 0;
        out += ch;
        i += 1;
        continue;
      }
      prelude += ch;
      if (ch === ";") prelude = "";
      if (ch === "(") paren += 1;
      else if (ch === ")") paren = Math.max(0, paren - 1);
      else if (ch === "[") bracket += 1;
      else if (ch === "]") bracket = Math.max(0, bracket - 1);
      if (inSelector() && paren === 0 && bracket === 0 && bareAt(i)) {
        // Capture the rest of this selector: up to a top-level
        // separator (`,` ends this selector; `{` opens the block)
        // or a line comment. Track nesting of (), [] and strings
        // the same way so `:is(.a, .b)` commas stay inside.
        let j = i + 7;
        let depthParen = 0;
        let depthBracket = 0;
        let innerMode: Mode = "normal";
        let innerQuote = "";
        while (j < input.length) {
          const c = input[j] as string;
          if (innerMode === "string") {
            if (c === "\\") j += 1;
            else if (c === innerQuote) innerMode = "normal";
            j += 1;
            continue;
          }
          if (innerMode === "comment") {
            if (c === "*" && input[j + 1] === "/") {
              innerMode = "normal";
              j += 2;
              continue;
            }
            j += 1;
            continue;
          }
          if (c === '"' || c === "'") {
            innerMode = "string";
            innerQuote = c;
          } else if (c === "/" && input[j + 1] === "*") {
            innerMode = "comment";
            j += 1;
          } else if (c === "(") depthParen += 1;
          else if (c === ")") depthParen = Math.max(0, depthParen - 1);
          else if (c === "[") depthBracket += 1;
          else if (c === "]") depthBracket = Math.max(0, depthBracket - 1);
          else if (
            depthParen === 0 &&
            depthBracket === 0 &&
            (c === "{" || c === ",")
          ) {
            break;
          }
          j += 1;
        }
        const tail = input.slice(i + 7, j).trim();
        out += tail ? `:global(${tail})` : "";
        i = j;
        continue;
      }
      out += ch;
      i += 1;
    }
    return out;
  };
  css = normalizeBareGlobal(css);
  // url(...) contents (data URIs, /public placeholders) contain dots that
  // the class-name rewrite below would corrupt (e.g. turning
  // "qwenpawBack.png" into a scoped class). Park them first.
  const urls: string[] = [];
  let working0 = css.replace(/url\([^)]*\)/g, (m) => {
    urls.push(m);
    return `url(\u0003${urls.length - 1}\u0004)`;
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
  const globals: string[] = [];
  let working = working0.replace(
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
  scopedCss = scopedCss.replace(
    /url\(\u0003(\d+)\u0004\)/g,
    (_m, i: string) => urls[Number(i)] ?? "",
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
      build.onLoad({ filter: /.*/, namespace: "less-plain" }, async (args) => {
        const css = await compileLess(args.path);
        if (isEntryStylePath(args.path)) {
          return { contents: css, loader: "css" };
        }
        return {
          contents: styleModuleSource(
            css,
            styleInjectionId(`less:${args.path}`),
          ),
          loader: "js",
        };
      });
      build.onLoad({ filter: /.*/, namespace: "less-scoped" }, async (args) => {
        const realPath = args.path.replace(/\?scoped$/, "");
        const { css } = scopeModuleCss(await compileLess(realPath), realPath);
        if (isEntryStylePath(realPath)) {
          return { contents: css, loader: "css" };
        }
        return {
          contents: styleModuleSource(
            css,
            styleInjectionId(`less-module:${realPath}`),
          ),
          loader: "js",
        };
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

export function resolveDirOf(path: string): string {
  return dirname(path);
}
