import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "../../backup/zip.ts";
import { SkillPoolService, runPoolAutoSync } from "./pool-service.ts";
import { SkillService } from "./workspace-service.ts";

let dir: string;
let pool: SkillPoolService;
let wsDir: string;
let ws2Dir: string;

const MD = "---\nname: pool1\ndescription: Pool skill one\n---\n\nPool body.\n";
const MD2 =
  "---\nname: pool1\ndescription: Pool skill one v2\n---\n\nPool body v2.\n";
const SHARED =
  "---\nname: shared1\ndescription: Shared skill\n---\n\nShared body.\n";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-pool-"));
  wsDir = join(dir, "ws1");
  ws2Dir = join(dir, "ws2");
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(ws2Dir, { recursive: true });
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      agents: {
        profiles: {
          default: { id: "default", workspace_dir: wsDir },
        },
      },
    }),
  );
  pool = new SkillPoolService({ workingDir: dir });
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

describe("SkillPoolService", () => {
  test("create, duplicate, save noop/edit/rename, delete, tags", () => {
    expect(
      pool.createSkill("pool1", MD, { references: { "r.md": "ref" } }),
    ).toBe("pool1");
    expect(pool.createSkill("pool1", MD)).toBeNull();
    expect(pool.listAllSkills().map((s) => s.name)).toContain("pool1");
    expect(pool.savePoolSkill({ skillName: "pool1", content: MD })).toEqual({
      success: true,
      mode: "noop",
      name: "pool1",
    });
    expect(pool.savePoolSkill({ skillName: "pool1", content: MD2 })).toEqual({
      success: true,
      mode: "edit",
      name: "pool1",
    });
    expect(
      pool.getEditTargetName({ skillName: "pool1", targetName: "pool1" }),
    ).toEqual({ success: true, mode: "edit", name: "pool1" });
    expect(
      pool.savePoolSkill({
        skillName: "pool1",
        content: MD2,
        targetName: "pool2",
      }),
    ).toEqual({
      success: true,
      mode: "rename",
      name: "pool2",
      renamed: [],
      overwritten: [],
    });
    expect(pool.setPoolSkillTags("pool2", ["t"])).toBe(true);
    expect(pool.deleteSkill("pool2")).toBe(true);
    expect(pool.deleteSkill("pool2")).toBe(false);
    expect(existsSync(join(dir, "skill_pool", "pool2"))).toBe(false);
  });

  test("zip import and conflict", async () => {
    const data = buildZip([
      {
        name: "zipped1/SKILL.md",
        data: "---\nname: zipped1\ndescription: Zipped skill\n---\n\nBody.\n",
      },
    ]);
    const first = await pool.importFromZip({ data });
    expect(first["imported"]).toEqual(["zipped1"]);
    const second = await pool.importFromZip({ data });
    expect(second["count"]).toBe(0);
    expect(second["conflicts"]).toHaveLength(1);
  });

  test("upload from workspace, download conflict and overwrite", () => {
    const ws = new SkillService(wsDir);
    ws.createSkill("shared1", SHARED, { enable: true });
    expect(pool.uploadFromWorkspace(wsDir, "shared1")).toEqual({
      success: true,
      name: "shared1",
    });
    const conflict = pool.uploadFromWorkspace(wsDir, "shared1");
    expect(conflict["success"]).toBe(false);
    expect(conflict["reason"]).toBe("conflict");
    expect(
      pool.uploadFromWorkspace(wsDir, "shared1", { overwrite: true })[
        "success"
      ],
    ).toBe(true);
    const downloaded = pool.downloadToWorkspace("shared1", ws2Dir);
    expect(downloaded["success"]).toBe(true);
    expect(downloaded["workspace_id"]).toBe("ws2");
    const again = pool.downloadToWorkspace("shared1", ws2Dir);
    expect(again["success"]).toBe(false);
    expect(again["reason"]).toBe("conflict");
    expect(
      pool.downloadToWorkspace("shared1", ws2Dir, { overwrite: true })[
        "success"
      ],
    ).toBe(true);
    expect(pool.preflightDownloadToWorkspace("ghost-skill", ws2Dir)).toEqual({
      success: false,
      reason: "not_found",
    });
  });

  test("automation configure guards and auto sync propagation", () => {
    const ws = new SkillService(wsDir);
    ws.createSkill("shared1", SHARED, { enable: true });
    pool.uploadFromWorkspace(wsDir, "shared1");

    expect(pool.setSkillAutomation("shared1", { autoUpdate: true })).toEqual({
      success: false,
      reason: "not_builtin",
    });
    expect(pool.setSkillAutomation("ghost-skill", {})).toEqual({
      success: false,
      reason: "not_found",
    });

    const configured = pool.setSkillAutomation("shared1", {
      autoSyncEnabled: true,
      autoSyncTargets: ["default"],
    });
    expect(configured["success"]).toBe(true);
    const syncSkills = (
      configured["automation"] as { synced: Array<{ skill: string }> }
    ).synced;
    expect(syncSkills.map((s) => s.skill)).toEqual(["shared1"]);
    expect(runPoolAutoSync("shared1", dir)).toEqual({
      synced: [],
      failed: [],
      checked: 1,
    });

    const renamed = pool.savePoolSkill({
      skillName: "shared1",
      content: SHARED,
      targetName: "sharedx",
    });
    expect(renamed["renamed"]).toEqual(["default"]);
    expect(new SkillService(wsDir).listAllSkills().map((s) => s.name)).toEqual([
      "sharedx",
    ]);
  });
});
