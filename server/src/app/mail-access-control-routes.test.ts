import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFetchHandler } from "./server.ts";
import { InboxStore } from "./inbox-store.ts";
import { NotificationStore } from "./notification-store.ts";
import {
  MailAccessControlStore,
  getMailAccessControlStore,
} from "../mail/mail-access-control-store.ts";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "qp-mailr-"));
  const workspaces: Record<string, string> = {
    agent1: join(dir, "agent1"),
    agent2: join(dir, "agent2"),
  };
  const stores = new Map<string, MailAccessControlStore>();
  const inboxStore = new InboxStore(
    join(dir, "inbox_events.json"),
    new NotificationStore(),
  );
  const approvedCalls: Array<{ agentId: string; address: string }> = [];
  const handler = createFetchHandler({
    health: { startupReady: true, startedAt: 0, listLoadedAgents: () => [] },
    workingDir: dir,
    inboxStore,
    mailAccessControl: {
      listMailAgents: () =>
        Object.entries(workspaces).map(([agentId, workspaceDir]) => ({
          agentId,
          workspaceDir,
        })),
      storeForAgent: (agentId) => {
        const ws = workspaces[agentId];
        if (!ws) return null;
        let existing = stores.get(agentId);
        if (!existing) {
          existing = getMailAccessControlStore(ws);
          stores.set(agentId, existing);
        }
        return existing;
      },
      onApproved: (agentId, address) => {
        approvedCalls.push({ agentId, address });
      },
    },
  });
  const call = (path: string, init?: RequestInit) =>
    handler(new Request("http://localhost" + path, init));
  const send = (method: string, body?: unknown): RequestInit => ({
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const store1 = () =>
    stores.get("agent1") ??
    (() => {
      const s = getMailAccessControlStore(workspaces["agent1"]!);
      stores.set("agent1", s);
      return s;
    })();
  return { dir, handler, call, send, inboxStore, store1, approvedCalls };
}

describe("mail access control routes", () => {
  test("agents list and aggregated acls", async () => {
    const s = setup();
    s.store1().addToWhitelist("agent1", "vip@example.com", "r");
    const agents = (await (
      await s.call("/api/mail-access-control/agents")
    ).json()) as Record<string, unknown>;
    expect(agents).toEqual({ agents: ["agent1", "agent2"] });
    const all = (await (
      await s.call("/api/mail-access-control")
    ).json()) as Record<string, Record<string, unknown>>;
    expect(Object.keys(all).sort()).toEqual(["agent1", "agent2"]);
  });

  test("broadcast whitelist add reaches all mail agents", async () => {
    const s = setup();
    const res = await s.call(
      "/api/mail-access-control/whitelist/add",
      s.send("POST", {
        entries: [{ agent_id: "", address: "all@example.com", remark: "hi" }],
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok", count: 2 });
    // agent2 store created lazily by handler
    const all = (await (
      await s.call("/api/mail-access-control")
    ).json()) as Record<string, { whitelist: Record<string, unknown> }>;
    expect(all["agent1"]!.whitelist["all@example.com"]).toBeDefined();
    expect(all["agent2"]!.whitelist["all@example.com"]).toBeDefined();
  });

  test("invalid address rejected with 400 before write", async () => {
    const s = setup();
    const res = await s.call(
      "/api/mail-access-control/whitelist/add",
      s.send("POST", {
        entries: [{ agent_id: "agent1", address: "nope" }],
      }),
    );
    expect(res.status).toBe(400);
    expect(s.store1().getAcl("agent1")["whitelist"]).toEqual({});
  });

  test("approve pending marks inbox read and triggers wake seam", async () => {
    const s = setup();
    const store = s.store1();
    store.addPending("agent1", "sender@example.com", {
      uid: 5,
      subject: "hello",
    });
    await s.inboxStore.appendEvent({
      agentId: "agent1",
      sourceType: "mail",
      sourceId: "sender@example.com",
      eventType: "mail_blocked",
      status: "error",
      title: "Blocked",
      body: "hi",
      payload: {
        acl_status: "pending",
        acl_sender_address: "sender@example.com",
      },
    });
    const res = await s.call(
      "/api/mail-access-control/pending/approve",
      s.send("POST", {
        entries: [{ agent_id: "agent1", address: "sender@example.com" }],
      }),
    );
    expect(await res.json()).toEqual({ status: "ok", count: 1 });
    expect(store.checkSender("agent1", "sender@example.com")).toBe("allow");
    expect(s.approvedCalls).toEqual([
      { agentId: "agent1", address: "sender@example.com" },
    ]);
    const events = await s.inboxStore.listEvents({});
    expect(events[0]!.read).toBe(true);
  });

  test("deny, dismiss, remarks and 404s", async () => {
    const s = setup();
    const store = s.store1();
    store.addPending("agent1", "d@example.com", { uid: 1, subject: "x" });
    const deny = await s.call(
      "/api/mail-access-control/pending/deny",
      s.send("POST", {
        entries: [{ agent_id: "agent1", address: "d@example.com" }],
      }),
    );
    expect(await deny.json()).toEqual({ status: "ok", count: 1 });
    expect(store.checkSender("agent1", "d@example.com")).toBe("deny");

    const remark = await s.call(
      "/api/mail-access-control/remark",
      s.send("POST", {
        agent_id: "agent1",
        address: "d@example.com",
        remark: "blocked once",
      }),
    );
    expect(remark.status).toBe(200);
    const acl = store.getAcl("agent1") as Record<
      string,
      Record<string, Record<string, unknown>>
    >;
    expect(acl.blacklist!["d@example.com"]!.remark).toBe("blocked once");
    const missing = await s.call(
      "/api/mail-access-control/remark",
      s.send("POST", {
        agent_id: "agent1",
        address: "ghost@example.com",
        remark: "x",
      }),
    );
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({
      detail: "Address not found in any list",
    });

    const pendingRemark = await s.call(
      "/api/mail-access-control/pending/remark",
      s.send("POST", {
        agent_id: "agent1",
        address: "d@example.com",
        remark: "x",
      }),
    );
    expect(pendingRemark.status).toBe(404);
  });

  test("pending/all and count aggregate across agents", async () => {
    const s = setup();
    s.store1().addPending("agent1", "p1@example.com", { uid: 1 });
    const res = await s.call("/api/mail-access-control/pending/count");
    expect(await res.json()).toEqual({ count: 1 });
    const all = (await (
      await s.call("/api/mail-access-control/pending/all")
    ).json()) as Array<Record<string, unknown>>;
    expect(all.length).toBe(1);
    expect(all[0]!["sender_address"]).toBe("p1@example.com");
  });

  test("processing pauses default empty; resume without monitor 409", async () => {
    const s = setup();
    const pauses = await s.call("/api/mail-access-control/processing-pauses");
    expect(await pauses.json()).toEqual([]);
    const resume = await s.call(
      "/api/mail-access-control/processing/agent1/resume",
      s.send("POST", { pause_id: "p-1" }),
    );
    expect(resume.status).toBe(409);
  });
});
