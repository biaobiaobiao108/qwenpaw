import { afterEach, mock } from "bun:test";

// Bun test preload, wired through bunfig.toml [test] preload because
// bun test does not read Vite setupFiles. Holds the jsdom polyfills and
// the Vitest-parity shims (CSS modules, aliases, define globals) that
// the suite relied on under the previous Vitest setup.

// CSS modules identity plugin: bun returns the file path for
// .module.less imports (styles.<class> === undefined), while
// vitest (css: true) supplies class-name mappings. Register an
// identity proxy so styles.drawerFullscreen === "drawerFullscreen".
function cssModuleHiddenRules(source: string, suffix: string): string {
  // Strip @media blocks (jsdom viewport leaves them inactive at
  // the default width vitest uses), then keep top-level single-class
  // rules whose DIRECT declarations hide elements:
  // .foo { display: none; }. Nested blocks (e.g.
  // .foo { &::-webkit-scrollbar { display: none; } }) must not be
  // promoted to the parent selector.
  let stripped = "";
  let i = 0;
  while (i < source.length) {
    const at = source.indexOf("@media", i);
    if (at < 0) {
      stripped += source.slice(i);
      break;
    }
    stripped += source.slice(i, at);
    const open = source.indexOf("{", at);
    if (open < 0) break;
    let depth = 0;
    let j = open;
    for (; j < source.length; j++) {
      if (source[j] === "{") depth++;
      else if (source[j] === "}") {
        depth--;
        if (depth === 0) {
          j++;
          break;
        }
      }
    }
    i = j;
  }
  const rules: string[] = [];
  let depth = 0;
  let selectorStart = 0;
  let blockStart = -1;
  for (let pos = 0; pos < stripped.length; pos++) {
    const ch = stripped[pos];
    if (ch === "{") {
      if (depth === 0) blockStart = pos;
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0 && blockStart >= 0) {
        const selector = stripped.slice(selectorStart, blockStart).trim();
        const body = stripped.slice(blockStart + 1, pos);
        // Drop nested blocks, keep only direct declarations.
        let direct = "";
        let inner = 0;
        for (const c of body) {
          if (c === "{") inner++;
          else if (c === "}") inner--;
          else if (inner === 0) direct += c;
        }
        const m = selector.match(/^\.([A-Za-z_][\w-]*)$/);
        if (m) {
          if (/display\s*:\s*none/.test(direct)) {
            rules.push(`.${m[1]}__${suffix} { display: none; }`);
          } else if (/visibility\s*:\s*hidden/.test(direct)) {
            rules.push(`.${m[1]}__${suffix} { visibility: hidden; }`);
          }
        }
        selectorStart = pos + 1;
        blockStart = -1;
      }
    }
  }
  return rules.join("\n");
}

Bun.plugin({
  name: "test-css-modules",
  setup(build) {
    build.onLoad({ filter: /\.module\.(less|css)$/ }, async (args) => {
      // Scoped token per file, like vitest css:true hashing: the
      // class name stays a substring (toContain("drawerFullscreen")
      // still matches) but different files never collide on the
      // same token (PageHeader's own pageHeader vs a page's).
      let hash = 0;
      for (const ch of args.path) hash = (hash * 31 + ch.charCodeAt(0)) | 0;
      const suffix = Math.abs(hash).toString(36);
      // Inject display:none rules so testing-library's
      // accessibility visibility matches vitest css:true (e.g.
      // .mobileNavigation is desktop-hidden in the real sheet).
      let css: string;
      try {
        const source = await Bun.file(args.path).text();
        css = cssModuleHiddenRules(source, suffix);
      } catch {
        css = "";
      }
      const inject =
        css.length > 0
          ? `if (typeof document !== "undefined") { const s = document.createElement("style"); s.setAttribute("data-cssmod", ${JSON.stringify(args.path)}); s.textContent = ${JSON.stringify(css)}; document.head.appendChild(s); }\n`
          : "";
      return {
        contents:
          inject +
          `export default new Proxy({}, { get: (_t, prop) => typeof prop === "string" ? prop + "__${suffix}" : undefined });\n`,
        loader: "js",
      };
    });
  },
});

// Vitest alias parity (vite.config.ts test.alias): bun does not
// read Vite aliases, so resolve the same replacements here.
// @agentscope-ai/design and @agentscope-ai/icons are replaced by
// the lightweight test stubs; react/lucide-react are pinned to
// the console copies; @agentscope-ai/chat resolves to its ESM
// entry; @qwenpaw/plugin-sdk resolves to the shared frontend SDK.
import { dirname as _dirname, join as _join } from "node:path";
import { fileURLToPath as _fileURLToPath } from "node:url";

const _testDir = _dirname(_fileURLToPath(import.meta.url));
const _consoleRoot = _join(_testDir, "..", "..");
const _alias = (spec: string): string | null => {
  if (spec === "@agentscope-ai/design")
    return _join(_testDir, "design-mock.ts");
  if (spec === "@agentscope-ai/icons") return _join(_testDir, "icons-mock.ts");
  // Bare specifiers resolve through the console directory (walking up
  // to the root install in CI, where console/node_modules does not
  // exist) instead of hardcoding console/node_modules paths, which
  // only exist on the maintainer machine. Resolution from
  // _consoleRoot still prefers a local console copy when present, so
  // the single-copy pinning for react/react-dom is preserved.
  const resolveThroughConsole = (fallbackRel: string): string => {
    try {
      return Bun.resolveSync(spec, _consoleRoot);
    } catch {
      return _join(_consoleRoot, fallbackRel);
    }
  };
  if (spec === "react")
    return resolveThroughConsole("node_modules/react/index.js");
  if (spec.startsWith("react/") || spec.startsWith("react-dom/"))
    return resolveThroughConsole(`node_modules/${spec}`);
  if (spec === "react-dom")
    return resolveThroughConsole("node_modules/react-dom/index.js");
  if (spec === "lucide-react")
    return resolveThroughConsole(
      "node_modules/lucide-react/dist/esm/lucide-react.js",
    );
  if (spec === "@agentscope-ai/chat")
    return resolveThroughConsole(
      "node_modules/@agentscope-ai/chat/lib/index.js",
    );
  if (spec.startsWith("@agentscope-ai/chat/")) {
    try {
      return Bun.resolveSync(spec, _consoleRoot);
    } catch {
      return _join(_consoleRoot, "node_modules", spec);
    }
  }
  if (spec === "vitest") return _join(_testDir, "vitest.ts");
  if (spec === "@qwenpaw/plugin-sdk")
    return _join(_consoleRoot, "..", "src/qwenpaw/plugins/frontend/index.js");
  return null;
};
Bun.plugin({
  name: "test-vitest-alias",
  setup(build) {
    build.onResolve({ filter: /./ }, (args) => {
      const replacement = _alias(args.path);
      return replacement === null ? undefined : { path: replacement };
    });
  },
});

await import("@testing-library/jest-dom");

// Vite `define` globals (vite.config.ts): bun test does not apply
// Vite define replacements, so bare identifiers VITE_API_BASE_URL /
// TOKEN / MOBILE must exist as globals or module code throws
// ReferenceError. Values mirror the vitest defaults (env unset).
Object.assign(globalThis, {
  VITE_API_BASE_URL: process.env.VITE_API_BASE_URL ?? "",
  TOKEN: process.env.TOKEN ?? "",
  MOBILE: false,
});

Object.defineProperty(HTMLElement.prototype, "scrollTo", {
  configurable: true,
  writable: true,
  value: function (options: ScrollToOptions) {
    this.scrollTop = options.top ?? this.scrollTop;
    this.scrollLeft = options.left ?? this.scrollLeft;
  },
});

const localStorageMock = (() => {
  let store: Record<string, string> = {};
  return {
    getItem: mock((key: string) => store[key] || null),
    setItem: mock((key: string, value: string) => {
      store[key] = value;
    }),
    removeItem: mock((key: string) => {
      delete store[key];
    }),
    clear: mock(() => {
      store = {};
    }),
    get length() {
      return Object.keys(store).length;
    },
    key: mock((i: number) => Object.keys(store)[i] || null),
  };
})();
Object.defineProperty(globalThis, "localStorage", { value: localStorageMock });

Object.defineProperty(window, "matchMedia", {
  writable: true,
  value: mock((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: mock(() => {}),
    removeListener: mock(() => {}),
    addEventListener: mock(() => {}),
    removeEventListener: mock(() => {}),
    dispatchEvent: mock(() => {}),
  })),
});

global.ResizeObserver = mock(function () {
  return {
    observe: mock(() => {}),
    unobserve: mock(() => {}),
    disconnect: mock(() => {}),
  };
}) as unknown as typeof ResizeObserver;

global.IntersectionObserver = mock(function () {
  return {
    observe: mock(() => {}),
    unobserve: mock(() => {}),
    disconnect: mock(() => {}),
  };
}) as unknown as typeof IntersectionObserver;

// Vitest globals:true auto-registers RTL cleanup; bun test does not
// expose a global afterEach, so register it explicitly to keep
// rendered trees from leaking between tests in the same file.
// jsdom under bun is slower than under Vitest on loaded machines;
// raise the async util timeout so findBy/waitFor do not flake at 1s.
const { cleanup, configure } = await import("@testing-library/react");
configure({ asyncUtilTimeout: 5000 });
afterEach(() => {
  cleanup();
});
