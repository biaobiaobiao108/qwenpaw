import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "../../backup/zip.ts";
import * as S from "./store.ts";

let dir: string;

function writeSkill(
  root: string,
  name: string,
  frontmatter: string,
  extra: Record<string, string> = {},
): string {
  const d = join(root, name);
  mkdirSync(join(d, "scripts"), { recursive: true });
  writeFileSync(join(d, "SKILL.md"), `---\n${frontmatter}---\n# ${name}\n`);
  writeFileSync(join(d, "scripts", "run.py"), "print(1)\n");
  for (const [rel, content] of Object.entries(extra)) {
    writeFileSync(join(d, rel), content);
  }
  return d;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-store-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// Minimal stored (method 0) zip builder for extractZipSkills cases.
function buildZip(
  entries: Array<{ name: string; data?: string; externalAttr?: number }>,
): Uint8Array {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const nameBytes = Buffer.from(e.name, "utf8");
    const data = Buffer.from(e.data ?? "", "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 flag
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    parts.push(local, nameBytes, data);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(0, 10);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(data.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBytes.length, 28);
    cen.writeUInt32LE((e.externalAttr ?? 0o100644 << 16) >>> 0, 38);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, centralBuf, eocd]);
}

describe("frontmatter loading", () => {
  test("bounded loader parses builtin-shaped headers and rejects missing header", () => {
    const d = writeSkill(
      dir,
      "alpha",
      'name: alpha\ndescription: Alpha skill\nmetadata:\n  qwenpaw:\n    emoji: "A"\n    requires:\n      bins: [git]\n',
    );
    const post = S.loadSkillFrontmatterFromDir(d);
    expect(post["name"]).toBe("alpha");
    expect((post["metadata"] as Record<string, unknown>)["qwenpaw"]).toEqual({
      emoji: "A",
      requires: { bins: ["git"] },
    });
    const bare = join(dir, "bare");
    mkdirSync(bare, { recursive: true });
    writeFileSync(join(bare, "SKILL.md"), "# No frontmatter\n");
    expect(() => S.loadSkillFrontmatterFromDir(bare)).toThrow(
      "SKILL.md is missing a bounded YAML frontmatter header",
    );
    expect(S.readSkillFrontmatterFromDir(bare)).toEqual({
      name: "bare",
      description: "",
    });
  });

  test("metadata building derives description, version, emoji, requirements", () => {
    const d = writeSkill(
      dir,
      "alpha",
      'name: alpha\ndescription: Alpha skill\nversion: "2.0"\nmetadata:\n  qwenpaw:\n    emoji: "A"\n    requires:\n      bins: [git, rg]\n      env: [TOKEN]\n',
    );
    const fixed = new Date("2023-11-14T22:13:20Z");
    utimesSync(join(d, "SKILL.md"), fixed, fixed);
    utimesSync(d, fixed, fixed);
    const meta = S.buildSkillMetadata("alpha", d, { source: "workspace" });
    expect(meta["description"]).toBe("Alpha skill");
    expect(meta["version_text"]).toBe("2.0");
    expect(meta["emoji"]).toBe("A");
    expect(meta["requirements"]).toEqual({
      require_bins: ["git", "rg"],
      require_envs: ["TOKEN"],
      require_mcps: [],
    });
    expect(meta["updated_at"]).toBe("2023-11-14T22:13:20Z");
  });

  test("requirements validation drops invalid entries with errors", () => {
    const [req, errors] = S.parseSkillRequirements({
      metadata: {
        qwenpaw: { requires: { bins: [" git ", "git", ""], env: "nope" } },
      },
    });
    expect(req.requireBins).toEqual([]);
    expect(errors).toEqual([
      "requires.bins must be a list of non-empty strings",
      "requires.env must be a list of non-empty strings",
    ]);
    const [listForm] = S.parseSkillRequirements({
      metadata: { openclaw: { requires: ["rg"] } },
    });
    expect(listForm.requireBins).toEqual(["rg"]);
  });
});

describe("manifests and JSON io", () => {
  test("legacy pool automation normalizes into the canonical namespace", () => {
    const payload: Record<string, unknown> = {
      schema_version: "",
      skills: {
        x: {
          source: "builtin",
          auto_update: true,
          auto_update_targets: ["t1", " t1 "],
          auto_update_synced_hash: "h1",
        },
        y: { source: "customized", auto_update: true },
      },
    };
    expect(S.normalizePoolManifestPayload(payload)).toBe(true);
    expect(payload["schema_version"]).toBe("skill-pool-manifest.v1");
    const skills = payload["skills"] as Record<string, Record<string, unknown>>;
    expect(skills["x"]?.["automation"]).toEqual({
      auto_update: { enabled: false },
      auto_sync: { enabled: true, targets: ["t1"], synced_hash: "h1" },
    });
    expect(skills["y"]?.["automation"]).toEqual({
      auto_sync: { enabled: true },
    });
    expect("auto_update" in (skills["x"] as object)).toBe(false);
  });

  test("writeJsonAtomic bumps version monotonically; mutateJson skips false", () => {
    const p = join(dir, "skill.json");
    S.writeJsonAtomic(p, { skills: { a: 1 } });
    const first = JSON.parse(readFileSync(p, "utf8")) as Record<
      string,
      unknown
    >;
    expect(typeof first["version"]).toBe("number");
    S.writeJsonAtomic(p, first);
    const second = JSON.parse(readFileSync(p, "utf8")) as Record<
      string,
      unknown
    >;
    expect(second["version"] as number).toBeGreaterThan(
      first["version"] as number,
    );
    const result = S.mutateJson(p, {}, (payload) => {
      (payload["skills"] as Record<string, unknown>)["b"] = 2;
      return "done";
    });
    expect(result).toBe("done");
    expect(JSON.parse(readFileSync(p, "utf8"))["skills"]).toEqual({
      a: 1,
      b: 2,
    });
    S.mutateJson(p, {}, () => false);
    expect(JSON.parse(readFileSync(p, "utf8"))["skills"]).toEqual({
      a: 1,
      b: 2,
    });
  });

  test("malformed manifest JSON resets to the default payload", () => {
    const p = join(dir, "bad.json");
    writeFileSync(p, "{not json");
    expect(S.readJson(p, { d: 1 })).toEqual({ d: 1 });
  });
});

describe("copy/install/import", () => {
  test("copySkillDir filters cache artifacts but keeps dotfiles", () => {
    const src = writeSkill(dir, "alpha", "name: alpha\ndescription: A\n", {
      ".hidden": "keep",
    });
    mkdirSync(join(src, "__pycache__"), { recursive: true });
    writeFileSync(join(src, "__pycache__", "x.pyc"), "junk");
    const dst = join(dir, "copy");
    S.copySkillDir(src, dst);
    expect(existsSync(join(dst, ".hidden"))).toBe(true);
    expect(existsSync(join(dst, "__pycache__"))).toBe(false);
    expect(existsSync(join(dst, "SKILL.md"))).toBe(true);
    // source mtime preserved by copy2 semantics
    const fixed = new Date("2023-01-01T00:00:00Z");
    utimesSync(join(src, "SKILL.md"), fixed, fixed);
    S.copySkillDir(src, dst);
    expect(
      Math.abs(statSync(join(dst, "SKILL.md")).mtimeMs - fixed.getTime()),
    ).toBeLessThan(2000);
  });

  test("installStagedSkillDir replaces an existing target", () => {
    const src = writeSkill(dir, "alpha", "name: alpha\ndescription: A\n");
    const target = join(dir, "installed", "alpha");
    mkdirSync(join(dir, "installed"), { recursive: true });
    S.withCancelChecker(null, () => {
      S.stagedSkillDir("alpha", (stage) => {
        S.copySkillDir(src, stage);
        S.installStagedSkillDir(stage, target);
      });
    });
    expect(existsSync(join(target, "SKILL.md"))).toBe(true);
  });

  test("importSkillDir stages, writes pawport marker, refuses duplicates", () => {
    const src = writeSkill(dir, "alpha", "name: alpha\ndescription: A\n");
    const pool = join(dir, "pool");
    expect(S.importSkillDir(src, pool, "alpha", { owner: "o1" })).toBe(true);
    expect(S.importSkillDir(src, pool, "alpha")).toBe(false);
    const marker = readFileSync(
      join(pool, "alpha", ".qwenpaw-pawport.json"),
      "utf8",
    );
    expect(marker).toBe('{"owner": "o1", "state": "prepared"}');
    S.commitPawportSkill(join(pool, "alpha"), { owner: "o1" });
    expect(existsSync(join(pool, "alpha", ".qwenpaw-pawport.json"))).toBe(
      false,
    );
    expect(existsSync(join(pool, "alpha", "SKILL.md"))).toBe(true);
  });

  test("cancel checker aborts a copy between files", () => {
    const src = writeSkill(dir, "alpha", "name: alpha\ndescription: A\n");
    let calls = 0;
    expect(() =>
      S.withCancelChecker(
        () => {
          calls += 1;
          return calls > 1;
        },
        () => S.copySkillDir(src, join(dir, "cancelled-copy")),
      ),
    ).toThrow(S.SkillImportCancelled);
  });
});

describe("path safety and validation", () => {
  test("normalizeSkillDirName rejects separators, dots, control chars", () => {
    expect(S.normalizeSkillDirName("  ok-name ")).toBe("ok-name");
    expect(() => S.normalizeSkillDirName("a/b")).toThrow("path separators");
    expect(() => S.normalizeSkillDirName("..")).toThrow("Invalid skill name");
    expect(() => S.normalizeSkillDirName("bad\u0001name")).toThrow(
      "control characters",
    );
    expect(() => S.safeSkillDir(dir, "../escape")).toThrow("path separators");
  });

  test("validateSkillContent requires name and description", () => {
    expect(
      S.validateSkillContent("---\nname: foo\ndescription: bar\n---\nbody"),
    ).toEqual(["foo", "bar"]);
    expect(() => S.validateSkillContent("no frontmatter")).toThrow(
      "must include non-empty frontmatter name and description",
    );
  });

  test("writeSkillToDir rejects tree paths escaping the skill dir", () => {
    expect(() =>
      S.writeSkillToDir(join(dir, "out"), "x", { "../evil.md": "e" }),
    ).toThrow("Unsafe path outside skill directory");
  });

  test("renderSkillMd emits sorted frontmatter keys", () => {
    expect(
      S.renderSkillMd({
        proposedName: "my-skill",
        description: "Does things",
        body: "# Hi\n",
      }),
    ).toBe("---\ndescription: Does things\nname: my-skill\n---\n\n# Hi");
  });
});

describe("zip extraction", () => {
  test("single and multi skill zips resolve frontmatter names", async () => {
    const single = buildZip([
      {
        name: "nested/skill-z/SKILL.md",
        data: "---\nname: skill-z\ndescription: Zed\n---\n# Z\n",
      },
      { name: "nested/skill-z/scripts/a.py", data: "x=1\n" },
    ]);
    const [tmp1, found1] = await S.extractZipSkills(single);
    expect(found1).toEqual([[join(tmp1, "nested/skill-z"), "skill-z"]]);
    expect(existsSync(join(tmp1, "nested/skill-z/scripts/a.py"))).toBe(true);
    rmSync(tmp1, { recursive: true, force: true });

    const multi = buildZip([
      {
        name: "one/SKILL.md",
        data: "---\nname: one\ndescription: One\n---\n# 1\n",
      },
      {
        name: "two/SKILL.md",
        data: "---\nname: two\ndescription: Two\n---\n# 2\n",
      },
    ]);
    const [tmp2, found2] = await S.extractZipSkills(multi);
    expect(found2.map(([, n]) => n)).toEqual(["one", "two"]);
    rmSync(tmp2, { recursive: true, force: true });
  });

  test("unsafe paths, symlinks and non-zip payloads are rejected", async () => {
    const evil = buildZip([{ name: "../evil.txt", data: "evil" }]);
    await expect(S.extractZipSkills(evil)).rejects.toThrow(
      "Unsafe path in zip",
    );
    const link = buildZip([
      {
        name: "link",
        data: "/etc/passwd",
        externalAttr: (0o120777 << 16) >>> 0,
      },
    ]);
    await expect(S.extractZipSkills(link)).rejects.toThrow(
      "Symlink not allowed in zip",
    );
    await expect(
      S.extractZipSkills(new TextEncoder().encode("not a zip")),
    ).rejects.toThrow("Uploaded file is not a valid zip archive");
  });
});

describe("manifest readers", () => {
  test("workspace manifest defaults and external skills manifest", () => {
    expect(S.readSkillManifest(dir)).toEqual({
      schema_version: "workspace-skill-manifest.v1",
      version: 0,
      skills: {},
    });
    const ext = join(dir, "ext");
    writeSkill(ext, "ext1", "name: ext1\ndescription: E\n");
    const manifest = S.manifestForExternalSkills(ext);
    expect(manifest["skills"]).toEqual({
      ext1: { enabled: true, channels: ["all"], source: "headless" },
    });
  });
});
