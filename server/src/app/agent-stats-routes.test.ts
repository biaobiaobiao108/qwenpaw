import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeTranscriptDb } from "../chats/store.ts";
import { TokenUsageStore } from "../token-usage/store.ts";
import { createFetchHandler } from "./server.ts";
async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "qp-stats-"));
  const workspace = join(dir, "workspaces", "default");
  mkdirSync(workspace, { recursive: true });
  await Bun.write(
    join(dir, "config.json"),
    JSON.stringify({
      agents: {
        active_agent: "default",
        profiles: {
          default: { id: "default", workspace_dir: workspace },
        },
      },
    }),
  );
  await Bun.write(
    join(workspace, "agent.json"),
    JSON.stringify({ id: "default", name: "Main", backend: "qwenpaw" }),
  );
  await Bun.write(
    join(workspace, "chats.json"),
    JSON.stringify({
      version: 1,
      chats: [
        {
          id: "chat-1",
          storage_id: "stored1",
          name: "A",
          session_id: "console:u1",
          user_id: "u1",
          channel: "console",
          created_at: "2026-01-01T08:00:00+00:00",
          updated_at: "2026-01-01T08:00:00+00:00",
          meta: {},
          status: "idle",
          pinned: false,
          archived_at: null,
          source: "chat",
          group_id: "default",
        },
        {
          id: "chat-2",
          storage_id: "stored2",
          name: "B",
          session_id: "console:u1",
          user_id: "u1",
          channel: "console",
          created_at: "2026-02-15T08:00:00+00:00",
          updated_at: "2026-02-15T08:00:00+00:00",
          meta: {},
          status: "idle",
          pinned: false,
          archived_at: null,
          source: "chat",
          group_id: "default",
        },
      ],
      groups: [],
    }),
  );
  seedWorkspace(workspace);
  const tokenUsageStore = new TokenUsageStore(join(dir, "token_usage.json"));
  tokenUsageStore.recordUsage("openai", "gpt-x", 100, 40, {
    date: new Date(2026, 0, 1, 12),
    agentId: "default",
  });
  tokenUsageStore.recordUsage("openai", "gpt-x", 50, 10, {
    date: new Date(2026, 0, 2, 12),
    agentId: "default",
  });
  await tokenUsageStore.flush();
  const handler = createFetchHandler({
    health: { startupReady: true, startedAt: 0, listLoadedAgents: () => [] },
    workingDir: dir,
    tokenUsageStore,
  });
  return { dir, workspace, handler, tokenUsageStore };
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonObj = Record<string, any>;
const call = (
  handler: ReturnType<typeof createFetchHandler>,
  path: string,
  init?: RequestInit,
) => handler(new Request("http://localhost" + path, init));
function seedWorkspace(workspace: string): void {
  const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
  const catalog = new Database(join(workspace, "transcript_catalog.db"));
  catalog.exec(
    "CREATE TABLE IF NOT EXISTS transcript_files (storage_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, user_id TEXT NOT NULL, channel TEXT NOT NULL, UNIQUE(channel, user_id, session_id))",
  );
  catalog
    .query(
      "INSERT INTO transcript_files(storage_id, session_id, user_id, channel) VALUES ('stored1', 'console:u1', 'u1', 'console')",
    )
    .run();
  catalog.close();
  const db = initializeTranscriptDb(
    join(workspace, "transcripts", "stored1.db"),
  );
  db.query(
    "INSERT INTO transcript_sessions(session_id, storage_id, user_id, channel, next_turn_seq) VALUES ('console:u1', 'stored1', 'u1', 'console', 3)",
  ).run();
  db.query(
    "INSERT INTO transcript_turns(session_id, turn_seq, turn_id, status, created_at, finished_at) VALUES ('console:u1', 1, 'turn-1', 'completed', '2026-01-01T00:00:00+00:00', '2026-01-01T00:00:05+00:00')",
  ).run();
  db.query(
    "INSERT INTO transcript_turns(session_id, turn_seq, turn_id, status, created_at, finished_at) VALUES ('console:u1', 2, 'turn-2', 'completed', '2026-01-02T00:00:00+00:00', '2026-01-02T00:00:05+00:00')",
  ).run();
  const message = (
    turnId: string,
    messageId: string,
    ordinal: number,
    role: string,
    createdAt: string,
    extra: Record<string, unknown>,
    blocks: Array<Record<string, unknown>>,
  ) => {
    const envelope = JSON.stringify({
      id: messageId,
      type: "message",
      role,
      status: "completed",
      metadata: { timestamp: createdAt },
      ...extra,
    });
    db.query(
      "INSERT INTO transcript_messages(session_id, turn_id, message_id, ordinal, role, envelope_json, created_at, finished_at) VALUES ('console:u1', ?, ?, ?, ?, ?, ?, ?)",
    ).run(turnId, messageId, ordinal, role, envelope, createdAt, createdAt);
    blocks.forEach((block, i) => {
      const payload = JSON.stringify(block);
      db.query(
        "INSERT INTO transcript_blocks(session_id, message_id, block_id, ordinal, kind, content_hash, payload_json, byte_length, version) VALUES ('console:u1', ?, ?, ?, ?, ?, ?, ?, 1)",
      ).run(
        messageId,
        messageId + "-b" + i,
        i,
        String(block.type),
        "h-" + messageId + "-" + i,
        payload,
        Buffer.byteLength(payload, "utf8"),
      );
    });
  };
  message("turn-1", "m1", 0, "user", "2026-01-01T00:00:00+00:00", {}, [
    { type: "text", text: "hi" },
  ]);
  message(
    "turn-1",
    "m2",
    1,
    "assistant",
    "2026-01-01T00:00:03+00:00",
    {
      metadata: {
        timestamp: "2026-01-01T00:00:03+00:00",
        qwenpaw_turn_usage: {
          usage: {
            prompt_tokens: 1000,
            completion_tokens: 200,
            cache_observed: true,
            cache_read_tokens: 600,
            cache_eligible_input_tokens: 1000,
          },
        },
      },
    },
    [
      { type: "text", text: "answer" },
      { type: "tool_use", id: "t1", name: "lookup", input: {} },
    ],
  );
  message("turn-2", "m3", 0, "user", "2026-01-02T00:00:00+00:00", {}, [
    { type: "text", text: "again" },
  ]);
  message(
    "turn-2",
    "m4",
    1,
    "assistant",
    "2026-01-02T00:00:02+00:00",
    {
      type: "plugin_call",
      metadata: {
        timestamp: "2026-01-02T00:00:02+00:00",
        qwenpaw_turn_usage: {
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        },
      },
    },
    [{ type: "text", text: "done" }],
  );
  db.close();
}
describe("agent stats summary", () => {
  test("counts messages, tools, turn usage and token overlay", async () => {
    const s = await setup();
    const res = await call(
      s.handler,
      "/api/agent-stats?start_date=2026-01-01&end_date=2026-01-02",
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as JsonObj;
    expect(body.start_date).toBe("2026-01-01");
    expect(body.end_date).toBe("2026-01-02");
    expect(body.total_user_messages).toBe(2);
    expect(body.total_assistant_messages).toBe(2);
    expect(body.total_messages).toBe(4);
    expect(body.total_active_sessions).toBe(1);
    expect(body.total_tool_calls).toBe(2);
    expect(body.agent_prompt_tokens).toBe(1010);
    expect(body.agent_completion_tokens).toBe(205);
    expect(body.agent_llm_calls).toBe(2);
    expect(body.agent_cache_read_tokens).toBe(600);
    expect(body.agent_cache_eligible_input_tokens).toBe(1000);
    expect(body.agent_cache_hit_rate).toBe(60);
    expect(body.total_prompt_tokens).toBe(150);
    expect(body.total_completion_tokens).toBe(50);
    expect(body.total_llm_calls).toBe(2);
    expect(body.by_date.length).toBe(2);
    const day1 = body.by_date[0];
    expect(day1.chats).toBe(1);
    expect(day1.active_sessions).toBe(1);
    expect(day1.user_messages).toBe(1);
    expect(day1.assistant_messages).toBe(1);
    expect(day1.tool_calls).toBe(1);
    expect(day1.prompt_tokens).toBe(100);
    expect(day1.llm_calls).toBe(1);
    expect(day1.agent_prompt_tokens).toBe(1000);
    expect(day1.agent_cache_read_tokens).toBe(600);
    const day2 = body.by_date[1];
    expect(day2.chats).toBe(0);
    expect(day2.tool_calls).toBe(1);
    expect(day2.prompt_tokens).toBe(50);
    expect(body.channel_stats).toEqual([
      {
        channel: "console",
        session_count: 1,
        user_messages: 2,
        assistant_messages: 2,
        total_messages: 4,
      },
    ]);
  });
  test("reversed range swaps, invalid falls back to defaults", async () => {
    const s = await setup();
    const swapped = (await (
      await call(
        s.handler,
        "/api/agent-stats?start_date=2026-01-02&end_date=2026-01-01",
      )
    ).json()) as JsonObj;
    expect(swapped.start_date).toBe("2026-01-01");
    expect(swapped.end_date).toBe("2026-01-02");
    const fallback = (await (
      await call(
        s.handler,
        "/api/agent-stats?start_date=junk&end_date=2026-01-02",
      )
    ).json()) as JsonObj;
    expect(fallback.end_date).toBe("2026-01-02");
    expect(fallback.by_date.length).toBe(31);
    expect(fallback.by_date[0].date).toBe("2025-12-03");
  });
  test("empty range has zeroed days", async () => {
    const s = await setup();
    const body = (await (
      await call(
        s.handler,
        "/api/agent-stats?start_date=2027-01-01&end_date=2027-01-03",
      )
    ).json()) as JsonObj;
    expect(body.by_date.map((d: JsonObj) => d.date)).toEqual([
      "2027-01-01",
      "2027-01-02",
      "2027-01-03",
    ]);
    expect(body.total_messages).toBe(0);
    expect(body.agent_cache_hit_rate).toBeNull();
    expect(body.channel_stats).toEqual([]);
  });
});
describe("global llm tool trend", () => {
  test("sums agent llm calls and tool calls without overlay", async () => {
    const s = await setup();
    const other = join(s.dir, "workspaces", "other");
    mkdirSync(other, { recursive: true });
    writeFileSync(
      join(other, "agent.json"),
      JSON.stringify({ id: "other", backend: "qwenpaw" }),
    );
    const cfg = JSON.parse(
      await Bun.file(join(s.dir, "config.json")).text(),
    ) as JsonObj;
    cfg.agents.profiles.other = { id: "other", workspace_dir: other };
    await Bun.write(join(s.dir, "config.json"), JSON.stringify(cfg));
    const res = (await (
      await call(
        s.handler,
        "/api/agent-stats/llm-tool-trend?start_date=2026-01-01&end_date=2026-01-02",
      )
    ).json()) as Array<JsonObj>;
    expect(res).toEqual([
      { date: "2026-01-01", agent_llm_calls: 1, tool_calls: 1 },
      { date: "2026-01-02", agent_llm_calls: 1, tool_calls: 1 },
    ]);
  });
});
