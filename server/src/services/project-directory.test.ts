import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_PROJECT_DIRS,
  SOURCE_AGENT,
  SOURCE_FORK,
  SOURCE_REQUEST,
  SOURCE_SESSION,
  SOURCE_WORKSPACE_FALLBACK,
  agentProjectDirsFromConfig,
  dirKey,
  isWithinNormalized,
  nestedRootPairs,
  normalizeDirEntryList,
  normalizeProjectDirLabel,
  primaryOf,
  resolveEffectiveProjectDirs,
  sessionProjectDirsFromMeta,
  sessionProjectDirsRawFromMeta,
} from "./project-directory.ts";

let dir: string;
let projA: string;
let projB: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-projdir-"));
  projA = join(dir, "a");
  projB = join(dir, "b");
  mkdirSync(projA, { recursive: true });
  mkdirSync(projB, { recursive: true });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("project-directory resolution", () => {
  test("workspace fallback when nothing configured", () => {
    const resolved = resolveEffectiveProjectDirs({ workspaceDir: dir });
    expect(resolved.source).toBe(SOURCE_WORKSPACE_FALLBACK);
    expect(resolved.dirs).toEqual([]);
    expect(primaryOf(resolved).path).toBe(dir);
    expect(primaryOf(resolved).exists).toBe(true);
  });

  test("agent default single and list", () => {
    const single = resolveEffectiveProjectDirs({
      workspaceDir: dir,
      agentProjectDir: projA,
    });
    expect(single.source).toBe(SOURCE_AGENT);
    expect(single.dirs.map((d) => d.path)).toEqual([projA]);
    const list = resolveEffectiveProjectDirs({
      workspaceDir: dir,
      agentProjectDir: projA,
      agentProjectDirs: [projB, projA],
    });
    expect(list.dirs.map((d) => d.path)).toEqual([projB, projA]);
    expect(primaryOf(list).path).toBe(projB);
  });

  test("session override replaces agent list; empty list means explicitly nothing", () => {
    const resolved = resolveEffectiveProjectDirs({
      workspaceDir: dir,
      agentProjectDir: projA,
      sessionProjectDirs: [{ path: projB, label: "bee" }],
    });
    expect(resolved.source).toBe(SOURCE_SESSION);
    expect(resolved.dirs[0]?.label).toBe("bee");
    const empty = resolveEffectiveProjectDirs({
      workspaceDir: dir,
      agentProjectDir: projA,
      sessionProjectDirs: [],
    });
    expect(empty.source).toBe(SOURCE_SESSION);
    expect(empty.dirs).toEqual([]);
    expect(primaryOf(empty).path).toBe(dir);
  });

  test("request override becomes primary and dedupes by identity", () => {
    const resolved = resolveEffectiveProjectDirs({
      workspaceDir: dir,
      agentProjectDirs: [projA, projB],
      requestOverride: projB,
    });
    expect(resolved.source).toBe(SOURCE_REQUEST);
    expect(resolved.dirs.map((d) => d.path)).toEqual([projB, projA]);
  });

  test("mode pin replaces whole list; fork replaces primary only", () => {
    const mode = resolveEffectiveProjectDirs({
      workspaceDir: dir,
      agentProjectDir: projA,
      modeOverride: [projB],
    });
    expect(mode.source).toBe("active_mode");
    expect(mode.dirs.map((d) => d.path)).toEqual([projB]);
    const fork = resolveEffectiveProjectDirs({
      workspaceDir: dir,
      agentProjectDirs: [projA, projB],
      forkProjectDir: projB,
      modeOverride: [projA],
    });
    expect(fork.source).toBe(SOURCE_FORK);
    expect(fork.dirs.map((d) => d.path)).toEqual([projB, projA]);
  });

  test("missing configured dir survives with exists=false", () => {
    const missing = join(dir, "gone");
    const resolved = resolveEffectiveProjectDirs({
      workspaceDir: dir,
      agentProjectDir: missing,
    });
    expect(resolved.dirs[0]?.path).toBe(missing);
    expect(resolved.dirs[0]?.exists).toBe(false);
  });

  test("blank workspace throws; relative resolves against cwd", () => {
    expect(() => resolveEffectiveProjectDirs({ workspaceDir: " " })).toThrow(
      "Invalid workspace_dir",
    );
    const resolved = resolveEffectiveProjectDirs({
      workspaceDir: "relative/path",
    });
    expect(resolved.workspaceDir.endsWith("relative/path")).toBe(true);
    expect(resolved.workspaceExists).toBe(false);
  });

  test("dedupe across symlink spellings via identity key", () => {
    const link = join(dir, "link-a");
    symlinkSync(projA, link, "dir");
    expect(dirKey(link)).toBe(dirKey(projA));
    const entries = normalizeDirEntryList([projA, link, projB]);
    expect(entries.map((e) => e.path)).toEqual([projA, projB]);
  });

  test("cap at MAX_PROJECT_DIRS", () => {
    const many = Array.from({ length: MAX_PROJECT_DIRS + 3 }, (_, i) => {
      const p = join(dir, `p${i}`);
      mkdirSync(p);
      return p;
    });
    const resolved = resolveEffectiveProjectDirs({
      workspaceDir: dir,
      sessionProjectDirs: many,
    });
    expect(resolved.dirs).toHaveLength(MAX_PROJECT_DIRS);
  });

  test("labels trimmed and capped at 50 chars", () => {
    expect(normalizeProjectDirLabel("  hi  ")).toBe("hi");
    expect(normalizeProjectDirLabel("   ")).toBeNull();
    expect(normalizeProjectDirLabel("x".repeat(60))).toHaveLength(50);
  });

  test("nested root pairs and containment", () => {
    const inner = join(projA, "inner");
    mkdirSync(inner);
    expect(isWithinNormalized(inner, projA)).toBe(true);
    expect(isWithinNormalized(projA, inner)).toBe(false);
    expect(nestedRootPairs([projA, inner, projB])).toEqual([[1, 0]]);
  });

  test("agentProjectDirsFromConfig falls back to singular", () => {
    expect(agentProjectDirsFromConfig({ project_dir: projA })).toEqual([projA]);
    expect(
      agentProjectDirsFromConfig({ project_dirs: [projB], project_dir: projA }),
    ).toEqual([projB]);
    expect(agentProjectDirsFromConfig({})).toEqual([]);
  });

  test("chat meta readers: runtime_context only, legacy singular wraps", () => {
    const meta = { runtime_context: { project_dirs: [projA] } };
    expect(sessionProjectDirsRawFromMeta(meta)).toEqual([projA]);
    expect(sessionProjectDirsFromMeta(meta)).toEqual([
      { path: projA, label: null },
    ]);
    const legacy = { runtime_context: { project_dir: projB } };
    expect(sessionProjectDirsRawFromMeta(legacy)).toEqual([projB]);
    expect(sessionProjectDirsRawFromMeta({ project_dirs: [projA] })).toBeNull();
    expect(sessionProjectDirsRawFromMeta(null)).toBeNull();
    expect(existsSync(projA)).toBe(true);
  });
});
