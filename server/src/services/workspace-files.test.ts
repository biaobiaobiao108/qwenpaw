import { describe, expect, test } from "bun:test";
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  InvalidWorkspacePath,
  resolveWorkspacePath,
} from "./workspace-files.ts";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "qp-ws-"));
  const outside = mkdtempSync(join(tmpdir(), "qp-outside-"));
  writeFileSync(join(outside, "secret.txt"), "secret");
  writeFileSync(join(root, "ok.txt"), "ok");
  symlinkSync(join(outside, "secret.txt"), join(root, "link.txt"));
  symlinkSync(outside, join(root, "linkdir"), "dir");
  return root;
}

describe("resolveWorkspacePath symlink escape", () => {
  test("rejects a symlinked file pointing outside the workspace", () => {
    const root = fixture();
    expect(() => resolveWorkspacePath(root, "link.txt")).toThrow(
      InvalidWorkspacePath,
    );
  });

  test("rejects paths through a symlinked directory", () => {
    const root = fixture();
    expect(() => resolveWorkspacePath(root, "linkdir/secret.txt")).toThrow(
      InvalidWorkspacePath,
    );
  });

  test("allows regular files inside the workspace", () => {
    const root = fixture();
    expect(resolveWorkspacePath(root, "ok.txt")).toContain("ok.txt");
  });
});
