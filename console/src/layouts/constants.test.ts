/**
 * Tests for layouts/constants.
 *
 * Covers:
 * - URL constants
 * - getWebsiteLang()
 * - getDocsUrl(), getFaqUrl(), getReleaseNotesUrl()
 * - UPDATE_MD structure
 */
import { describe, it, expect } from "vitest";
import {
  GITHUB_URL,
  getWebsiteLang,
  getDocsUrl,
  getFaqUrl,
  getReleaseNotesUrl,
  UPDATE_MD,
} from "./constants";

describe("URL constants", () => {
  it("GITHUB_URL points to QwenPaw repo", () => {
    expect(GITHUB_URL).toContain("github.com");
    expect(GITHUB_URL).toContain("QwenPaw");
  });
});

describe("getWebsiteLang", () => {
  it.each([
    ["zh", "zh"],
    ["zh-CN", "zh"],
    ["zh-TW", "zh"],
    ["en", "en"],
    ["en-US", "en"],
    ["ja", "en"],
    ["ru", "en"],
  ])("returns %s for input %s", (input, expected) => {
    expect(getWebsiteLang(input)).toBe(expected);
  });
});

describe("getDocsUrl", () => {
  it("includes lang param", () => {
    const url = getDocsUrl("zh");
    expect(url).toContain("lang=zh");
    expect(url).toContain("/docs/intro");
  });
});

describe("getFaqUrl", () => {
  it("includes lang param", () => {
    const url = getFaqUrl("en");
    expect(url).toContain("lang=en");
    expect(url).toContain("/docs/faq");
  });
});

describe("getReleaseNotesUrl", () => {
  it("includes lang param", () => {
    const url = getReleaseNotesUrl("zh");
    expect(url).toContain("lang=zh");
    expect(url).toContain("/release-notes");
  });
});

describe("UPDATE_MD", () => {
  it("has entries for zh and en", () => {
    expect(UPDATE_MD).toHaveProperty("zh");
    expect(UPDATE_MD).toHaveProperty("en");
    expect(UPDATE_MD).not.toHaveProperty("ru");
  });

  it("each entry is a non-empty string", () => {
    for (const [, md] of Object.entries(UPDATE_MD)) {
      expect(typeof md).toBe("string");
      expect(md.length).toBeGreaterThan(0);
    }
  });
});
