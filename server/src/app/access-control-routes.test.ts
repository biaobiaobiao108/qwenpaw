import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleAccessControlRoute } from "./access-control-routes.ts";
import { createFetchHandler } from "./server.ts";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonObj = Record<string, any>;
type Handler = ReturnType<typeof createFetchHandler>;

async function setup(): Promise<{ handler: Handler; workspace: string }> {
  const dir = mkdtempSync(join(tmpdir(), "qp-aclroute-"));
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
  const handler = createFetchHandler({
    health: { startupReady: true, startedAt: 0, listLoadedAgents: () => [] },
    workingDir: dir,
  });
  return { handler, workspace };
}

const call = (handler: Handler, path: string, init?: RequestInit) =>
  handler(new Request("http://localhost" + path, init));
const post = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

describe("access control routes", () => {
  test("whitelist add/list/remove round trip", async () => {
    const { handler } = await setup();
    let res = await call(
      handler,
      "/api/access-control/whitelist/add",
      post({
        entries: [
          {
            channel: "telegram",
            user_id: "u1",
            remark: "r",
            username: "Alice",
          },
          { channel: "telegram", user_id: "u2" },
        ],
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok", count: 2 });
    res = await call(handler, "/api/access-control/telegram");
    const acl = (await res.json()) as JsonObj;
    expect(acl.whitelist.u1).toEqual({ remark: "r", username: "Alice" });
    res = await call(
      handler,
      "/api/access-control/whitelist/remove",
      post({
        entries: [{ channel: "telegram", user_id: "u1" }],
      }),
    );
    expect(res.status).toBe(200);
    res = await call(handler, "/api/access-control/telegram");
    const after = (await res.json()) as JsonObj;
    expect(after.whitelist.u1).toBeUndefined();
    expect(after.whitelist.u2).toBeDefined();
  });

  test("pending approve/deny/dismiss + remark 404s", async () => {
    const { handler, workspace } = await setup();
    const { accessControlStoreForWorkspace } =
      await import("../channels/access-control.ts");
    const store = accessControlStoreForWorkspace(workspace);
    store.addPending("qq", "p1", "hi");
    store.addPending("qq", "p2", "hi2");
    store.addPending("qq", "p3", "hi3");
    let res = await call(handler, "/api/access-control/pending/all");
    expect(((await res.json()) as JsonObj[]).length).toBe(3);
    res = await call(
      handler,
      "/api/access-control/pending/approve",
      post({ entries: [{ channel: "qq", user_id: "p1" }] }),
    );
    expect(await res.json()).toEqual({ status: "ok", count: 1 });
    res = await call(
      handler,
      "/api/access-control/pending/deny",
      post({ entries: [{ channel: "qq", user_id: "p2" }] }),
    );
    expect(res.status).toBe(200);
    res = await call(
      handler,
      "/api/access-control/pending/remark",
      post({ channel: "qq", user_id: "p3", remark: "note" }),
    );
    expect(res.status).toBe(200);
    res = await call(
      handler,
      "/api/access-control/pending/dismiss",
      post({ entries: [{ channel: "qq", user_id: "p3" }] }),
    );
    expect(res.status).toBe(200);
    res = await call(
      handler,
      "/api/access-control/pending/remark",
      post({ channel: "qq", user_id: "ghost", remark: "x" }),
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ detail: "Pending entry not found" });
    res = await call(handler, "/api/access-control/qq");
    const acl = (await res.json()) as JsonObj;
    expect(acl.whitelist.p1).toBeDefined();
    expect(acl.blacklist.p2).toBeDefined();
    expect(acl.pending.length).toBe(0);
  });

  test("remark/username endpoints update lists; get all filters empty channels", async () => {
    const { handler } = await setup();
    await call(
      handler,
      "/api/access-control/blacklist/add",
      post({ entries: [{ channel: "discord", user_id: "bad1" }] }),
    );
    let res = await call(
      handler,
      "/api/access-control/remark",
      post({ channel: "discord", user_id: "bad1", remark: "spammer" }),
    );
    expect(res.status).toBe(200);
    res = await call(
      handler,
      "/api/access-control/username",
      post({ channel: "discord", user_id: "bad1", username: "BadGuy" }),
    );
    expect(res.status).toBe(200);
    res = await call(
      handler,
      "/api/access-control/remark",
      post({ channel: "discord", user_id: "ghost", remark: "x" }),
    );
    expect(res.status).toBe(404);
    res = await call(handler, "/api/access-control");
    const all = (await res.json()) as JsonObj;
    expect((all.discord as JsonObj).blacklist.bad1).toEqual({
      remark: "spammer",
      username: "BadGuy",
    });
    expect(all.telegram).toBeUndefined();
  });

  test("direct route handler returns null outside prefix", async () => {
    const res = await handleAccessControlRoute(
      new Request("http://localhost/api/other"),
      { workingDir: "/tmp" },
      "/api/other",
    );
    expect(res).toBeNull();
  });
});
