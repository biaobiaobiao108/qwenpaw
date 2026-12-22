import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InboxStore } from "./inbox-store.ts";
import { NotificationStore } from "./notification-store.ts";

function makeStore() {
  const dir = mkdtempSync(join(tmpdir(), "qp-inbox-"));
  const notifications = new NotificationStore(() => 1000);
  const store = new InboxStore(join(dir, "inbox_events.json"), notifications);
  return { store, notifications, dir };
}

async function seedThree(store: InboxStore) {
  const a = await store.appendEvent({
    agentId: "agent1",
    sourceType: "cron",
    sourceId: "job1",
    eventType: "cron_result",
    status: "success",
    title: "Cron done",
    body: "hello",
    payload: { run_id: "run-1" },
  });
  await store.appendEvent({
    agentId: "agent2",
    sourceType: "heartbeat",
    sourceId: "_heartbeat",
    eventType: "heartbeat_result",
    status: "success",
    severity: "info",
    title: "Heartbeat result",
    body: "HEARTBEAT_OK",
  });
  await store.appendEvent({
    agentId: "agent1",
    sourceType: "mail",
    sourceId: "m1",
    eventType: "mail_received",
    status: "error",
    title: "Mail failed",
    body: "boom",
    payload: { acl_status: "pending", acl_sender_address: "Sender@X.com" },
  });
  return a;
}

describe("InboxStore", () => {
  test("append defaults and newest-first order", async () => {
    const { store } = makeStore();
    const first = await seedThree(store);
    expect(first.agent_id).toBe("agent1");
    const events = await store.listEvents({});
    expect(events.map((e) => e.title)).toEqual([
      "Mail failed",
      "Heartbeat result",
      "Cron done",
    ]);
    expect(events[2]!.read).toBe(false);
    expect(events[2]!.severity).toBe("info");
  });

  test("query filters and counts", async () => {
    const { store } = makeStore();
    await seedThree(store);
    const [page, total, unread] = await store.queryEvents({
      sourceTypes: new Set(["cron", "mail"]),
    });
    expect(total).toBe(2);
    expect(unread).toBe(2);
    expect(page.map((e) => e.source_type)).toEqual(["mail", "cron"]);
    const [errors] = await store.queryEvents({ status: "error" });
    expect(errors.map((e) => e.title)).toEqual(["Mail failed"]);
  });

  test("mark read flows", async () => {
    const { store } = makeStore();
    const first = await seedThree(store);
    expect(await store.markRead([first.id])).toBe(1);
    expect(await store.markRead([first.id])).toBe(0);
    expect(await store.markReadByAclSender("agent1", " sender@x.com ")).toBe(1);
    expect(await store.markAllRead()).toBe(1);
  });

  test("delete returns run_id and still-referenced flag", async () => {
    const { store } = makeStore();
    const first = await seedThree(store);
    await store.appendEvent({
      agentId: "agent1",
      sourceType: "cron",
      sourceId: "job1",
      eventType: "cron_result",
      status: "success",
      title: "Cron again",
      body: "hello2",
      payload: { run_id: "run-1" },
    });
    const [deleted, runId, referenced] = await store.deleteEvent(first.id);
    expect([deleted, runId, referenced]).toEqual([true, "run-1", true]);
    expect(await store.deleteEvent("missing")).toEqual([false, null, false]);
  });

  test("corrupt file reads as empty and next append replaces it", async () => {
    const { store, dir } = makeStore();
    writeFileSync(join(dir, "inbox_events.json"), "{not json", "utf8");
    expect(await store.listEvents({})).toEqual([]);
    await store.appendEvent({
      sourceType: "cron",
      sourceId: "j",
      eventType: "cron_result",
      status: "success",
      title: "T",
      body: "B",
    });
    const onDisk = JSON.parse(
      readFileSync(join(dir, "inbox_events.json"), "utf8"),
    ) as Array<Record<string, unknown>>;
    expect(onDisk.length).toBe(1);
    expect(onDisk[0]!.agent_id).toBe("default");
  });

  test("notification publish suppresses empty heartbeat success", async () => {
    const { store, notifications } = makeStore();
    await seedThree(store);
    const snapshot = notifications.snapshot();
    // cron + mail published; heartbeat HEARTBEAT_OK suppressed.
    expect(snapshot.map((e) => e.category)).toEqual(["cron", "mail"]);
    expect(snapshot[0]!.body).toBe("hello");
    expect(snapshot[0]!.inbox_event_id).toBe(snapshot[0]!.id);
  });
});
