import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installServerLogMirror, logMirrorDisabled } from "./server-log.ts";

describe("server log mirror", () => {
  test("mirrors console and stdout writes, restores, and ignores double install", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-log-"));
    const restore = installServerLogMirror(dir, {});
    expect(restore).not.toBeNull();
    try {
      expect(installServerLogMirror(dir, {})).toBe(restore);
      console.log("mirror-preview-line");
      process.stdout.write("mirror-stdout-line\n");
      expect(readFileSync(join(dir, "qwenpaw.log"), "utf8")).toContain(
        "mirror-preview-line",
      );
      expect(readFileSync(join(dir, "qwenpaw.log"), "utf8")).toContain(
        "mirror-stdout-line",
      );
    } finally {
      restore!();
    }
    const before = readFileSync(join(dir, "qwenpaw.log"), "utf8");
    console.log("mirror-after-restore-line");
    expect(readFileSync(join(dir, "qwenpaw.log"), "utf8")).toBe(before);
  });

  test("respects the opt-out env flag", () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-log-"));
    expect(logMirrorDisabled({ QWENPAW_LOG_MIRROR: "off" })).toBe(true);
    expect(logMirrorDisabled({ QWENPAW_LOG_MIRROR: "0" })).toBe(true);
    expect(logMirrorDisabled({})).toBe(false);
    expect(
      installServerLogMirror(dir, { QWENPAW_LOG_MIRROR: "off" }),
    ).toBeNull();
  });
});
