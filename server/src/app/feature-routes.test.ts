import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EnvStore, resolveSecretDir } from "../envs/store.ts";
import { SecretStore } from "../security/secret-store.ts";
import { TokenUsageStore } from "../token-usage/store.ts";
import { AvatarStore, sniffImage } from "../user-assets/avatars.ts";
import { createFetchHandler, type ServerDeps } from "./server.ts";
import { TaskTracker } from "./task-tracker.ts";

const createdEnvs: string[] = [];

afterEach(() => {
  for (const key of createdEnvs) delete process.env[key];
  createdEnvs.length = 0;
});

function png1x1(): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(24);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, 1);
  view.setUint32(20, 1);
  return bytes;
}

async function setup(extra?: Partial<ServerDeps>) {
  const dir = mkdtempSync(join(tmpdir(), "qp-feature-"));
  const config = {
    agents: {
      active_agent: "default",
      agent_order: ["default", "off"],
      profiles: {
        default: {
          id: "default",
          workspace_dir: join(dir, "workspaces", "default"),
        },
        off: {
          id: "off",
          workspace_dir: join(dir, "workspaces", "off"),
          enabled: false,
        },
      },
    },
  };
  await Bun.write(join(dir, "config.json"), JSON.stringify(config));
  await Bun.write(
    join(dir, "workspaces", "default", "agent.json"),
    JSON.stringify({ id: "default", name: "Main", backend: "qwenpaw" }),
  );
  const secretDir = resolveSecretDir(dir);
  const secretStore = new SecretStore(secretDir, {
    QWENPAW_DISABLE_KEYRING: "1",
  });
  const envStore = new EnvStore(dir, secretStore, secretDir);
  const avatarStore = new AvatarStore(join(dir, "profile", "avatars.sqlite3"));
  const tokenUsageStore = new TokenUsageStore(join(dir, "token_usage.json"));
  const trackers = new Map<string, TaskTracker>();
  const taskTrackerFor = (agentId: string) => {
    let tracker = trackers.get(agentId);
    if (!tracker) {
      tracker = new TaskTracker();
      trackers.set(agentId, tracker);
    }
    return tracker;
  };
  const handler = createFetchHandler({
    health: { startupReady: true, startedAt: 0, listLoadedAgents: () => [] },
    workingDir: dir,
    envStore,
    secretStore,
    avatarStore,
    tokenUsageStore,
    taskTrackerFor,
    ...extra,
  });
  return { dir, secretDir, envStore, handler, taskTrackerFor, tokenUsageStore };
}

const call = (
  handler: ReturnType<typeof createFetchHandler>,
  path: string,
  init?: RequestInit,
) => handler(new Request(`http://localhost${path}`, init));

describe("settings routes", () => {
  test("language defaults to en and roundtrips", async () => {
    const { handler, dir } = await setup();
    const getRes = await call(handler, "/api/settings/language");
    expect(await getRes.json()).toEqual({ language: "en" });
    const putRes = await call(handler, "/api/settings/language", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ language: "zh" }),
    });
    expect(putRes.status).toBe(200);
    expect(await putRes.json()).toEqual({ language: "zh" });
    expect(existsSync(join(dir, "settings.json"))).toBe(true);
    const bad = await call(handler, "/api/settings/language", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ language: "fr" }),
    });
    expect(bad.status).toBe(400);
  });

  test("offload policy and upload limit", async () => {
    const { handler } = await setup();
    expect(
      await (await call(handler, "/api/settings/offload-policy")).json(),
    ).toEqual({
      default_action: "keep_foreground",
    });
    const put = await call(handler, "/api/settings/offload-policy", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ default_action: "offload" }),
    });
    expect(await put.json()).toEqual({ default_action: "offload" });
    const limit = (await (
      await call(handler, "/api/settings/upload-limit")
    ).json()) as Record<string, unknown>;
    expect("upload_max_size_mb" in limit).toBe(true);
  });
});

describe("env routes", () => {
  test("patch encrypts on disk, roundtrips, delete and reset guards", async () => {
    const { handler, secretDir } = await setup();
    createdEnvs.push("CUSTOM_QP_TEST_VAR");
    const patch = await call(handler, "/api/envs", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ CUSTOM_QP_TEST_VAR: "hello-secret" }),
    });
    expect(patch.status).toBe(200);
    expect(await patch.json()).toEqual([
      { key: "CUSTOM_QP_TEST_VAR", value: "hello-secret" },
    ]);
    const onDisk = readFileSync(join(secretDir, "envs.json"), "utf8");
    expect(onDisk).not.toContain("hello-secret");
    expect(onDisk).toContain("ENC:");
    expect(process.env.CUSTOM_QP_TEST_VAR).toBe("hello-secret");

    const catalog = (await (
      await call(handler, "/api/envs/catalog")
    ).json()) as Array<Record<string, unknown>>;
    const shellLimit = catalog.find(
      (c) => c.key === "QWENPAW_SHELL_MEMORY_LIMIT_MB",
    )!;
    expect(shellLimit.editable).toBe(true);
    expect(shellLimit.value_type).toBe("string");
    const retries = catalog.find((c) => c.key === "QWENPAW_LLM_MAX_RETRIES")!;
    expect(retries.editable).toBe(false);
    expect(retries.readonly_reason_code).toBe("initial_default");

    const resetKnownBad = await call(
      handler,
      "/api/envs/CUSTOM_QP_TEST_VAR/reset",
      {
        method: "POST",
      },
    );
    expect(resetKnownBad.status).toBe(400);
    const del = await call(handler, "/api/envs/CUSTOM_QP_TEST_VAR", {
      method: "DELETE",
    });
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual([]);
    expect(process.env.CUSTOM_QP_TEST_VAR).toBeUndefined();
    const delAgain = await call(handler, "/api/envs/CUSTOM_QP_TEST_VAR", {
      method: "DELETE",
    });
    expect(delAgain.status).toBe(404);
  });

  test("invalid key and read-only spec are rejected", async () => {
    const { handler } = await setup();
    const badKey = await call(handler, "/api/envs", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ "1BAD": "x" }),
    });
    expect(badKey.status).toBe(400);
    const readonly = await call(handler, "/api/envs", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ QWENPAW_LLM_MAX_RETRIES: "5" }),
    });
    expect(readonly.status).toBe(400);
    expect(
      ((await readonly.json()) as Record<string, unknown>).detail,
    ).toContain("read-only");
  });
});

describe("token usage routes", () => {
  test("summary and details aggregate legacy and tracked rows", async () => {
    const { handler, dir, tokenUsageStore } = await setup();
    await Bun.write(
      join(dir, "token_usage.json"),
      JSON.stringify({
        "2026-01-15": {
          "openai:gpt-old": {
            provider_id: "openai",
            model_name: "gpt-old",
            prompt_tokens: 10,
            completion_tokens: 5,
            call_count: 1,
          },
        },
      }),
    );
    tokenUsageStore.record({
      provider_id: "openai",
      model_name: "gpt-new",
      prompt_tokens: 100,
      completion_tokens: 50,
      date_str: "2026-01-15",
      cache_read_tokens: 40,
      cache_eligible_input_tokens: 100,
      cache_observed: true,
      agent_id: "default",
    });
    const summary = (await (
      await call(
        handler,
        "/api/token-usage?start_date=2026-01-15&end_date=2026-01-15",
      )
    ).json()) as Record<string, unknown>;
    expect(summary.total_prompt_tokens).toBe(110);
    expect(summary.total_completion_tokens).toBe(55);
    expect(summary.total_calls).toBe(2);
    expect(summary.cache_hit_rate).toBe(40);
    const byModel = summary.by_model as Record<string, Record<string, unknown>>;
    expect(Object.keys(byModel)).toEqual(["openai:gpt-new", "openai:gpt-old"]);
    const details = (await (
      await call(
        handler,
        "/api/token-usage/details?start_date=2026-01-15&end_date=2026-01-15",
      )
    ).json()) as Array<Record<string, unknown>>;
    expect(details.length).toBe(2);
    const tracked = details.find((d) => d.model === "gpt-new")!;
    expect(tracked.agent_id).toBe("default");
    const legacy = details.find((d) => d.model === "gpt-old")!;
    expect(legacy.agent_id).toBeNull();
  });
});

describe("coding mode and agent status", () => {
  test("coding mode get/post persists to agent.json", async () => {
    const { handler, dir } = await setup();
    const before = (await (
      await call(handler, "/api/coding-mode")
    ).json()) as Record<string, unknown>;
    expect(before).toEqual({ enabled: false, agent_id: "default" });
    const post = await call(handler, "/api/coding-mode", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    expect(post.status).toBe(200);
    const saved = (await Bun.file(
      join(dir, "workspaces", "default", "agent.json"),
    ).json()) as Record<string, unknown>;
    expect(saved.name).toBe("Main");
    expect((saved.coding_mode as Record<string, unknown>).enabled).toBe(true);
  });

  test("disabled agent is 403 for coding-mode and disabled for status", async () => {
    const { handler } = await setup();
    const res = await call(handler, "/api/coding-mode", {
      headers: { "X-Agent-Id": "off" },
    });
    expect(res.status).toBe(403);
    const status = (await (
      await call(handler, "/api/agents/off/agent-status")
    ).json()) as Record<string, unknown>;
    expect(status).toEqual({
      status: "disabled",
      running_task_count: 0,
      last_run_at: null,
      last_finish_at: null,
    });
    const missing = await call(handler, "/api/agents/nope/agent-status");
    expect(missing.status).toBe(404);
  });

  test("running status reflects the tracker", async () => {
    const { handler, taskTrackerFor } = await setup();
    const tracker = taskTrackerFor("default");
    tracker.start("chat-1", new Date("2026-01-15T10:00:00Z"));
    const status = (await (
      await call(handler, "/api/agents/default/agent-status")
    ).json()) as Record<string, unknown>;
    expect(status.status).toBe("running");
    expect(status.running_task_count).toBe(1);
    expect(status.last_run_at).toBe("2026-01-15T10:00:00.000+00:00");
    tracker.finish("chat-1", new Date("2026-01-15T10:01:00Z"));
    const after = (await (
      await call(handler, "/api/agents/default/agent-status")
    ).json()) as Record<string, unknown>;
    expect(after.status).toBe("idle");
    expect(after.last_finish_at).toBe("2026-01-15T10:01:00.000+00:00");
  });
});

describe("files preview", () => {
  test("serves workspace file, blocks secret dir, 404 missing", async () => {
    const { handler, dir, secretDir } = await setup();
    const inside = join(dir, "workspaces", "default", "note.txt");
    await Bun.write(inside, "hello preview");
    const ok = await call(handler, `/api/files/preview${inside}`);
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("hello preview");
    expect(ok.headers.get("cache-control")).toContain("no-store");

    const secretFile = join(secretDir, "envs.json");
    await Bun.write(secretFile, "{}");
    const blocked = await call(handler, `/api/files/preview${secretFile}`);
    expect(blocked.status).toBe(403);
    expect(((await blocked.json()) as Record<string, unknown>).detail).toBe(
      "SENSITIVE_FILE_BLOCKED",
    );

    const missing = await call(
      handler,
      `/api/files/preview${join(dir, "nope.txt")}`,
    );
    expect(missing.status).toBe(404);
  });
});

describe("avatars", () => {
  test("sniff recognizes a PNG header", () => {
    expect(sniffImage(png1x1())).toEqual({
      format: "PNG",
      width: 1,
      height: 1,
    });
  });

  test("upload/select/image roundtrip", async () => {
    const { handler } = await setup();
    const empty = await call(handler, "/api/profile/avatars");
    expect(await empty.json()).toEqual({ selected: null, history: [] });
    const upload = await call(handler, "/api/profile/avatars", {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: png1x1(),
    });
    expect(upload.status).toBe(200);
    const profile = (await upload.json()) as {
      selected: string | null;
      history: Array<Record<string, unknown>>;
    };
    expect(profile.selected).toMatch(/^[0-9a-f]{64}$/);
    expect(profile.history[0]?.mime).toBe("image/png");

    const image = await call(
      handler,
      `/api/profile/avatars/${profile.selected}`,
    );
    expect(image.status).toBe(200);
    expect(image.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await image.arrayBuffer())).toEqual(png1x1());

    const bad = await call(handler, "/api/profile/avatars", {
      method: "POST",
      body: new TextEncoder().encode("not an image"),
    });
    expect(bad.status).toBe(422);

    const select = await call(handler, "/api/profile/avatars/selection", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ image_id: null }),
    });
    expect(
      ((await select.json()) as Record<string, unknown>).selected,
    ).toBeNull();
    const missingSelect = await call(
      handler,
      "/api/profile/avatars/selection",
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ image_id: "0".repeat(64) }),
      },
    );
    expect(missingSelect.status).toBe(404);
  });
});
