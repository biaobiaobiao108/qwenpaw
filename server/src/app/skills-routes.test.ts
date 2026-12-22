import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "../backup/zip.ts";
import { createFetchHandler, type ServerDeps } from "./server.ts";
import type { InboxStore } from "./inbox-store.ts";
import { resetSkillsRoutesForTests } from "./skills-routes.ts";

let dir: string;
let workspace: string;
const reloads: string[] = [];
const inboxEvents: Array<Record<string, unknown>> = [];

const MD = "---\nname: alpha\ndescription: Alpha skill\n---\n\nAlpha body.\n";
const MD2 =
  "---\nname: alpha\ndescription: Alpha skill v2\n---\n\nAlpha body v2.\n";

beforeEach(async () => {
  reloads.length = 0;
  inboxEvents.length = 0;
  resetSkillsRoutesForTests();
  dir = mkdtempSync(join(tmpdir(), "qp-skills-route-"));
  workspace = join(dir, "workspaces", "default");
  mkdirSync(workspace, { recursive: true });
  await Bun.write(
    join(dir, "config.json"),
    JSON.stringify({
      agents: {
        active_agent: "default",
        profiles: {
          default: { id: "default", workspace_dir: workspace },
        },
      },
    }),
  );
  await Bun.write(
    join(workspace, "agent.json"),
    JSON.stringify({ id: "default", name: "Main", backend: "qwenpaw" }),
  );
});

afterEach(() => {
  resetSkillsRoutesForTests();
});

const fakeInbox = {
  appendEvent: async (args: Record<string, unknown>) => {
    inboxEvents.push(args);
    return args;
  },
} as unknown as InboxStore;

function handler(extra?: Partial<ServerDeps>) {
  return createFetchHandler({
    health: { startupReady: true, startedAt: 0, listLoadedAgents: () => [] },
    workingDir: dir,
    onAgentReload: (agentId) => {
      reloads.push(`top:${agentId}`);
    },
    skills: {
      workingDir: dir,
      inboxStore: fakeInbox,
      onAgentReload: (agentId) => {
        reloads.push(agentId);
      },
    },
    ...extra,
  });
}

const call = (
  h: ReturnType<typeof handler>,
  path: string,
  init?: RequestInit,
) => h(new Request(`http://localhost${path}`, init));

function jsonInit(body: unknown, method = "POST"): RequestInit {
  return {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

function buildZip(entries: Array<{ name: string; data?: string }>): Uint8Array {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const nameBytes = Buffer.from(e.name, "utf8");
    const data = Buffer.from(e.data ?? "", "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    parts.push(local, nameBytes, data);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(data.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBytes.length, 28);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const cdStart = offset;
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(cdStart, 16);
  return new Uint8Array(Buffer.concat([...parts, cd, end]));
}

async function createAlpha(h: ReturnType<typeof handler>): Promise<void> {
  const res = await call(
    h,
    "/api/skills",
    jsonInit({
      name: "alpha",
      content: MD,
      references: { "r.md": "ref-alpha" },
      enable: true,
    }),
  );
  expect(res.status).toBe(200);
}

describe("workspace skills routes", () => {
  test("create lists detail save channels preload tags config files", async () => {
    const h = handler();
    await createAlpha(h);
    expect(reloads).toEqual(["default"]);

    const dup = await call(
      h,
      "/api/skills",
      jsonInit({ name: "alpha", content: MD }),
    );
    expect(dup.status).toBe(409);

    const list = (await (await call(h, "/api/skills")).json()) as Array<
      Record<string, unknown>
    >;
    const alpha = list.find((s) => s["name"] === "alpha");
    expect(alpha?.["description"]).toBe("Alpha skill");
    expect(alpha?.["enabled"]).toBe(true);
    expect(alpha?.["channels"]).toEqual(["all"]);

    const detailRes = await call(h, "/api/skills/alpha");
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as Record<string, unknown>;
    expect(detail["content"]).toBe(MD);
    expect(detail["requirements"]).toEqual({
      require_bins: [],
      require_envs: [],
      require_mcps: [],
    });

    const fileRes = await call(h, "/api/skills/alpha/files/references/r.md");
    expect(((await fileRes.json()) as { content: string }).content).toBe(
      "ref-alpha",
    );
    expect(
      (await call(h, "/api/skills/alpha/files/../skill.json")).status,
    ).toBe(404);

    reloads.length = 0;
    const noop = await call(
      h,
      "/api/skills/save",
      jsonInit({ name: "alpha", content: MD }, "PUT"),
    );
    expect(((await noop.json()) as { mode: string }).mode).toBe("noop");
    expect(reloads).toEqual([]);
    const edit = await call(
      h,
      "/api/skills/save",
      jsonInit({ name: "alpha", content: MD2 }, "PUT"),
    );
    expect(((await edit.json()) as { mode: string }).mode).toBe("edit");
    expect(reloads).toEqual(["default"]);

    const channels = await call(
      h,
      "/api/skills/alpha/channels",
      jsonInit(["telegram"], "PUT"),
    );
    expect(
      ((await channels.json()) as { channels: string[] }).channels,
    ).toEqual(["telegram"]);
    const preload = await call(
      h,
      "/api/skills/alpha/preload",
      jsonInit({ preload: true }, "PUT"),
    );
    expect(((await preload.json()) as { preload: boolean }).preload).toBe(true);
    const tags = await call(
      h,
      "/api/skills/alpha/tags",
      jsonInit(["t1"], "PUT"),
    );
    expect(((await tags.json()) as { tags: string[] }).tags).toEqual(["t1"]);
    const manyTags = await call(
      h,
      "/api/skills/alpha/tags",
      jsonInit(["1", "2", "3", "4", "5", "6", "7", "8", "9"], "PUT"),
    );
    expect(manyTags.status).toBe(422);

    const putCfg = await call(
      h,
      "/api/skills/alpha/config",
      jsonInit({ config: { k: "v" } }, "PUT"),
    );
    expect(putCfg.status).toBe(200);
    const getCfg = await call(h, "/api/skills/alpha/config");
    expect(((await getCfg.json()) as { config: unknown }).config).toEqual({
      k: "v",
    });
    const delCfg = await call(h, "/api/skills/alpha/config", {
      method: "DELETE",
    });
    expect(delCfg.status).toBe(200);

    expect((await call(h, "/api/skills/ghost")).status).toBe(404);
    const disable = await call(h, "/api/skills/alpha/disable", {
      method: "POST",
    });
    expect(((await disable.json()) as { disabled: boolean }).disabled).toBe(
      true,
    );
    const enable = await call(h, "/api/skills/alpha/enable", {
      method: "POST",
    });
    expect(((await enable.json()) as { enabled: boolean }).enabled).toBe(true);
    const batch = await call(
      h,
      "/api/skills/batch-disable",
      jsonInit(["alpha", "ghost"]),
    );
    const batchResults = (
      (await batch.json()) as { results: Record<string, { success: boolean }> }
    ).results;
    expect(batchResults["alpha"]?.success).toBe(true);
    expect(batchResults["ghost"]?.success).toBe(false);
    const del = await call(h, "/api/skills/alpha", { method: "DELETE" });
    expect(((await del.json()) as { deleted: boolean }).deleted).toBe(true);
    expect(existsSync(join(workspace, "skills", "alpha"))).toBe(false);
  });

  test("zip upload imports and conflicts on re-upload, rejects bad types", async () => {
    const h = handler();
    const zip = buildZip([
      {
        name: "zipped1/SKILL.md",
        data: "---\nname: zipped1\ndescription: Z\n---\n\nZ\n",
      },
    ]);
    const form = new FormData();
    form.append(
      "file",
      new File([new Uint8Array(zip)], "s.zip", { type: "application/zip" }),
    );
    const res = await call(h, "/api/skills/upload?enable=true", {
      method: "POST",
      body: form,
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { imported: string[] }).imported).toEqual([
      "zipped1",
    ]);
    const form2 = new FormData();
    form2.append(
      "file",
      new File([new Uint8Array(zip)], "s.zip", { type: "application/zip" }),
    );
    const conflict = await call(h, "/api/skills/upload", {
      method: "POST",
      body: form2,
    });
    expect(conflict.status).toBe(409);
    const form3 = new FormData();
    form3.append(
      "file",
      new File([new Uint8Array(zip)], "s.txt", { type: "text/plain" }),
    );
    const bad = await call(h, "/api/skills/upload", {
      method: "POST",
      body: form3,
    });
    expect(bad.status).toBe(400);
  });
});

describe("pool skills routes", () => {
  test("pool create detail save tags config delete batch", async () => {
    const h = handler();
    const created = await call(
      h,
      "/api/skills/pool/create",
      jsonInit({ name: "pool1", content: MD }),
    );
    expect(created.status).toBe(200);

    const list = (await (await call(h, "/api/skills/pool")).json()) as Array<
      Record<string, unknown>
    >;
    const spec = list.find((s) => s["name"] === "pool1");
    expect(spec?.["source"]).toBe("customized");
    expect(spec?.["auto_sync"]).toBe(false);

    const detailRes = await call(h, "/api/skills/pool/pool1");
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as Record<string, unknown>;
    expect(detail["content"]).toBe(MD);
    expect(detail["builtin_language"]).toBe("");

    const tags = await call(
      h,
      "/api/skills/pool/pool1/tags",
      jsonInit(["pt"], "PUT"),
    );
    expect(tags.status).toBe(200);

    const cfg = await call(
      h,
      "/api/skills/pool/pool1/config",
      jsonInit({ config: { a: 1 } }, "PUT"),
    );
    expect(cfg.status).toBe(200);

    const renamed = await call(
      h,
      "/api/skills/pool/save",
      jsonInit({ name: "pool2", source_name: "pool1", content: MD }, "PUT"),
    );
    const renamedBody = (await renamed.json()) as Record<string, unknown>;
    expect(renamedBody["mode"]).toBe("rename");
    expect(renamedBody["name"]).toBe("pool2");

    const batch = await call(
      h,
      "/api/skills/pool/batch-delete",
      jsonInit(["pool2", "ghost-pool"]),
    );
    const results = (
      (await batch.json()) as {
        results: Record<string, { success: boolean; reason: string | null }>;
      }
    ).results;
    expect(results["pool2"]).toEqual({ success: true, reason: null });
    expect(results["ghost-pool"]?.success).toBe(false);
    expect((await call(h, "/api/skills/pool/pool2")).status).toBe(404);
  });

  test("automation endpoint guards and auto-sync inbox event", async () => {
    const h = handler();
    await call(
      h,
      "/api/skills/pool/create",
      jsonInit({ name: "pool1", content: MD }),
    );
    const empty = await call(
      h,
      "/api/skills/pool/pool1/automation",
      jsonInit({}, "PUT"),
    );
    expect(empty.status).toBe(422);
    const notBuiltin = await call(
      h,
      "/api/skills/pool/pool1/automation",
      jsonInit({ auto_update: true }, "PUT"),
    );
    expect(notBuiltin.status).toBe(400);
    expect(((await notBuiltin.json()) as { detail: string }).detail).toContain(
      "builtin",
    );
    const sync = await call(
      h,
      "/api/skills/pool/pool1/automation",
      jsonInit({ auto_sync: { enabled: true, targets: ["default"] } }, "PUT"),
    );
    expect(sync.status).toBe(200);
    expect(inboxEvents.length).toBe(1);
    expect(String(inboxEvents[0]?.["title"])).toContain("Auto Sync");
    const notice = await call(h, "/api/skills/pool/builtin-notice");
    expect(notice.status).toBe(200);
    const noticeBody = (await notice.json()) as Record<string, unknown>;
    expect(typeof noticeBody["fingerprint"]).toBe("string");
    expect(Array.isArray(noticeBody["added"])).toBe(true);
  });

  test("sync download, preview, conflict, async job", async () => {
    const h = handler();
    await call(
      h,
      "/api/skills/pool/create",
      jsonInit({ name: "pool1", content: MD }),
    );
    const preview = await call(
      h,
      "/api/skills/pool/download",
      jsonInit({
        skill_name: "pool1",
        targets: [{ workspace_id: "default" }],
        preview_only: true,
      }),
    );
    expect(
      ((await preview.json()) as { downloaded: unknown[] }).downloaded,
    ).toEqual([]);

    const dl = await call(
      h,
      "/api/skills/pool/download",
      jsonInit({
        skill_name: "pool1",
        targets: [{ workspace_id: "default" }],
      }),
    );
    expect(dl.status).toBe(200);
    const dlBody = (await dl.json()) as {
      downloaded: Array<Record<string, unknown>>;
    };
    expect(dlBody.downloaded).toHaveLength(1);
    expect(dlBody.downloaded[0]?.["workspace_id"]).toBe("default");
    expect(existsSync(join(workspace, "skills", "pool1", "SKILL.md"))).toBe(
      true,
    );

    const conflict = await call(
      h,
      "/api/skills/pool/download",
      jsonInit({
        skill_name: "pool1",
        targets: [{ workspace_id: "default" }],
      }),
    );
    expect(conflict.status).toBe(409);

    const jobRes = await call(
      h,
      "/api/skills/pool/downloads",
      jsonInit({
        skill_name: "pool1",
        targets: [{ workspace_id: "default" }],
        overwrite: true,
      }),
    );
    expect(jobRes.status).toBe(202);
    const job = (await jobRes.json()) as { job_id: string; state: string };
    expect(job.state).toBe("running");
    let state = job.state;
    for (let i = 0; i < 100 && state === "running"; i++) {
      await new Promise((r) => setTimeout(r, 20));
      const statusRes = await call(
        h,
        `/api/skills/pool/downloads/${job.job_id}`,
      );
      state = ((await statusRes.json()) as { state: string }).state;
    }
    expect(state).toBe("completed");
    const cancelDone = await call(
      h,
      `/api/skills/pool/downloads/${job.job_id}`,
      { method: "DELETE" },
    );
    expect(((await cancelDone.json()) as { state: string }).state).toBe(
      "completed",
    );
    expect((await call(h, "/api/skills/pool/downloads/nope")).status).toBe(404);
  });
});

describe("hub install task routes", () => {
  test("start polls to completion; unknown cancel 404", async () => {
    const md = "---\nname: clawdy\ndescription: C\n---\n\nClaw body.\n";
    const hubFetch = async (
      input: string | URL | Request,
    ): Promise<Response> => {
      const u = String(input);
      if (u.includes("/versions/")) {
        return new Response(
          JSON.stringify({
            version: { version: "1", files: [{ path: "SKILL.md" }] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("/file")) return new Response(md, { status: 200 });
      return new Response(
        JSON.stringify({
          skill: { slug: "clawdy", displayName: "clawdy" },
          latestVersion: { version: "1" },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const h = handler({ skills: { workingDir: dir, hubFetch } });
    const start = await call(
      h,
      "/api/skills/hub/install/start",
      jsonInit({ bundle_url: "https://clawhub.ai/clawdy", enable: true }),
    );
    expect(start.status).toBe(200);
    const task = (await start.json()) as { task_id: string; status: string };
    let status = task.status;
    let result: Record<string, unknown> | null = null;
    for (
      let i = 0;
      i < 100 && status !== "completed" && status !== "failed";
      i++
    ) {
      await new Promise((r) => setTimeout(r, 20));
      const res = await call(
        h,
        `/api/skills/hub/install/status/${task.task_id}`,
      );
      const body = (await res.json()) as {
        status: string;
        result: Record<string, unknown> | null;
      };
      status = body.status;
      result = body.result;
    }
    expect(status).toBe("completed");
    expect(result?.["installed"]).toBe(true);
    expect(result?.["name"]).toBe("clawdy");
    expect(
      (await call(h, "/api/skills/hub/install/cancel/nope", { method: "POST" }))
        .status,
    ).toBe(404);
    const list = (await (await call(h, "/api/skills")).json()) as Array<
      Record<string, unknown>
    >;
    expect(list.map((s) => s["name"])).toContain("clawdy");
  });
});

describe("ai optimize stream route", () => {
  test("streams cumulative deltas and done", async () => {
    const h = handler({
      skills: {
        workingDir: dir,
        optimizeStream: async function* () {
          yield "Hello";
          yield "Hello world";
        },
      },
    });
    const res = await call(
      h,
      "/api/skills/ai/optimize/stream",
      jsonInit({ content: "raw", language: "en" }),
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('data: {"text":"Hello"}');
    expect(text).toContain('data: {"text":" world"}');
    expect(text).toContain('data: {"done":true}');
  });

  test("no model configured error event", async () => {
    const h = handler();
    const res = await call(
      h,
      "/api/skills/ai/optimize/stream",
      jsonInit({ content: "raw" }),
    );
    const text = await res.text();
    expect(text).toContain("No AI model configured");
  });
});
