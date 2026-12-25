import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  isEntryStylePath,
  scopeModuleCss,
  styleInjectionId,
  styleModuleSource,
} from "./bun-css-plugin";

const TEST_PATH = "/test/module.module.css";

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

  it("leaves :global(...) contents unscoped", () => {
    const { css, mapping } = scopeModuleCss(
      ".local :global(.raw .also-raw){color:blue}",
      TEST_PATH,
    );
    expect(css).toContain(`.${mapping.local} .raw .also-raw`);
    expect(mapping.raw).toBeUndefined();
  });

  it("hoists block-form :global rules into :global(...)", () => {
    const { css, mapping } = scopeModuleCss(
      ".local{color:red;:global{.raw{color:blue}.also-raw{top:0}}}",
      TEST_PATH,
    );
    expect(css).not.toContain(":global");
    expect(css).toContain(
      `.${mapping.local}{color:red;.raw{color:blue}.also-raw{top:0}}`,
    );
    expect(mapping.raw).toBeUndefined();
    expect(mapping.alsoRaw).toBeUndefined();
  });

  it("hoists top-level :global blocks and keeps nested rules inside", () => {
    const { css, mapping } = scopeModuleCss(
      ":global{.wrap{color:red;&:hover{color:blue}}}" + ".local{top:0}",
      TEST_PATH,
    );
    expect(css).toContain(".wrap{color:red;&:hover{color:blue}}");
    expect(css).toContain(`.${mapping.local}{top:0}`);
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

  it("keeps history-only message visibility rules scoped", () => {
    const chatStylesPath = join(
      import.meta.dir,
      "../src/pages/Chat/index.module.css",
    );
    const { css, mapping } = scopeModuleCss(
      readFileSync(chatStylesPath, "utf8"),
      chatStylesPath,
    );
    const historyMode = mapping.historyMode;

    expect(historyMode).toBeTruthy();
    expect(css).toContain(
      `.${historyMode} .qwenpaw-chat-anywhere-message-list-bubble-wrapper,`,
    );
    expect(css).toContain(
      `.${historyMode} .qwenpaw-chat-anywhere-message-list-anchors {`,
    );
  });
});

describe("style injection", () => {
  it("dedupes by stable id and escapes style terminators", () => {
    const src = styleModuleSource(
      ".a{color:red}/*</style>*/",
      styleInjectionId("module:/x/y.module.css"),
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
    expect(isEntryStylePath("/repo/console/src/layouts/index.module.css")).toBe(
      true,
    );
    expect(
      isEntryStylePath("/repo/console/src/pages/Chat/index.module.css"),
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
