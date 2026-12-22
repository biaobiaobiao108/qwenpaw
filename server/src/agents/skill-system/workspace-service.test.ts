import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "../../backup/zip.ts";
import { SkillService } from "./workspace-service.ts";

let dir: string;
let svc: SkillService;

const MD = "---\nname: alpha\ndescription: Alpha skill\n---\n\nAlpha body.\n";
const MD2 =
  "---\nname: alpha\ndescription: Alpha skill v2\n---\n\nAlpha body v2.\n";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-ws-svc-"));
  svc = new SkillService(join(dir, "ws-one"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function buildZip(entries: Array<{ name: string; data?: string }>): Uint8Array {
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
    local.writeUInt16LE(0x0800, 6);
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
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(data.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBytes.length, 28);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const cdStart = offset;
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(cdStart, 16);
  return new Uint8Array(Buffer.concat([...parts, cd, end]));
}

describe("SkillService", () => {
  test("create lists skills and rejects duplicates", () => {
    expect(
      svc.createSkill("alpha", MD, {
        references: { "r.md": "ref-alpha" },
        scripts: { "s.py": "print(1)\n" },
        enable: true,
      }),
    ).toBe("alpha");
    expect(svc.createSkill("alpha", MD)).toBeNull();
    const all = svc.listAllSkills();
    expect(all.map((s) => s.name)).toEqual(["alpha"]);
    expect(Object.keys(all[0]!.references)).toEqual(["r.md"]);
    expect(svc.listAvailableSkills().map((s) => s.name)).toEqual(["alpha"]);
  });

  test("save noop, edit, rename conflict and rename", () => {
    svc.createSkill("alpha", MD, { enable: true });
    svc.createSkill(
      "beta",
      "---\nname: beta\ndescription: Beta skill\n---\n\nB\n",
    );
    expect(svc.saveSkill({ skillName: "alpha", content: MD })).toEqual({
      success: true,
      mode: "noop",
      name: "alpha",
    });
    expect(svc.saveSkill({ skillName: "alpha", content: MD2 })).toEqual({
      success: true,
      mode: "edit",
      name: "alpha",
    });
    expect(svc.listAllSkills().find((s) => s.name === "alpha")?.content).toBe(
      MD2,
    );
    const conflict = svc.saveSkill({
      skillName: "alpha",
      content: MD2,
      targetName: "beta",
    });
    expect(conflict["success"]).toBe(false);
    expect(conflict["reason"]).toBe("conflict");
    expect(String(conflict["suggested_name"])).toStartWith("beta-");
    expect(
      svc.saveSkill({ skillName: "alpha", content: MD2, targetName: "gamma" }),
    ).toEqual({ success: true, mode: "rename", name: "gamma" });
    expect(
      svc
        .listAllSkills()
        .map((s) => s.name)
        .sort(),
    ).toEqual(["beta", "gamma"]);
    expect(svc.saveSkill({ skillName: "ghost", content: MD })).toEqual({
      success: false,
      reason: "not_found",
    });
  });

  test("channels, preload, tags, delete guards and file loading", () => {
    svc.createSkill("alpha", MD, {
      references: { "r.md": "ref-alpha" },
      enable: true,
    });
    expect(svc.setSkillChannels("gamma", ["telegram"])).toBe(false);
    expect(svc.setSkillChannels("alpha", ["telegram"])).toBe(true);
    expect(svc.listAvailableSkills()).toEqual([]);
    expect(svc.setSkillPreload("alpha", true)).toBe(true);
    expect(svc.setSkillTags("alpha", ["t1"])).toBe(true);
    expect(svc.deleteSkill("alpha")).toBe(false);
    expect(svc.loadSkillFile("alpha", "references/r.md")).toBe("ref-alpha");
    expect(svc.loadSkillFile("alpha", "../skill.json")).toBeNull();
    expect(svc.loadSkillFile("alpha", "references/../SKILL.md")).toBeNull();
    expect(svc.disableSkill("alpha")["success"]).toBe(true);
    expect(svc.deleteSkill("alpha")).toBe(true);
    expect(svc.deleteSkill("alpha")).toBe(false);
    expect(existsSync(join(svc.workspaceDir, "skills", "alpha"))).toBe(false);
  });

  test("zip import enables and conflicts on re-import", async () => {
    const data = buildZip([
      {
        name: "zipped1/SKILL.md",
        data: "---\nname: zipped1\ndescription: Zipped skill\n---\n\nBody.\n",
      },
      { name: "zipped1/references/r.md", data: "ref\n" },
    ]);
    const first = await svc.importFromZip({ data, enable: true });
    expect(first["imported"]).toEqual(["zipped1"]);
    expect(first["enabled"]).toBe(true);
    expect(svc.loadSkillFile("zipped1", "references/r.md")).toBe("ref\n");
    const second = await svc.importFromZip({ data });
    expect(second["count"]).toBe(0);
    expect(second["conflicts"]).toHaveLength(1);
  });

  test("install from directory rejects symlink sources", () => {
    const src = join(dir, "src-skill");
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, "SKILL.md"), MD);
    const result = svc.installSkillDirectory(src);
    expect(result["success"]).toBe(true);
    expect(result["name"]).toBe("alpha");

    const link = join(dir, "src-link");
    symlinkSync(src, link);
    expect(() => svc.installSkillDirectory(link)).toThrow(
      "Skill source must be a directory",
    );
    expect(() => svc.installSkillDirectory(join(dir, "missing"))).toThrow(
      "Skill source must be a directory",
    );
    const manifest = JSON.parse(
      readFileSync(join(svc.workspaceDir, "skill.json"), "utf8"),
    ) as { skills: Record<string, { enabled: boolean }> };
    expect(manifest.skills["alpha"]?.enabled).toBe(false);
  });
});
