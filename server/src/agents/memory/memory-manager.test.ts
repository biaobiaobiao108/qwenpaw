import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { textMsg } from "../../agentscope/message.ts";
import {
  createMemoryManager,
  MemoryBackendUnavailableError,
  NoopMemoryManager,
  ReMeLightMemoryManager,
} from "./memory-manager.ts";
import { resolveMemoryBackend } from "./memory-config.ts";

function tmpWorkspace(): string {
  return mkdtempSync(join(tmpdir(), "qp-memory-"));
}

async function writeFile(
  workspaceDir: string,
  rel: string,
  content: string,
  mtimeSec?: number,
): Promise<void> {
  const path = join(workspaceDir, rel);
  mkdirSync(dirname(path), { recursive: true });
  await Bun.write(path, content);
  if (mtimeSec !== undefined) {
    utimesSync(path, mtimeSec, mtimeSec);
  }
}

function manager(
  workspaceDir: string,
  profile: Record<string, unknown> = {},
): ReMeLightMemoryManager {
  return new ReMeLightMemoryManager({
    agentId: "default",
    workspaceDir,
    profile,
    tokenEstimateDivisor: 4,
  });
}

const TAGGED = (tags: string[], body: string) =>
  `---\nname: ${body.slice(0, 8)}\ndescription: "desc ${body}"\nmemory_tags: [${tags.join(", ")}]\n---\n${body}\n`;

describe("memory manager queue", () => {
  test("submit completes and lists task with bounded shapes", async () => {
    const ws = tmpWorkspace();
    const mgr = manager(ws);
    await mgr.start();
    const taskId = mgr.submitAutoMemory({
      messages: [textMsg("user", "remember the release date")],
      trigger: "periodic",
      sessionId: "sess-1",
    });
    expect(taskId).toBe("task_1");
    // drain via shutdown (worker processes FIFO)
    await mgr.shutdownAutoMemoryWorker(5);
    const tasks = mgr.listAutoMemoryTasks();
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.status).toBe("completed");
    expect(tasks[0]!.trigger).toBe("periodic");
    const status = mgr.getRuntimeStatus();
    expect(status["auto_memory"]).toEqual({ enabled: true, interval: 5 });
    expect(status["reindexing"]).toBe(false);
    const taskList = status["tasks"] as Array<Record<string, unknown>>;
    expect(taskList[0]!["task_id"]).toBe("task_1");
    expect(taskList[0]!["message_count"]).toBe(1);
  });

  test("empty session_id skips persistence but completes", async () => {
    const ws = tmpWorkspace();
    const mgr = manager(ws);
    await mgr.start();
    mgr.submitAutoMemory({
      messages: [textMsg("user", "hello")],
      trigger: "manual",
      sessionId: "",
    });
    await mgr.shutdownAutoMemoryWorker(5);
    expect(mgr.listAutoMemoryTasks()[0]!.status).toBe("completed");
    expect(mgr.listAutoMemoryTasks()[0]!.result).toBe("");
  });

  test("queue rejects beyond capacity and truncates long messages before persistence", async () => {
    const ws = tmpWorkspace();
    const mgr = manager(ws);
    await mgr.start();
    const long = textMsg("user", "x".repeat(5000));
    mgr.submitAutoMemory({
      messages: [long],
      trigger: "manual",
      sessionId: "sess-0",
    });
    const db = (
      mgr as unknown as {
        index: {
          db: {
            query(sql: string): { get(): { payload: string } | null };
          };
        };
      }
    ).index.db;
    const row = db
      .query("SELECT payload FROM pending ORDER BY id LIMIT 1")
      .get();
    const payload = JSON.parse(row!.payload) as {
      messages: Array<{ content: Array<{ text?: string }> }>;
    };
    expect(payload.messages[0]!.content[0]!.text).toHaveLength(4000);
    for (let i = 1; i < 100; i++)
      mgr.submitAutoMemory({
        messages: [long],
        trigger: "manual",
        sessionId: "sess-" + i,
      });
    expect(() =>
      mgr.submitAutoMemory({
        messages: [long],
        trigger: "manual",
        sessionId: "overflow",
      }),
    ).toThrow("queue is full");
    await mgr.shutdownAutoMemoryWorker(5, 5);
    const tasks = mgr.listAutoMemoryTasks();
    expect(tasks.length).toBeGreaterThan(0);
    expect(tasks.every((t) => t.status === "completed")).toBe(true);
  });

  test("shutdown does not wait beyond the running timeout for a stuck task", async () => {
    const ws = tmpWorkspace();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const mgr = new ReMeLightMemoryManager({
      agentId: "default",
      workspaceDir: ws,
      profile: {},
      tokenEstimateDivisor: 4,
      summarize: async () => {
        await gate;
        return "[]";
      },
    });
    await mgr.start();
    mgr.submitAutoMemory({
      messages: [textMsg("user", "stuck")],
      trigger: "manual",
      sessionId: "sess-stuck",
    });
    const started = Date.now();
    await mgr.shutdownAutoMemoryWorker(0.05, 0.2);
    expect(Date.now() - started).toBeLessThan(5000);
    release();
    await gate;
    await mgr.close().catch(() => undefined);
  });
});

describe("memory search", () => {
  test("lexical search ranks hits and filters by tags/min_score", async () => {
    const ws = tmpWorkspace();
    await writeFile(ws, "memory/a.md", TAGGED(["Orion"], "Orion launch date"));
    await writeFile(ws, "memory/b.md", TAGGED(["Other"], "unrelated content"));
    const mgr = manager(ws);
    await mgr.start();
    const hit = await mgr.memorySearch({ query: "Orion launch" });
    expect(hit.ok).toBe(true);
    expect(hit.text).toContain("memory/a.md");
    expect(hit.text).not.toContain("memory/b.md");
    const tagged = await mgr.memorySearch({
      query: "Orion launch",
      tags: ["other"],
    });
    expect(tagged.text).toBe("No relevant memories found.");
    const empty = await mgr.memorySearch({ query: "  " });
    expect(empty).toEqual({ text: "Error: query cannot be empty", ok: false });
  });

  test("not started returns ReMe is not started", async () => {
    const mgr = manager(tmpWorkspace());
    const result = await mgr.memorySearch({ query: "x" });
    expect(result).toEqual({ text: "ReMe is not started.", ok: false });
  });
});

describe("tags", () => {
  test("list_tags counts canonical tags ordered by file_count desc", async () => {
    const ws = tmpWorkspace();
    await writeFile(ws, "memory/a.md", TAGGED(["赵六", "Orion"], "a body"));
    await writeFile(ws, "memory/b.md", TAGGED(["赵六"], "b body"));
    await writeFile(ws, "digest/c.md", TAGGED(["other"], "c body"));
    const mgr = manager(ws);
    await mgr.start();
    const response = await mgr.runAction("list_tags", {
      page: 1,
      page_size: 50,
      order_by: "file_count",
      order: "desc",
    });
    expect(response?.success).toBe(true);
    const answer = response!.answer as {
      total_tags: number;
      items: Array<[string, number]>;
    };
    expect(answer.total_tags).toBe(3);
    expect(answer.items[0]).toEqual(["赵六", 2]);
  });

  test("list_tag_files paginates by mtime desc and maps locations", async () => {
    const ws = tmpWorkspace();
    await writeFile(ws, "memory/old.md", TAGGED(["赵六"], "old"), 1000);
    await writeFile(
      ws,
      "resources/new.md",
      TAGGED(["赵六", "Orion"], "new"),
      3000,
    );
    await writeFile(ws, "digest/mid.md", TAGGED(["赵六"], "mid"), 2000);
    const mgr = manager(ws);
    await mgr.start();
    const first = await mgr.runAction("list_tag_files", {
      tag: " 赵六 ",
      page: 1,
      page_size: 2,
    });
    const firstAnswer = first!.answer as {
      tag: string;
      total_files: number;
      items: Array<Record<string, unknown>>;
    };
    expect(firstAnswer.tag).toBe("赵六");
    expect(firstAnswer.total_files).toBe(3);
    expect(firstAnswer.items.map((i) => i["path"])).toEqual([
      "resources/new.md",
      "digest/mid.md",
    ]);
    expect(firstAnswer.items[0]!["source"]).toBe("workspace");
    expect(firstAnswer.items[1]!["source"]).toBe("digest");
    expect(firstAnswer.items[0]!["memory_tags"]).toEqual(["赵六", "orion"]);
    const second = await mgr.runAction("list_tag_files", {
      tag: "赵六",
      page: 2,
      page_size: 2,
    });
    const secondAnswer = second!.answer as {
      items: Array<Record<string, unknown>>;
    };
    expect(secondAnswer.items[0]!["path"]).toBe("memory/old.md");
    expect(secondAnswer.items[0]!["source"]).toBe("daily");
    expect(secondAnswer.items[0]!["relative_path"]).toBe("old.md");
  });

  test("invalid tag queries are rejected", async () => {
    const mgr = manager(tmpWorkspace());
    await mgr.start();
    await expect(
      mgr.runAction("list_tag_files", { tag: " !!! " }),
    ).rejects.toThrow("Tag must contain a valid memory tag");
    await expect(
      mgr.runAction("list_tag_files", { tag: "x".repeat(193) }),
    ).rejects.toThrow("is too long");
    // casefold-expanding inputs are accepted (raw length within limit)
    const expanded = await mgr.runAction("list_tag_files", {
      tag: "ß".repeat(33),
    });
    expect(expanded?.success).toBe(true);
    expect((expanded!.answer as { tag: string }).tag).toBe("ss".repeat(33));
  });

  test("tools follow search and tag switches", async () => {
    const mgr = manager(tmpWorkspace(), {
      running: {
        reme_light_memory_config: {
          memory_search_enabled: true,
          auto_memory_generate_tags: true,
        },
      },
    });
    expect(mgr.isMemorySearchEnabled()).toBe(true);
    expect(mgr.listTagsToolEnabled()).toBe(true);
    const noTags = manager(tmpWorkspace(), {
      running: {
        reme_light_memory_config: { auto_memory_generate_tags: false },
      },
    });
    expect(noTags.listTagsToolEnabled()).toBe(false);
  });
});

describe("graph and status actions", () => {
  test("graph snapshot links wikilinks and adds unresolved nodes", async () => {
    const ws = tmpWorkspace();
    await writeFile(ws, "memory/a.md", TAGGED([], "see [[b]] and [[missing]]"));
    await writeFile(ws, "memory/b.md", TAGGED([], "target"));
    const mgr = manager(ws);
    await mgr.start();
    const response = await mgr.runAction("graph_snapshot");
    const answer = response!.answer as {
      version: number;
      nodes: Array<Record<string, unknown>>;
      edges: Array<Record<string, unknown>>;
    };
    expect(answer.version).toBe(1);
    const indexed = answer.nodes.filter((n) => n["indexed"] === true);
    expect(indexed.map((n) => n["path"])).toContain("memory/b.md");
    expect(answer.edges).toContainEqual(
      expect.objectContaining({ source: "memory/a.md", target: "memory/b.md" }),
    );
    expect(
      answer.nodes.some(
        (n) => n["path"] === "missing" && n["indexed"] === false,
      ),
    ).toBe(true);
    expect(answer.nodes.some((n) => n["virtual"] === true)).toBe(true);
  });

  test("status action carries components and rss", async () => {
    const mgr = manager(tmpWorkspace());
    await mgr.start();
    const response = await mgr.runAction("status");
    expect(response?.success).toBe(true);
    const memory = (response!.metadata as Record<string, unknown>)[
      "status"
    ] as Record<string, unknown>;
    const inner = memory["memory"] as Record<string, unknown>;
    expect(inner["components"]).toBeDefined();
    expect(typeof inner["process_rss"]).toBe("string");
  });

  test("unavailable LLM actions report failure, auto_memory persists", async () => {
    const ws = tmpWorkspace();
    const mgr = manager(ws);
    await mgr.start();
    const dream = await mgr.runAction("auto_dream", {});
    expect(dream?.success).toBe(false);
    const persisted = await mgr.runAction("auto_memory", {
      messages: [
        {
          id: "m1",
          role: "user",
          content: [{ type: "text", text: "fact one" }],
        },
      ],
      session_id: "s1",
    });
    expect(persisted?.success).toBe(true);
  });

  test("unknown action and bad kwargs are rejected", async () => {
    const mgr = manager(tmpWorkspace());
    await mgr.start();
    await expect(mgr.runAction("nope")).rejects.toThrow(
      "Unknown or unavailable memory action: nope",
    );
    for (const action of ["daily_paper", "auto_fin"])
      await expect(mgr.runAction(action)).rejects.toThrow(
        `Unknown or unavailable memory action: ${action}`,
      );
    await expect(mgr.runAction("search", {})).rejects.toThrow(
      /required property/,
    );
  });
});

describe("backends", () => {
  test("resolveMemoryBackend normalizes case and defaults", () => {
    expect(resolveMemoryBackend({})).toBe("remelight");
    expect(
      resolveMemoryBackend({ running: { memory_manager_backend: " NONE " } }),
    ).toBe("none");
    expect(
      resolveMemoryBackend({
        running: { memory_manager_backend: "ReMeLight" },
      }),
    ).toBe("remelight");
  });

  test("noop manager disables tools and prompt", async () => {
    const noop = new NoopMemoryManager({
      agentId: "a",
      workspaceDir: tmpWorkspace(),
      profile: {},
      tokenEstimateDivisor: 4,
    });
    await noop.start();
    expect(noop.enabled).toBe(false);
    expect(noop.isMemorySearchEnabled()).toBe(false);
    expect(noop.contributesMemoryMiddleware()).toBe(false);
    expect(noop.getMemoryPrompt()).toBe("");
    await expect(noop.memorySearch({ query: "x" })).rejects.toThrow(
      "Memory manager is disabled",
    );
    expect(await noop.autoMemory([], {})).toBe("");
  });

  test("unknown backend throws with Python message", () => {
    expect(() =>
      createMemoryManager({
        backend: "bogus",
        deps: {
          agentId: "a",
          workspaceDir: tmpWorkspace(),
          profile: {},
          tokenEstimateDivisor: 4,
        },
      }),
    ).toThrow(MemoryBackendUnavailableError);
    try {
      createMemoryManager({
        backend: "bogus",
        deps: {
          agentId: "a",
          workspaceDir: tmpWorkspace(),
          profile: {},
          tokenEstimateDivisor: 4,
        },
      });
    } catch (err) {
      expect((err as Error).message).toBe(
        "Memory backend 'bogus' is unavailable (plugin_not_installed)",
      );
    }
  });
});
