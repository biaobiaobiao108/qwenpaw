import { afterEach, expect, test } from "bun:test";
import {
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { textMsg } from "../../agentscope/message.ts";
import {
  ReMeLightMemoryManager,
  NO_RELEVANT_MEMORIES,
  type MemoryManagerDeps,
} from "./memory-manager.ts";
import { channelScope, localDate } from "./memory-notes.ts";

const dirs: string[] = [];
const managers = new Set<ReMeLightMemoryManager>();
afterEach(async () => {
  for (const m of managers) await m.close();
  managers.clear();
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
function workspace() {
  const dir = mkdtempSync(join(tmpdir(), "qp-memory-runtime-"));
  dirs.push(dir);
  return dir;
}
async function start(
  workspaceDir: string,
  config: Record<string, unknown> = {},
  summarize?: MemoryManagerDeps["summarize"],
) {
  const m = new ReMeLightMemoryManager({
    workspaceDir,
    agentId: "default",
    profile: { running: { reme_light_memory_config: config } },
    tokenEstimateDivisor: 4,
    timezone: "Asia/Shanghai",
    summarize,
  });
  managers.add(m);
  await m.start();
  return m;
}
const session = { session_id: "s" };
const message = textMsg("user", "我最喜欢喝乌龙茶");
const fact = (value: string) =>
  JSON.stringify([{ key: "饮品偏好", fact: value, tags: ["饮品"] }]);
test("Chinese partial queries, fragments, file refresh, scope and recall budget", async () => {
  const ws = workspace();
  const file = ws + "/memory/day.md";
  await Bun.write(file, "我最喜欢喝乌龙茶\n\n不相关的段落");
  await Bun.write(ws + "/skills/private/SKILL.md", "乌龙茶");
  await Bun.write(ws + "/MEMORY.md", "核心记忆");
  symlinkSync(ws + "/skills", ws + "/memory/link");
  const m = await start(ws, { auto_memory_search_config: { enabled: true } });
  const hits = await m.memorySearch({ query: "乌龙茶" });
  expect(hits.text).toContain("day.md:1");
  expect(hits.text).not.toMatch(/不相关|SKILL/);
  expect(
    (
      await m.autoMemorySearch({
        messages: [textMsg("user", "我喜欢喝什么茶？")],
      })
    )?.text,
  ).toContain("乌龙茶");
  expect((await m.memorySearch({ query: "核心" })).text).toContain("MEMORY.md");
  await Bun.write(file, "红茶".repeat(9000));
  expect(
    (await m.memorySearch({ query: "红茶", maxResults: 30 })).text.length,
  ).toBeLessThanOrEqual(6000);
  unlinkSync(file);
  expect((await m.memorySearch({ query: "红茶" })).text).toBe(
    NO_RELEVANT_MEMORIES,
  );
});
test("model facts replace corrections, deduplicate links, honor directories, tags, timezone and dream", async () => {
  const ws = workspace();
  let output = fact("偏爱乌龙茶");
  const m = await start(
    ws,
    {
      daily_dir: "journal",
      digest_dir: "notes",
      auto_memory_generate_tags: true,
    },
    async () => output,
  );
  const date = localDate("Asia/Shanghai", new Date("2026-12-23T16:10:00Z"));
  expect(date).toBe("2026-12-24");
  await m.autoMemory([message], { ...session, date });
  expect(
    (await m.memorySearch({ query: "乌龙茶", tags: ["饮品"] })).text,
  ).toContain("偏爱乌龙茶");
  output = fact("改喝咖啡");
  await m.autoMemory([message], { ...session, date });
  await m.autoMemory([message], { ...session, date });
  expect(readdirSync(ws + "/notes/facts")).toHaveLength(1);
  const journal = await Bun.file(ws + "/journal/" + date + ".md").text();
  expect(journal.match(/\[\[/g)).toHaveLength(1);
  expect(journal).not.toContain("user:");
  expect((await m.memorySearch({ query: "乌龙茶" })).text).toBe(
    NO_RELEVANT_MEMORIES,
  );
  expect((await m.memorySearch({ query: "咖啡" })).text).toContain("改喝咖啡");
  output = "整理结果";
  expect((await m.runAction("auto_dream", { date }))?.success).toBe(true);
  expect(
    await Bun.file(ws + "/notes/auto_dream/" + date + ".md").text(),
  ).toContain(output);
  const status = await m.runAction("status");
  expect(JSON.stringify(status)).not.toContain('"estimated_bytes":0');
});
test("different channel sessions and console cannot recall each other's automatic notes", async () => {
  const m = await start(workspace(), {}, async () => fact("偏爱乌龙茶"));
  const scope = channelScope("wechat", "alice", "s");
  await m.autoMemory([message], { ...session, scope });
  expect((await m.memorySearch({ scope, query: "乌龙茶" })).text).toContain(
    "偏爱乌龙茶",
  );
  for (const other of [
    "",
    channelScope("wechat", "bob", "s"),
    channelScope("wechat", "alice", "s2"),
  ])
    expect((await m.memorySearch({ query: "乌龙茶", scope: other })).text).toBe(
      NO_RELEVANT_MEMORIES,
    );
});
test("failed queued extraction survives restart without transcript fallback and successful replay clears pending work", async () => {
  const ws = workspace();
  const m = await start(ws, {}, async () => "malformed");
  m.submitAutoMemory({ messages: [message], sessionId: "session" });
  await m.close();
  managers.delete(m);
  expect(m.listAutoMemoryTasks()[0]?.status).toBe("failed");
  expect(readdirSync(ws)).toEqual(["mem_metadata"]);
  const next = await start(ws, {}, async () => fact("偏爱乌龙茶"));
  await next.close();
  managers.delete(next);
  expect(next.listAutoMemoryTasks()[0]?.status).toBe("completed");
  const reopened = await start(ws);
  expect(reopened.listAutoMemoryTasks()).toHaveLength(0);
  expect((await reopened.memorySearch({ query: "乌龙茶" })).text).toContain(
    "偏爱乌龙茶",
  );
});
test("embedding index persists, reranker reorders, failed rebuild reports failure", async () => {
  const ws = workspace();
  let calls = 0;
  let fail = false;
  const service = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (fail) return new Response(null, { status: 503 });
      const data = await req.json();
      if (new URL(req.url).pathname === "/rerank")
        return Response.json({
          results: data.documents.map((text: string, index: number) => ({
            index,
            relevance_score: text === "红茶" ? 1 : 0,
          })),
        });
      calls += data.input.length;
      return Response.json({
        data: data.input.map((_: string, index: number) => ({
          index,
          embedding: [1, 0],
        })),
      });
    },
  });
  try {
    await Bun.write(ws + "/digest/drinks.md", "红茶\n\n咖啡");
    const base_url = service.url.origin;
    const config = {
      embedding_model_config: { model_name: "embed", base_url, dimensions: 2 },
      reranker_config: { model_name: "rank", base_url, enabled: true },
    };
    const m = await start(ws, config);
    expect(
      (await m.runAction("reindex", { scope: "embedding" }))?.success,
    ).toBe(true);
    expect(calls).toBe(2);
    for (const scope of ["bm25", "tag"])
      expect((await m.runAction("reindex", { scope }))?.success).toBe(true);

    const result = await m.memorySearch({ query: "饮品", maxResults: 1 });
    expect(result.text).toContain("红茶");
    expect(calls).toBe(3);
    fail = true;
    expect(
      (await m.runAction("reindex", { scope: "embedding" }))?.success,
    ).toBe(false);
    expect((await m.memorySearch({ query: "咖啡" })).text).toContain("咖啡");
  } finally {
    await service.stop(true);
  }
});

test("pinned corrections require review, reject stale edits and suppress replay after restart", async () => {
  const ws = workspace();
  let output = fact("偏爱乌龙茶");
  const m = await start(ws, {}, async () => output);
  await m.autoMemory([message], session);
  const first = (await m.listFacts())[0]!;
  await m.changeFact({ ...first, action: "edit", pinned: true });
  output = JSON.stringify([
    { key: "茶饮", fact: "改喝咖啡", target: first.id, decision: "replace" },
  ]);
  await m.autoMemory([textMsg("user", "改喝咖啡")], session);
  const pending = (await m.listFacts())[0]!;
  expect(pending.pending).toBe("改喝咖啡");
  expect((await m.memorySearch({ query: "咖啡" })).text).toBe(
    NO_RELEVANT_MEMORIES,
  );
  await expect(
    m.changeFact({ ...first, action: "keep" }),
  ).rejects.toMatchObject({ status: 409 });
  await m.changeFact({ ...pending, action: "accept" });
  const accepted = (await m.listFacts())[0]!;
  expect(accepted.fact).toBe("改喝咖啡");
  await m.changeFact({ ...accepted, action: "forget" });
  await m.close();
  managers.delete(m);
  const restarted = await start(ws, {}, async () => fact("偏爱乌龙茶"));
  await restarted.autoMemory([message], session);
  expect(await restarted.listFacts()).toHaveLength(0);
  expect((await restarted.memorySearch({ query: "咖啡" })).text).toBe(
    NO_RELEVANT_MEMORIES,
  );
});

test("distinct confirmations promote facts, links are reciprocal and expiry excludes recall", async () => {
  let output = fact("偏爱乌龙茶");
  const m = await start(workspace(), {}, async () => output);
  for (let i = 0; i < 3; i++) await m.autoMemory([message], session);
  const first = (await m.listFacts())[0]!;
  expect(first.confirmations).toBe(1);
  for (const t of ["还是乌龙茶", "依旧喜欢乌龙茶"])
    await m.autoMemory([textMsg("user", t)], session);
  expect((await m.listFacts())[0]?.status).toBe("longTerm");
  output = JSON.stringify([
    { key: "店铺", fact: "常去春风茶馆", related: [first.id] },
  ]);
  await m.autoMemory([message], session);
  const items = await m.listFacts();
  expect(items.every((item) => item.related.length === 1)).toBe(true);
  const shop = items.find((item) => item.key === "店铺")!;
  await m.changeFact({ ...shop, action: "edit", expires: "2000-01-01" });
  expect((await m.memorySearch({ query: "春风" })).text).not.toContain(
    "春风茶馆",
  );
  expect((await m.listFacts()).every((item) => !item.related.length)).toBe(
    true,
  );
});

test("ambiguous updates stay out of follow-up recall until reviewed", async () => {
  let output = fact("偏爱乌龙茶");
  const m = await start(
    workspace(),
    { auto_memory_search_config: { enabled: true } },
    async () => output,
  );
  await m.autoMemory([message], session);
  output = JSON.stringify([
    { key: "饮品偏好", fact: "可能偏爱咖啡", decision: "conflict" },
  ]);
  await m.autoMemory([textMsg("user", "可能改喝咖啡")], session);
  const recall = await m.autoMemorySearch({
    session: "s",
    messages: [message, textMsg("user", "那上次呢？")],
  });
  expect(recall?.text).toContain("乌龙茶");
  expect(recall?.text).not.toContain("咖啡");
  const item = (await m.listFacts())[0]!;
  expect(item.recalls[0]?.reason).toContain("context");
  expect(item.pending).toContain("咖啡");
  await m.changeFact({ ...item, action: "keep" });
  expect((await m.listFacts())[0]?.pending).toBe("");
});

test("retention previews protect edits, pinning, long-term and pending facts across restarts", async () => {
  const ws = workspace();
  const old = { ...session, date: "2001-01-01" };
  let result = JSON.stringify(
    ["discard", "pinned", "manual", "pending", "durable", "external"].map(
      (key) => ({
        key,
        fact: key + " test",
        importance: key === "durable" ? 4 : 2,
      }),
    ),
  );
  const m = await start(ws, {}, async () => result);
  await m.autoMemory([message], old);
  const facts = await m.listFacts();
  for (const f of facts.filter((f) => ["pinned", "manual"].includes(f.key)))
    await m.changeFact({
      ...f,
      action: "edit",
      pinned: f.key === "pinned",
      fact: f.key === "manual" ? "corrected" : f.fact,
      expires: "2001-01-02",
    });
  result = JSON.stringify([
    { key: "pending", fact: "possible", decision: "conflict" },
  ]);
  await m.autoMemory([message], old);
  result = "Generated summary";
  await m.runAction("auto_dream", { date: old.date });
  const preview = await m.manageStorage();
  expect(preview.count).toBe(4);
  expect(preview.reclaim).toBeGreaterThan(0);
  for (const file of readdirSync(ws + "/digest/facts")) {
    const path = ws + "/digest/facts/" + file;
    const body = await Bun.file(path).text();
    if (body.includes("external test"))
      await Bun.write(path, body + "user content");
  }
  await expect(
    m.manageStorage({ action: "clean", token: preview.token }),
  ).rejects.toMatchObject({ status: 409 });
  await m.manageStorage({
    action: "save",
    ...preview.policy,
    enabled: false,
    warningMiB: 1,
  });
  await m.close();
  managers.delete(m);
  const r = await start(ws);
  expect((await r.manageStorage({ action: "scheduled" })).removed).toBe(0);
  const updated = await r.manageStorage();
  expect(updated.policy.enabled).toBe(false);
  expect(updated.count).toBe(3);
  const clean = await r.manageStorage({
    action: "clean",
    token: updated.token,
  });
  expect(clean.removed).toBe(3);
  expect(clean.review).toBe(1);
  expect((await r.listFacts()).map((f) => f.key).sort()).toEqual([
    "durable",
    "external",
    "manual",
    "pending",
    "pinned",
  ]);
  expect((await r.manageStorage()).count).toBe(0);
  expect(await Bun.file(ws + "/memory/2001-01-01.md").exists()).toBe(false);
  expect(await Bun.file(ws + "/digest/auto_dream/2001-01-01.md").exists()).toBe(
    false,
  );
});

test("scheduled retention respects calendar boundaries, channel scopes and edited journals", async () => {
  const ws = workspace();
  const m = await start(ws, {}, async () =>
    JSON.stringify([{ key: "item", fact: "short lived", importance: 1 }]),
  );
  const today = Date.parse(localDate("Asia/Shanghai"));
  const ago = (n: number) =>
    new Date(today - n * 86400000).toISOString().slice(0, 10);
  const scope = channelScope("qq", "u", "s");
  await m.autoMemory([message], { ...session, date: ago(59) });
  await m.autoMemory([message], { ...session, date: ago(90), scope });
  const journal = ws + "/memory/channels/" + scope + "/" + ago(90) + ".md";
  await Bun.write(journal, (await Bun.file(journal).text()) + "personal notes");
  expect((await m.manageStorage({ action: "scheduled" })).removed).toBe(1);
  expect((await m.listFacts())[0]?.channel).toBe(false);
  expect(await Bun.file(journal).text()).toContain("personal notes");
  const { policy } = await m.manageStorage();
  await expect(
    m.manageStorage({ ...policy, action: "save", graceDays: -1 }),
  ).rejects.toMatchObject({ status: 422 });
  await m.manageStorage({ ...policy, action: "save", graceDays: 29 });
  expect((await m.manageStorage({ action: "scheduled" })).removed).toBe(1);
  expect(await m.listFacts()).toHaveLength(0);
  expect(
    await Bun.file(ws + "/memory/" + ago(59) + ".md").text(),
  ).not.toContain("[[");
});

test("capacity warning fires once per threshold crossing without purging manual content", async () => {
  const ws = workspace();
  const notices: string[] = [];
  const m = new ReMeLightMemoryManager({
    workspaceDir: ws,
    agentId: "default",
    profile: { running: {} },
    tokenEstimateDivisor: 4,
    timezone: "Asia/Shanghai",
    notify: (action) => notices.push(action),
  });
  managers.add(m);
  await m.start();
  const { policy } = await m.manageStorage();
  await m.manageStorage({ ...policy, action: "save", warningMiB: 1 });
  const file = ws + "/memory/2000-01-01.md";
  await Bun.write(file, "personal notes" + " ".repeat(1048576));
  expect((await m.manageStorage({ action: "scheduled" })).warning).toBe(true);
  await m.manageStorage({ action: "scheduled" });
  expect(notices).toEqual(["memory_storage"]);
  expect(await Bun.file(file).exists()).toBe(true);
  await Bun.write(file, "personal notes");
  expect((await m.manageStorage({ action: "scheduled" })).warning).toBe(false);
  await Bun.write(file, "personal notes" + " ".repeat(1048576));
  await m.manageStorage({ action: "scheduled" });
  expect(notices).toEqual(["memory_storage", "memory_storage"]);
});

test("corrupt stored retention policy falls back to defaults and can be saved again", async () => {
  const ws = workspace();
  const m = await start(ws, {}, async () => fact("偏爱乌龙茶"));
  await m.autoMemory([message], session);
  const db = (
    m as unknown as {
      index: {
        db: { query(sql: string): { run(...args: unknown[]): unknown } };
      };
    }
  ).index.db;
  db.query("UPDATE retention SET policy=?,checks=? WHERE id=1").run(
    JSON.stringify({ enabled: "yes" }),
    "not-json{{",
  );
  const stats = await m.manageStorage();
  expect(stats.policy).toEqual({
    enabled: true,
    graceDays: 30,
    journalDays: 90,
    digestDays: 365,
    reviewDays: 90,
    warningMiB: 1024,
  });
  expect(await m.listFacts()).toHaveLength(1);
  await m.manageStorage({ ...stats.policy, action: "save", graceDays: 31 });
  expect((await m.manageStorage()).policy.graceDays).toBe(31);
});

test("corrupt pending rows are dropped on restart and valid rows still recover", async () => {
  const ws = workspace();
  const first = await start(ws, {}, async () => fact("偏爱乌龙茶"));
  const db = (
    first as unknown as {
      index: {
        db: { query(sql: string): { run(...args: unknown[]): unknown } };
      };
    }
  ).index.db;
  const insert = db.query("INSERT INTO pending(payload) VALUES(?)");
  insert.run("not-json{{");
  insert.run(JSON.stringify({ messages: {} }));
  insert.run(
    JSON.stringify({
      messages: [
        {
          id: "m1",
          role: "user",
          content: [{ type: "text", text: "我最喜欢喝乌龙茶" }],
        },
      ],
      kwargs: {
        session_id: "session",
        date: "2026-12-24",
        queuedAt: "2026-12-24T00:00:00.000Z",
      },
    }),
  );
  await first.close();
  managers.delete(first);
  const next = await start(ws, {}, async () => fact("偏爱乌龙茶"));
  await next.close();
  managers.delete(next);
  expect(next.listAutoMemoryTasks()[0]?.status).toBe("completed");
  const reopened = await start(ws);
  expect((await reopened.memorySearch({ query: "乌龙茶" })).text).toContain(
    "偏爱乌龙茶",
  );
});
