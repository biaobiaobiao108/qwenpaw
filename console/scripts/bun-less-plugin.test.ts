import { describe, expect, it } from "bun:test";

import {
  isEntryStylePath,
  scopeModuleCss,
  styleInjectionId,
  styleModuleSource,
} from "./bun-less-plugin";

const TEST_PATH = "/test/module.less";

describe("scopeModuleCss", () => {
  it("does not corrupt class names that share a prefix", () => {
    const { css, mapping } = scopeModuleCss(
      ".compat,.compatContent{display:contents}" +
        ".compat:hover{color:red}" +
        ".chatMainArea .chat{height:100%}",
      TEST_PATH,
    );
    expect(mapping.compatContent).toBeTruthy();
    expect(mapping.compat).toBeTruthy();
    expect(css).toContain(`.${mapping.compatContent}{display:contents}`);
    expect(css).toContain(`.${mapping.compat},`);
    expect(css).toContain(`.${mapping.compat}:hover`);
    expect(css).toContain(
      `.${mapping.chatMainArea} .${mapping.chat}{height:100%}`,
    );
    // The corruption signature: a scoped name glued onto another class.
    expect(css).not.toContain(`${mapping.compat}Content`);
    expect(css).not.toContain(`${mapping.chat}MainArea`);
  });

  it("leaves :global contents unscoped", () => {
    const { css, mapping } = scopeModuleCss(
      ".local :global(.raw .also-raw){color:blue}",
      TEST_PATH,
    );
    expect(css).toContain(`.${mapping.local} .raw .also-raw`);
    expect(mapping.raw).toBeUndefined();
  });

  it("rewrites bare :global (block form compiled by Less) to unscoped selectors", () => {
    const { css, mapping } = scopeModuleCss(
      ".local :global .raw .also-raw{color:blue}" +
        ".local :global .a, .b{color:red}" +
        ":global .top{color:green}" +
        '.local :global [class*="x"] .c{top:0}',
      TEST_PATH,
    );
    expect(css).not.toContain(":global");
    expect(css).toContain(`.${mapping.local} .raw .also-raw`);
    expect(mapping.raw).toBeUndefined();
    expect(mapping.alsoRaw).toBeUndefined();
    expect(css).toContain(`.${mapping.local} .a`);
    expect(css).toContain(`, .${mapping.b}{color:red}`);
    expect(css).toContain(".top{color:green}");
    expect(css).toContain(`.${mapping.local} [class*="x"] .c{top:0}`);
  });

  it("keeps commas inside :is() within a bare :global tail", () => {
    const { css, mapping } = scopeModuleCss(
      ".local :global :is(.anticon,.lucide){color:blue}" + ".other{top:0}",
      TEST_PATH,
    );
    expect(css).not.toContain(":global");
    expect(css).toContain(`.${mapping.local} :is(.anticon,.lucide)`);
    expect(mapping.anticon).toBeUndefined();
    expect(css).toContain(`.${mapping.other}{top:0}`);
  });

  it("rewrites bare :global on the first rule inside @media", () => {
    const { css, mapping } = scopeModuleCss(
      "@media (max-width:600px){.local :global .raw{color:blue}}" +
        "@supports (display:grid){.local :global .grid{top:0}}",
      TEST_PATH,
    );
    expect(css).not.toContain(":global");
    expect(css).toContain(`.${mapping.local} .raw{color:blue}`);
    expect(css).toContain(`.${mapping.local} .grid{top:0}`);
    expect(mapping.raw).toBeUndefined();
    expect(mapping.grid).toBeUndefined();
  });

  it("does not rewrite :global inside declaration strings", () => {
    const { css, mapping } = scopeModuleCss(
      '.local{content:":global .x"}' + ".local2{top:0}",
      TEST_PATH,
    );
    expect(css).toContain('content:":global .x"');
    expect(css).toContain(`.${mapping.local2}{top:0}`);
  });

  it("does not corrupt url() contents while scoping", () => {
    const { css, mapping } = scopeModuleCss(
      '.banner{background:url("data:qp-public,qwenpawBack.png")}' +
        ".png{color:red}",
      TEST_PATH,
    );
    expect(css).toContain('url("data:qp-public,qwenpawBack.png")');
    expect(mapping.banner).toBeTruthy();
    expect(css).not.toContain("qwenpawBack_png");
  });
});

describe("style injection", () => {
  it("dedupes by stable id and escapes style terminators", () => {
    const src = styleModuleSource(
      ".a{color:red}/*</style>*/",
      styleInjectionId("less:/x/y.less"),
    );
    expect(src).toContain('document.getElementById("qp-css-');
    expect(src).not.toContain("/*</style>*/");
    expect(src).toContain("<\\\\/style>");
    expect(src).toContain("textContent");
  });

  it("rewrites qp-public placeholders for document-relative resolution", () => {
    const src = styleModuleSource(
      '.a{background:url("data:qp-public,qwenpawBack.png")}',
      "qp-css-x",
    );
    expect(src).toContain('url(\\"qwenpawBack.png\\")');
    expect(src).not.toContain("data:qp-public");
  });

  it("keeps shell styles in the entry stylesheet and lazy pages out", () => {
    expect(isEntryStylePath("/repo/console/src/styles/tokens.css")).toBe(true);
    expect(
      isEntryStylePath("/repo/console/src/layouts/index.module.less"),
    ).toBe(true);
    expect(
      isEntryStylePath("/repo/console/src/pages/Chat/index.module.less"),
    ).toBe(false);
    expect(
      isEntryStylePath("/repo/console/node_modules/katex/dist/katex.min.css"),
    ).toBe(false);
    expect(
      isEntryStylePath(
        "/repo/console/node_modules/monaco-editor/min/vs/editor/editor.main.css",
      ),
    ).toBe(false);
  });
});
