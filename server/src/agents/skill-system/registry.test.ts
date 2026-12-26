import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as R from "./registry.ts";

let dir: string;
let workingDir: string;
let ws: string;

function writeWorkspaceSkill(name: string, frontmatter: string): void {
  const d = join(ws, "skills", name);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, "SKILL.md"), `---\n${frontmatter}---\n# ${name}\n`);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-registry-"));
  workingDir = join(dir, "work");
  ws = join(dir, "ws1");
  mkdirSync(join(workingDir, "skill_pool"), { recursive: true });
  mkdirSync(join(ws, "skills"), { recursive: true });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  delete process.env["GREET_TOKEN"];
  delete process.env["QWENPAW_SKILL_CONFIG_GREETER"];
});

describe("builtin language preference", () => {
  test("reads settings.json language and builtin_skill_language", () => {
    writeFileSync(
      join(workingDir, "settings.json"),
      JSON.stringify({ language: "zh-CN" }),
    );
    // NOTE: preference is process-cached; this test must run before any
    // setBuiltinSkillLanguagePreference call in this file.
    expect(R.getBuiltinSkillLanguagePreference(workingDir)).toBe("zh");
    R.setBuiltinSkillLanguagePreference("en");
    expect(R.getBuiltinSkillLanguagePreference(workingDir)).toBe("en");
    R.setBuiltinSkillLanguagePreference("zh");
  });
});

describe("packaged builtin registry", () => {
  test("discovers en/zh variants for every builtin skill", () => {
    const registry = R.getPackagedBuiltinRegistry();
    expect(registry.size).toBeGreaterThanOrEqual(15);
    const cron = registry.get("cron");
    expect(cron?.size).toBe(2);
    expect(cron?.get("zh")?.sourceName).toBe("cron-zh");
    expect(
      R.resolveBuiltinSkillDir("cron-zh", { workingDir })?.endsWith("cron-zh"),
    ).toBe(true);
    expect(R.resolveBuiltinSkillDir("nope-skill", { workingDir })).toBeNull();
    const versions = R.getPackagedBuiltinVersions(workingDir);
    expect(versions["cron"]).toBeTruthy();
  });

  test("version comparison follows PEP 440 with conflict on invalid", () => {
    expect(R.compareBuiltinVersions("1.8", "1.8")).toBe("current");
    expect(R.compareBuiltinVersions("1.0", "2.0")).toBe("outdated");
    expect(R.compareBuiltinVersions("2.0", "1.0")).toBe("ahead");
    expect(R.compareBuiltinVersions("junk!!", "1.0")).toBe("conflict");
    expect(R.getBuiltinVersionStatus("2.0", "1.0")).toBe("current");
  });
});

describe("pool builtin import", () => {
  test("imports all builtins once, then reports unchanged and synced", () => {
    const first = R.importBuiltinSkills(null, { workingDir });
    expect(first.imported.length).toBeGreaterThanOrEqual(15);
    expect(first.updated).toEqual([]);
    expect(existsSync(join(workingDir, "skill_pool", "cron", "SKILL.md"))).toBe(
      true,
    );
    const second = R.importBuiltinSkills(null, { workingDir });
    expect(second.imported).toEqual([]);
    expect(second.unchanged.length).toBe(first.imported.length);
    const status = R.getPoolBuiltinSyncStatus({ workingDir });
    expect(
      Object.values(status).every((s) => s["sync_status"] === "synced"),
    ).toBe(true);
    const notice = R.getPoolBuiltinUpdateNotice(workingDir);
    expect(notice["has_updates"]).toBe(false);
  }, 30000);

  test("updateSingleBuiltin upgrades an outdated pool entry", () => {
    R.importBuiltinSkills([{ skill_name: "cron", language: "en" }], {
      workingDir,
    });
    const manifestPath = join(workingDir, "skill_pool", "skill.json");
    const data = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<
      string,
      unknown
    >;
    const skills = data["skills"] as Record<string, Record<string, unknown>>;
    (skills["cron"] as Record<string, unknown>)["version_text"] = "0.1";
    writeFileSync(manifestPath, JSON.stringify(data, null, 2));
    expect(
      R.getPoolBuiltinSyncStatus({ workingDir })["cron"]?.["sync_status"],
    ).toBe("outdated");
    const entry = R.updateSingleBuiltin("cron", {
      onlyIfNewer: true,
      workingDir,
    });
    expect(entry["version_text"]).toBeTruthy();
    expect(entry["version_text"]).not.toBe("0.1");
    const again = R.updateSingleBuiltin("cron", {
      onlyIfNewer: true,
      workingDir,
    });
    expect(again).toEqual({});
  }, 30000);
});

describe("workspace resolution", () => {
  test("listWorkspaces falls back to the default profile without config.json", () => {
    // workingDir has no config.json (fresh install, init never ran).
    const rows = R.listWorkspaces(workingDir);
    expect(rows).toEqual([
      {
        agent_id: "default",
        agent_name: "Default",
        workspace_dir: join(workingDir, "workspaces", "default"),
      },
    ]);
  });

  function setupManifest(): void {
    writeWorkspaceSkill(
      "greeter",
      "name: greeter\ndescription: Greets\nmetadata:\n  qwenpaw:\n    requires:\n      bins: [bun]\n      env: [GREET_TOKEN]\n",
    );
    writeWorkspaceSkill("plain", "name: plain\ndescription: Plain\n");
    writeWorkspaceSkill(
      "needbin",
      "name: needbin\ndescription: NB\nmetadata:\n  qwenpaw:\n    requires:\n      bins: [definitely-not-a-real-binary-xyz123]\n",
    );
    const manifest = {
      schema_version: "workspace-skill-manifest.v1",
      version: 1,
      skills: {
        greeter: {
          enabled: true,
          channels: ["all"],
          source: "customized",
          config: { GREET_TOKEN: "tok-1" },
        },
        plain: {
          enabled: true,
          channels: ["console"],
          source: "customized",
          preload: true,
        },
        needbin: { enabled: true, channels: ["all"], source: "customized" },
        disabled: { enabled: false, channels: ["all"], source: "customized" },
        ghost: { enabled: true, channels: ["all"], source: "customized" },
      },
    };
    writeFileSync(join(ws, "skill.json"), JSON.stringify(manifest, null, 2));
  }

  test("resolveEffectiveSkills filters by channel, enabled, deps, presence", () => {
    setupManifest();
    expect(R.resolveEffectiveSkills(ws, "console")).toEqual([
      "greeter",
      "plain",
    ]);
    expect(R.resolveEffectiveSkills(ws, "telegram")).toEqual(["greeter"]);
    expect(R.selectPreloadSkills(ws, ["greeter", "plain"])).toEqual(["plain"]);
  });

  test("reconcileWorkspaceManifest rebuilds entries and drops missing skills", () => {
    setupManifest();
    const rec = R.reconcileWorkspaceManifest(ws);
    const skills = rec["skills"] as Record<string, Record<string, unknown>>;
    expect(Object.keys(skills).sort()).toEqual(["greeter", "needbin", "plain"]);
    expect(skills["greeter"]?.["enabled"]).toBe(true);
    expect(skills["greeter"]?.["config"]).toEqual({ GREET_TOKEN: "tok-1" });
    expect(skills["greeter"]?.["preload"]).toBe(false);
    expect(skills["plain"]?.["preload"]).toBe(true);
    const again = R.reconcileWorkspaceManifest(ws);
    // Second reconcile is a no-op: skills identical, version comes from disk.
    expect(again["skills"]).toEqual(rec["skills"]);
  });

  test("env overrides inject config, respect pre-existing vars, and release", () => {
    setupManifest();
    R.reconcileWorkspaceManifest(ws);
    delete process.env["GREET_TOKEN"];
    const session = R.acquireSkillConfigEnvOverrides(ws, "console");
    expect(process.env["GREET_TOKEN"]).toBe("tok-1");
    expect(process.env["QWENPAW_SKILL_CONFIG_GREETER"]).toContain(
      '"GREET_TOKEN"',
    );
    // nested acquire with same value bumps refcount
    const nested = R.acquireSkillConfigEnvOverrides(ws, "console");
    session.release();
    expect(process.env["GREET_TOKEN"]).toBe("tok-1");
    nested.release();
    expect(process.env["GREET_TOKEN"]).toBeUndefined();
    expect(process.env["QWENPAW_SKILL_CONFIG_GREETER"]).toBeUndefined();
    // pre-existing env value blocks acquisition
    process.env["GREET_TOKEN"] = "outer";
    const blocked = R.acquireSkillConfigEnvOverrides(ws, "console");
    expect(process.env["GREET_TOKEN"]).toBe("outer");
    blocked.release();
    expect(process.env["GREET_TOKEN"]).toBe("outer");
    delete process.env["GREET_TOKEN"];
  });

  test("ensureSkillsInitialized reconciles once then stays stable", () => {
    setupManifest();
    R.ensureSkillsInitialized(ws);
    const first = readFileSync(join(ws, "skill.json"), "utf8");
    R.ensureSkillsInitialized(ws);
    expect(readFileSync(join(ws, "skill.json"), "utf8")).toBe(first);
  });
});
