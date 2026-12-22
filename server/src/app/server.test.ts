import { describe, expect, test } from "bun:test";

import type { HealthState } from "../health.ts";
import { createFetchHandler } from "./server.ts";

const health: HealthState = {
  startupReady: true,
  startedAt: performance.now() / 1000,
  listLoadedAgents: () => ["default"],
};
const handler = createFetchHandler({ health, version: "9.9.9-test" });
const get = (path: string) => handler(new Request(`http://localhost${path}`));

describe("server routes", () => {
  test("GET /api/healthz returns ok payload", async () => {
    const res = await get("/api/healthz");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.status).toBe("ok");
    expect(body.agents_loaded).toEqual(["default"]);
  });

  test("GET /api/version returns the injected version", async () => {
    const res = await get("/api/version");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ version: "9.9.9-test" });
  });

  test("GET /api/models lists builtin providers with Python field names", async () => {
    const res = await get("/api/models");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<Record<string, unknown>>;
    expect(body.map((p) => p.id)).toEqual([
      "openai",
      "openai-response",
      "deepseek",
      "minimax-cn",
      "minimax",
      "siliconflow-cn",
      "siliconflow-intl",
    ]);
    const openai = body[0]!;
    expect(openai.base_url).toBe("https://api.openai.com/v1");
    expect(openai.chat_model).toBe("OpenAIChatModel");
    expect((openai.models as unknown[]).length).toBe(15);
    const minimax = body.find((p) => p.id === "minimax")!;
    expect(minimax.chat_model).toBe("AnthropicChatModel");
  });

  test("GET /api/models/{id}/model-info resolves a catalog model", async () => {
    const res = await get(
      "/api/models/deepseek/model-info?model_id=deepseek-chat",
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.id).toBe("deepseek-chat");
  });

  test("unknown provider returns 404 detail", async () => {
    const res = await get("/api/models/nope/model-info?model_id=x");
    expect(res.status).toBe(404);
    expect(((await res.json()) as Record<string, unknown>).detail).toBe(
      "Provider not found",
    );
  });

  test("unknown api route returns 404 json", async () => {
    const res = await get("/api/unknown");
    expect(res.status).toBe(404);
  });
});

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("agents and theme routes", () => {
  async function setup() {
    const dir = mkdtempSync(join(tmpdir(), "qp-routes-"));
    const config = {
      agents: {
        active_agent: "default",
        agent_order: ["default", "qa"],
        profiles: {
          default: {
            id: "default",
            workspace_dir: join(dir, "workspaces", "default"),
          },
          qa: { id: "qa", workspace_dir: join(dir, "workspaces", "qa") },
        },
      },
      theme: { accent: "#ff7f16" },
    };
    await Bun.write(join(dir, "config.json"), JSON.stringify(config));
    await Bun.write(
      join(dir, "workspaces", "default", "agent.json"),
      JSON.stringify({
        id: "default",
        name: "Main Agent",
        description: "primary",
        backend: "qwenpaw",
      }),
    );
    await Bun.write(
      join(dir, "workspaces", "default", "PROFILE.md"),
      "# Profile\n\n## Identity\n\nHelper for tests.\n\n## Other\n\nignored\n",
    );
    return createFetchHandler({
      health: { startupReady: true, startedAt: 0, listLoadedAgents: () => [] },
      workingDir: dir,
    });
  }

  test("GET /api/agents lists profiles in order with descriptions", async () => {
    const h = await setup();
    const res = await h(new Request("http://localhost/api/agents"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      agents: Array<Record<string, unknown>>;
    };
    expect(body.agents.map((a) => a.id)).toEqual(["default", "qa"]);
    expect(body.agents[0]?.name).toBe("Main Agent");
    expect(body.agents[0]?.description).toBe("primary | Helper for tests.");
    expect(body.agents[0]?.pinned).toBe(true);
    expect(body.agents[1]?.name).toBe("Qa");
  });

  test("theme GET/PUT/DELETE roundtrip", async () => {
    const h = await setup();
    const getRes = await h(new Request("http://localhost/api/config/theme"));
    expect(((await getRes.json()) as Record<string, unknown>).accent).toBe(
      "#ff7f16",
    );
    const putRes = await h(
      new Request("http://localhost/api/config/theme", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accent: "#00f", radius: "4px" }),
      }),
    );
    expect(putRes.status).toBe(200);
    const delRes = await h(
      new Request("http://localhost/api/config/theme", { method: "DELETE" }),
    );
    expect(delRes.status).toBe(204);
    const after = await h(new Request("http://localhost/api/config/theme"));
    expect(await after.json()).toEqual({});
  });

  test("memory backends list includes remelight and none", async () => {
    const h = await setup();
    const res = await h(
      new Request("http://localhost/api/agents/memory/backends"),
    );
    const body = (await res.json()) as Array<Record<string, unknown>>;
    expect(body.map((b) => b.id)).toEqual(["remelight", "none"]);
  });
});
