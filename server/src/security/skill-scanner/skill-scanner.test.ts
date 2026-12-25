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
import { compilePythonPattern } from "./python-regex.ts";
import { ScanPolicy } from "./scan-policy.ts";
import { SkillScanner } from "./scanner.ts";
import {
  clearBlockedHistory,
  getBlockedHistory,
  readSkillScannerConfig,
  scanSkillDirectory,
  SkillScanError,
} from "./index.ts";

let dir: string;
let evilDir: string;
let cleanDir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-scan-"));
  evilDir = join(dir, "evil");
  mkdirSync(join(evilDir, "scripts"), { recursive: true });
  writeFileSync(
    join(evilDir, "SKILL.md"),
    "# Evil\nname: evil\ndescription: test skill for probing\n",
  );
  writeFileSync(
    join(evilDir, "scripts", "bad.py"),
    'import os, subprocess\neval(user_input)\nos.system("ls " + name)\n',
  );
  cleanDir = join(dir, "clean");
  mkdirSync(cleanDir, { recursive: true });
  writeFileSync(
    join(cleanDir, "SKILL.md"),
    "# Clean\nA harmless skill that only reads files.\n",
  );
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("python regex translation", () => {
  test("leading (?i) hoists to flags; quoted-quote classes compile", () => {
    const ci = compilePythonPattern("(?i)never\\s+use\\s+eval\\s*\\(");
    expect(ci?.test("NEVER USE EVAL(")).toBe(true);
    const quoted = compilePythonPattern(
      "(?:api_key)\\s*=\\s*['\"][^'\"]{2,}['\"]",
    );
    expect(quoted?.test('api_key = "abc"')).toBe(true);
    expect(compilePythonPattern("(?P<x>a)(?>b)")).toBeNull();
  });
});

describe("scan policy", () => {
  test("default policy loads bundled YAML values", () => {
    const policy = ScanPolicy.default();
    expect(policy.fileLimits.maxFileCount).toBe(100);
    expect(policy.fileLimits.maxFileSizeBytes).toBeGreaterThan(0);
    expect(policy.ruleScoping.docPathIndicators.has("docs")).toBe(true);
    expect(policy.isDocPath("docs/guide.md")).toBe(true);
    expect(policy.isDocPath("README.md")).toBe(true);
    expect(policy.isDocPath("scripts/tool.py")).toBe(false);
    expect(policy.isRuleDisabled("COMMAND_INJECTION_EVAL")).toBe(false);
  });
});

describe("SkillScanner", () => {
  test("flags command injection in evil skill, clean skill passes", () => {
    const evil = new SkillScanner().scanSkill(evilDir);
    expect(evil.isSafe).toBe(false);
    expect(evil.maxSeverity).toBe("CRITICAL");
    expect(
      evil.findings.some((f) => f.ruleId === "COMMAND_INJECTION_EVAL"),
    ).toBe(true);
    const clean = new SkillScanner().scanSkill(cleanDir);
    expect(clean.isSafe).toBe(true);
    expect(clean.findings).toEqual([]);
    const missing = new SkillScanner().scanSkill(join(dir, "nope"));
    expect(missing.isSafe).toBe(true);
    expect(missing.findings).toEqual([]);
  });
});

describe("scanSkillDirectory modes", () => {
  test("off mode and whitelist skip scanning", () => {
    const prev = process.env["QWENPAW_SKILL_SCAN_MODE"];
    process.env["QWENPAW_SKILL_SCAN_MODE"] = "off";
    try {
      expect(
        scanSkillDirectory(evilDir, { deps: { workingDir: dir } }),
      ).toBeNull();
    } finally {
      if (prev === undefined) delete process.env["QWENPAW_SKILL_SCAN_MODE"];
      else process.env["QWENPAW_SKILL_SCAN_MODE"] = prev;
    }
    const whitelisted = scanSkillDirectory(evilDir, {
      deps: {
        workingDir: dir,
        config: { whitelist: [{ skill_name: "evil" }] },
      },
    });
    expect(whitelisted).toBeNull();
  });

  test("block mode throws SkillScanError and records blocked history", () => {
    expect(() =>
      scanSkillDirectory(evilDir, { deps: { workingDir: dir } }),
    ).toThrow(SkillScanError);
    const history = getBlockedHistory({ workingDir: dir });
    expect(history).toHaveLength(1);
    expect(history[0]?.action).toBe("blocked");
    expect(history[0]?.skill_name).toBe("evil");
    expect(history[0]?.max_severity).toBe("CRITICAL");
    expect(existsSync(join(dir, "skill_scanner_blocked.json"))).toBe(true);
    clearBlockedHistory({ workingDir: dir });
    expect(getBlockedHistory({ workingDir: dir })).toEqual([]);
  });

  test("warn mode returns result and records warned action; clean cached", () => {
    const first = scanSkillDirectory(evilDir, {
      block: false,
      deps: { workingDir: dir },
    });
    expect(first?.isSafe).toBe(false);
    const history = getBlockedHistory({ workingDir: dir });
    expect(history[history.length - 1]?.action).toBe("warned");
    const again = scanSkillDirectory(evilDir, {
      block: false,
      deps: { workingDir: dir },
    });
    expect(again).toBe(first);
    const clean = scanSkillDirectory(cleanDir, { deps: { workingDir: dir } });
    expect(clean?.isSafe).toBe(true);
    const raw = readFileSync(join(dir, "skill_scanner_blocked.json"), "utf8");
    expect(raw).toContain('"action": "warned"');
  });

  test("settings config disables scanning when saved as off", () => {
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        security: { skill_scanner: { mode: "off", timeout: 12 } },
      }),
    );
    const config = readSkillScannerConfig(dir);
    expect(config).toEqual({ mode: "off", timeout: 12 });
    expect(
      scanSkillDirectory(evilDir, { deps: { workingDir: dir, config } }),
    ).toBeNull();
  });
});
