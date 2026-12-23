import { describe, expect, it } from "vitest";
import { sanitizeHtml, sanitizeMathHtml, sanitizeSvg } from "./sanitizeHtml";

describe("sanitizeHtml", () => {
  it("strips script and event handlers from SVG", () => {
    const out = sanitizeSvg(
      '<svg onload="alert(1)"><script>alert(1)</script><text>ok</text></svg>',
    );
    expect(out).not.toContain("<script");
    expect(out).not.toContain("onload");
    expect(out).toContain("<svg");
  });

  it("strips javascript hrefs from math html", () => {
    const out = sanitizeMathHtml(
      '<math><mi>x</mi><annotation-xml encoding="text/html"><a href="javascript:alert(1)">click</a></annotation-xml></math>',
    );
    expect(out).not.toContain("javascript:");
  });

  it("keeps benign markup", () => {
    expect(sanitizeHtml("<b>hello</b>")).toContain("<b>hello</b>");
  });
});
