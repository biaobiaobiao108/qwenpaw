import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MailAccessControlStore,
  validateAclAddress,
} from "./mail-access-control-store.ts";

function makeStore() {
  const dir = mkdtempSync(join(tmpdir(), "qp-mailacl-"));
  const path = join(dir, "mail_access_control.json");
  return { store: new MailAccessControlStore(path), path, dir };
}

describe("MailAccessControlStore", () => {
  test("whitelist/blacklist mutual exclusion and remark retention", () => {
    const { store } = makeStore();
    store.addToWhitelist("a1", "User@Example.com", "friend", "User");
    expect(store.checkSender("a1", "user@example.com")).toBe("allow");
    store.addToBlacklist("a1", "user@example.com");
    expect(store.checkSender("a1", "user@example.com")).toBe("deny");
    const acl = store.getAcl("a1") as Record<string, Record<string, unknown>>;
    expect(acl.whitelist).toEqual({});
    expect(
      (acl.blacklist!["user@example.com"] as Record<string, unknown>).remark,
    ).toBe("");
    store.addToBlacklist("a1", "user@example.com", "spam");
    store.addToBlacklist("a1", "user@example.com");
    const acl2 = store.getAcl("a1") as Record<string, Record<string, unknown>>;
    expect(
      (acl2.blacklist!["user@example.com"] as Record<string, unknown>).remark,
    ).toBe("spam");
  });

  test("domain wildcards", () => {
    const { store } = makeStore();
    store.addToWhitelist("a1", "*@Example.org");
    expect(store.checkSender("a1", "anyone@example.org")).toBe("allow");
    store.addToBlacklist("a1", "*@bad.example");
    expect(store.checkSender("a1", "x@bad.example")).toBe("deny");
    expect(store.checkSender("a1", "x@other.net")).toBe("unknown");
  });

  test("wildcard validation errors", () => {
    expect(() => validateAclAddress("*@*")).toThrow("not allowed");
    expect(() => validateAclAddress("*@bad_domain")).toThrow(
      "not a valid domain",
    );
    expect(() => validateAclAddress("not-an-email")).toThrow(
      "Invalid email address",
    );
    expect(() => validateAclAddress("ok@example.com")).not.toThrow();
    expect(() => validateAclAddress("*@example.com")).not.toThrow();
  });

  test("pending dedup by uid and approve moves to replay outbox", () => {
    const { store } = makeStore();
    store.addPending("a1", "Sender@Example.com", {
      displayName: "Sender",
      subject: "Hi",
      bodyPreview: "preview",
      uid: 42,
      date: "2026-01-01",
    });
    store.addPending("a1", "sender@example.com", {
      subject: "Hi again",
      bodyPreview: "preview2",
      uid: 42,
      date: "2026-01-01",
    });
    store.addPending("a1", "sender@example.com", {
      subject: "Second",
      bodyPreview: "preview3",
      uid: 43,
      date: "2026-01-02",
    });
    expect(store.getPendingCount()).toBe(1);
    expect(store.checkSender("a1", "sender@example.com")).toBe("pending");
    const entry = store.getPendingEntry("a1", "sender@example.com")!;
    expect((entry["messages"] as unknown[]).length).toBe(2);
    const snapshots = store.approveMany("a1", [["sender@example.com", ""]]);
    expect(snapshots[0]).not.toBeNull();
    expect(store.checkSender("a1", "sender@example.com")).toBe("allow");
    expect(store.getPendingCount()).toBe(0);
    const replay = store.getApprovedReplay("a1");
    expect(replay.length).toBe(1);
    expect((replay[0]!["messages"] as unknown[]).length).toBe(2);
    // Second approve cannot re-enqueue.
    store.approveMany("a1", [["sender@example.com", ""]]);
    expect(store.getApprovedReplay("a1").length).toBe(1);
  });

  test("deny and dismiss", () => {
    const { store } = makeStore();
    store.addPending("a1", "x@example.com", { uid: 1, subject: "s" });
    store.denyPending("a1", "x@example.com", "no");
    expect(store.checkSender("a1", "x@example.com")).toBe("deny");
    store.addPending("a1", "y@example.com", { uid: 2, subject: "s" });
    expect(store.dismissPending("a1", "y@example.com")).toBe(true);
    expect(store.checkSender("a1", "y@example.com")).toBe("unknown");
  });

  test("ack approved replay removes acked uids only", () => {
    const { store } = makeStore();
    store.addPending("a1", "s@example.com", { uid: 1, subject: "one" });
    store.addPending("a1", "s@example.com", { uid: 2, subject: "two" });
    store.approvePending("a1", "s@example.com");
    expect(store.ackApprovedReplayMessages("a1", "s@example.com", [1])).toBe(1);
    const replay = store.getApprovedReplay("a1");
    expect(
      (replay[0]!["messages"] as Array<Record<string, unknown>>)[0]!["uid"],
    ).toBe(2);
    expect(replay[0]!["subject"]).toBe("two");
    expect(store.ackApprovedReplayMessages("a1", "s@example.com", [2])).toBe(1);
    expect(store.getApprovedReplay("a1")).toEqual([]);
  });

  test("persistence round-trip and legacy pending migration", () => {
    const { store, path } = makeStore();
    store.addToWhitelist("a1", "vip@example.com");
    store.addPending("a1", "new@example.com", { uid: 7, subject: "hi" });
    const reloaded = new MailAccessControlStore(path);
    expect(reloaded.checkSender("a1", "vip@example.com")).toBe("allow");
    expect(reloaded.getPendingCount()).toBe(1);
    // Legacy file: approved sender retained in pending with uid messages.
    writeFileSync(
      path,
      JSON.stringify({
        a1: {
          whitelist: { "vip@example.com": { remark: "", display_name: "" } },
          blacklist: {},
          pending: [
            {
              sender_address: "vip@example.com",
              agent_id: "a1",
              display_name: "Vip",
              subject: "old",
              body_preview: "old preview",
              timestamp: 1,
              remark: "",
              uid: 9,
              date: "2026-01-01",
              messages: [
                {
                  display_name: "Vip",
                  subject: "old",
                  body_preview: "old preview",
                  timestamp: 1,
                  uid: 9,
                  date: "2026-01-01",
                },
              ],
            },
          ],
        },
      }),
      "utf8",
    );
    const migrated = new MailAccessControlStore(path);
    expect(migrated.getPendingCount()).toBe(0);
    expect(migrated.getApprovedReplay("a1").length).toBe(1);
  });

  test("on-disk shape matches Python keys", () => {
    const { store, path } = makeStore();
    store.addToWhitelist("a1", "u@example.com", "r1", "User One");
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<
      string,
      Record<string, unknown>
    >;
    expect(Object.keys(raw)).toEqual(["a1"]);
    expect(raw["a1"]!["whitelist"]).toEqual({
      "u@example.com": { remark: "r1", display_name: "User One" },
    });
    expect(raw["a1"]!["approved_replay"]).toEqual([]);
  });
});
