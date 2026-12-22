import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspacePlugins } from "../modes/workspace-plugins.ts";
import { DefaultMode } from "../modes/default/mode.ts";
import { GoalMode } from "../modes/goal/goal-mode.ts";
import { loopConfigFromProfile } from "../modes/loop-config.ts";
import { handleLoopsRoute, type LoopsRouteDeps } from "./loops-routes.ts";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "qp-loops-"));
  const workspace = join(dir, "workspaces", "default");
  mkdirSync(workspace, { recursive: true });
  const seedProfile = () => ({
    id: "default",
    workspace_dir: workspace,
    running: { loop: { custom_modes: [] } },
  });
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      agents: {
        active_agent: "default",
        profiles: { default: { id: "default", workspace_dir: workspace } },
      },
    }),
  );
  writeFileSync(join(workspace, "agent.json"), JSON.stringify(seedProfile()));
  const plugins = new WorkspacePlugins();
  const ws = {
    plugins,
    config: { loopConfig: loopConfigFromProfile(seedProfile()) },
  };
  plugins.registerMode(new DefaultMode(), ws);
  plugins.registerMode(new GoalMode(), ws);
  const deps: LoopsRouteDeps = {
    workingDir: dir,
    pluginsFor: () => plugins,
    saveCustomModes: async (_agentId, modes) => {
      const doc = JSON.parse(
        readFileSync(join(workspace, "agent.json"), "utf8"),
      ) as Record<string, unknown>;
      const running = (doc["running"] ?? {}) as Record<string, unknown>;
      const loop = (running["loop"] ?? {}) as Record<string, unknown>;
      loop["custom_modes"] = modes.map((m) => ({
        id: m.id,
        name: m.name,
        description: m.description,
        slash_command: m.slash_command,
        enabled: m.enabled,
        gates: m.gates.map((g) => ({
          id: g.id,
          type: g.type,
          enabled: g.enabled,
          params: g.params,
        })),
      }));
      running["loop"] = loop;
      doc["running"] = running;
      writeFileSync(join(workspace, "agent.json"), JSON.stringify(doc));
    },
    getChat: async () => null,
    getRunStatus: async () => "idle",
    getSessionStateDict: async () => null,
  };
  return { dir, workspace, deps, plugins };
}

function req(path: string, init?: RequestInit): Request {
  return new Request(`http://localhost${path}`, init);
}

function modePayload(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: "deep",
    name: "Deep",
    description: "deep work",
    slash_command: "deep",
    enabled: true,
    gates: [
      {
        id: "i1",
        type: "iteration",
        enabled: true,
        params: { max_iterations: 5 },
      },
    ],
    ...overrides,
  };
}

describe("loops routes", () => {
  test("GET /api/loops lists builtin modes", async () => {
    const { deps } = setup();
    const res = await handleLoopsRoute(req("/api/loops"), deps, "/api/loops");
    expect(res?.status).toBe(200);
    const body = (await res!.json()) as Array<Record<string, unknown>>;
    expect(body.map((m) => m["id"])).toEqual(["default", "goal"]);
    expect(body[0]).toEqual({
      id: "default",
      name: "default",
      slash_command: "",
      description: "The standard guarded agent loop.",
      source: "builtin",
    });
  });

  test("GET /api/loops/gates/catalog has 7 entries in order", async () => {
    const { deps } = setup();
    const res = await handleLoopsRoute(
      req("/api/loops/gates/catalog"),
      deps,
      "/api/loops/gates/catalog",
    );
    const body = (await res!.json()) as Array<Record<string, unknown>>;
    expect(body.map((e) => e["type"])).toEqual([
      "iteration",
      "doom_loop",
      "token_budget",
      "timeout",
      "tool_call_budget",
      "qualitative_rubric",
      "completion_rubric",
    ]);
  });

  test("status idle without session and unknown chat 404", async () => {
    const { deps } = setup();
    const idle = await handleLoopsRoute(
      req("/api/loops/status"),
      deps,
      "/api/loops/status",
    );
    expect(await idle!.json()).toEqual({ state: "idle", mode: null });
    const missing = await handleLoopsRoute(
      req("/api/loops/status?chat_id=nope"),
      deps,
      "/api/loops/status",
    );
    expect(missing?.status).toBe(404);
  });

  test("custom mode CRUD with conflicts", async () => {
    const { deps, workspace } = setup();
    const post = (body: unknown) =>
      handleLoopsRoute(
        req("/api/loops/custom", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        deps,
        "/api/loops/custom",
      );
    const created = await post(modePayload());
    expect(created?.status).toBe(201);
    expect(await created!.json()).toMatchObject({
      id: "deep",
      slash_command: "deep",
    });
    const persisted = JSON.parse(
      readFileSync(join(workspace, "agent.json"), "utf8"),
    ) as Record<string, unknown>;
    const savedModes = (
      (persisted["running"] as Record<string, Record<string, unknown>>)[
        "loop"
      ] as Record<string, unknown>
    )["custom_modes"] as unknown[];
    expect(savedModes).toHaveLength(1);

    const dupId = await post(modePayload());
    expect(dupId?.status).toBe(409);
    expect(await dupId!.json()).toEqual({ detail: "Mode ID already exists" });

    const dupSlash = await post(modePayload({ id: "deep2", name: "Other" }));
    expect(dupSlash?.status).toBe(409);
    expect(await dupSlash!.json()).toEqual({ detail: "Slash command exists" });

    const dupName = await post(
      modePayload({ id: "deep3", slash_command: "deep3", name: " deep " }),
    );
    expect(dupName?.status).toBe(409);
    expect(await dupName!.json()).toEqual({ detail: "Mode name exists" });

    const badGate = await post(
      modePayload({
        id: "bad",
        slash_command: "bad",
        name: "Bad",
        gates: [
          {
            id: "i1",
            type: "iteration",
            enabled: true,
            params: { max_iterations: 9999 },
          },
        ],
      }),
    );
    expect(badGate?.status).toBe(422);

    const list = await handleLoopsRoute(
      req("/api/loops/custom"),
      deps,
      "/api/loops/custom",
    );
    expect(((await list!.json()) as unknown[]).length).toBe(1);

    // PUT cannot change id.
    const putBad = await handleLoopsRoute(
      req("/api/loops/custom/deep", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(modePayload({ id: "other" })),
      }),
      deps,
      "/api/loops/custom/deep",
    );
    expect(putBad?.status).toBe(422);

    // Duplicate gets unique identity.
    const dup = await handleLoopsRoute(
      req("/api/loops/custom/deep/duplicate", { method: "POST" }),
      deps,
      "/api/loops/custom/deep/duplicate",
    );
    expect(dup?.status).toBe(201);
    const dupBody = (await dup!.json()) as Record<string, unknown>;
    expect(dupBody["id"]).toBe("deep-copy");
    expect(dupBody["name"]).toBe("Deep Copy");
    expect(dupBody["slash_command"]).toBe("deep-copy");
    expect(dupBody["enabled"]).toBe(true);

    const del = await handleLoopsRoute(
      req("/api/loops/custom/deep", { method: "DELETE" }),
      deps,
      "/api/loops/custom/deep",
    );
    expect(del?.status).toBe(204);
    const delAgain = await handleLoopsRoute(
      req("/api/loops/custom/deep", { method: "DELETE" }),
      deps,
      "/api/loops/custom/deep",
    );
    expect(delAgain?.status).toBe(404);
  });

  test("invalid custom mode payload is 422", async () => {
    const { deps } = setup();
    const res = await handleLoopsRoute(
      req("/api/loops/custom", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(modePayload({ id: "BAD ID" })),
      }),
      deps,
      "/api/loops/custom",
    );
    expect(res?.status).toBe(422);
  });
});
