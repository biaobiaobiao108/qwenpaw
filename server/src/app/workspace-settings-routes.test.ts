import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSecretDir } from "../envs/store.ts";
import { SecretStore } from "../security/secret-store.ts";
import { ProviderStore } from "../providers/store.ts";
import { createFetchHandler } from "./server.ts";
import { handleWorkspaceSettingsRoute } from "./workspace-settings-routes.ts";
async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "qp-ws-settings-"));
  const workspaceDir = join(dir, "workspaces", "default");
  await Bun.write(
    join(dir, "config.json"),
    JSON.stringify({
      agents: {
        active_agent: "default",
        profiles: { default: { id: "default", workspace_dir: workspaceDir } },
      },
    }),
  );
  await Bun.write(
    join(workspaceDir, "agent.json"),
    JSON.stringify({
      id: "default",
      name: "Main",
      language: "en",
      running: {
        memory_manager_backend: "remelight",
        memory_backend_configs: {
          remelight: { api_key: "real-secret", model: "m1" },
          bogus: { x: 1 },
        },
      },
    }),
  );
  const secretDir = resolveSecretDir(dir);
  const secrets = new SecretStore(secretDir, { QWENPAW_DISABLE_KEYRING: "1" });
  const providerStore = new ProviderStore(secretDir, secrets);
  const reloads: string[] = [];
  const handler = createFetchHandler({
    health: { startupReady: true, startedAt: 0, listLoadedAgents: () => [] },
    workingDir: dir,
    providerStore,
    onAgentReload: (agentId) => {
      reloads.push(agentId);
    },
  });
  return { dir, workspaceDir, handler, providerStore, reloads };
}
const call = (
  handler: ReturnType<typeof createFetchHandler>,
  path: string,
  init?: RequestInit,
) => handler(new Request("http://localhost" + path, init));
const put = (body: unknown): RequestInit => ({
  method: "PUT",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});
type Setup = Awaited<ReturnType<typeof setup>>;
function rootDoc(dir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(dir, "config.json"), "utf8")) as Record<
    string,
    unknown
  >;
}
function agentDoc(workspaceDir: string): Record<string, unknown> {
  return JSON.parse(
    readFileSync(join(workspaceDir, "agent.json"), "utf8"),
  ) as Record<string, unknown>;
}
function dig(value: unknown, ...keys: string[]): unknown {
  let cur: unknown = value;
  for (const key of keys) {
    if (typeof cur !== "object" || cur === null) return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}
async function transcribeDirect(
  s: Setup,
  fileName: string,
  fetchFn?: typeof fetch,
): Promise<Response> {
  const form = new FormData();
  form.set("file", new File(["abc"], fileName, { type: "audio/webm" }));
  const deps = {
    workingDir: s.dir,
    providerStore: s.providerStore,
    ...(fetchFn ? { fetchFn } : {}),
  };
  const res = await handleWorkspaceSettingsRoute(
    new Request("http://localhost/api/workspace/transcribe", {
      method: "POST",
      body: form,
    }),
    deps,
    "/api/workspace/transcribe",
  );
  if (!res) throw new Error("transcribe route returned null");
  return res;
}
describe("workspace language", () => {
  test("GET default and PUT copies templates only on change", async () => {
    const s = await setup();
    expect(
      await (await call(s.handler, "/api/workspace/language")).json(),
    ).toEqual({
      language: "en",
      agent_id: "default",
    });
    const bad = await call(
      s.handler,
      "/api/workspace/language",
      put({ language: "FR" }),
    );
    expect(bad.status).toBe(400);
    const badBody = (await bad.json()) as { detail: string };
    expect(badBody.detail).toContain("en");
    expect(badBody.detail).toContain("zh");
    const res = await call(
      s.handler,
      "/api/workspace/language",
      put({ language: " ZH " }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      language: string;
      copied_files: string[];
    };
    expect(body.language).toBe("zh");
    for (const name of ["SOUL.md", "PROFILE.md", "BOOTSTRAP.md"])
      expect(existsSync(join(s.workspaceDir, name))).toBe(false);
    expect(body.copied_files).toContain("AGENTS.md");
    expect(existsSync(join(s.workspaceDir, "AGENTS.md"))).toBe(true);
    const zhTemplate = readFileSync(
      join(import.meta.dir, "../agents/md-files/zh/AGENTS.md"),
      "utf8",
    );
    expect(readFileSync(join(s.workspaceDir, "AGENTS.md"), "utf8")).toBe(
      zhTemplate,
    );
    expect(agentDoc(s.workspaceDir).language).toBe("zh");
    expect(s.reloads).toEqual(["default"]);
    const again = await call(
      s.handler,
      "/api/workspace/language",
      put({ language: "zh" }),
    );
    expect(
      ((await again.json()) as { copied_files: string[] }).copied_files,
    ).toEqual([]);
    expect(s.reloads).toEqual(["default"]);
  });
});
describe("audio and transcription settings", () => {
  test("audio-mode validation and persistence", async () => {
    const s = await setup();
    expect(
      await (await call(s.handler, "/api/workspace/audio-mode")).json(),
    ).toEqual({
      audio_mode: "auto",
    });
    const res = await call(
      s.handler,
      "/api/workspace/audio-mode",
      put({ audio_mode: " NATIVE " }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ audio_mode: "native" });
    expect(dig(rootDoc(s.dir), "agents", "audio_mode")).toBe("native");
    const bad = await call(
      s.handler,
      "/api/workspace/audio-mode",
      put({ audio_mode: "loud" }),
    );
    expect(bad.status).toBe(400);
  });
  test("transcription type, provider and model roundtrip", async () => {
    const s = await setup();
    expect(
      await (
        await call(s.handler, "/api/workspace/transcription-provider-type")
      ).json(),
    ).toEqual({ transcription_provider_type: "disabled" });
    const bad = await call(
      s.handler,
      "/api/workspace/transcription-provider-type",
      put({ transcription_provider_type: "magic" }),
    );
    expect(bad.status).toBe(400);
    const ok = await call(
      s.handler,
      "/api/workspace/transcription-provider-type",
      put({ transcription_provider_type: "whisper_api" }),
    );
    expect(ok.status).toBe(200);
    expect(dig(rootDoc(s.dir), "agents", "transcription_provider_type")).toBe(
      "whisper_api",
    );
    const prov = await call(
      s.handler,
      "/api/workspace/transcription-provider",
      put({ provider_id: " openai " }),
    );
    expect(await prov.json()).toEqual({ provider_id: "openai" });
    const bogus = await call(
      s.handler,
      "/api/workspace/transcription-provider",
      put({ provider_id: "does-not-exist" }),
    );
    expect(bogus.status).toBe(400);
    expect(dig(rootDoc(s.dir), "agents", "transcription_provider_id")).toBe(
      "openai",
    );
    const cleared = await call(
      s.handler,
      "/api/workspace/transcription-provider",
      put({ provider_id: "" }),
    );
    expect(await cleared.json()).toEqual({ provider_id: "" });
    await call(
      s.handler,
      "/api/workspace/transcription-provider",
      put({ provider_id: "openai" }),
    );
    const model = await call(
      s.handler,
      "/api/workspace/transcription-model",
      put({ transcription_model: " gpt-audio " }),
    );
    expect(await model.json()).toEqual({ transcription_model: "gpt-audio" });
    expect(
      await (
        await call(s.handler, "/api/workspace/transcription-model")
      ).json(),
    ).toEqual({ transcription_model: "gpt-audio" });
    s.providerStore.updateConfig("openai", { api_key: "sk-test-1" });
    const list = (await (
      await call(s.handler, "/api/workspace/transcription-providers")
    ).json()) as {
      providers: Array<{ id: string; available: boolean }>;
      configured_provider_id: string;
    };
    expect(list.configured_provider_id).toBe("openai");
    expect(list.providers.some((p) => p.id === "openai" && p.available)).toBe(
      true,
    );
  });
  test("local whisper is unavailable", async () => {
    const s = await setup();
    const status = await call(s.handler, "/api/workspace/local-whisper-status");
    expect(status.status).toBe(200);
    expect(((await status.json()) as { available: boolean }).available).toBe(
      false,
    );
    const install = await call(
      s.handler,
      "/api/workspace/local-whisper-install",
      {
        method: "POST",
      },
    );
    expect(install.status).toBe(404);
  });
});
describe("transcribe endpoint", () => {
  test("disabled, bad extension and missing provider", async () => {
    const s = await setup();
    const disabled = await transcribeDirect(s, "a.webm");
    expect(disabled.status).toBe(400);
    expect(
      ((await disabled.json()) as { detail: { code: string } }).detail.code,
    ).toBe("TRANSCRIPTION_DISABLED");
    await call(
      s.handler,
      "/api/workspace/transcription-provider-type",
      put({ transcription_provider_type: "local_whisper" }),
    );
    const local = await transcribeDirect(s, "a.webm");
    expect(local.status).toBe(503);
    expect(
      ((await local.json()) as { detail: { code: string } }).detail.code,
    ).toBe("TRANSCRIPTION_UNAVAILABLE");
    await call(
      s.handler,
      "/api/workspace/transcription-provider-type",
      put({ transcription_provider_type: "whisper_api" }),
    );
    const noProvider = await transcribeDirect(s, "a.webm");
    expect(noProvider.status).toBe(500);
    await call(
      s.handler,
      "/api/workspace/transcription-provider",
      put({ provider_id: "openai" }),
    );
    const noKey = await transcribeDirect(s, "a.webm");
    expect(noKey.status).toBe(500);
    s.providerStore.updateConfig("openai", { api_key: "sk-test-1" });
    const badExt = await transcribeDirect(s, "evil.exe");
    expect(badExt.status).toBe(400);
    expect(
      ((await badExt.json()) as { detail: { code: string } }).detail.code,
    ).toBe("UNSUPPORTED_FILE_TYPE");
  });
  test("success posts model and file to provider v1 endpoint", async () => {
    const s = await setup();
    await call(
      s.handler,
      "/api/workspace/transcription-provider-type",
      put({ transcription_provider_type: "whisper_api" }),
    );
    await call(
      s.handler,
      "/api/workspace/transcription-provider",
      put({ provider_id: "openai" }),
    );
    await call(
      s.handler,
      "/api/workspace/transcription-model",
      put({ transcription_model: "my-model" }),
    );
    s.providerStore.updateConfig("openai", { api_key: "sk-test-1" });
    let seenUrl = "";
    let seenAuth = "";
    let seenModel: unknown = null;
    let seenFileName: unknown = null;
    const fetchFn = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      seenUrl = String(input);
      seenAuth = (init?.headers as Record<string, string>).Authorization ?? "";
      const body = init?.body as FormData;
      seenModel = body.get("model");
      const f = body.get("file");
      seenFileName = f instanceof File ? f.name : null;
      return new Response(JSON.stringify({ text: " hello world " }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const res = await transcribeDirect(s, "clip.webm", fetchFn);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ text: "hello world" });
    expect(seenUrl.endsWith("/v1/audio/transcriptions")).toBe(true);
    expect(seenAuth).toBe("Bearer sk-test-1");
    expect(seenModel).toBe("my-model");
    expect(seenFileName).toBe("clip.webm");
  });
  test("provider failure maps to 500", async () => {
    const s = await setup();
    await call(
      s.handler,
      "/api/workspace/transcription-provider-type",
      put({ transcription_provider_type: "whisper_api" }),
    );
    await call(
      s.handler,
      "/api/workspace/transcription-provider",
      put({ provider_id: "openai" }),
    );
    s.providerStore.updateConfig("openai", { api_key: "sk-test-1" });
    const fetchFn = (async () =>
      new Response("no", { status: 401 })) as unknown as typeof fetch;
    const res = await transcribeDirect(s, "a.mp3", fetchFn);
    expect(res.status).toBe(500);
  });
});
describe("running config and prompt files", () => {
  test("GET drops unknown backends and defaults approval", async () => {
    const s = await setup();
    const body = (await (
      await call(s.handler, "/api/workspace/running-config")
    ).json()) as Record<string, unknown>;
    expect(body.approval_level).toBe("AUTO");
    expect(body.llm_retry_enabled).toBe(true);
    expect(body.llm_max_retries).toBe(3);
    expect(body.llm_backoff_base).toBe(1);
    expect(body.llm_backoff_cap).toBe(10);
    expect(body.llm_max_concurrent).toBe(10);
    expect(body.llm_max_qpm).toBe(600);
    expect(body.llm_rate_limit_pause).toBe(5);
    expect(body.llm_rate_limit_jitter).toBe(1);
    expect(body.llm_acquire_timeout).toBe(300);
    expect(body.shell_command_timeout).toBe(60);
    expect(body.context_manager_backend).toBe("light");
    expect(body.memory_manager_backend).toBe("remelight");
    expect(dig(body, "memory_backend_configs", "remelight", "model")).toBe(
      "m1",
    );
    expect(dig(body, "memory_backend_configs", "bogus")).toBeUndefined();
    expect(
      dig(body, "light_context_config", "context_compact_config", "enabled"),
    ).toBe(true);
    expect(
      dig(
        body,
        "light_context_config",
        "tool_result_pruning_config",
        "pruning_recent_msg_max_bytes",
      ),
    ).toBe(50000);
    expect(
      dig(body, "light_context_config", "token_count_estimate_divisor"),
    ).toBe(4);
  });
  test("removes retired external knowledge settings from API and disk", async () => {
    const s = await setup();
    const path = join(s.workspaceDir, "agent.json");
    const doc = agentDoc(s.workspaceDir);
    const running = doc.running as Record<string, unknown>;
    running.reme_light_memory_config = {
      dream_cron_enabled: false,
      daily_paper_cron_enabled: true,
      auto_fin_topics: "gold",
    };
    await Bun.write(path, JSON.stringify(doc));

    const loaded = (await (
      await call(s.handler, "/api/workspace/running-config")
    ).json()) as Record<string, unknown>;
    const memory = dig(loaded, "reme_light_memory_config") as Record<
      string,
      unknown
    >;
    expect(memory).not.toHaveProperty("daily_paper_cron_enabled");
    expect(memory).not.toHaveProperty("auto_fin_topics");

    memory.daily_paper_cron_enabled = true;
    memory.auto_fin_topics = "gold";
    const res = await call(
      s.handler,
      "/api/workspace/running-config",
      put({ ...loaded, reme_light_memory_config: memory }),
    );
    expect(res.status).toBe(200);
    const saved = dig(
      agentDoc(s.workspaceDir),
      "running",
      "reme_light_memory_config",
    ) as Record<string, unknown>;
    expect(saved).not.toHaveProperty("daily_paper_cron_enabled");
    expect(saved).not.toHaveProperty("auto_fin_topics");
  });
  test("PUT rejects unknown backend and restores masked secrets", async () => {
    const s = await setup();
    const bad = await call(
      s.handler,
      "/api/workspace/running-config",
      put({ memory_manager_backend: "bogus" }),
    );
    expect(bad.status).toBe(422);
    expect(
      ((await bad.json()) as { detail: { reason: string } }).detail.reason,
    ).toBe("plugin_not_installed");
    const missing = await call(
      s.handler,
      "/api/workspace/running-config",
      put({ approval_level: "AUTO" }),
    );
    expect(missing.status).toBe(422);
    expect(((await missing.json()) as { detail: string }).detail).toContain(
      "memory_manager_backend is required",
    );
    const res = await call(
      s.handler,
      "/api/workspace/running-config",
      put({
        memory_manager_backend: "REMELIGHT",
        approval_level: "CONFIRM",
        memory_backend_configs: {
          remelight: { api_key: "***", model: "m2" },
          stranger: { z: 9 },
        },
      }),
    );
    expect(res.status).toBe(200);
    const saved = agentDoc(s.workspaceDir);
    expect(saved.approval_level).toBe("CONFIRM");
    expect(dig(saved, "running", "approval_level")).toBeUndefined();
    expect(
      dig(saved, "running", "memory_backend_configs", "remelight", "api_key"),
    ).toBe("real-secret");
    expect(
      dig(saved, "running", "memory_backend_configs", "remelight", "model"),
    ).toBe("m2");
    expect(
      dig(saved, "running", "memory_backend_configs", "stranger"),
    ).toBeUndefined();
    expect(dig(saved, "running", "memory_backend_configs", "bogus")).toEqual({
      x: 1,
    });
    expect(s.reloads).toContain("default");
  });
  test("retired prompt file settings cannot be written", async () => {
    const s = await setup();
    const path = "/api/workspace/system-prompt-files";
    expect((await call(s.handler, path)).status).toBe(404);
    expect((await call(s.handler, path, put(["custom.md"]))).status).toBe(404);
  });
  test("commands available defaults to empty list", async () => {
    const s = await setup();
    expect(
      await (await call(s.handler, "/api/workspace/commands/available")).json(),
    ).toEqual({ commands: [] });
    const res = await handleWorkspaceSettingsRoute(
      new Request("http://localhost/api/workspace/commands/available"),
      {
        workingDir: s.dir,
        slashCommands: [{ name: "x", description: "d", category: "c" }],
      },
      "/api/workspace/commands/available",
    );
    expect(res?.status).toBe(200);
    const body = (await res?.json()) as { commands: Array<{ name: string }> };
    expect(body.commands[0]?.name).toBe("x");
  });
});

test("memory credentials stay in secret storage, survive masked saves and cannot follow changed endpoints", async () => {
  const s = await setup();
  const path = "/api/workspace/running-config";
  const service = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      if (req.headers.get("authorization") !== "Bearer synthetic-test-key")
        return new Response(null, { status: 401 });
      if (new URL(req.url).pathname.endsWith("/rerank")) {
        if (req.headers.get("authorization") !== "Bearer synthetic-test-key")
          return new Response(null, { status: 401 });
        return Response.json({
          results: [
            { index: 0, relevance_score: 0.8 },
            { index: 1, relevance_score: 0.2 },
          ],
        });
      }
      return Response.json({ data: [{ embedding: [1, 2] }] });
    },
  });
  try {
    const config = {
      backend: "openai",
      api_key: "synthetic-test-key",
      model_name: "test",
      base_url: service.url.origin,
      dimensions: 2,
    };
    const save = await call(
      s.handler,
      path,
      put({
        memory_manager_backend: "remelight",
        reme_light_memory_config: {
          embedding_model_config: config,
          reranker_config: { ...config, enabled: true },
        },
      }),
    );
    expect(save.status).toBe(200);
    expect(JSON.stringify(agentDoc(s.workspaceDir))).not.toContain(
      "synthetic-test-key",
    );
    const running = await (await call(s.handler, path)).json();
    const memory = running.reme_light_memory_config;
    expect(memory.needs_reindex).toBe(true);
    expect(memory.embedding_model_config.api_key).toBe("***");
    expect(memory.reranker_config.api_key).toBe("***");
    expect((await call(s.handler, path, put(running))).status).toBe(200);
    const probe = async () =>
      (
        await call(s.handler, "/api/workspace/embedding/test", {
          ...put(memory.embedding_model_config),
          method: "POST",
        })
      ).json();
    expect((await probe()).actual_dimensions).toBe(2);
    const rerankProbe = await call(s.handler, "/api/workspace/rerank/test", {
      ...put(memory.reranker_config),
      method: "POST",
    });
    expect(rerankProbe.status).toBe(200);
    expect(await rerankProbe.json()).toMatchObject({
      success: true,
      result_count: 2,
      message: "OK",
    });
    memory.embedding_model_config.base_url += "/changed";
    const failedProbe = await probe();
    expect(failedProbe.success).toBe(false);
    expect(failedProbe.message).toMatch(/^Embedding request failed: .+/);
    expect(failedProbe.message).not.toBe(
      "Embedding request failed. Check endpoint and key.",
    );
    expect((await call(s.handler, path, put(running))).status).toBe(422);
  } finally {
    await service.stop(true);
  }
});
