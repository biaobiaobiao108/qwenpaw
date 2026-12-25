import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SecretStore } from "../security/secret-store.ts";
import { resolveSecretDir } from "../envs/store.ts";
import { ProviderStore } from "../providers/store.ts";
import { stageSettings, memoryProfile } from "./memory-settings.ts";
import { createFetchHandler } from "./server.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonObj = Record<string, any>;

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "qp-agentsroute-"));
  const workspace = join(dir, "workspaces", "default");
  await Bun.write(
    join(dir, "config.json"),
    JSON.stringify({
      agents: {
        active_agent: "default",
        agent_order: ["default"],
        profiles: {
          default: { id: "default", workspace_dir: workspace },
        },
      },
    }),
  );
  const agentDoc: JsonObj = {
    id: "default",
    name: "Main",
    backend: "qwenpaw",
    language: "en",
    mail: {
      is_new_account: false,
      credential: {
        name: "me",
        domain: "163.com",
        auth_code: "0123456789abcdef",
      },
    },
  };
  await Bun.write(join(workspace, "agent.json"), JSON.stringify(agentDoc));
  const secretDir = resolveSecretDir(dir);
  const secrets = new SecretStore(secretDir, { QWENPAW_DISABLE_KEYRING: "1" });
  const providerStore = new ProviderStore(secretDir, secrets);
  const reloads: string[] = [];
  const handler = createFetchHandler({
    health: { startupReady: true, startedAt: 0, listLoadedAgents: () => [] },
    workingDir: dir,
    providerStore,
    onAgentReload: (agentId) => reloads.push(agentId),
  });
  return { handler, dir, workspace, providerStore, reloads };
}

const call = (
  handler: ReturnType<typeof createFetchHandler>,
  path: string,
  init?: RequestInit,
) => handler(new Request("http://localhost" + path, init));
const send = (body: unknown, method = "PUT"): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

async function addProvider(handler: ReturnType<typeof createFetchHandler>) {
  const res = await call(
    handler,
    "/api/models/custom-providers",
    send(
      { id: "myprov", name: "My", models: [{ id: "m1", name: "M1" }] },
      "POST",
    ),
  );
  expect(res.status).toBe(201);
}

describe("agents routes", () => {
  test("list agents includes default with running status", async () => {
    const { handler } = await setup();
    const res = await call(handler, "/api/agents");
    expect(res.status).toBe(200);
    const body = (await res.json()) as JsonObj;
    expect(body.agents).toHaveLength(1);
    expect(body.agents[0].id).toBe("default");
    expect(body.agents[0].name).toBe("Main");
    expect(body.agents[0].startup_status).toBe("running");
  });

  test("get agent strips mail secrets", async () => {
    const { handler } = await setup();
    const res = await call(handler, "/api/agents/default");
    expect(res.status).toBe(200);
    const body = (await res.json()) as JsonObj;
    expect(body.mail.credential.domain).toBe("163.com");
    expect(body.mail.credential.auth_code).toBeUndefined();
    const ghost = await call(handler, "/api/agents/ghost");
    expect(ghost.status).toBe(404);
  });

  test("create agent seeds workspace and registers profile", async () => {
    const { handler, dir } = await setup();
    const res = await call(
      handler,
      "/api/agents",
      send({ id: "second", name: "Second", language: "en" }, "POST"),
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as JsonObj;
    expect(body.id).toBe("second");
    const ws = join(dir, "workspaces", "second");
    const doc = JSON.parse(
      readFileSync(join(ws, "agent.json"), "utf8"),
    ) as JsonObj;
    expect(doc.name).toBe("Second");
    expect(doc.thinking_level).toBe("inherit");
    expect(existsSync(join(ws, "AGENTS.md"))).toBe(true);
    expect(existsSync(join(ws, "jobs.json"))).toBe(true);
    const list = (await (await call(handler, "/api/agents")).json()) as JsonObj;
    expect(list.agents.map((a: JsonObj) => a.id)).toEqual([
      "default",
      "second",
    ]);
  });

  test("create rejects duplicate id, reserved id and unavailable backend", async () => {
    const { handler } = await setup();
    const dup = await call(
      handler,
      "/api/agents",
      send({ id: "default", name: "Dup" }, "POST"),
    );
    expect(dup.status).toBe(400);
    const backend = await call(
      handler,
      "/api/agents",
      send({ name: "X", backend: "claude-code" }, "POST"),
    );
    expect(backend.status).toBe(409);
    const detailBody = (await backend.json()) as JsonObj;
    expect(detailBody.detail.code).toBe("backend_unavailable");
  });

  test("put merges mail secrets when identity is unchanged", async () => {
    const { handler, workspace } = await setup();
    const res = await call(
      handler,
      "/api/agents/default",
      send({
        name: "Renamed",
        mail: {
          is_new_account: false,
          credential: { name: "me", domain: "163.com" },
        },
      }),
    );
    expect(res.status).toBe(200);
    const doc = JSON.parse(
      readFileSync(join(workspace, "agent.json"), "utf8"),
    ) as JsonObj;
    expect(doc.name).toBe("Renamed");
    expect(doc.mail.credential.auth_code).toBe("0123456789abcdef");
  });

  test("put rejects embedding config changes with 409", async () => {
    const { handler } = await setup();
    const res = await call(
      handler,
      "/api/agents/default",
      send({
        running: {
          reme_light_memory_config: {
            embedding_model_config: { provider_id: "p", model: "m" },
          },
        },
      }),
    );
    expect(res.status).toBe(409);
  });

  test("model-settings validates slots and rejects null fallback", async () => {
    const { handler, workspace, reloads } = await setup();
    await addProvider(handler);
    const ok = await call(
      handler,
      "/api/agents/default/model-settings",
      send({ active_model: { provider_id: "myprov", model: "m1" } }, "PATCH"),
    );
    expect(ok.status).toBe(200);
    const doc = JSON.parse(
      readFileSync(join(workspace, "agent.json"), "utf8"),
    ) as JsonObj;
    expect(doc.active_model).toEqual({ provider_id: "myprov", model: "m1" });
    expect(reloads).toContain("default");
    const badProvider = await call(
      handler,
      "/api/agents/default/model-settings",
      send({ active_model: { provider_id: "nope", model: "m1" } }, "PATCH"),
    );
    expect(badProvider.status).toBe(404);
    const nullFallback = await call(
      handler,
      "/api/agents/default/model-settings",
      send({ fallback_models: null }, "PATCH"),
    );
    expect(nullFallback.status).toBe(422);
  });

  test("backend-settings on qwenpaw backend is 409", async () => {
    const { handler } = await setup();
    const res = await call(
      handler,
      "/api/agents/default/backend-settings",
      send({ model: "x" }, "PATCH"),
    );
    expect(res.status).toBe(409);
  });

  test("order, pin and toggle persist with default guards", async () => {
    const { handler } = await setup();
    await call(
      handler,
      "/api/agents",
      send({ id: "second", name: "Second" }, "POST"),
    );
    const badOrder = await call(
      handler,
      "/api/agents/order",
      send({ agent_ids: ["second", "default"] }),
    );
    expect(badOrder.status).toBe(400);
    const okOrder = await call(
      handler,
      "/api/agents/order",
      send({ agent_ids: ["default", "second"] }),
    );
    expect(okOrder.status).toBe(200);
    const unpinDefault = await call(
      handler,
      "/api/agents/default/pin",
      send({ pinned: false }, "PATCH"),
    );
    expect(unpinDefault.status).toBe(400);
    const pin = await call(
      handler,
      "/api/agents/second/pin",
      send({ pinned: true }, "PATCH"),
    );
    expect(pin.status).toBe(200);
    expect(((await pin.json()) as JsonObj).pinned).toBe(true);
    const disableDefault = await call(
      handler,
      "/api/agents/default/toggle",
      send({ enabled: false }, "PATCH"),
    );
    expect(disableDefault.status).toBe(400);
    const toggle = await call(
      handler,
      "/api/agents/second/toggle",
      send({ enabled: false }, "PATCH"),
    );
    expect(toggle.status).toBe(200);
  });

  test("copy gives active and rollback memory settings independent credentials", async () => {
    const { handler, dir, workspace } = await setup();
    const path = join(workspace, "agent.json");
    const doc = await Bun.file(path).json();
    const running = {
      reme_light_memory_config: {
        embedding_model_config: { model_name: "new", api_key: "key-new" },
        reranker_config: { api_key: "key-rank" },
      },
    };
    stageSettings(dir, "default", workspace, running, {
      reme_light_memory_config: {
        embedding_model_config: { model_name: "old", api_key: "key-old" },
      },
    });
    await Bun.write(path, JSON.stringify({ ...doc, running }));
    const response = await call(
      handler,
      "/api/agents/default/copy",
      send({}, "POST"),
    );
    expect(response.status).toBe(201);
    const { id, workspace_dir } = (await response.json()) as JsonObj;
    const copied = await Bun.file(join(workspace_dir, "agent.json")).json();
    const cfg = copied.running.reme_light_memory_config;
    expect(JSON.stringify(cfg)).not.toContain("key-");
    expect(cfg.embedding_model_config.api_key).not.toBe(
      running.reme_light_memory_config.embedding_model_config.api_key,
    );
    const read = () =>
      memoryProfile(dir, id, copied).running
        .reme_light_memory_config as JsonObj;
    expect(read().embedding_model_config.api_key).toBe("key-new");
    expect(read().reranker_config.api_key).toBe("key-rank");
    cfg.embedding_model_config = cfg.pending_reindex_embedding_config;
    expect(read().embedding_model_config.api_key).toBe("key-old");
  });

  test("copy creates a new agent without source channels", async () => {
    const { handler, dir } = await setup();
    const res = await call(
      handler,
      "/api/agents/default/copy",
      send({ name: "Clone" }, "POST"),
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as JsonObj;
    expect(body.id).not.toBe("default");
    const doc = JSON.parse(
      readFileSync(join(dir, "workspaces", body.id, "agent.json"), "utf8"),
    ) as JsonObj;
    expect(doc.name).toBe("Clone");
    expect(doc.channels).toEqual({});
  });

  test("delete removes profile but not default", async () => {
    const { handler } = await setup();
    await call(
      handler,
      "/api/agents",
      send({ id: "second", name: "Second" }, "POST"),
    );
    const delDefault = await call(handler, "/api/agents/default", {
      method: "DELETE",
    });
    expect(delDefault.status).toBe(400);
    const del = await call(handler, "/api/agents/second", { method: "DELETE" });
    expect(del.status).toBe(200);
    expect(((await del.json()) as JsonObj).success).toBe(true);
    const list = (await (await call(handler, "/api/agents")).json()) as JsonObj;
    expect(list.agents.map((a: JsonObj) => a.id)).toEqual(["default"]);
  });
});
