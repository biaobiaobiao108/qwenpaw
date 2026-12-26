import { createBackupArchive } from "./create.ts";
import { spyOn, describe, expect, test } from "bun:test";
import {
  copyFileSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeMeta, type BackupMeta } from "./models.ts";
import {
  computeSignature,
  resolveSignatureAction,
  signTrustedBackup,
  verifySignature,
} from "./signing.ts";
import {
  ZipLimitError,
  ZipWriter,
  entryBytesByName,
  extractEntryToFile,
  readCentralDirectory,
} from "./zip.ts";
const FIXTURE_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "__fixtures__",
);
function baseMeta(overrides: Partial<BackupMeta> = {}): BackupMeta {
  return {
    id: "qwenpaw-2.3.2b1-20260101T000000Z-deadbeef",
    name: "fixture",
    description: "",
    created_at: "2026-01-01T00:00:00.000000Z",
    version: "1",
    scope: {
      include_agents: true,
      include_global_config: true,
      include_secrets: false,
      include_skill_pool: true,
    },
    agent_count: 1,
    qwenpaw_version: "2.3.2b1",
    system_info: {},
    signature: null,
    accepted_via_trust: null,
    ...overrides,
  };
}
async function writeZip(
  path: string,
  entries: Array<[string, string]>,
): Promise<void> {
  const writer = new ZipWriter(path);
  for (const [name, text] of entries) {
    await writer.addBytes(name, Buffer.from(text, "utf8"));
  }
  writer.close();
}
describe("backup signing", () => {
  test("verifies the Python-created fixture archive", async () => {
    const zipPath = join(FIXTURE_DIR, "py-backup.zip");
    expect(existsSync(zipPath)).toBe(true);
    const meta = normalizeMeta(
      JSON.parse(
        Buffer.from((await entryBytesByName(zipPath, "meta.json"))!).toString(
          "utf8",
        ),
      ) as unknown,
    );
    expect(meta.signature!.startsWith("hmac-sha256-v1:")).toBe(true);
    expect(await verifySignature(zipPath, meta, FIXTURE_DIR)).toBe(true);
    expect(await computeSignature(zipPath, meta, FIXTURE_DIR)).toBe(
      meta.signature!,
    );
  });
  test("tampered entry content fails verification", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-sign-"));
    copyFileSync(join(FIXTURE_DIR, ".signing_key"), join(dir, ".signing_key"));
    mkdirSync(dir, { recursive: true });
    const tampered = join(dir, "tampered.zip");
    const writer = new ZipWriter(tampered);
    const original = await readCentralDirectory(
      join(FIXTURE_DIR, "py-backup.zip"),
    );
    for (const entry of original) {
      if (entry.isDir) {
        await writer.addDir(entry.name);
        continue;
      }
      const data = await entryBytesByName(
        join(FIXTURE_DIR, "py-backup.zip"),
        entry.name,
      );
      const payload =
        entry.name === "data/workspaces/default/note.txt"
          ? Buffer.from("tampered\n", "utf8")
          : Buffer.from(data!);
      await writer.addBytes(entry.name, payload);
    }
    writer.close();
    const meta = normalizeMeta(
      JSON.parse(
        Buffer.from((await entryBytesByName(tampered, "meta.json"))!).toString(
          "utf8",
        ),
      ) as unknown,
    );
    expect(await verifySignature(tampered, meta, dir)).toBe(false);
  });
  test("unsigned legacy archive needs explicit trust, then verifies after resign", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-sign-"));
    const zipPath = join(dir, "legacy.zip");
    const meta = baseMeta({ id: "legacy-1" });
    await writeZip(zipPath, [
      ["meta.json", JSON.stringify({ ...meta, signature: null })],
      ["data/workspaces/default/note.txt", "old"],
    ]);
    const entries = await readCentralDirectory(zipPath);
    await expect(
      resolveSignatureAction({
        zipPath,
        entries,
        meta,
        backupId: meta.id,
        trustMode: null,
        operation: "Importing",
        backupDir: dir,
      }),
    ).rejects.toMatchObject({ code: "backup_legacy_unsigned" });
    const action = await resolveSignatureAction({
      zipPath,
      entries,
      meta,
      backupId: meta.id,
      trustMode: "legacy",
      operation: "Importing",
      backupDir: dir,
    });
    expect(action).toBe("sign_trusted");
    const signed = await signTrustedBackup({
      srcZip: zipPath,
      meta,
      backupDir: dir,
    });
    expect(signed.accepted_via_trust).toBe(true);
    expect(await verifySignature(zipPath, signed, dir)).toBe(true);
  });
  test("foreign signature needs foreign trust mode", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-sign-"));
    const otherDir = mkdtempSync(join(tmpdir(), "qp-other-"));
    const zipPath = join(dir, "foreign.zip");
    const meta = baseMeta({ id: "foreign-1" });
    await writeZip(zipPath, [["data/workspaces/default/note.txt", "x"]]);
    meta.signature = await computeSignature(zipPath, meta, otherDir);
    await writeZip(zipPath, [
      ["meta.json", JSON.stringify(meta)],
      ["data/workspaces/default/note.txt", "x"],
    ]);
    const entries = await readCentralDirectory(zipPath);
    await expect(
      resolveSignatureAction({
        zipPath,
        entries,
        meta,
        backupId: meta.id,
        trustMode: "legacy",
        operation: "Restoring",
        backupDir: dir,
      }),
    ).rejects.toMatchObject({ code: "backup_signature_mismatch" });
    const action = await resolveSignatureAction({
      zipPath,
      entries,
      meta,
      backupId: meta.id,
      trustMode: "foreign",
      operation: "Restoring",
      backupDir: dir,
    });
    expect(action).toBe("sign_trusted");
  });
  test("zip writer roundtrips through the reader with CRC checks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-zip-"));
    const zipPath = join(dir, "roundtrip.zip");
    const payload = Buffer.from("hello ".repeat(500), "utf8");
    writeFileSync(join(dir, "payload.txt"), payload);
    const writer = new ZipWriter(zipPath);
    await writer.addFile(join(dir, "payload.txt"), "deep/payload.txt");
    await writer.addBytes("meta.json", Buffer.from("{}"));
    await writer.addDir("empty");
    writer.close();
    const entries = await readCentralDirectory(zipPath);
    expect(entries.map((e) => e.name)).toEqual([
      "deep/payload.txt",
      "meta.json",
      "empty/",
    ]);
    const data = await entryBytesByName(zipPath, "deep/payload.txt");
    expect(Buffer.from(data!).equals(payload)).toBe(true);
    const raw = readFileSync(zipPath);
    expect(raw.subarray(0, 4).readUInt32LE(0)).toBe(0x04034b50);
  });

  test("extract rejects entries beyond the byte budget", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-zip-limit-"));
    const zipPath = join(dir, "big.zip");
    const writer = new ZipWriter(zipPath);
    await writer.addBytes("big.txt", Buffer.from("x".repeat(4096), "utf8"));
    writer.close();
    const [entry] = await readCentralDirectory(zipPath);
    await expect(
      extractEntryToFile(zipPath, entry!, join(dir, "out.txt"), {
        maxBytes: 16,
      }),
    ).rejects.toBeInstanceOf(ZipLimitError);
  });
});

test("backup uses active configuration and cleans both outputs after failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "qp-active-config-"));
  const old = process.env.QWENPAW_CONFIG_FILE;
  const meta = baseMeta();
  const opts = {
    deps: {
      workingDir: dir,
      backupDir: dir,
      skillPoolDir: join(dir, "skills"),
      secretDir: join(dir, "secret"),
      version: "test",
    },
    meta,
    reqAgents: [],
    onProgress: () => {},
    isCancelled: () => false,
  };
  const path = join(dir, meta.id);
  try {
    process.env.QWENPAW_CONFIG_FILE = "active.json";
    await Bun.write(join(dir, "config.json"), "{}");
    // The active config file is missing (fresh install that never ran
    // init): the backup falls back to the effective default config
    // instead of failing the whole job.
    await createBackupArchive(opts);
    const fallback = JSON.parse(
      Buffer.from(
        (await entryBytesByName(path + ".zip", "data/config.json"))!,
      ).toString(),
    ) as { agents: { profiles: Record<string, { id: string }> } };
    expect(fallback.agents.profiles.default?.id).toBe("default");
    rmSync(path + ".zip", { force: true });
    await Bun.write(join(dir, "active.json"), '{"theme":"dark"}');
    const add = spyOn(ZipWriter.prototype, "addBytes").mockRejectedValueOnce(
      Error("write failure"),
    );
    try {
      await expect(createBackupArchive(opts)).rejects.toThrow("write failure");
    } finally {
      add.mockRestore();
    }
    for (const suffix of [".tmp", ".tmp.signed", ".zip"])
      expect(existsSync(path + suffix)).toBe(false);
    await createBackupArchive(opts);
    expect(
      Buffer.from(
        (await entryBytesByName(path + ".zip", "data/config.json"))!,
      ).toString(),
    ).toBe('{"theme":"dark"}');
  } finally {
    if (old === undefined) delete process.env.QWENPAW_CONFIG_FILE;
    else process.env.QWENPAW_CONFIG_FILE = old;
    rmSync(dir, { recursive: true, force: true });
  }
});
