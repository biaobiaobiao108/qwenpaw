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
