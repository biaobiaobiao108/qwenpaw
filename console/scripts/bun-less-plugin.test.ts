import { describe, expect, it } from "bun:test";

import { scopeModuleCss } from "./bun-less-plugin";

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
});
