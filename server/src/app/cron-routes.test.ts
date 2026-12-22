import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CronManager } from "../crons/manager.ts";
import { normalizeJob } from "../crons/models.ts";
import { createFetchHandler } from "./server.ts";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonObj = Record<string, any>;
type Handler = ReturnType<typeof createFetchHandler>;
interface Setup {
  dir: string;
  workspace: string;
  handler: Handler;
  mgr: CronManager;
  inbox: JsonObj[];
}
async function setup(opts: { withRunner?: boolean } = {}): Promise<Setup> {
  const dir = mkdtempSync(join(tmpdir(), "qp-cron-"));
  const workspace = join(dir, "workspaces", "default");
  mkdirSync(workspace, { recursive: true });
  await Bun.write(
    join(dir, "config.json"),
    JSON.stringify({
      agents: {
        active_agent: "default",
        profiles: { default: { id: "default", workspace_dir: workspace } },
      },
    }),
  );
  await Bun.write(
    join(workspace, "agent.json"),
    JSON.stringify({ id: "default", name: "Main", backend: "qwenpaw" }),
  );
  const inbox: JsonObj[] = [];
  const mgr = new CronManager({
    workspaceDir: workspace,
    agentId: "default",
    timezone: "UTC",
    onInboxEvent: (event) => {
      inbox.push(event as JsonObj);
    },
    ...(opts.withRunner
      ? {
          executeJob: async () => ({}),
        }
      : {}),
  });
  mgr.start();
  const handler = createFetchHandler({
    health: { startupReady: true, startedAt: 0, listLoadedAgents: () => [] },
    workingDir: dir,
    cronManagerFor: () => mgr,
  });
  return { dir, workspace, handler, mgr, inbox };
}
const call = (handler: Handler, path: string, init?: RequestInit) =>
  handler(new Request("http://localhost" + path, init));
const send = (method: string, body?: unknown): RequestInit => ({
  method,
  headers: body === undefined ? {} : { "content-type": "application/json" },
  body: body === undefined ? undefined : JSON.stringify(body),
});
function textJob(overrides: JsonObj = {}): JsonObj {
  return {
    name: "Morning",
    schedule: { type: "cron", cron: "0 9 * * 1-5", timezone: "UTC" },
    task_type: "text",
    text: "hello",
    dispatch: {
      type: "channel",
      channel: "console",
      target: { user_id: "u1", session_id: "s1" },
      mode: "stream",
    },
    ...overrides,
  };
}
function agentJob(overrides: JsonObj = {}): JsonObj {
  return {
    name: "Agent task",
    schedule: { type: "cron", cron: "0 10 * * *", timezone: "UTC" },
    task_type: "agent",
    request: { input: "do x", user_id: "stale", session_id: "stale" },
    dispatch: {
      type: "channel",
      channel: "console",
      target: { user_id: "u9", session_id: "s9" },
      mode: "stream",
    },
    ...overrides,
  };
}
async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("waitFor timed out");
}
describe("cron routes", () => {
  test("creates a text job with normalized dow, server id and defaults", async () => {
    const s = await setup();
    const res = await call(
      s.handler,
      "/api/cron/jobs",
      send("POST", textJob({ id: "client-id" })),
    );
    expect(res.status).toBe(200);
    const job = (await res.json()) as JsonObj;
    expect(job.id).not.toBe("client-id");
    expect(job.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(job.schedule.cron).toBe("0 9 * * mon-fri");
    expect(job.save_result_to_inbox).toBe(false);
    expect(job.runtime).toMatchObject({
      max_concurrency: 1,
      timeout_seconds: 120,
      misfire_grace_seconds: 600,
      share_session: false,
      tool_safety: false,
    });
    const doc = JSON.parse(
      readFileSync(join(s.workspace, "jobs.json"), "utf8"),
    ) as JsonObj;
    expect(doc.jobs[0].schedule.cron).toBe("0 9 * * mon-fri");
  });
  test("agent job syncs request user/session and saves to inbox by default", async () => {
    const s = await setup();
    const res = await call(
      s.handler,
      "/api/cron/jobs",
      send("POST", agentJob()),
    );
    expect(res.status).toBe(200);
    const job = (await res.json()) as JsonObj;
    expect(job.save_result_to_inbox).toBe(true);
    expect(job.request.user_id).toBe("u9");
    expect(job.request.session_id).toBe("s9");
  });
  test("invalid specs return 422", async () => {
    const s = await setup();
    const cases: JsonObj[] = [
      textJob({ text: "   " }),
      textJob({
        dispatch: {
          type: "channel",
          channel: "console",
          target: { user_id: "u", session_id: "s" },
          mode: "stream",
          silent: true,
        },
      }),
      textJob({
        schedule: { type: "cron", cron: "0 0 9 * * *", timezone: "UTC" },
      }),
      agentJob({ schedule: { type: "once", timezone: "UTC" } }),
      agentJob({
        schedule: {
          type: "once",
          run_at: "2030-01-02T00:00:00+00:00",
          timezone: "UTC",
          repeat_every_days: 1,
          repeat_end_type: "until",
          repeat_until: "2030-01-01T00:00:00+00:00",
        },
      }),
      agentJob({
        schedule: {
          type: "once",
          run_at: "2030-01-01T00:00:00+00:00",
          timezone: "Mars/Base",
          repeat_every_days: 1,
          repeat_end_type: "until",
          repeat_until: "2030-01-03T00:00:00+00:00",
        },
      }),
    ];
    for (const body of cases) {
      const res = await call(s.handler, "/api/cron/jobs", send("POST", body));
      expect(res.status).toBe(422);
    }
  });
  test("list, get view, state and history; 404s for missing jobs", async () => {
    const s = await setup();
    const created = (await (
      await call(s.handler, "/api/cron/jobs", send("POST", textJob()))
    ).json()) as JsonObj;
    const list = (await (
      await call(s.handler, "/api/cron/jobs")
    ).json()) as JsonObj[];
    expect(list).toHaveLength(1);
    const viewRes = await call(s.handler, `/api/cron/jobs/${created.id}`);
    expect(viewRes.status).toBe(200);
    const view = (await viewRes.json()) as JsonObj;
    expect(view.spec.id).toBe(created.id);
    expect(view.state.last_status).toBeNull();
    const state = (await (
      await call(s.handler, `/api/cron/jobs/${created.id}/state`)
    ).json()) as JsonObj;
    expect(state.next_run_at).toBeTruthy();
    const history = (await (
      await call(s.handler, `/api/cron/jobs/${created.id}/history`)
    ).json()) as JsonObj[];
    expect(history).toEqual([]);
    for (const path of [
      "/api/cron/jobs/missing",
      "/api/cron/jobs/missing/state",
      "/api/cron/jobs/missing/history",
    ]) {
      expect((await call(s.handler, path)).status).toBe(404);
    }
    expect(
      (await call(s.handler, "/api/cron/jobs/missing", send("DELETE"))).status,
    ).toBe(404);
    expect(
      (await call(s.handler, "/api/cron/jobs/missing/pause", send("POST")))
        .status,
    ).toBe(404);
    expect(
      (await call(s.handler, "/api/cron/jobs/missing/resume", send("POST")))
        .status,
    ).toBe(404);
    expect(
      (await call(s.handler, "/api/cron/jobs/missing/promote", send("POST")))
        .status,
    ).toBe(404);
    expect(
      (await call(s.handler, "/api/cron/jobs/missing/run", send("POST")))
        .status,
    ).toBe(404);
  });
  test("put mismatched id returns 400, null id falls back to path id", async () => {
    const s = await setup();
    const created = (await (
      await call(s.handler, "/api/cron/jobs", send("POST", textJob()))
    ).json()) as JsonObj;
    const bad = await call(
      s.handler,
      `/api/cron/jobs/${created.id}`,
      send("PUT", textJob({ id: "other" })),
    );
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as JsonObj).detail).toBe("job_id mismatch");
    const ok = await call(
      s.handler,
      `/api/cron/jobs/${created.id}`,
      send("PUT", textJob({ id: null, name: "Renamed" })),
    );
    expect(ok.status).toBe(200);
    const updated = (await ok.json()) as JsonObj;
    expect(updated.id).toBe(created.id);
    expect(updated.name).toBe("Renamed");
  });
  test("pause clears next_run_at, resume re-enables", async () => {
    const s = await setup();
    const created = (await (
      await call(s.handler, "/api/cron/jobs", send("POST", textJob()))
    ).json()) as JsonObj;
    const paused = await call(
      s.handler,
      `/api/cron/jobs/${created.id}/pause`,
      send("POST"),
    );
    expect(paused.status).toBe(200);
    expect(s.mgr.getJob(created.id)?.enabled).toBe(false);
    expect(s.mgr.getState(created.id).next_run_at).toBeNull();
    const resumed = await call(
      s.handler,
      `/api/cron/jobs/${created.id}/resume`,
      send("POST"),
    );
    expect(resumed.status).toBe(200);
    expect(s.mgr.getJob(created.id)?.enabled).toBe(true);
    expect(s.mgr.getState(created.id).next_run_at).toBeTruthy();
  });
  test("imported job gate: create 409, promote reviews disabled, remote cwd 409", async () => {
    const s = await setup();
    const imported = agentJob({
      meta: { portability: { source: "other-install", source_id: "job-1" } },
    });
    const blocked = await call(
      s.handler,
      "/api/cron/jobs",
      send("POST", imported),
    );
    expect(blocked.status).toBe(409);
    const created = (await (
      await call(
        s.handler,
        "/api/cron/jobs",
        send("POST", agentJob({ ...imported, enabled: false })),
      )
    ).json()) as JsonObj;
    const promotedRes = await call(
      s.handler,
      `/api/cron/jobs/${created.id}/promote`,
      send("POST"),
    );
    expect(promotedRes.status).toBe(200);
    const promoted = (await promotedRes.json()) as JsonObj;
    expect(promoted.enabled).toBe(false);
    expect(promoted.meta.portability.safety).toBe("reviewed_disabled");
    expect(promoted.meta.portability.promoted_by).toBe("cron-api");
    const again = await call(
      s.handler,
      `/api/cron/jobs/${created.id}/promote`,
      send("POST"),
    );
    expect(again.status).toBe(409);
    const resumed = await call(
      s.handler,
      `/api/cron/jobs/${created.id}/resume`,
      send("POST"),
    );
    expect(resumed.status).toBe(200);
    const remote = agentJob({
      enabled: false,
      meta: {
        portability: {
          source: "other-install",
          source_id: "job-2",
          source_cwd_remote_or_unverified: true,
        },
      },
    });
    const remoteCreated = (await (
      await call(s.handler, "/api/cron/jobs", send("POST", remote))
    ).json()) as JsonObj;
    const remotePromote = await call(
      s.handler,
      `/api/cron/jobs/${remoteCreated.id}/promote`,
      send("POST"),
    );
    expect(remotePromote.status).toBe(409);
  });
  test("delete removes the job and its history file", async () => {
    const s = await setup();
    const created = (await (
      await call(s.handler, "/api/cron/jobs", send("POST", textJob()))
    ).json()) as JsonObj;
    s.mgr.store.appendHistory(
      created.id,
      {
        run_at: "2030-01-01T00:00:00+00:00",
        status: "success",
        error: null,
        trigger: "manual",
      },
      50,
    );
    const historyPath = join(
      s.workspace,
      "jobs_history",
      encodeURIComponent(created.id) + ".json",
    );
    expect(existsSync(historyPath)).toBe(true);
    const res = await call(
      s.handler,
      `/api/cron/jobs/${created.id}`,
      send("DELETE"),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true });
    expect(s.mgr.getJob(created.id)).toBeNull();
    expect(existsSync(historyPath)).toBe(false);
  });
  test("dispatch targets dedupe, keyword filter and console-first channels", async () => {
    const s = await setup();
    const chat = (
      id: string,
      channel: string,
      user: string,
      session: string,
    ) => ({
      id,
      session_id: session,
      user_id: user,
      channel,
      name: id,
    });
    writeFileSync(
      join(s.workspace, "chats.json"),
      JSON.stringify({
        version: 1,
        chats: [
          chat("a", "telegram", "u1", "s1"),
          chat("b", "telegram", "u1", "s1"),
          chat("c", "telegram", "u2", "s2"),
        ],
        groups: [],
      }),
    );
    const res = await call(s.handler, "/api/cron/dispatch-targets");
    expect(res.status).toBe(200);
    const body = (await res.json()) as JsonObj;
    expect(body.channels).toEqual(["console", "telegram"]);
    expect(body.items).toHaveLength(2);
    const filtered = (await (
      await call(s.handler, "/api/cron/dispatch-targets?keyword=u2")
    ).json()) as JsonObj;
    expect(filtered.items).toHaveLength(1);
    expect(filtered.items[0].session_id).toBe("s2");
    expect(
      (await call(s.handler, "/api/cron/dispatch-targets?limit=0")).status,
    ).toBe(422);
    expect(
      (await call(s.handler, "/api/cron/dispatch-targets?limit=2001")).status,
    ).toBe(422);
    expect(
      (await call(s.handler, "/api/cron/dispatch-targets?limit=abc")).status,
    ).toBe(422);
  });
  test("run without a runner returns 501", async () => {
    const s = await setup();
    const created = (await (
      await call(s.handler, "/api/cron/jobs", send("POST", textJob()))
    ).json()) as JsonObj;
    const res = await call(
      s.handler,
      `/api/cron/jobs/${created.id}/run`,
      send("POST"),
    );
    expect(res.status).toBe(501);
  });
  test("run with an executor records a success history entry", async () => {
    const s = await setup({ withRunner: true });
    const created = (await (
      await call(s.handler, "/api/cron/jobs", send("POST", textJob()))
    ).json()) as JsonObj;
    const res = await call(
      s.handler,
      `/api/cron/jobs/${created.id}/run`,
      send("POST"),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ started: true });
    await waitFor(() => s.mgr.getHistory(created.id).length === 1);
    const record = s.mgr.getHistory(created.id)[0]!;
    expect(record.status).toBe("success");
    expect(record.trigger).toBe("manual");
    expect(s.mgr.getState(created.id).last_status).toBe("success");
  });
  test("manager timeout writes an error record and a cron_timeout inbox event", async () => {
    const s = await setup();
    const mgr = new CronManager({
      workspaceDir: s.workspace,
      agentId: "default",
      timezone: "UTC",
      onInboxEvent: (event) => {
        s.inbox.push(event as JsonObj);
      },
      executeJob: () => new Promise(() => {}),
    });
    mgr.start();
    const spec = normalizeJob(textJob({ runtime: { timeout_seconds: 1 } }));
    spec.id = "timeout-job";
    mgr.createOrReplaceJob(spec);
    await mgr.runJob("timeout-job");
    await waitFor(() => mgr.getHistory("timeout-job").length === 1);
    const record = mgr.getHistory("timeout-job")[0]!;
    expect(record.status).toBe("error");
    expect(record.error).toContain("timed out after 1s");
    const event = s.inbox.find((e) => e.eventType === "cron_timeout");
    expect(event).toBeTruthy();
    mgr.stop();
  });
  test("manager delivery failure becomes an error state and history record", async () => {
    const s = await setup();
    const mgr = new CronManager({
      workspaceDir: s.workspace,
      agentId: "default",
      timezone: "UTC",
      onInboxEvent: (event) => {
        s.inbox.push(event as JsonObj);
      },
      executeJob: async () => ({
        delivery_status: "failed",
        delivery_error: "boom",
      }),
    });
    mgr.start();
    const spec = normalizeJob(textJob());
    spec.id = "delivery-job";
    mgr.createOrReplaceJob(spec);
    await mgr.runJob("delivery-job");
    await waitFor(() => mgr.getHistory("delivery-job").length === 1);
    expect(mgr.getState("delivery-job").last_status).toBe("error");
    expect(mgr.getState("delivery-job").last_error).toBe(
      "delivery failed: boom",
    );
    expect(mgr.getHistory("delivery-job")[0]?.error).toBe(
      "delivery failed: boom",
    );
    mgr.stop();
  });
});
