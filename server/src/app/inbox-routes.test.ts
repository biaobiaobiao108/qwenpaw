import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFetchHandler } from "./server.ts";
import { InboxStore } from "./inbox-store.ts";
import { NotificationStore } from "./notification-store.ts";
import { InboxTraceStore } from "../crons/trace-store.ts";

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "qp-inboxr-"));
  const inboxStore = new InboxStore(
    join(dir, "inbox_events.json"),
    new NotificationStore(),
  );
  const traceStore = new InboxTraceStore(join(dir, "inbox_traces"));
  const handler = createFetchHandler({
    health: { startupReady: true, startedAt: 0, listLoadedAgents: () => [] },
    workingDir: dir,
    inboxStore,
    inboxTraceStore: traceStore,
  });
  const call = (path: string, init?: RequestInit) =>
    handler(new Request("http://localhost" + path, init));
  const send = (method: string, body?: unknown): RequestInit => ({
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { dir, inboxStore, traceStore, handler, call, send };
}

describe("inbox routes", () => {
  test("events list with filters, unread count before unread filter", async () => {
    const s = await setup();
    const e1 = await s.inboxStore.appendEvent({
      agentId: "agent1",
      sourceType: "cron",
      sourceId: "j1",
      eventType: "cron_result",
      status: "success",
      title: "One",
      body: "a",
      payload: { run_id: "run-9" },
    });
    await s.inboxStore.appendEvent({
      agentId: "agent1",
      sourceType: "mail",
      sourceId: "m1",
      eventType: "mail_received",
      status: "success",
      title: "Two",
      body: "b",
      payload: { acl_status: "pending" },
    });
    await s.inboxStore.markRead([e1.id]);
    const all = (await (
      await s.call("/api/console/inbox/events")
    ).json()) as Record<string, unknown>;
    expect(all.total).toBe(2);
    expect(all.unread_count).toBe(1);
    const unread = (await (
      await s.call("/api/console/inbox/events?unread_only=true")
    ).json()) as Record<string, unknown>;
    expect(unread.total).toBe(1);
    expect(unread.unread_count).toBe(1);
    const filtered = (await (
      await s.call(
        "/api/console/inbox/events?source_type=cron&exclude_acl_pending=true",
      )
    ).json()) as Record<string, unknown>;
    expect(filtered.total).toBe(1);
    const badLimit = await s.call("/api/console/inbox/events?limit=0");
    expect(badLimit.status).toBe(422);
  });

  test("read flows: by ids, all filtered", async () => {
    const s = await setup();
    const e1 = await s.inboxStore.appendEvent({
      sourceType: "cron",
      sourceId: "j",
      eventType: "cron_result",
      status: "success",
      title: "One",
      body: "a",
    });
    const byId = (await (
      await s.call(
        "/api/console/inbox/read",
        s.send("POST", { event_ids: [e1.id] }),
      )
    ).json()) as Record<string, unknown>;
    expect(byId.updated).toBe(1);
    await s.inboxStore.appendEvent({
      sourceType: "cron",
      sourceId: "j",
      eventType: "cron_result",
      status: "success",
      title: "Two",
      body: "b",
    });
    const all = (await (
      await s.call(
        "/api/console/inbox/read",
        s.send("POST", { all: true, source_types: ["cron"] }),
      )
    ).json()) as Record<string, unknown>;
    expect(all.updated).toBe(1);
  });

  test("delete removes trace only when unreferenced", async () => {
    const s = await setup();
    await s.traceStore.createTrace("run-9", { job_id: "j1" });
    const e1 = await s.inboxStore.appendEvent({
      sourceType: "cron",
      sourceId: "j1",
      eventType: "cron_result",
      status: "success",
      title: "One",
      body: "a",
      payload: { run_id: "run-9" },
    });
    const res = (await (
      await s.call("/api/console/inbox/events/" + e1.id, s.send("DELETE"))
    ).json()) as Record<string, unknown>;
    expect(res).toEqual({
      deleted: true,
      trace_deleted: true,
      run_id: "run-9",
    });
    expect(await s.traceStore.getTrace("run-9")).toBeNull();
    const missing = await s.call(
      "/api/console/inbox/events/nope",
      s.send("DELETE"),
    );
    expect(missing.status).toBe(404);
  });

  test("trace get and 404", async () => {
    const s = await setup();
    await s.traceStore.createTrace("run-1", { job_id: "j" });
    const ok = await s.call("/api/console/inbox/traces/run-1");
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as Record<string, unknown>;
    expect(body.run_id).toBe("run-1");
    const missing = await s.call("/api/console/inbox/traces/nope");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ detail: "trace not found" });
  });
});
