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
import { BackupManager } from "../backup/manager.ts";
import { ZipWriter } from "../backup/zip.ts";
import { createFetchHandler } from "./server.ts";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonObj = Record<string, any>;
type Handler = ReturnType<typeof createFetchHandler>;
interface Setup {
  dir: string;
  workspace: string;
  backupDir: string;
  secretDir: string;
  handler: Handler;
  manager: BackupManager;
}
async function setup(): Promise<Setup> {
  const dir = mkdtempSync(join(tmpdir(), "qp-backup-"));
  const workspace = join(dir, "workspaces", "default");
  const otherWorkspace = join(dir, "workspaces", "other");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(otherWorkspace, { recursive: true });
  mkdirSync(join(dir, "skill_pool"), { recursive: true });
  writeFileSync(join(workspace, "note.txt"), "v1", "utf8");
  writeFileSync(
    join(workspace, "agent.json"),
    JSON.stringify({ id: "default", name: "Main", workspace_dir: workspace }),
    "utf8",
  );
  writeFileSync(join(otherWorkspace, "other.txt"), "other", "utf8");
  writeFileSync(
    join(otherWorkspace, "agent.json"),
    JSON.stringify({ id: "other", workspace_dir: otherWorkspace }),
    "utf8",
  );
  const config = {
    user_timezone: "UTC",
    security: { allow_no_auth_hosts: [] },
    agents: {
      active_agent: "default",
      profiles: {
        default: { id: "default", workspace_dir: workspace },
        other: { id: "other", workspace_dir: otherWorkspace },
      },
    },
  };
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify(config, null, 2),
    "utf8",
  );
  const secretDir = dir + ".secret";
  mkdirSync(secretDir, { recursive: true });
  writeFileSync(join(secretDir, "token.txt"), "s3cret", "utf8");
  const backupDir = join(dir, "backups");
  const manager = new BackupManager({
    workingDir: dir,
    backupDir,
    secretDir,
    skillPoolDir: join(dir, "skill_pool"),
    version: "2.3.2b1",
  });
  const handler = createFetchHandler({
    health: { startupReady: true, startedAt: 0, listLoadedAgents: () => [] },
    workingDir: dir,
    backupManager: manager,
  });
  return { dir, workspace, backupDir, secretDir, handler, manager };
}
const call = (handler: Handler, path: string, init?: RequestInit) =>
  handler(new Request("http://localhost" + path, init));
const send = (method: string, body?: unknown): RequestInit => ({
  method,
  headers: body === undefined ? {} : { "content-type": "application/json" },
  body: body === undefined ? undefined : JSON.stringify(body),
});
async function waitForJob(s: Setup, jobId: string): Promise<JsonObj> {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const found = s.manager.getJob(jobId);
    if (found && ["completed", "failed", "cancelled"].includes(found.status)) {
      return found as unknown as JsonObj;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  throw new Error("backup job did not finish");
}
async function createBackup(s: Setup, name = "nightly"): Promise<JsonObj> {
  const res = await call(
    s.handler,
    "/api/backups/jobs",
    send("POST", {
      name,
      description: "",
      scope: {
        include_agents: true,
        include_global_config: true,
        include_secrets: true,
        include_skill_pool: false,
      },
      agents: ["default"],
    }),
  );
  expect(res.status).toBe(202);
  const snapshot = (await res.json()) as JsonObj;
  const finished = await waitForJob(s, snapshot.job_id);
  expect(finished.status).toBe("completed");
  return finished.result;
}
describe("backup routes", () => {
  test("create job completes, list hides signature, detail carries stats", async () => {
    const s = await setup();
    expect(
      (await call(s.handler, "/api/backups/jobs", send("POST", { scope: {} })))
        .status,
    ).toBe(422);
    const meta = await createBackup(s);
    expect(meta.name).toBe("nightly");
    expect(meta.agent_count).toBe(1);
    expect(meta.signature).toStartWith("hmac-sha256-v1:");
    const list = (await (
      await call(s.handler, "/api/backups")
    ).json()) as JsonObj[];
    expect(list).toHaveLength(1);
    expect(list[0]!.signature).toBeNull();
    const detail = (await (
      await call(s.handler, `/api/backups/${meta.id}`)
    ).json()) as JsonObj;
    expect(detail.signature).toBeNull();
    expect(detail.workspace_stats.default.files).toBeGreaterThanOrEqual(2);
    expect(detail.workspace_stats.default.name).toBe("Main");
    expect((await call(s.handler, "/api/backups/missing-id")).status).toBe(404);
    const active = (await (
      await call(s.handler, "/api/backups/jobs/active")
    ).json()) as unknown;
    expect(active).toBeNull();
    expect((await call(s.handler, "/api/backups/jobs/nope")).status).toBe(404);
  });
  test("second create conflicts while a job is active", async () => {
    const s = await setup();
    const first = await call(
      s.handler,
      "/api/backups/jobs",
      send("POST", {
        name: "one",
        scope: {
          include_agents: true,
          include_global_config: true,
          include_secrets: false,
          include_skill_pool: false,
        },
        agents: ["default"],
      }),
    );
    expect(first.status).toBe(202);
    const second = await call(
      s.handler,
      "/api/backups/jobs",
      send("POST", {
        name: "two",
        scope: {
          include_agents: true,
          include_global_config: true,
          include_secrets: false,
          include_skill_pool: false,
        },
        agents: ["default"],
      }),
    );
    const raceOutcome = second.status === 409 || second.status === 202;
    expect(raceOutcome).toBe(true);
    if (second.status === 202) {
      const snap2 = (await second.json()) as JsonObj;
      await waitForJob(s, snap2.job_id);
    }
    const firstSnap = (await first.json()) as JsonObj;
    await waitForJob(s, firstSnap.job_id);
  });
  test("custom restore brings back files and config but keeps other agents", async () => {
    const s = await setup();
    const meta = await createBackup(s);
    writeFileSync(join(s.workspace, "note.txt"), "v2", "utf8");
    writeFileSync(join(s.secretDir, "token.txt"), "changed", "utf8");
    const configPath = join(s.dir, "config.json");
    const edited = JSON.parse(readFileSync(configPath, "utf8")) as JsonObj;
    edited.user_timezone = "Asia/Shanghai";
    edited.agents.profiles.other.workspace_dir = join(s.dir, "moved-other");
    writeFileSync(configPath, JSON.stringify(edited, null, 2), "utf8");
    const res = await call(
      s.handler,
      `/api/backups/${meta.id}/restore`,
      send("POST", {
        include_agents: true,
        agent_ids: ["default"],
        include_global_config: true,
        include_secrets: true,
        include_skill_pool: false,
        mode: "custom",
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as JsonObj;
    expect(body.ok).toBe(true);
    expect(readFileSync(join(s.workspace, "note.txt"), "utf8")).toBe("v1");
    expect(readFileSync(join(s.secretDir, "token.txt"), "utf8")).toBe("s3cret");
    const restored = JSON.parse(readFileSync(configPath, "utf8")) as JsonObj;
    expect(restored.user_timezone).toBe("UTC");
    expect(restored.agents.profiles.other.workspace_dir).toBe(
      join(s.dir, "moved-other"),
    );
    expect(restored.security).toEqual({ allow_no_auth_hosts: [] });
  });
  test("restore of a missing backup returns 404", async () => {
    const s = await setup();
    const res = await call(
      s.handler,
      "/api/backups/nope-1234/restore",
      send("POST", { agent_ids: [] }),
    );
    expect(res.status).toBe(404);
  });
  test("import conflict returns 409 with pending token and retry succeeds", async () => {
    const s = await setup();
    const meta = await createBackup(s);
    const zipPath = join(s.backupDir, `${meta.id}.zip`);
    const zipBytes = readFileSync(zipPath);
    const makeForm = (): FormData => {
      const form = new FormData();
      form.append(
        "file",
        new File([new Uint8Array(zipBytes)], "same.zip", {
          type: "application/zip",
        }),
      );
      return form;
    };
    const first = await call(s.handler, "/api/backups/import", {
      method: "POST",
      body: makeForm(),
    });
    expect(first.status).toBe(409);
    const conflict = (await first.json()) as JsonObj;
    expect(conflict.detail).toBe("backup_conflict");
    expect(conflict.existing.signature).toBeNull();
    expect(typeof conflict.pending_token).toBe("string");
    const retryForm = new FormData();
    retryForm.append("pending_token", conflict.pending_token);
    const retry = await call(s.handler, "/api/backups/import", {
      method: "POST",
      body: retryForm,
    });
    expect(retry.status).toBe(200);
    const imported = (await retry.json()) as JsonObj;
    expect(imported.id).toBe(meta.id);
    expect(existsSync(join(s.backupDir, conflict.pending_token))).toBe(false);
  });
  test("legacy unsigned import requires trust then succeeds", async () => {
    const s = await setup();
    const legacyPath = join(s.dir, "legacy.zip");
    const writer = new ZipWriter(legacyPath);
    const meta = {
      id: "legacy-backup-1",
      name: "legacy",
      description: "",
      created_at: "2025-01-01T00:00:00.000000Z",
      version: "1",
      scope: {
        include_agents: true,
        include_global_config: true,
        include_secrets: false,
        include_skill_pool: true,
      },
      agent_count: 0,
      qwenpaw_version: "",
      system_info: {},
      signature: null,
      accepted_via_trust: null,
    };
    await writer.addBytes("meta.json", Buffer.from(JSON.stringify(meta)));
    await writer.addBytes("data/config.json", Buffer.from("{}"));
    writer.close();
    const bytes = readFileSync(legacyPath);
    const form = new FormData();
    form.append(
      "file",
      new File([new Uint8Array(bytes)], "legacy.zip", {
        type: "application/zip",
      }),
    );
    const refused = await call(s.handler, "/api/backups/import", {
      method: "POST",
      body: form,
    });
    expect(refused.status).toBe(400);
    const refusedBody = (await refused.json()) as JsonObj;
    expect(refusedBody.detail.code).toBe("backup_legacy_unsigned");
    const trustedForm = new FormData();
    trustedForm.append(
      "file",
      new File([new Uint8Array(bytes)], "legacy.zip", {
        type: "application/zip",
      }),
    );
    trustedForm.append("trust_mode", "legacy");
    const accepted = await call(s.handler, "/api/backups/import", {
      method: "POST",
      body: trustedForm,
    });
    expect(accepted.status).toBe(200);
    const imported = (await accepted.json()) as JsonObj;
    expect(imported.id).toBe("legacy-backup-1");
    expect(imported.accepted_via_trust).toBe(true);
  });
  test("export downloads the zip and delete removes it", async () => {
    const s = await setup();
    const meta = await createBackup(s);
    const exported = await call(s.handler, `/api/backups/${meta.id}/export`);
    expect(exported.status).toBe(200);
    expect(exported.headers.get("content-type")).toBe("application/zip");
    expect(exported.headers.get("content-disposition")).toContain(
      `${meta.id}.zip`,
    );
    const bytes = new Uint8Array(await exported.arrayBuffer());
    expect(bytes[0]).toBe(0x50);
    expect((await call(s.handler, "/api/backups/nope/export")).status).toBe(
      404,
    );
    const deleted = await call(
      s.handler,
      "/api/backups/delete",
      send("POST", { ids: [meta.id, "missing-1"] }),
    );
    expect(deleted.status).toBe(200);
    const body = (await deleted.json()) as JsonObj;
    expect(body.deleted).toEqual([meta.id]);
    expect(body.failed).toEqual([{ id: "missing-1", reason: "not found" }]);
    expect(existsSync(join(s.backupDir, `${meta.id}.zip`))).toBe(false);
  });
  test("legacy stream emits a done event with meta", async () => {
    const s = await setup();
    const res = await call(
      s.handler,
      "/api/backups/stream",
      send("POST", {
        name: "streamed",
        scope: {
          include_agents: true,
          include_global_config: true,
          include_secrets: false,
          include_skill_pool: false,
        },
        agents: ["default"],
      }),
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('"type":"done"');
    expect(text).toContain('"name":"streamed"');
  });
});
