import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSecretDir } from "../envs/store.ts";
import { SecretStore } from "../security/secret-store.ts";
import { ProviderStore } from "../providers/store.ts";
import { createFetchHandler } from "./server.ts";
async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "qp-providers-"));
  await Bun.write(
    join(dir, "config.json"),
    JSON.stringify({
      agents: {
        active_agent: "default",
        profiles: {
          default: {
            id: "default",
            workspace_dir: join(dir, "workspaces", "default"),
          },
        },
      },
    }),
  );
  await Bun.write(
    join(dir, "workspaces", "default", "agent.json"),
    JSON.stringify({ id: "default", name: "Main", backend: "qwenpaw" }),
  );
  const secretDir = resolveSecretDir(dir);
  const secrets = new SecretStore(secretDir, { QWENPAW_DISABLE_KEYRING: "1" });
  const providerStore = new ProviderStore(secretDir, secrets);
  const handler = createFetchHandler({
    health: { startupReady: true, startedAt: 0, listLoadedAgents: () => [] },
    workingDir: dir,
    providerStore,
  });
  return { dir, secretDir, providerStore, handler };
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonObj = Record<string, any>;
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
const post = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});
describe("provider store and routes", () => {
  test("builtin list masks configured api key and persists encrypted", async () => {
    const { handler, secretDir } = await setup();
    const res = await call(
      handler,
      "/api/models/openai/config",
      put({ api_key: "sk-secret-123", enabled: true }),
    );
    expect(res.status).toBe(200);
    const info = (await res.json()) as Record<string, unknown>;
    expect(info.api_key).toBe("sk-******");
    const onDisk = readFileSync(
      join(secretDir, "providers", "builtin", "openai.json"),
      "utf8",
    );
    expect(onDisk).not.toContain("sk-secret-123");
    expect(onDisk).toContain("ENC:");
    const list = (await (await call(handler, "/api/models")).json()) as Array<
      Record<string, unknown>
    >;
    expect(list.find((p) => p.id === "openai")?.api_key).toBe("sk-******");
    expect(list.map((p) => p.id)).toEqual([
      "openai",
      "openai-response",
      "deepseek",
      "minimax-cn",
      "minimax",
      "siliconflow-cn",
      "siliconflow-intl",
    ]);
  });
  test("freeze_url blocks base_url change on builtin, name ignored", async () => {
    const { handler } = await setup();
    const res = await call(
      handler,
      "/api/models/openai/config",
      put({ base_url: "https://evil.example/v1", name: "Renamed" }),
    );
    const info = (await res.json()) as Record<string, unknown>;
    expect(info.base_url).toBe("https://api.openai.com/v1");
    expect(info.name).toBe("OpenAI");
  });
  test("unknown provider config is 404", async () => {
    const { handler } = await setup();
    expect(
      (await call(handler, "/api/models/nope/config", put({ enabled: true })))
        .status,
    ).toBe(404);
  });
  test("custom provider create, resolve conflict, delete", async () => {
    const { handler, secretDir } = await setup();
    const created = await call(
      handler,
      "/api/models/custom-providers",
      post({
        id: "myprov",
        name: "Mine",
        default_base_url: "https://api.example.com/v1",
        api_key: "kk-1",
        api_key_prefix: "kk-",
        chat_model: "OpenAIChatModel",
        models: [{ id: "m1", name: "M1" }],
      }),
    );
    expect(created.status).toBe(201);
    const info = (await created.json()) as Record<string, unknown>;
    expect(info.id).toBe("myprov");
    expect(info.is_custom).toBe(true);
    expect(info.support_connection_check).toBe(false);
    expect(
      existsSync(join(secretDir, "providers", "custom", "myprov.json")),
    ).toBe(true);
    const again = await call(
      handler,
      "/api/models/custom-providers",
      post({ id: "myprov", name: "Mine2" }),
    );
    expect(((await again.json()) as Record<string, unknown>).id).toBe(
      "myprov-new",
    );
    const badId = await call(
      handler,
      "/api/models/custom-providers",
      post({ id: "../evil", name: "X" }),
    );
    expect(badId.status).toBe(400);
    const badProto = await call(
      handler,
      "/api/models/custom-providers",
      post({ id: "p2", name: "X", chat_model: "NopeModel" }),
    );
    expect(badProto.status).toBe(400);
    const del = await call(handler, "/api/models/custom-providers/myprov", {
      method: "DELETE",
    });
    expect(del.status).toBe(200);
    expect(
      existsSync(join(secretDir, "providers", "custom", "myprov.json")),
    ).toBe(false);
    expect(
      (
        await call(handler, "/api/models/custom-providers/myprov", {
          method: "DELETE",
        })
      ).status,
    ).toBe(400);
  });
  test("active model global and agent scopes", async () => {
    const { handler, dir } = await setup();
    const putRes = await call(
      handler,
      "/api/models/active",
      put({
        provider_id: "deepseek",
        model: "deepseek-flash",
        model_type: "chat",
        scope: "global",
      }),
    );
    expect(putRes.status).toBe(200);
    const info = (await putRes.json()) as Record<string, unknown>;
    expect(info.active_llm).toEqual({
      provider_id: "deepseek",
      model: "deepseek-flash",
    });
    const got = (await (
      await call(handler, "/api/models/active?scope=global")
    ).json()) as Record<string, unknown>;
    expect(got.active_llm).toEqual({
      provider_id: "deepseek",
      model: "deepseek-flash",
    });
    const badModel = await call(
      handler,
      "/api/models/active",
      put({
        provider_id: "deepseek",
        model: "nope",
        model_type: "chat",
        scope: "global",
      }),
    );
    expect(badModel.status).toBe(400);
    const agentPut = await call(
      handler,
      "/api/models/active",
      put({
        provider_id: "openai",
        model: "gpt-4o",
        model_type: "chat",
        scope: "agent",
        agent_id: "default",
      }),
    );
    expect(agentPut.status).toBe(200);
    const agentJson = JSON.parse(
      readFileSync(join(dir, "workspaces", "default", "agent.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(agentJson.active_model).toEqual({
      provider_id: "openai",
      model: "gpt-4o",
    });
    const effective = (await (
      await call(handler, "/api/models/active")
    ).json()) as Record<string, unknown>;
    expect(effective.active_llm).toEqual({
      provider_id: "openai",
      model: "gpt-4o",
    });
    const mismatch = await call(
      handler,
      "/api/models/active",
      put({ provider_id: "openai", model_type: "chat", scope: "global" }),
    );
    expect(mismatch.status).toBe(400);
  });
  test("model-templates lists template owners", async () => {
    const { handler } = await setup();
    const templates = (await (
      await call(handler, "/api/models/model-templates")
    ).json()) as Array<Record<string, unknown>>;
    expect(templates.length).toBeGreaterThan(0);
    expect(
      templates.every(
        (t) => typeof t.id === "string" && String(t.id).includes("/"),
      ),
    ).toBe(true);
    expect(templates.some((t) => t.provider_id === "openai")).toBe(true);
  });
  test("stored plaintext api_key migrates to encrypted on load", async () => {
    const { providerStore, secretDir } = await setup();
    const path = join(secretDir, "providers", "custom", "legacy.json");
    await Bun.write(
      path,
      JSON.stringify({
        id: "legacy",
        name: "Legacy",
        base_url: "https://x.example",
        api_key: "plain-key-9",
        chat_model: "OpenAIChatModel",
        is_custom: true,
      }),
    );
    const rec = providerStore.getById("legacy");
    expect(rec?.api_key).toBe("plain-key-9");
    const onDisk = readFileSync(path, "utf8");
    expect(onDisk).not.toContain("plain-key-9");
    expect(onDisk).toContain("ENC:");
  });
});
type FetchMock = (url: string, init?: RequestInit) => Promise<Response>;
async function setupWithFetch(fetchImpl: FetchMock) {
  const s = await setup();
  const handler = createFetchHandler({
    health: { startupReady: true, startedAt: 0, listLoadedAgents: () => [] },
    workingDir: s.dir,
    providerStore: s.providerStore,
    fetchFn: ((input: string | URL | Request, init?: RequestInit) =>
      fetchImpl(String(input), init)) as unknown as typeof fetch,
  });
  return { ...s, handler };
}
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
describe("provider config GET", () => {
  test("returns setup fields with masked key only", async () => {
    const { handler, providerStore } = await setup();
    providerStore.updateConfig("openai", { api_key: "sk-abc123" });
    const res = await call(handler, "/api/models/openai/config");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual([
      "api_key",
      "api_key_prefix",
      "api_key_prefixes",
      "base_url",
      "freeze_url",
      "id",
      "is_custom",
      "name",
      "require_api_key",
    ]);
    expect(body.api_key).toBe("sk-******");
    expect(body.api_key_prefix).toBe("sk-");
    expect((await call(handler, "/api/models/nope/config")).status).toBe(404);
  });
});
describe("model pool and mutations", () => {
  test("active model context covers extra and auto-detected models", async () => {
    const { handler, providerStore } = await setup();
    const created = await call(
      handler,
      "/api/models/custom-providers",
      post({
        id: "context-provider",
        name: "Context Provider",
        default_base_url: "https://api.example.com/v1",
        chat_model: "OpenAIResponseModel",
      }),
    );
    expect(created.status).toBe(201);
    providerStore.addModelChecked("context-provider", {
      id: "configured",
      name: "Configured",
      max_input_length: 300_000,
      max_input_length_configured: true,
      max_input_length_auto_detected: 400_000,
    });
    providerStore.addModelChecked("context-provider", {
      id: "detected",
      name: "Detected",
      max_input_length_auto_detected: 400_000,
    });
    providerStore.applyDiscovery(
      "context-provider",
      [
        {
          id: "discovered",
          name: "Discovered",
          max_input_length_auto_detected: 400_000,
        },
      ],
      new Date().toISOString(),
    );

    providerStore.saveActiveModel(
      { provider_id: "context-provider", model: "configured" },
      "chat",
    );
    let active = (await (
      await call(handler, "/api/models/active?scope=global")
    ).json()) as JsonObj;
    expect(active.effective_max_input_length).toBe(300_000);

    providerStore.saveActiveModel(
      { provider_id: "context-provider", model: "detected" },
      "chat",
    );
    active = (await (
      await call(handler, "/api/models/active?scope=global")
    ).json()) as JsonObj;
    expect(active.effective_max_input_length).toBe(400_000);

    providerStore.saveActiveModel(
      { provider_id: "context-provider", model: "discovered" },
      "chat",
    );
    active = (await (
      await call(handler, "/api/models/active?scope=global")
    ).json()) as JsonObj;
    expect(active.effective_max_input_length).toBe(400_000);
  });

  test("pool page filters and counts", async () => {
    const { handler } = await setup();
    const res = await call(handler, "/api/models/openai/pool?limit=3");
    expect(res.status).toBe(200);
    const page = (await res.json()) as JsonObj;
    expect(page.models.length).toBe(3);
    expect(page.total).toBeGreaterThan(3);
    expect(page.selected_count).toBe(0);
    expect(page.candidate_count).toBe(page.total);
    expect(Array.isArray(page.families)).toBe(true);
    const selected = (await (
      await call(handler, "/api/models/openai/pool?tab=selected")
    ).json()) as JsonObj;
    expect(selected.total).toBe(0);
    expect((await call(handler, "/api/models/nope/pool")).status).toBe(404);
  });
  test("add model, conflict, per-model config, visibility, delete", async () => {
    const { handler } = await setup();
    const added = await call(
      handler,
      "/api/models/deepseek/models",
      post({ id: "my-model", name: "Mine", model_type: "chat" }),
    );
    expect(added.status).toBe(201);
    let info = (await added.json()) as JsonObj;
    expect(info.extra_models.some((m: JsonObj) => m.id === "my-model")).toBe(
      true,
    );
    const clash = await call(
      handler,
      "/api/models/deepseek/models",
      post({ id: "my-model", name: "Dup" }),
    );
    expect(clash.status).toBe(409);
    const configured = await call(
      handler,
      "/api/models/deepseek/models/my-model/config",
      put({ generate_kwargs: { temperature: 0.2 }, model_type: "decision" }),
    );
    expect(configured.status).toBe(200);
    info = (await configured.json()) as JsonObj;
    const mine = info.extra_models.find((m: JsonObj) => m.id === "my-model");
    expect(mine.generate_kwargs).toEqual({ temperature: 0.2 });
    expect(mine.model_type).toBe("decision");
    expect(mine.config_overrides).toContain("generate_kwargs");
    const badConfig = await call(
      handler,
      "/api/models/deepseek/models/my-model/config",
      put({ max_input_length: 10 }),
    );
    expect(badConfig.status).toBe(404);
    const hidden = await call(
      handler,
      "/api/models/deepseek/models/deepseek-chat/config",
      put({ generate_kwargs: { temperature: 0.5 } }),
    );
    expect(hidden.status).toBe(200);
    const vis = await call(
      handler,
      "/api/models/deepseek/models/my-model/visibility",
      put({ hidden: true }),
    );
    info = (await vis.json()) as JsonObj;
    expect(info.hidden_model_ids).toContain("my-model");
    const del = await call(handler, "/api/models/deepseek/models/my-model", {
      method: "DELETE",
    });
    expect(del.status).toBe(200);
    info = (await del.json()) as JsonObj;
    expect(info.extra_models.some((m: JsonObj) => m.id === "my-model")).toBe(
      false,
    );
    expect(info.removed_model_ids).toContain("my-model");
    expect(
      (await call(handler, "/api/models/nope/models/x", { method: "DELETE" }))
        .status,
    ).toBe(400);
  });
  test("pool selection toggles configured state and active guard", async () => {
    const { handler, providerStore } = await setup();
    const presetModels = providerStore.getById("deepseek")!.models as Array<{
      id: string;
    }>;
    const firstId = presetModels[0]!.id;
    const before = (await (
      await call(handler, "/api/models/deepseek/pool?tab=selected")
    ).json()) as JsonObj;
    expect(before.total).toBe(0);
    const selected = await call(
      handler,
      "/api/models/deepseek/models/" + encodeURIComponent(firstId) + "/pool",
      put({ selected: true }),
    );
    expect(selected.status).toBe(200);
    const after = (await (
      await call(handler, "/api/models/deepseek/pool?tab=selected")
    ).json()) as JsonObj;
    expect(after.total).toBe(1);
    expect(after.models[0].id).toBe(firstId);
    providerStore.saveActiveModel(
      { provider_id: "deepseek", model: firstId },
      "chat",
    );
    const blocked = await call(
      handler,
      "/api/models/deepseek/models/" + encodeURIComponent(firstId) + "/pool",
      put({ selected: false }),
    );
    expect(blocked.status).toBe(400);
    const all = await call(
      handler,
      "/api/models/deepseek/pool/selection",
      put({ selected: false }),
    );
    expect(all.status).toBe(200);
    const cleared = (await (
      await call(handler, "/api/models/deepseek/pool?tab=selected")
    ).json()) as JsonObj;
    expect(cleared.total).toBe(0);
    expect(providerStore.loadActiveModel("chat")).toBeNull();
    const reselect = await call(
      handler,
      "/api/models/deepseek/pool/selection",
      put({ selected: true }),
    );
    expect(reselect.status).toBe(200);
    const allSelected = (await (
      await call(handler, "/api/models/deepseek/pool?tab=selected")
    ).json()) as JsonObj;
    expect(allSelected.total).toBeGreaterThan(1);
  });
  test("seen receipt persists without selecting", async () => {
    const { handler, providerStore } = await setup();
    const presetModels = providerStore.getById("deepseek")!.models as Array<{
      id: string;
    }>;
    const firstId = presetModels[0]!.id;
    const res = await call(
      handler,
      "/api/models/deepseek/models/" + encodeURIComponent(firstId) + "/pool",
      put({ seen: true }),
    );
    expect(res.status).toBe(200);
    const info = (await res.json()) as JsonObj;
    expect(info.seen_model_ids).toContain(firstId);
    const pool = (await (
      await call(handler, "/api/models/deepseek/pool?tab=selected")
    ).json()) as JsonObj;
    expect(pool.total).toBe(0);
  });
});
describe("model-info resolution", () => {
  test("returns catalog card and template override", async () => {
    const { handler, providerStore } = await setup();
    const presetModels = providerStore.getById("deepseek")!.models as Array<{
      id: string;
    }>;
    const firstId = presetModels[0]!.id;
    const res = await call(
      handler,
      "/api/models/deepseek/model-info?model_id=" + encodeURIComponent(firstId),
    );
    expect(res.status).toBe(200);
    const card = (await res.json()) as JsonObj;
    expect(card.id).toBe(firstId);
    expect(card.max_input_length).toBeGreaterThan(0);
    const unknown = (await (
      await call(
        handler,
        "/api/models/deepseek/model-info?model_id=custom-z&template_id=openai/gpt-5",
      )
    ).json()) as JsonObj;
    expect(unknown.id).toBe("custom-z");
    expect(unknown.template_id).toBe("openai/gpt-5");
    expect(
      (await call(handler, "/api/models/nope/model-info?model_id=x")).status,
    ).toBe(404);
  });
  test("added model with a catalog template gains its thinking control on read", async () => {
    const { handler } = await setup();
    const created = (await (
      await call(
        handler,
        "/api/models/custom-providers",
        post({
          id: "myprov",
          name: "MyProv",
          default_base_url: "https://api.example.com/v1",
          api_key: "",
          chat_model: "OpenAIChatModel",
        }),
      )
    ).json()) as JsonObj;
    expect(created.id).toBe("myprov");
    const addedRes = await call(
      handler,
      "/api/models/myprov/models",
      post({
        id: "deepseek-v4-pro",
        name: "deepseek-v4-pro",
        model_type: "chat",
        template_id: "deepseek/deepseek-v4-pro",
      }),
    );
    expect(addedRes.status).toBe(201);
    const added = (await addedRes.json()) as JsonObj;
    const model = [...(added.extra_models ?? []), ...(added.models ?? [])].find(
      (m: JsonObj) => m.id === "deepseek-v4-pro",
    );
    expect(model?.thinking_control?.kind).toBe("effort");
    expect(model?.thinking_control?.efforts).toContain("high");
  });
});
describe("provider connection probes", () => {
  test("test endpoint uses stored config and overrides", async () => {
    const seen: string[] = [];
    const s = await setupWithFetch(async (url) => {
      seen.push(url);
      return jsonResponse({ data: [] });
    });
    s.providerStore.updateConfig("deepseek", { api_key: "sk-ds-1" });
    const ok = await call(s.handler, "/api/models/deepseek/test", post({}));
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as JsonObj).success).toBe(true);
    expect(seen[0]).toContain("/models");
    const failing = await setupWithFetch(async () =>
      jsonResponse({ error: "bad key" }, 401),
    );
    failing.providerStore.updateConfig("deepseek", { api_key: "sk-bad" });
    const bad = await call(
      failing.handler,
      "/api/models/deepseek/test",
      post({}),
    );
    const badBody = (await bad.json()) as JsonObj;
    expect(badBody.success).toBe(false);
    expect(badBody.message).toContain("401");
    expect(
      (await call(s.handler, "/api/models/nope/test", post({}))).status,
    ).toBe(404);
  });
  test("model test classifies and caches availability", async () => {
    const s = await setupWithFetch(async (url, init) => {
      void url;
      void init;
      return jsonResponse({ error: "model not found" }, 404);
    });
    s.providerStore.updateConfig("deepseek", { api_key: "sk-ds-1" });
    const presetModels = s.providerStore.getById("deepseek")!.models as Array<{
      id: string;
    }>;
    const firstId = presetModels[0]!.id;
    const res = await call(
      s.handler,
      "/api/models/deepseek/models/test",
      post({ model_id: firstId }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as JsonObj;
    expect(body.success).toBe(false);
    expect(body.status).toBe("model_not_found");
    expect(body.retryable).toBe(false);
    expect(body.http_status).toBe(404);
    expect(typeof body.checked_at).toBe("string");
    const rec = s.providerStore.getById("deepseek")!;
    const card = (rec.models as Array<JsonObj>).find((m) => m.id === firstId);
    expect(card?.availability_status).toBe("model_not_found");
  });
  test("discover saves remote models and counts new api ids", async () => {
    const s = await setupWithFetch(async () =>
      jsonResponse({
        data: [
          {
            id: "remote-a",
            name: "Remote A",
            tool_call: true,
            modalities: { input: ["text", "image"] },
          },
          { id: "remote-b" },
          { id: "remote-a", name: "Dup" },
        ],
      }),
    );
    s.providerStore.updateConfig("deepseek", { api_key: "sk-ds-1" });
    const res = await call(
      s.handler,
      "/api/models/deepseek/discover?save=true",
      post({}),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as JsonObj;
    expect(body.success).toBe(true);
    expect(body.discovered_count).toBe(2);
    expect(body.models.map((m: JsonObj) => m.id)).toEqual(
      expect.arrayContaining(["remote-a", "remote-b"]),
    );
    const remoteA = body.models.find(
      (m: JsonObj) => m.id === "remote-a",
    ) as JsonObj;
    expect(remoteA.supports_tool_calling).toBe(true);
    expect(remoteA.supports_image).toBe(true);
    expect(remoteA.supports_multimodal).toBe(true);
    const rec = s.providerStore.getById("deepseek")!;
    expect(rec.models_last_sync_error).toBeNull();
    expect(typeof rec.models_last_synced_at).toBe("string");
    const again = await call(
      s.handler,
      "/api/models/deepseek/discover?save=true",
      post({}),
    );
    const againBody = (await again.json()) as JsonObj;
    expect(againBody.discovered_count).toBe(0);
  });
  test("discover auto-selects models when none are configured yet", async () => {
    const s = await setupWithFetch(async () =>
      jsonResponse({
        data: [{ id: "remote-a" }, { id: "remote-b" }],
      }),
    );
    const created = await call(
      s.handler,
      "/api/models/custom-providers",
      post({
        id: "freshprov",
        name: "Fresh",
        default_base_url: "https://api.example.com/v1",
        api_key: "kk-1",
        chat_model: "OpenAIChatModel",
      }),
    );
    expect(created.status).toBe(201);
    const res = await call(
      s.handler,
      "/api/models/freshprov/discover?save=true",
      post({}),
    );
    expect(((await res.json()) as JsonObj).success).toBe(true);
    const pool = (await (
      await call(s.handler, "/api/models/freshprov/pool?tab=selected")
    ).json()) as JsonObj;
    expect(pool.selected_count).toBe(2);
  });
  test("discover failure keeps last good cache and records error", async () => {
    const s = await setupWithFetch(async () =>
      jsonResponse({ error: "nope" }, 401),
    );
    s.providerStore.updateConfig("deepseek", { api_key: "sk-ds-1" });
    const before = s.providerStore.getById("deepseek")!;
    const res = await call(
      s.handler,
      "/api/models/deepseek/discover",
      post({}),
    );
    const body = (await res.json()) as JsonObj;
    expect(body.success).toBe(false);
    expect(body.used_static_fallback).toBe(true);
    expect(body.error_kind).toBe("authentication");
    const after = s.providerStore.getById("deepseek")!;
    expect(after.models_last_sync_error).toContain("401");
    expect(after.models_last_synced_at).toBe(
      before.models_last_synced_at ?? null,
    );
  });
  test("discover unsupported provider returns static candidates", async () => {
    const s = await setupWithFetch(async () => jsonResponse({ data: [] }));
    const res = await call(s.handler, "/api/models/minimax/discover", post({}));
    const body = (await res.json()) as JsonObj;
    expect(body.success).toBe(false);
    expect(body.error_kind).toBe("unsupported");
    expect(body.models.length).toBeGreaterThan(0);
  });
  test("multimodal probe persists semantic result", async () => {
    const s = await setupWithFetch(async (url, init) => {
      void url;
      const body = JSON.parse(String(init?.body ?? "{}")) as JsonObj;
      const content = body.messages?.[0]?.content as Array<JsonObj>;
      const first = content?.[0];
      if (first?.type === "image_url") {
        return jsonResponse({
          choices: [{ message: { content: "red" } }],
        });
      }
      return jsonResponse({
        choices: [{ message: { content: "blue" } }],
      });
    });
    s.providerStore.updateConfig("deepseek", { api_key: "sk-ds-1" });
    const presetModels = s.providerStore.getById("deepseek")!.models as Array<{
      id: string;
    }>;
    const firstId = presetModels[0]!.id;
    const res = await call(
      s.handler,
      "/api/models/deepseek/models/" +
        encodeURIComponent(firstId) +
        "/probe-multimodal",
      post({}),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as JsonObj;
    expect(body.supports_image).toBe(true);
    expect(body.supports_video).toBe(true);
    expect(body.supports_multimodal).toBe(true);
    const rec = s.providerStore.getById("deepseek")!;
    const card = (rec.models as Array<JsonObj>).find((m) => m.id === firstId);
    expect(card?.supports_image).toBe(true);
    expect(card?.probe_source).toBe("probed");
  });
  test("multimodal probe image rejection skips video", async () => {
    const s = await setupWithFetch(async () =>
      jsonResponse(
        { error: { message: "image_url is not supported by this model" } },
        400,
      ),
    );
    s.providerStore.updateConfig("deepseek", { api_key: "sk-ds-1" });
    const presetModels = s.providerStore.getById("deepseek")!.models as Array<{
      id: string;
    }>;
    const firstId = presetModels[0]!.id;
    const res = await call(
      s.handler,
      "/api/models/deepseek/models/" +
        encodeURIComponent(firstId) +
        "/probe-multimodal",
      post({}),
    );
    const body = (await res.json()) as JsonObj;
    expect(body.supports_image).toBe(false);
    expect(body.supports_video).toBeNull();
    expect(body.video_message).toContain("Skipped");
  });
});
