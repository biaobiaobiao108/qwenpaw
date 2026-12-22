import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AccessControlStore,
  accessControlStoreForWorkspace,
} from "./access-control.ts";

function tempStore(): { store: AccessControlStore; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "qp-acl-"));
  return {
    store: new AccessControlStore(join(dir, "access_control.json")),
    dir,
  };
}

describe("AccessControlStore", () => {
  test("check_or_add_pending lifecycle: pending -> approve -> allow", () => {
    const { store } = tempStore();
    expect(
      store.checkOrAddPending("telegram", "u1", "hello", { username: "Alice" }),
    ).toBe("pending");
    expect(store.checkOrAddPending("telegram", "u1", "again")).toBe("pending");
    const pending = store.getAllPending();
    expect(pending.length).toBe(1);
    expect(pending[0]).toMatchObject({
      user_id: "u1",
      channel: "telegram",
      first_message: "hello",
      username: "Alice",
    });
    expect(store.approvePending("telegram", "u1")).toBe(true);
    expect(store.checkOrAddPending("telegram", "u1")).toBe("allow");
    expect(store.isWhitelisted("telegram", "u1")).toBe(true);
    const acl = store.getAcl("telegram");
    expect(acl.pending.length).toBe(0);
    expect(acl.whitelist.u1?.username).toBe("Alice");
  });

  test("deny moves to blacklist and blocks; whitelist add clears blacklist", () => {
    const { store } = tempStore();
    store.checkOrAddPending("discord", "u9", "hi");
    expect(store.denyPending("discord", "u9", "spam")).toBe(true);
    expect(store.checkOrAddPending("discord", "u9")).toBe("blocked");
    expect(store.isBlacklisted("discord", "u9")).toBe(true);
    store.addToWhitelist("discord", "u9");
    expect(store.isWhitelisted("discord", "u9")).toBe(true);
    expect(store.isBlacklisted("discord", "u9")).toBe(false);
    // Python add_to_whitelist carries remark only from an existing
    // whitelist entry, so the blacklist remark is not carried over.
    expect(store.getAcl("discord").whitelist.u9?.remark).toBe("");
  });

  test("approve carries pending remark/username when remark omitted", () => {
    const { store } = tempStore();
    store.addPending("feishu", "u2", "first", "Bob");
    store.updatePendingRemark("feishu", "u2", "friend");
    store.approvePending("feishu", "u2");
    const acl = store.getAcl("feishu");
    expect(acl.whitelist.u2).toEqual({ remark: "friend", username: "Bob" });
  });

  test("dismiss removes pending only when present", () => {
    const { store } = tempStore();
    store.addPending("qq", "u3", "x");
    expect(store.dismissPending("qq", "u3")).toBe(true);
    expect(store.dismissPending("qq", "u3")).toBe(false);
    expect(store.getAllPending().length).toBe(0);
  });

  test("set_whitelist preserves existing info; update_remark/username search all lists", () => {
    const { store } = tempStore();
    store.addToWhitelist("telegram", "keep", "r1", "name1");
    store.setWhitelist("telegram", ["keep", "new"]);
    const acl = store.getAcl("telegram");
    expect(acl.whitelist.keep).toEqual({ remark: "r1", username: "name1" });
    expect(acl.whitelist.new).toEqual({ remark: "", username: "" });
    expect(store.updateRemark("telegram", "keep", "r2")).toBe(true);
    expect(store.updateRemark("telegram", "ghost", "r")).toBe(false);
    store.addPending("telegram", "pend", "m");
    expect(store.updateUsername("telegram", "pend", "Penny")).toBe(true);
    expect(store.getAllPending()[0]?.username).toBe("Penny");
  });

  test("first_message truncated to 200 chars", () => {
    const { store } = tempStore();
    store.checkOrAddPending("wechat", "u5", "x".repeat(300));
    expect(store.getAllPending()[0]?.first_message.length).toBe(200);
  });

  test("persists to disk and reloads in a new store instance", () => {
    const { store, dir } = tempStore();
    store.addToWhitelist("telegram", "u1", "remark", "Alice");
    store.checkOrAddPending("qq", "u2", "hello");
    const file = join(dir, "access_control.json");
    expect(existsSync(file)).toBe(true);
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<
      string,
      unknown
    >;
    expect(Object.keys(raw).sort()).toEqual(["qq", "telegram"]);
    const reloaded = new AccessControlStore(file);
    expect(reloaded.isWhitelisted("telegram", "u1")).toBe(true);
    expect(reloaded.getAllPending().map((p) => p.user_id)).toEqual(["u2"]);
  });

  test("legacy file formats parse (string remark, list form)", () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-acl-legacy-"));
    const file = join(dir, "access_control.json");
    writeFileSync(
      file,
      JSON.stringify({
        telegram: {
          whitelist: {
            legacy: "old remark",
            modern: { remark: "r", username: "n" },
          },
          blacklist: ["b1", "b2"],
          pending: [{ user_id: "p1", channel: "telegram" }],
        },
      }),
    );
    const store = new AccessControlStore(file);
    const acl = store.getAcl("telegram");
    expect(acl.whitelist.legacy).toEqual({
      remark: "old remark",
      username: "",
    });
    expect(acl.whitelist.modern).toEqual({ remark: "r", username: "n" });
    expect(Object.keys(acl.blacklist).sort()).toEqual(["b1", "b2"]);
    expect(acl.pending[0]).toMatchObject({
      user_id: "p1",
      timestamp: 0,
      first_message: "",
    });
  });

  test("mtime reload picks up external edits", async () => {
    const { store, dir } = tempStore();
    store.addToWhitelist("telegram", "u1");
    const file = join(dir, "access_control.json");
    await Bun.sleep(20);
    writeFileSync(
      file,
      JSON.stringify({
        telegram: {
          whitelist: { ext: { remark: "", username: "" } },
          blacklist: {},
          pending: [],
        },
      }),
    );
    // Force a newer mtime than the store's last save.
    const future = new Date(Date.now() + 5000);
    const { utimesSync } = await import("node:fs");
    utimesSync(file, future, future);
    expect(store.isWhitelisted("telegram", "ext")).toBe(true);
    expect(store.isWhitelisted("telegram", "u1")).toBe(false);
  });

  test("import_allow_from adds missing entries and persists", () => {
    const { store } = tempStore();
    store.addToWhitelist("telegram", "have", "keep");
    store.importAllowFrom("telegram", new Set(["have", "new1", "new2"]));
    const acl = store.getAcl("telegram");
    expect(Object.keys(acl.whitelist).sort()).toEqual(["have", "new1", "new2"]);
    expect(acl.whitelist.have?.remark).toBe("keep");
    store.importAllowFrom("telegram", new Set());
  });

  test("workspace registry returns same store per dir", () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-acl-reg-"));
    const a = accessControlStoreForWorkspace(dir);
    const b = accessControlStoreForWorkspace(dir);
    expect(a).toBe(b);
    expect(a.filePath()).toBe(join(dir, "access_control.json"));
  });
});
