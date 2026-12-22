import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileUrl } from "../agents/tools/file-io.ts";
import {
  cleanupOutboundMedia,
  cleanupOutboundRoot,
  outboundRoot,
  stageOutboundFileSync,
  updateOutboundMedia,
} from "./outbound-media.ts";
import { fileUrlToPath, localMediaPath, mediaBasename } from "./media-paths.ts";

let dir: string;
let workspace: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-outbound-"));
  workspace = join(dir, "ws");
  mkdirSync(workspace, { recursive: true });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function stateOf(dest: string): Record<string, unknown> {
  const directory = join(dest, "..", "..");
  return JSON.parse(
    readFileSync(join(directory, ".state.json"), "utf8"),
  ) as Record<string, unknown>;
}

describe("media-paths", () => {
  test("fileUrlToPath / localMediaPath match Python rules", () => {
    expect(fileUrlToPath("file:///tmp/a%20b.txt")).toBe("/tmp/a b.txt");
    expect(fileUrlToPath("file://localhost/tmp/a.txt")).toBe("/tmp/a.txt");
    expect(fileUrlToPath("https://example.com/a.txt")).toBe(
      "https://example.com/a.txt",
    );
    expect(localMediaPath("file:///tmp/a.txt")).toBe("/tmp/a.txt");
    expect(localMediaPath("https://example.com/a.txt")).toBeNull();
    expect(localMediaPath("data:image/png;base64,xx")).toBeNull();
    expect(mediaBasename("/tmp/dir/file.txt")).toBe("file.txt");
    expect(mediaBasename("C:\\dir\\file.txt")).toBe("file.txt");
  });
});

describe("stageOutboundFileSync", () => {
  test("in-workspace files pass through resolved", () => {
    const inside = join(workspace, "f.txt");
    writeFileSync(inside, "data");
    expect(stageOutboundFileSync(inside, workspace)).toBe(inside);
  });

  test("outside files are snapshotted with state", () => {
    const outside = join(dir, "outside.bin");
    writeFileSync(outside, "payload");
    const dest = stageOutboundFileSync(outside, workspace);
    expect(dest.startsWith(join(workspace, "media", "outbound"))).toBe(true);
    expect(readFileSync(dest, "utf8")).toBe("payload");
    const state = stateOf(dest);
    expect(state.schema).toBe("qwenpaw.outbound-media.v1");
    expect(state.name).toBe("outside.bin");
    expect(state.pending).toEqual([]);
    expect(typeof state.expires_at).toBe("number");
  });

  test("missing source and directories throw", () => {
    expect(() => stageOutboundFileSync(join(dir, "nope"), workspace)).toThrow();
    expect(() => stageOutboundFileSync(dir, workspace)).toThrow(
      "Outbound media source must be a regular file",
    );
  });

  test("symlinked media root is rejected", () => {
    mkdirSync(join(workspace, "media"));
    const real = join(dir, "realmedia");
    mkdirSync(real);
    symlinkSync(real, join(workspace, "media", "outbound"), "dir");
    const outside = join(dir, "o.txt");
    writeFileSync(outside, "x");
    expect(() => stageOutboundFileSync(outside, workspace)).toThrow(
      "Outbound media directory must not be a symlink",
    );
  });
});

describe("pins and cleanup", () => {
  test("update pins and releases, cleanup expires unpinned only", async () => {
    const outside = join(dir, "o.txt");
    writeFileSync(outside, "x");
    const dest = stageOutboundFileSync(outside, workspace);
    const url = pathToFileUrl(dest);
    const parts = [{ type: "image", image_url: url }];

    await updateOutboundMedia(workspace, parts, "delivery-1", {
      pending: true,
    });
    expect(stateOf(dest).pending).toEqual(["delivery-1"]);

    const root = outboundRoot(workspace);
    const [total1, count1] = cleanupOutboundRoot(root);
    expect(count1).toBe(1);
    expect(total1).toBe(1);

    await updateOutboundMedia(workspace, parts, "delivery-1", {
      pending: false,
    });
    expect(stateOf(dest).pending).toEqual([]);

    // Force expiry by rewriting the state file.
    const directory = join(dest, "..", "..");
    const state = stateOf(dest);
    state.expires_at = 0;
    writeFileSync(
      join(directory, ".state.json"),
      JSON.stringify(state, null, 2),
    );
    await cleanupOutboundMedia(workspace);
    expect(existsSync(dest)).toBe(false);
    expect(existsSync(directory)).toBe(false);
  });

  test("nested tool_result parts are found; non-snapshots ignored", async () => {
    const outside = join(dir, "o.txt");
    writeFileSync(outside, "y");
    const dest = stageOutboundFileSync(outside, workspace);
    const parts = [
      { type: "text", text: "hi" },
      {
        type: "tool_result",
        output: [{ type: "file", file_url: pathToFileUrl(dest) }],
      },
      { type: "image", image_url: "file:///etc/hostname" },
    ];
    await updateOutboundMedia(workspace, parts, "d2", { pending: true });
    expect(stateOf(dest).pending).toEqual(["d2"]);
  });

  test("quota charges corrupt directories without deleting", () => {
    const root = outboundRoot(workspace, true);
    const corrupt = join(root, "0".repeat(32));
    mkdirSync(join(corrupt, "data"), { recursive: true });
    writeFileSync(join(corrupt, "data", "f.bin"), "12345");
    writeFileSync(join(corrupt, ".state.json"), "{not json");
    const [total, count] = cleanupOutboundRoot(root);
    expect(count).toBe(1);
    // Not deleted: size charged (state file + data file).
    expect(total).toBeGreaterThanOrEqual(5);
    expect(existsSync(join(corrupt, "data", "f.bin"))).toBe(true);
    expect(lstatSync(corrupt).isDirectory()).toBe(true);
  });
});
