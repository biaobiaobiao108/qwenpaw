import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ChatsStore } from "./store.ts";
import type { ChatSpec } from "./models.ts";

let dir: string;
let targets: string;

function chat(over: Partial<ChatSpec>): ChatSpec {
  return {
    id: "c1",
    storage_id: "c1",
    name: "chat",
    session_id: "sess-1",
    user_id: "u1",
    channel: "console",
    created_at: "2026-01-01T00:00:00+00:00",
    updated_at: "2026-01-01T00:00:00+00:00",
    last_finished_at: null,
    meta: {},
    status: "",
    pinned: false,
    archived_at: null,
    source: "chat",
    group_id: null,
    parent_session_id: null,
    root_session_id: null,
    parent_chat_id: null,
    fork_name_root_id: null,
    fork_turn_id: null,
    fork_turn_seq: null,
    ...over,
  };
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "qp-chats-store-"));
  targets = join(dir, "targets");
  mkdirSync(dir, { recursive: true });
  const store = new ChatsStore(dir);
  await store.save({
    version: 2,
    chats: [
      chat({ id: "old", storage_id: "old" }),
      chat({
        id: "new",
        storage_id: "new",
        updated_at: "2026-01-02T00:00:00+00:00",
      }),
      chat({
        id: "other-user",
        storage_id: "other-user",
        user_id: "u2",
        updated_at: "2026-01-03T00:00:00+00:00",
      }),
    ],
    groups: [],
  });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("ChatsStore chatManager seams", () => {
  test("getChatIdBySession returns most recently updated match, user-filtered", async () => {
    const store = new ChatsStore(dir);
    expect(await store.getChatIdBySession("sess-1", "console", "u1")).toBe(
      "new",
    );
    expect(await store.getChatIdBySession("sess-1", "console")).toBe(
      "other-user",
    );
    expect(await store.getChatIdBySession("nope", "console", "u1")).toBe(null);
  });

  test("setShellBackend writes Python-identical target path and clears", async () => {
    const store = new ChatsStore(dir, {
      agentId: "default",
      shellTargetsDir: targets,
    });
    expect(
      await store.setShellBackend("sess-1", "u1", "console", "local:sh"),
    ).toBe(true);
    expect(await store.shellBackendFor("sess-1", "u1", "console")).toBe(
      "local:sh",
    );
    const identity = [
      ["default", resolve(join(dir, "chats.json"))],
      "sess-1",
      "u1",
      "console",
    ];
    const key = createHash("sha256")
      .update(JSON.stringify(identity).replace(/,/g, ", "), "ascii")
      .digest("hex");
    expect(existsSync(join(targets, `${key}.json`))).toBe(true);
    expect(
      await store.setShellBackend("sess-1", "u1", "console", null, {
        owner: "other",
      }),
    ).toBe(false);
    expect(
      await store.setShellBackend("sess-1", "u1", "console", null, {
        owner: "local",
      }),
    ).toBe(true);
    expect(await store.shellBackendFor("sess-1", "u1", "console")).toBeNull();
    expect(
      await store.setShellBackend("ghost", "u1", "console", "local:sh"),
    ).toBe(false);
  });
});
