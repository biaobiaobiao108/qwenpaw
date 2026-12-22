import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config.ts";
import { MailError } from "./errors.ts";
import type { MailClient } from "./mail-client.ts";
import { MailMcpServer } from "./server.ts";
import { ThreadStore, type ThreadEnvelope } from "./thread-store.ts";

const HAN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

class FakeClient {
  moved: [string, string, string][] = [];
  private readonly failedUids: Set<string>;

  constructor(failedUids: Set<string> = new Set()) {
    this.failedUids = failedUids;
  }

  async listFolders() {
    return [{ name: "Trash", flags: ["\\Trash"] }];
  }

  async moveMessage(folder: string, uid: string, targetFolder: string) {
    if (this.failedUids.has(String(uid))) {
      throw new Error(`cannot move ${uid}`);
    }
    this.moved.push([folder, String(uid), targetFolder]);
    return { moved: true };
  }
}

class NoTrashClient {
  async listFolders() {
    return [{ name: "INBOX", flags: [] }];
  }
}

function makeConfig() {
  return loadConfig({
    QWENPAWMAIL_EMAIL: "tester@163.com",
    QWENPAWMAIL_AUTH_CODE: "secret",
  });
}

function seedThread(stateDir: string, folders: string[]): string {
  const store = ThreadStore.forEmail(stateDir, "tester@163.com");
  let threadId = "";
  folders.forEach((folder, index) => {
    const n = index + 1;
    threadId = store.addMessage(
      {
        uid: String(n),
        message_id: `<message-${n}@example.com>`,
        references: n > 1 ? "<message-1@example.com>" : "",
        subject: "thread",
        from: "alice@example.com",
        to: "tester@163.com",
      },
      folder,
      folder === "Trash" ? "trash" : "inbox",
    );
  });
  store.save();
  return threadId;
}

function makeServer(stateDir: string, client: unknown): MailMcpServer {
  process.env.QWENPAWMAIL_STATE_DIR = stateDir;
  return new MailMcpServer({
    config: makeConfig(),
    clientFactory: () => client as MailClient,
  });
}

afterEach(() => {
  delete process.env.QWENPAWMAIL_STATE_DIR;
});

describe("delete_thread (ported Python regression tests)", () => {
  test("partial delete keeps failed message indexed", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "qp-mail-"));
    const threadId = seedThread(stateDir, ["INBOX", "INBOX"]);
    const server = makeServer(stateDir, new FakeClient(new Set(["2"])));
    const result = await server.callTool("delete_thread", {
      thread_id: threadId,
    });
    expect(result.isError).toBe(false);
    const body = result.structuredContent as Record<string, unknown>;
    expect(body.deleted).toBe(false);
    expect(body.partial).toBe(true);
    expect(body.moved_count).toBe(1);
    expect(
      (body.errors as Record<string, unknown>[]).map((e) => e.uid),
    ).toEqual(["2"]);
    const remaining = ThreadStore.forEmail(
      stateDir,
      "tester@163.com",
    ).threadMessages(threadId);
    expect(remaining.map((m) => [m.folder, m.uid])).toEqual([["INBOX", "2"]]);
  });

  test("already in trash removes index without moves", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "qp-mail-"));
    const threadId = seedThread(stateDir, ["Trash", "Trash"]);
    const client = new FakeClient();
    const server = makeServer(stateDir, client);
    const result = await server.callTool("delete_thread", {
      thread_id: threadId,
    });
    const body = result.structuredContent as Record<string, unknown>;
    expect(body.deleted).toBe(true);
    expect(body.moved_count).toBe(0);
    expect(client.moved).toEqual([]);
    expect(() =>
      ThreadStore.forEmail(stateDir, "tester@163.com").threadMessages(threadId),
    ).toThrow("not found");
  });

  test("total failure error is english and names first error", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "qp-mail-"));
    const threadId = seedThread(stateDir, ["INBOX", "INBOX"]);
    const server = makeServer(stateDir, new FakeClient(new Set(["1", "2"])));
    const result = await server.callTool("delete_thread", {
      thread_id: threadId,
    });
    expect(result.isError).toBe(true);
    const text = (result.content as Record<string, unknown>[])[0]
      ?.text as string;
    expect(HAN_RE.test(text)).toBe(false);
    expect(text).toContain("All 2 messages failed to move to the trash folder");
    expect(text).toContain("First error: cannot move 1\nTry deleting");
  });

  test("missing trash error is english", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "qp-mail-"));
    const threadId = seedThread(stateDir, ["INBOX"]);
    const server = makeServer(stateDir, new NoTrashClient());
    const result = await server.callTool("delete_thread", {
      thread_id: threadId,
    });
    expect(result.isError).toBe(true);
    const text = (result.content as Record<string, unknown>[])[0]
      ?.text as string;
    expect(HAN_RE.test(text)).toBe(false);
    expect(text).toContain("No trash folder was found");
  });
});

describe("ThreadStore", () => {
  test("labels: system labels reserved, custom roundtrip", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "qp-mail-"));
    const threadId = seedThread(stateDir, ["INBOX"]);
    const store = ThreadStore.forEmail(stateDir, "tester@163.com");
    expect(store.updateLabels(threadId, { add: ["work"] })).toEqual(["work"]);
    expect(store.threadSummary(threadId).labels).toContain("work");
    expect(() => store.updateLabels(threadId, { add: ["inbox"] })).toThrow(
      MailError,
    );
    expect(store.updateLabels(threadId, { remove: ["work"] })).toEqual([]);
    expect(() => store.updateLabels("missing", { add: ["x"] })).toThrow(
      "not found",
    );
  });

  test("threading by references chain and headless subject", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "qp-mail-"));
    const store = new ThreadStore(join(stateDir, "s"));
    const root = store.addMessage(
      {
        uid: "1",
        message_id: "<a@x>",
        subject: "Hello",
        from: "alice@example.com",
        to: "bob@example.com",
        date: "Mon, 05 Jan 2026 10:00:00 +0800",
      },
      "INBOX",
      "inbox",
    );
    const reply = store.addMessage(
      {
        uid: "2",
        message_id: "<b@x>",
        references: "<a@x>",
        subject: "Re: Hello",
        from: "bob@example.com",
        to: "alice@example.com",
        date: "Mon, 05 Jan 2026 11:00:00 +0800",
      },
      "INBOX",
      "inbox",
    );
    expect(reply).toBe(root);
    const headless = store.addMessage(
      {
        uid: "3",
        subject: "Re: Hello",
        from: "alice@example.com",
        to: "bob@example.com",
      },
      "INBOX",
      "inbox",
    );
    expect(headless).toBe(root);
    const listed = store.listThreads({});
    expect(listed.total).toBe(1);
    expect(listed.threads[0]?.message_count).toBe(3);
  });

  test("sync with fake client records uidvalidity and increments", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "qp-mail-"));
    const store = new ThreadStore(join(stateDir, "s"));
    let envelopes: ThreadEnvelope[] = [
      {
        uid: "1",
        message_id: "<a@x>",
        subject: "One",
        from: "alice@example.com",
        to: "bob@example.com",
        date: "Mon, 05 Jan 2026 10:00:00 +0800",
        seen: true,
        flagged: false,
        size: 10,
      },
    ];
    const client = {
      listFolders: async () => [{ name: "INBOX", flags: [] }],
      fetchEnvelopesAfter: async (opts: { lastSeenUid?: number | null }) => {
        const lastSeen = opts.lastSeenUid;
        return {
          envelopes: lastSeen
            ? envelopes.filter((e) => Number(e.uid) > lastSeen)
            : envelopes,
          uidvalidity: 42,
        };
      },
    };
    const first = await store.sync(client);
    expect(first.new_messages).toBe(1);
    envelopes = [
      ...envelopes,
      {
        uid: "2",
        message_id: "<b@x>",
        references: "<a@x>",
        subject: "Re: One",
        from: "bob@example.com",
        to: "alice@example.com",
        date: "Mon, 05 Jan 2026 12:00:00 +0800",
        seen: false,
        flagged: false,
        size: 12,
      },
    ];
    const second = await store.sync(client);
    expect(second.new_messages).toBe(1);
    expect(store.listThreads({}).total).toBe(1);
    expect(store.pendingReplyCount()).toBe(1);
  });
});
