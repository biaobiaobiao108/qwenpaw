import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ReMeLightMemoryManager } from "../agents/memory/memory-manager.ts";
import { handleMemoryRoute } from "./memory-routes.ts";

async function writeMd(
  workspaceDir: string,
  rel: string,
  content: string,
): Promise<void> {
  const path = join(workspaceDir, rel);
  mkdirSync(dirname(path), { recursive: true });
  await Bun.write(path, content);
}

async function setup(backend = "remelight") {
  const dir = mkdtempSync(join(tmpdir(), "qp-mem-routes-"));
  const workspaceDir = join(dir, "workspaces", "default");
  await Bun.write(
    join(dir, "config.json"),
    JSON.stringify({
      agents: {
        active_agent: "default",
        profiles: {
          default: { id: "default", workspace_dir: workspaceDir },
        },
      },
    }),
  );
  const profile = {
    id: "default",
    name: "Main",
    language: "en",
    workspace_dir: workspaceDir,
    running: { memory_manager_backend: backend },
  };
  await Bun.write(join(workspaceDir, "agent.json"), JSON.stringify(profile));
  await writeMd(
    workspaceDir,
    "memory/a.md",
    '---\nname: A\ndescription: "alpha"\nmemory_tags: [Orion]\n---\nsee [[b]]\n',
  );
  await writeMd(
    workspaceDir,
    "digest/b.md",
    '---\nname: B\ndescription: "beta"\nmemory_tags: [Orion, Other]\n---\ntarget\n',
  );
  const mgr = new ReMeLightMemoryManager({
    agentId: "default",
    workspaceDir,
    profile,
    tokenEstimateDivisor: 4,
  });
  await mgr.start();
  const deps = {
    workingDir: dir,
    memoryManagerFor: async () => mgr,
  };
  const get = (path: string) =>
    handleMemoryRoute(
      new Request(`http://localhost${path}`),
      deps,
      new URL(`http://localhost${path}`).pathname,
    );
  return { dir, workspaceDir, mgr, get };
}

describe("memory routes", () => {
  test("status merges components with runtime", async () => {
    const { get } = await setup();
    const res = await get("/api/agents/default/memory/status");
    expect(res?.status).toBe(200);
    const body = (await res!.json()) as Record<string, unknown>;
    expect(body["components"]).toBeDefined();
    expect(typeof body["process_rss"]).toBe("string");
    const runtime = body["runtime"] as Record<string, unknown>;
    expect(runtime["embedding_reindex_required"]).toBe(false);
    expect(runtime["embedding_reindex_undo_available"]).toBe(false);
    expect(runtime["reindexing"]).toBe(false);
  });

  test("runtime-status returns worker state", async () => {
    const { get } = await setup();
    const res = await get("/api/agents/default/memory/runtime-status");
    expect(res?.status).toBe(200);
    const body = (await res!.json()) as Record<string, unknown>;
    expect(body["worker"]).toBeDefined();
    expect(body["auto_memory"]).toEqual({ enabled: true, interval: 5 });
  });

  test("tags and tag-files paginate over frontmatter", async () => {
    const { get } = await setup();
    const tagsRes = await get(
      "/api/agents/default/memory/tags?page=1&page_size=1",
    );
    const tags = (await tagsRes!.json()) as {
      items: Array<{ tag: string; file_count: number }>;
      total_tags: number;
      page: number;
      page_size: number;
    };
    expect(tags.total_tags).toBe(2);
    expect(tags.items).toEqual([{ tag: "orion", file_count: 2 }]);
    const filesRes = await get(
      "/api/agents/default/memory/tag-files?tag=Orion",
    );
    expect(filesRes?.status).toBe(200);
    const files = (await filesRes!.json()) as {
      tag: string;
      total_files: number;
      items: Array<Record<string, unknown>>;
    };
    expect(files.tag).toBe("orion");
    expect(files.total_files).toBe(2);
    const sources = files.items.map((i) => i["source"]).sort();
    expect(sources).toEqual(["daily", "digest"]);
  });

  test("graph returns nodes and edges", async () => {
    const { get } = await setup();
    const res = await get("/api/agents/default/memory/graph");
    expect(res?.status).toBe(200);
    const body = (await res!.json()) as {
      version: number;
      nodes: Array<Record<string, unknown>>;
      edges: Array<Record<string, unknown>>;
    };
    expect(body.version).toBe(1);
    expect(body.edges).toContainEqual(
      expect.objectContaining({
        source: "memory/a.md",
        target: "digest/b.md",
      }),
    );
  });

  test("unknown agent 404 shapes differ per route", async () => {
    const { get } = await setup();
    const statusRes = await get("/api/agents/ghost/memory/status");
    expect(statusRes?.status).toBe(404);
    expect(await statusRes!.json()).toEqual({
      detail: "Agent 'ghost' not found",
    });
    const tagsRes = await get("/api/agents/ghost/memory/tags");
    expect(tagsRes?.status).toBe(404);
    expect(await tagsRes!.json()).toEqual({ detail: "Agent not found" });
  });

  test("non-remelight backend rejected with 400", async () => {
    const { get } = await setup("none");
    const res = await get("/api/agents/default/memory/tags");
    expect(res?.status).toBe(400);
    expect(await res!.json()).toEqual({
      detail: "Memory tags are only supported by ReMe Light",
    });
    const graphRes = await get("/api/agents/default/memory/graph");
    expect(graphRes?.status).toBe(400);
    expect(await graphRes!.json()).toEqual({
      detail: "Memory graph is only supported by ReMe Light",
    });
  });

  test("invalid tag query returns 400", async () => {
    const { get } = await setup();
    const res = await get("/api/agents/default/memory/tag-files?tag=%20!!!%20");
    expect(res?.status).toBe(400);
  });

  test("non-memory paths fall through", async () => {
    const { get } = await setup();
    expect(await get("/api/agents/default/memory/nope")).toBeNull();
    expect(await get("/api/agents")).toBeNull();
  });

  test("reindex completes and echoes the scope", async () => {
    const { dir, mgr } = await setup();
    const post = (path: string) =>
      handleMemoryRoute(
        new Request(`http://localhost${path}`, { method: "POST" }),
        { workingDir: dir, memoryManagerFor: async () => mgr },
        new URL(`http://localhost${path}`).pathname,
      );
    const res = await post("/api/agents/default/memory/reindex?scope=tag");
    expect(res?.status).toBe(200);
    expect(await res!.json()).toEqual({ status: "completed", scope: "tag" });
    const bad = await post("/api/agents/default/memory/reindex?scope=nope");
    expect(bad?.status).toBe(422);
    const undo = await post("/api/agents/default/memory/reindex/undo");
    expect(undo?.status).toBe(500);
    expect(await undo!.json()).toEqual({
      detail: "embedding reindex is not staged in this build",
    });
    const ghost = await post("/api/agents/ghost/memory/reindex");
    expect(ghost?.status).toBe(404);
  });

  test("reindex on non-remelight backend rejected with 400", async () => {
    const { dir } = await setup("none");
    const res = await handleMemoryRoute(
      new Request("http://localhost/api/agents/default/memory/reindex", {
        method: "POST",
      }),
      { workingDir: dir },
      "/api/agents/default/memory/reindex",
    );
    expect(res?.status).toBe(400);
    expect(await res!.json()).toEqual({
      detail: "Memory index rebuild is only supported by ReMe Light",
    });
  });
});
