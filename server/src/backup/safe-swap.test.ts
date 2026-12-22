import { afterEach, test, expect } from "bun:test";
import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  readdirSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  RestoreProcessLock,
  commitRestore,
  recoverRestore,
  extractToTmp,
  tmpSibling,
  cleanupStaleRestoreArtifacts,
} from "./safe-swap.ts";

const roots: string[] = [];
function temporary(base = tmpdir()) {
  const path = mkdtempSync(join(base, "qp-swap-"));
  roots.push(path);
  return path;
}
afterEach(() => {
  for (const path of roots.splice(0))
    rmSync(path, { recursive: true, force: true });
});
async function prepare() {
  const root = temporary();
  const secrets = temporary(
    process.platform === "linux" && existsSync("/dev/shm")
      ? "/dev/shm"
      : tmpdir(),
  );
  const config = join(root, "config.json");
  const workspace = join(root, "agent");
  const added = join(root, "added");
  mkdirSync(workspace);
  mkdirSync(tmpSibling(workspace));
  mkdirSync(tmpSibling(added));
  const staged = await extractToTmp({
    dst: secrets,
    entries: [],
    zipPath: "",
    prefix: "",
    dirMode: 0o700,
  });
  expect(staged.startsWith(secrets + "/")).toBe(true);
  for (const [original, replacement] of [
    [config, tmpSibling(config)],
    [join(workspace, "x"), join(tmpSibling(workspace), "x")],
    [join(secrets, "key"), join(staged, "key")],
  ] as const) {
    writeFileSync(original, "old");
    writeFileSync(replacement, "new");
  }
  const targets = [secrets, workspace, added, config];
  const verify = (expected: string) => {
    for (const path of [config, join(workspace, "x"), join(secrets, "key")])
      expect(readFileSync(path, "utf8")).toBe(expected);
    expect(existsSync(added)).toBe(expected === "new");
    expect(readdirSync(secrets)).toEqual(["key"]);
    expect(
      readdirSync(root).some(
        (name) =>
          name.includes("restore") && name !== ".qwenpaw_restore.sqlite",
      ),
    ).toBe(false);
  };
  return { root, targets, verify, secrets };
}
test("commits mounted secrets, workspaces and config together", async () => {
  const { root, targets, verify } = await prepare();
  commitRestore(root, targets);
  verify("new");
});
test("failed key reload rolls back all targets and reloads the old key", async () => {
  const { root, targets, verify, secrets } = await prepare();
  const seen: string[] = [];
  expect(() =>
    commitRestore(root, targets, () => {
      seen.push(readFileSync(join(secrets, "key"), "utf8"));
      if (seen.length === 1) throw Error("reload failed");
    }),
  ).toThrow("reload failed");
  expect(seen).toEqual(["new", "old"]);
  verify("old");
});
test("process death during commit releases the lock and startup rolls back", async () => {
  const { root, targets, verify } = await prepare();
  const result = Bun.spawnSync([
    process.execPath,
    "-e",
    `
import {RestoreProcessLock,commitRestore} from ${JSON.stringify(join(import.meta.dir, "safe-swap.ts"))};
const root=${JSON.stringify(root)};
const lock=new RestoreProcessLock(root);
lock.acquire();
commitRestore(root,${JSON.stringify(targets)},()=>process.kill(process.pid,"SIGKILL"));
`,
  ]);
  expect(result.signalCode).toBe("SIGKILL");
  const lock = new RestoreProcessLock(root);
  lock.acquire();
  try {
    expect(() => new RestoreProcessLock(root).acquire()).toThrow();
    recoverRestore(root);
    recoverRestore(root);
  } finally {
    lock.release();
  }
  verify("old");
});
test("recovers interrupted legacy secret swap before reading keys", () => {
  const root = temporary();
  const old = join(root, ".qwenpaw_restore_old");
  mkdirSync(old);
  writeFileSync(join(old, "key"), "old");
  writeFileSync(join(root, "key"), "partial");
  writeFileSync(join(root, ".qwenpaw_restore_state"), "installing_new");
  cleanupStaleRestoreArtifacts(root);
  expect(readFileSync(join(root, "key"), "utf8")).toBe("old");
});
