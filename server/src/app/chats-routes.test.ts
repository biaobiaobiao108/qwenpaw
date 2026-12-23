import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeTranscriptDb } from "../chats/store.ts";
import type { TranscriptCatalog as TranscriptCatalogType } from "../chats/transcript-catalog.ts";
import type { SteerControl } from "../runtime/steer.ts";
import type { SteerIdentity } from "./chats-routes.ts";
import { createFetchHandler } from "./server.ts";
import { ChatsStore } from "../chats/store.ts";
import { markChannelChatFinished, registerChannelChat } from "./start.ts";
async function setup(
  withCatalog = false,
  opts: {
    steerControlFor?: (identity: SteerIdentity) => SteerControl | null;
    catalogs?: Map<string, TranscriptCatalogType>;
    chatStatusFor?: (
      agent: string,
      chat: string,
      session?: string,
    ) => "idle" | "running";
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "qp-chats-"));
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
  const { TranscriptCatalog } = await import("../chats/transcript-catalog.ts");
  const catalogs = opts.catalogs ?? new Map<string, TranscriptCatalogType>();
  const handler = createFetchHandler({
    health: { startupReady: true, startedAt: 0, listLoadedAgents: () => [] },
    workingDir: dir,
    ...(opts.chatStatusFor ? { chatStatusFor: opts.chatStatusFor } : {}),
    ...(withCatalog
      ? {
          transcriptCatalogFor: (_agentId: string, workspaceDir: string) => {
            let catalog = catalogs.get(workspaceDir);
            if (!catalog) {
              catalog = new TranscriptCatalog(workspaceDir);
              catalogs.set(workspaceDir, catalog);
            }
            return catalog;
          },
        }
      : {}),
    ...(opts.steerControlFor ? { steerControlFor: opts.steerControlFor } : {}),
  });
  return { dir, workspace, handler };
}
const call = (
  handler: ReturnType<typeof createFetchHandler>,
  path: string,
  init?: RequestInit,
) => handler(new Request("http://localhost" + path, init));
const send = (method: string, body?: unknown): RequestInit => ({
  method,
  headers: body === undefined ? {} : { "content-type": "application/json" },
  body: body === undefined ? undefined : JSON.stringify(body),
});
type Setup = Awaited<ReturnType<typeof setup>>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonObj = Record<string, any>;
async function createChat(
  s: Setup,
  body: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const res = await call(
    s.handler,
    "/api/chats",
    send("POST", {
      session_id: "console:u1",
      user_id: "u1",
      channel: "console",
      name: "First",
      ...body,
    }),
  );
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}
function chatsDoc(workspace: string): JsonObj {
  return JSON.parse(
    readFileSync(join(workspace, "chats.json"), "utf8"),
  ) as JsonObj;
}
function seedTranscript(
  workspace: string,
  storageId: string,
  identity: { sessionId: string; userId: string; channel: string },
): void {
  const dbPath = join(workspace, "transcripts", storageId + ".db");
  const db = initializeTranscriptDb(dbPath);
  const insertTurn = (seq: number, turnId: string, created: string) => {
    db.query(
      "INSERT INTO transcript_turns(session_id, turn_seq, turn_id, status, created_at, finished_at) VALUES (?, ?, ?, 'completed', ?, ?)",
    ).run(identity.sessionId, seq, turnId, created, created);
  };
  const insertMessage = (
    turnId: string,
    messageId: string,
    ordinal: number,
    role: string,
    text: string,
    created: string,
    clientMessageId: string | null = null,
  ) => {
    const envelope = JSON.stringify({
      id: messageId,
      type: "message",
      role,
      status: "completed",
      metadata: { timestamp: created },
    });
    db.query(
      "INSERT INTO transcript_messages(session_id, turn_id, message_id, ordinal, role, envelope_json, client_message_id, created_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      identity.sessionId,
      turnId,
      messageId,
      ordinal,
      role,
      envelope,
      clientMessageId,
      created,
      created,
    );
    db.query(
      "INSERT INTO transcript_blocks(session_id, message_id, block_id, ordinal, kind, content_hash, payload_json, byte_length, version) VALUES (?, ?, ?, 0, 'text', ?, ?, ?, 1)",
    ).run(
      identity.sessionId,
      messageId,
      messageId + "-b0",
      "h-" + messageId,
      JSON.stringify({ type: "text", text }),
      Buffer.byteLength(text, "utf8"),
    );
  };
  db.query(
    "INSERT INTO transcript_sessions(session_id, storage_id, user_id, channel, next_turn_seq) VALUES (?, ?, ?, ?, 3)",
  ).run(identity.sessionId, storageId, identity.userId, identity.channel);
  insertTurn(1, "turn-1", "2026-01-01T00:00:00+00:00");
  insertMessage(
    "turn-1",
    "m-user-1",
    0,
    "user",
    "hello   world\nagain",
    "2026-01-01T00:00:00+00:00",
    "c-1",
  );
  insertMessage(
    "turn-1",
    "m-asst-1",
    1,
    "assistant",
    "hi there",
    "2026-01-01T00:00:01+00:00",
  );
  insertTurn(2, "turn-2", "2026-01-01T00:01:00+00:00");
  insertMessage(
    "turn-2",
    "m-user-2",
    0,
    "user",
    "second question",
    "2026-01-01T00:01:00+00:00",
  );
  insertMessage(
    "turn-2",
    "m-asst-2",
    1,
    "assistant",
    "second answer",
    "2026-01-01T00:01:01+00:00",
  );
  db.query(
    "INSERT INTO session_runtime(session_id, context_generation, state_json, current_usage_json, updated_at) VALUES (?, 4, '{}', ?, '2026-01-01T00:02:00+00:00')",
  ).run(identity.sessionId, JSON.stringify({ prompt_tokens: 42 }));
  db.close();
}
function seedCatalog(
  workspace: string,
  storageId: string,
  identity: { sessionId: string; userId: string; channel: string },
): void {
  const db = new Database(join(workspace, "transcript_catalog.db"));
  db.exec(
    "CREATE TABLE IF NOT EXISTS transcript_files (storage_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, user_id TEXT NOT NULL, channel TEXT NOT NULL, UNIQUE(channel, user_id, session_id))",
  );
  db.query(
    "INSERT INTO transcript_files(storage_id, session_id, user_id, channel) VALUES (?, ?, ?, ?)",
  ).run(storageId, identity.sessionId, identity.userId, identity.channel);
  db.close();
}
describe("chat CRUD", () => {
  test("create defaults, dedupes by session identity, lists filters", async () => {
    const s = await setup();
    const chat = await createChat(s);
    expect(typeof chat.id).toBe("string");
    expect(chat.storage_id).toBe(chat.id);
    expect(chat.group_id).toBe("default");
    expect(chat.archived).toBe(false);
    expect(chat.source).toBe("chat");
    const again = await createChat(s, { name: "Other" });
    expect(again.id).toBe(chat.id);
    const list = (await (
      await call(s.handler, "/api/chats?channel=console")
    ).json()) as Array<Record<string, unknown>>;
    expect(list.length).toBe(1);
    expect(list[0]?.status).toBe("idle");
    expect(
      (await (
        await call(s.handler, "/api/chats?channel=discord")
      ).json()) as unknown[],
    ).toEqual([]);
    const disk = chatsDoc(s.workspace);
    expect(disk.chats[0].name).toBe("First");
    expect(disk.groups.map((g: JsonObj) => g.id)).toEqual([
      "default",
      "cron",
      "subagents",
    ]);
  });
  test("update rename sets fork root, validates fields and group", async () => {
    const s = await setup();
    const chat = await createChat(s);
    const id = String(chat.id);
    const renamed = (await (
      await call(
        s.handler,
        "/api/chats/" + id,
        send("PUT", { name: "Renamed" }),
      )
    ).json()) as JsonObj;
    expect(renamed.name).toBe("Renamed");
    expect(renamed.fork_name_root_id).toBe(id);
    const badGroup = await call(
      s.handler,
      "/api/chats/" + id,
      send("PUT", { group_id: "nope" }),
    );
    expect(badGroup.status).toBe(400);
    const extra = await call(
      s.handler,
      "/api/chats/" + id,
      send("PUT", { session_id: "x" }),
    );
    expect(extra.status).toBe(422);
    const missing = await call(
      s.handler,
      "/api/chats/nope",
      send("PUT", { name: "x" }),
    );
    expect(missing.status).toBe(404);
    const longName = await call(
      s.handler,
      "/api/chats/" + id,
      send("PUT", { name: "x".repeat(600) }),
    );
    const longBody = (await longName.json()) as JsonObj;
    expect(longBody.name.length).toBe(500);
  });
  test("archive, batch archive failures, delete", async () => {
    const s = await setup();
    const chat = await createChat(s);
    const id = String(chat.id);
    const archived = (await (
      await call(s.handler, "/api/chats/" + id + "/archive", send("POST"))
    ).json()) as JsonObj;
    expect(archived.archived).toBe(true);
    expect(archived.archived_at).not.toBeNull();
    const active = (await (
      await call(s.handler, "/api/chats?archived=false")
    ).json()) as unknown[];
    expect(active).toEqual([]);
    const batch = (await (
      await call(
        s.handler,
        "/api/chats/actions/batch-unarchive",
        send("POST", { chat_ids: [id, "ghost"] }),
      )
    ).json()) as JsonObj;
    expect(batch.succeeded).toEqual([id]);
    expect(batch.failed[0].reason).toBe("not_found");
    expect(batch.failed[0].chat_id).toBe("ghost");
    const unarchived = (await (
      await call(s.handler, "/api/chats/" + id)
    ).json()) as JsonObj;
    expect(unarchived.messages).toEqual([]);
    const del = await call(s.handler, "/api/chats/" + id, send("DELETE"));
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({ deleted: true });
    expect((await call(s.handler, "/api/chats/" + id)).status).toBe(404);
    expect(
      (await call(s.handler, "/api/chats/ghost/archive", send("POST"))).status,
    ).toBe(404);
  });
  test("batch-delete removes specs and transcript files", async () => {
    const s = await setup();
    const chat = await createChat(s);
    const id = String(chat.id);
    seedCatalog(s.workspace, "stored1", {
      sessionId: "console:u1",
      userId: "u1",
      channel: "console",
    });
    seedTranscript(s.workspace, "stored1", {
      sessionId: "console:u1",
      userId: "u1",
      channel: "console",
    });
    const dbPath = join(s.workspace, "transcripts", "stored1.db");
    expect(existsSync(dbPath)).toBe(true);
    const res = await call(
      s.handler,
      "/api/chats/batch-delete",
      send("POST", [id]),
    );
    expect(await res.json()).toEqual({ deleted: true });
    expect(existsSync(dbPath)).toBe(false);
    const catalog = new Database(join(s.workspace, "transcript_catalog.db"));
    const row = catalog
      .query("SELECT storage_id FROM transcript_files")
      .get() as unknown;
    expect(row).toBeNull();
    catalog.close();
  });
});
describe("chat groups", () => {
  test("create, update, reorder rules, delete rehomes chats", async () => {
    const s = await setup();
    const chat = await createChat(s);
    const id = String(chat.id);
    const created = (await (
      await call(
        s.handler,
        "/api/chats/groups",
        send("POST", { name: " Work " }),
      )
    ).json()) as JsonObj;
    expect(created.name).toBe("Work");
    expect(created.kind).toBe("custom");
    expect(created.order).toBe(3);
    const moved = await call(
      s.handler,
      "/api/chats/" + id,
      send("PUT", { group_id: created.id }),
    );
    expect(moved.status).toBe(200);
    const fixedUpdate = await call(
      s.handler,
      "/api/chats/groups/cron",
      send("PUT", { name: "X" }),
    );
    expect(fixedUpdate.status).toBe(400);
    const badOrder = await call(
      s.handler,
      "/api/chats/groups/order",
      send("PUT", {
        group_ids: ["cron", "subagents", created.id, "default"],
      }),
    );
    expect(badOrder.status).toBe(400);
    const goodOrder = await call(
      s.handler,
      "/api/chats/groups/order",
      send("PUT", {
        group_ids: [created.id, "default", "cron", "subagents"],
      }),
    );
    expect(goodOrder.status).toBe(200);
    const groups = (await goodOrder.json()) as Array<JsonObj>;
    expect(groups.map((g) => g.id)).toEqual([
      created.id,
      "default",
      "cron",
      "subagents",
    ]);
    const builtinDelete = await call(
      s.handler,
      "/api/chats/groups/default",
      send("DELETE"),
    );
    expect(builtinDelete.status).toBe(409);
    const del = await call(
      s.handler,
      "/api/chats/groups/" + created.id,
      send("DELETE"),
    );
    expect(del.status).toBe(200);
    const disk = chatsDoc(s.workspace);
    expect(disk.chats[0].group_id).toBe("default");
  });
  test("empty group update rejected", async () => {
    const s = await setup();
    const created = (await (
      await call(s.handler, "/api/chats/groups", send("POST", { name: "G" }))
    ).json()) as JsonObj;
    const res = await call(
      s.handler,
      "/api/chats/groups/" + created.id,
      send("PUT", {}),
    );
    expect(res.status).toBe(422);
  });
});
describe("chat resolve", () => {
  test("exact id wins, session alias needs current agent, missing 404", async () => {
    const s = await setup();
    const chat = await createChat(s);
    const id = String(chat.id);
    const exact = (await (
      await call(s.handler, "/api/chats/resolve?chat_id=" + id)
    ).json()) as JsonObj;
    expect(exact.agent_id).toBe("default");
    expect(exact.chat.id).toBe(id);
    expect(
      (await call(s.handler, "/api/chats/resolve?chat_id=console%3Au1")).status,
    ).toBe(404);
    const alias = (await (
      await call(
        s.handler,
        "/api/chats/resolve?chat_id=console%3Au1&current_agent_id=default",
      )
    ).json()) as JsonObj;
    expect(alias.chat.id).toBe(id);
    expect(
      (await call(s.handler, "/api/chats/resolve?chat_id=nope")).status,
    ).toBe(404);
  });
});
describe("transcript history reads", () => {
  test("messages page, cursor, user-messages, full history, usage", async () => {
    const s = await setup();
    const identity = {
      sessionId: "console:u1",
      userId: "u1",
      channel: "console",
    };
    seedCatalog(s.workspace, "stored1", identity);
    seedTranscript(s.workspace, "stored1", identity);
    const chat = await createChat(s);
    expect(chat.storage_id).toBe("stored1");
    const id = String(chat.id);
    const page1 = (await (
      await call(s.handler, "/api/chats/" + id + "/messages?limit=1")
    ).json()) as JsonObj;
    expect(page1.messages.map((m: JsonObj) => m.id)).toEqual([
      "m-user-2",
      "m-asst-2",
    ]);
    expect(page1.has_more).toBe(true);
    expect(typeof page1.next_before).toBe("string");
    expect(page1.messages[0].metadata.qwenpaw_transcript_position).toEqual({
      turn_id: "turn-2",
      turn_seq: 2,
      ordinal: 0,
    });
    expect(page1.messages[0].status).toBe("completed");
    expect(page1.messages[0].content[0].text).toBe("second question");
    const page0 = (await (
      await call(
        s.handler,
        "/api/chats/" + id + "/messages?limit=1&before=" + page1.next_before,
      )
    ).json()) as JsonObj;
    expect(page0.messages.map((m: JsonObj) => m.id)).toEqual([
      "m-user-1",
      "m-asst-1",
    ]);
    expect(page0.has_more).toBe(false);
    const badCursor = await call(
      s.handler,
      "/api/chats/" + id + "/messages?before=@@@",
    );
    expect(badCursor.status).toBe(400);
    const userPage = (await (
      await call(s.handler, "/api/chats/" + id + "/user-messages")
    ).json()) as JsonObj;
    expect(userPage.total).toBe(2);
    expect(userPage.items.map((i: JsonObj) => i.message_id)).toEqual([
      "m-user-1",
      "m-user-2",
    ]);
    expect(userPage.items[0].preview).toBe("hello world again");
    expect(userPage.items[0].client_message_id).toBe("c-1");
    expect(typeof userPage.items[1].anchor).toBe("string");
    const text = (await (
      await call(s.handler, "/api/chats/" + id + "/user-messages/m-user-1")
    ).json()) as JsonObj;
    expect(text.text).toBe("hello   world\nagain");
    expect(
      (await call(s.handler, "/api/chats/" + id + "/user-messages/nope"))
        .status,
    ).toBe(404);
    const full = (await (
      await call(s.handler, "/api/chats/" + id)
    ).json()) as JsonObj;
    expect(full.messages.map((m: JsonObj) => m.id)).toEqual([
      "m-user-1",
      "m-asst-1",
      "m-user-2",
      "m-asst-2",
    ]);
    expect(full.context_state).toEqual({
      generation: 4,
      usage: { prompt_tokens: 42 },
    });
    expect(full.status).toBe("idle");
    const short = (await (
      await call(s.handler, "/api/chats/" + id + "?full_history=false")
    ).json()) as JsonObj;
    expect(short.messages.map((m: JsonObj) => m.id)).toEqual([
      "m-user-1",
      "m-asst-1",
      "m-user-2",
      "m-asst-2",
    ]);
  });
  test("empty history without transcript database", async () => {
    const s = await setup();
    const chat = await createChat(s);
    const id = String(chat.id);
    const page = (await (
      await call(s.handler, "/api/chats/" + id + "/messages")
    ).json()) as JsonObj;
    expect(page.messages).toEqual([]);
    expect(page.has_more).toBe(false);
    const status = (await (
      await call(s.handler, "/api/chats/" + id + "/status")
    ).json()) as JsonObj;
    expect(status).toEqual({ status: "idle" });
  });
  test("fork steer thinking model without catalog", async () => {
    const s = await setup();
    const chat = await createChat(s);
    const id = String(chat.id);
    const capability = await call(
      s.handler,
      "/api/chats/" + id + "/fork-capability?turn_id=t1",
    );
    expect(capability.status).toBe(200);
    expect(await capability.json()).toEqual({
      can_fork: false,
      reason: "Incomplete turn boundary",
    });
    expect(
      (
        await call(
          s.handler,
          "/api/chats/" + id + "/fork",
          send("POST", { turn_id: "t1" }),
        )
      ).status,
    ).toBe(503);
    const steerRes = await call(s.handler, "/api/chats/" + id + "/steer");
    expect(steerRes.status).toBe(200);
    expect(await steerRes.json()).toEqual({
      scope: "default:('console:u1', 'u1', 'console')",
      turn_id: null,
      needs_sync: false,
      can_steer: false,
      reason: "no_active_turn",
      receipts: [],
    });
    expect(
      (await call(s.handler, "/api/chats/" + id + "/thinking")).status,
    ).toBe(200);
    expect(
      (await call(s.handler, "/api/chats/" + id + "/model", send("PUT", {})))
        .status,
    ).toBe(422);
    expect((await call(s.handler, "/api/chats/thinking-default")).status).toBe(
      200,
    );
  });

  test("fork-capability and fork route through the catalog", async () => {
    const s = await setup(true);
    const chat = await createChat(s);
    const id = String(chat.id);
    const { TranscriptCatalog } =
      await import("../chats/transcript-catalog.ts");
    const catalog = new TranscriptCatalog(s.workspace);
    const identity = {
      session_id: String(chat.session_id),
      user_id: "u1",
      channel: "console",
    };
    catalog.startTurn({ ...identity, turn_id: "t1" });
    catalog.upsertMessage({
      ...identity,
      turn_id: "t1",
      message: {
        id: "m1",
        role: "user",
        content: [{ type: "text", text: "hello" }],
        metadata: {},
      },
      ordinal: 0,
    });
    catalog.writeRuntimeState({
      ...identity,
      state: {
        agent: {
          state: {
            context: [
              {
                id: "m1",
                role: "user",
                content: [{ type: "text", text: "hello" }],
              },
            ],
            reply_context: {},
            middle_context: {},
          },
        },
      },
      turn_id: "t1",
    });
    catalog.commitTurn({
      ...identity,
      turn_id: "t1",
      status: "completed",
      messages: [],
      finished_at: "2026-01-01T00:00:00+00:00",
    });
    catalog.close();

    const capability = await call(
      s.handler,
      "/api/chats/" + id + "/fork-capability?turn_id=t1",
    );
    expect(capability.status).toBe(200);
    expect(await capability.json()).toEqual({ can_fork: true, reason: null });

    const forkRes = await call(
      s.handler,
      "/api/chats/" + id + "/fork",
      send("POST", { turn_id: "t1" }),
    );
    expect(forkRes.status).toBe(200);
    const child = (await forkRes.json()) as JsonObj;
    expect(child.parent_chat_id).toBe(id);
    expect(child.fork_turn_id).toBe("t1");
    expect(child.fork_turn_seq).toBe(1);
    expect(String(child.session_id).startsWith("fork-")).toBe(true);

    const missing = await call(
      s.handler,
      "/api/chats/" + id + "/fork",
      send("POST", { turn_id: "nope" }),
    );
    expect(missing.status).toBe(404);
  });
});
describe("chat steer", () => {
  const identity = {
    sessionId: "console:u1",
    userId: "u1",
    channel: "console",
  };
  const LIVE_TURN = "turn-3";
  async function setupSteer(control: SteerControl | null): Promise<{
    s: Setup;
    id: string;
    catalog: TranscriptCatalogType;
  }> {
    const catalogs = new Map<string, TranscriptCatalogType>();
    const s = await setup(true, {
      steerControlFor: () => control,
      catalogs,
    });
    seedCatalog(s.workspace, "stored1", identity);
    seedTranscript(s.workspace, "stored1", identity);
    const chat = await createChat(s);
    const { TranscriptCatalog } =
      await import("../chats/transcript-catalog.ts");
    const catalog = new TranscriptCatalog(s.workspace);
    catalogs.set(s.workspace, catalog);
    catalog.startTurn({
      session_id: identity.sessionId,
      user_id: identity.userId,
      channel: identity.channel,
      turn_id: LIVE_TURN,
    });
    return { s, id: String(chat.id), catalog };
  }
  function delegatingControl(
    catalog: TranscriptCatalogType,
    turnId: string,
  ): { control: SteerControl; calls: () => number } {
    let calls = 0;
    const control = {
      turnId,
      unavailable: null as string | null,
      accept: async (
        clientMessageId: string,
        content: Array<Record<string, unknown>>,
      ) => {
        calls++;
        return catalog.acceptSteer({
          session_id: identity.sessionId,
          user_id: identity.userId,
          channel: identity.channel,
          turn_id: turnId,
          client_message_id: clientMessageId,
          content,
        });
      },
    };
    return { control: control as unknown as SteerControl, calls: () => calls };
  }

  test("post accepts, replays idempotently, conflicts on changed content", async () => {
    let fake: ReturnType<typeof delegatingControl> | null = null;
    const catalogs0 = new Map<string, TranscriptCatalogType>();
    const s0 = await setup(true, {
      steerControlFor: () => fake?.control ?? null,
      catalogs: catalogs0,
    });
    seedCatalog(s0.workspace, "stored1", identity);
    seedTranscript(s0.workspace, "stored1", identity);
    const chat = await createChat(s0);
    const id = String(chat.id);
    const { TranscriptCatalog } =
      await import("../chats/transcript-catalog.ts");
    const catalog = new TranscriptCatalog(s0.workspace);
    catalogs0.set(s0.workspace, catalog);
    catalog.startTurn({
      session_id: identity.sessionId,
      user_id: identity.userId,
      channel: identity.channel,
      turn_id: LIVE_TURN,
    });
    fake = delegatingControl(catalog, LIVE_TURN);
    const payload = {
      turn_id: LIVE_TURN,
      client_message_id: "cm-1",
      content: [{ type: "text", text: "steer this" }],
    };
    const first = await call(
      s0.handler,
      "/api/chats/" + id + "/steer",
      send("POST", payload),
    );
    expect(first.status).toBe(200);
    const receipt = (await first.json()) as JsonObj;
    expect(receipt.status).toBe("accepted");
    expect(receipt.client_message_id).toBe("cm-1");
    const replay = await call(
      s0.handler,
      "/api/chats/" + id + "/steer",
      send("POST", payload),
    );
    expect(replay.status).toBe(200);
    expect(fake.calls()).toBe(1);
    const conflict = await call(
      s0.handler,
      "/api/chats/" + id + "/steer",
      send("POST", {
        ...payload,
        content: [{ type: "text", text: "different" }],
      }),
    );
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ detail: "idempotency_conflict" });
    const wrongTurn = await call(
      s0.handler,
      "/api/chats/" + id + "/steer",
      send("POST", {
        ...payload,
        turn_id: "turn-2",
        client_message_id: "cm-2",
      }),
    );
    expect(wrongTurn.status).toBe(409);
    expect(await wrongTurn.json()).toEqual({ detail: "no_active_turn" });
    const status = (await (
      await call(s0.handler, "/api/chats/" + id + "/steer")
    ).json()) as JsonObj;
    expect(status.turn_id).toBe(LIVE_TURN);
    expect(status.can_steer).toBe(true);
    expect(status.reason).toBeNull();
    expect(status.needs_sync).toBe(true);
    expect(status.receipts.length).toBe(1);
    expect(status.receipts[0].status).toBe("accepted");
  });

  test("post without live control is 409, validation is 422, unknown chat 404", async () => {
    const { s, id } = await setupSteer(null);
    const res = await call(
      s.handler,
      "/api/chats/" + id + "/steer",
      send("POST", {
        turn_id: LIVE_TURN,
        client_message_id: "cm-1",
        content: [{ type: "text", text: "x" }],
      }),
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ detail: "no_active_turn" });
    const invalid = await call(
      s.handler,
      "/api/chats/" + id + "/steer",
      send("POST", {
        turn_id: LIVE_TURN,
        client_message_id: "cm-1",
        content: [],
      }),
    );
    expect(invalid.status).toBe(422);
    const missing = await call(s.handler, "/api/chats/nope/steer");
    expect(missing.status).toBe(404);
  });

  test("unavailable control reports reason and rejects post", async () => {
    const control = {
      turnId: LIVE_TURN,
      unavailable: "recorder_closed",
      accept: async () => {
        throw new Error("recorder_closed");
      },
    } as unknown as SteerControl;
    const { s, id } = await setupSteer(control);
    const status = (await (
      await call(s.handler, "/api/chats/" + id + "/steer")
    ).json()) as JsonObj;
    expect(status.can_steer).toBe(false);
    expect(status.reason).toBe("recorder_closed");
    const res = await call(
      s.handler,
      "/api/chats/" + id + "/steer",
      send("POST", {
        turn_id: LIVE_TURN,
        client_message_id: "cm-1",
        content: [{ type: "text", text: "x" }],
      }),
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ detail: "recorder_closed" });
  });

  test("accepted receipt without live control is failed as invocation_lost", async () => {
    const { s, id, catalog } = await setupSteer(null);
    catalog.acceptSteer({
      session_id: identity.sessionId,
      user_id: identity.userId,
      channel: identity.channel,
      turn_id: LIVE_TURN,
      client_message_id: "cm-lost",
      content: [{ type: "text", text: "lost" }],
    });
    const status = (await (
      await call(s.handler, "/api/chats/" + id + "/steer")
    ).json()) as JsonObj;
    // failSteers leaves the receipt out of the latest read once applied
    // or failed; needs_sync must be false either way.
    expect(status.needs_sync).toBe(false);
    const after = catalog.listSteers({
      session_id: identity.sessionId,
      user_id: identity.userId,
      channel: identity.channel,
      turn_id: LIVE_TURN,
    });
    expect(after[0]?.status).toBe("failed");
    expect(after[0]?.reason).toBe("invocation_lost");
  });

  test("history messages projection carries receipts by turn", async () => {
    let holder: ReturnType<typeof delegatingControl> | null = null;
    const catalogs0 = new Map<string, TranscriptCatalogType>();
    const s0 = await setup(true, {
      steerControlFor: () => holder?.control ?? null,
      catalogs: catalogs0,
    });
    seedCatalog(s0.workspace, "stored1", identity);
    seedTranscript(s0.workspace, "stored1", identity);
    const chat = await createChat(s0);
    const chatId = String(chat.id);
    const { TranscriptCatalog } =
      await import("../chats/transcript-catalog.ts");
    const catalog = new TranscriptCatalog(s0.workspace);
    catalogs0.set(s0.workspace, catalog);
    catalog.startTurn({
      session_id: identity.sessionId,
      user_id: identity.userId,
      channel: identity.channel,
      turn_id: LIVE_TURN,
    });
    catalog.upsertMessage({
      session_id: identity.sessionId,
      user_id: identity.userId,
      channel: identity.channel,
      turn_id: LIVE_TURN,
      message: {
        id: "m-live",
        role: "user",
        content: [{ type: "text", text: "live hello" }],
        metadata: {},
      },
      ordinal: 0,
    });
    holder = delegatingControl(catalog, LIVE_TURN);
    const posted = await call(
      s0.handler,
      "/api/chats/" + chatId + "/steer",
      send("POST", {
        turn_id: LIVE_TURN,
        client_message_id: "cm-hist",
        content: [{ type: "text", text: "hist steer" }],
      }),
    );
    expect(posted.status).toBe(200);
    const page = (await (
      await call(s0.handler, "/api/chats/" + chatId + "/messages?limit=1")
    ).json()) as JsonObj;
    expect(page.steer_scope).toBe("default:('console:u1', 'u1', 'console')");
    expect(page.steer.active_turn_id).toBe(LIVE_TURN);
    expect(page.steer.needs_sync).toBe(true);
    const byTurn = page.steer.receipts_by_turn as JsonObj;
    expect(byTurn[LIVE_TURN].length).toBe(1);
    expect(byTurn[LIVE_TURN][0].client_message_id).toBe("cm-hist");
    expect(byTurn[LIVE_TURN][0].status).toBe("accepted");
  });
});
describe("chat project dirs", () => {
  test("put list with labels and nesting, get, clear", async () => {
    const s = await setup();
    const chat = await createChat(s);
    const id = String(chat.id);
    const projA = join(s.dir, "projA");
    const projB = join(projA, "inner");
    mkdirSync(projB, { recursive: true });
    const put = await call(
      s.handler,
      "/api/chats/" + id + "/project-dirs",
      send("PUT", {
        project_dirs: [
          { path: projA, label: "A" },
          { path: projB, label: null },
        ],
      }),
    );
    expect(put.status).toBe(200);
    const view = (await put.json()) as JsonObj;
    expect(view.source).toBe("session");
    expect(view.project_dirs.length).toBe(2);
    expect(view.project_dirs[0].label).toBe("A");
    expect(view.project_dirs[1].nested_with).toBe(projA);
    expect(view.project_dirs[0].exists).toBe(true);
    const disk = chatsDoc(s.workspace);
    expect(disk.chats[0].meta.runtime_context.project_dirs[0].path).toBe(projA);
    const missing = await call(
      s.handler,
      "/api/chats/" + id + "/project-dirs",
      send("PUT", {
        project_dirs: [{ path: join(s.dir, "ghost"), label: null }],
      }),
    );
    expect(missing.status).toBe(422);
    const singular = (await (
      await call(s.handler, "/api/chats/" + id + "/project-dir")
    ).json()) as JsonObj;
    expect(singular.project_dir).toBe(projA);
    const cleared = (await (
      await call(
        s.handler,
        "/api/chats/" + id + "/project-dirs",
        send("DELETE"),
      )
    ).json()) as JsonObj;
    expect(cleared.source).toBe("workspace_fallback");
    expect(cleared.project_dirs).toEqual([]);
    expect(chatsDoc(s.workspace).chats[0].meta.runtime_context).toBeUndefined();
  });
  test("singular put validates directory", async () => {
    const s = await setup();
    const chat = await createChat(s);
    const id = String(chat.id);
    const bad = await call(
      s.handler,
      "/api/chats/" + id + "/project-dir",
      send("PUT", { project_dir: join(s.dir, "ghost") }),
    );
    expect(bad.status).toBe(400);
    const filePath = join(s.dir, "afile");
    writeFileSync(filePath, "x");
    const notDir = await call(
      s.handler,
      "/api/chats/" + id + "/project-dir",
      send("PUT", { project_dir: filePath }),
    );
    expect(notDir.status).toBe(400);
  });
});

describe("chat thinking and model", () => {
  async function setupThinking() {
    const { SecretStore } = await import("../security/secret-store.ts");
    const { resolveSecretDir } = await import("../envs/store.ts");
    const { ProviderStore } = await import("../providers/store.ts");
    const dir = mkdtempSync(join(tmpdir(), "qp-chats-think-"));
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
      JSON.stringify({
        id: "default",
        name: "Main",
        backend: "qwenpaw",
        thinking_level: "inherit",
      }),
    );
    const secretDir = resolveSecretDir(dir);
    const secrets = new SecretStore(secretDir, {
      QWENPAW_DISABLE_KEYRING: "1",
    });
    const providerStore = new ProviderStore(secretDir, secrets);
    const handler = createFetchHandler({
      health: { startupReady: true, startedAt: 0, listLoadedAgents: () => [] },
      workingDir: dir,
      providerStore,
    });
    const prov = await call(
      handler,
      "/api/models/custom-providers",
      send("POST", {
        id: "myprov",
        name: "My",
        models: [
          {
            id: "m1",
            name: "Model One",
            thinking_control: {
              kind: "effort",
              efforts: ["low", "medium", "high"],
              supports_off: true,
            },
          },
          {
            id: "m2",
            name: "Model Two",
            thinking_control: {
              kind: "budget",
              budget_min: 1024,
              budget_max: 8192,
              budget_default: 2048,
              supports_off: false,
            },
          },
        ],
      }),
    );
    expect(prov.status).toBe(201);
    return { dir, workspace, handler, providerStore };
  }

  test("thinking-default previews a model override without persisting", async () => {
    const s = await setupThinking();
    const res = await call(
      s.handler,
      "/api/chats/thinking-default?provider_id=myprov&model=m1",
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as JsonObj;
    expect(body.provider_id).toBe("myprov");
    expect(body.model).toBe("m1");
    expect(body.model_key).toBe("myprov:m1");
    expect(body.model_source).toBe("session");
    expect(body.control.kind).toBe("effort");
    const none = await call(s.handler, "/api/chats/thinking-default");
    expect(none.status).toBe(200);
    expect(((await none.json()) as JsonObj).provider_id).toBeNull();
  });

  test("per-chat model and thinking round-trip through meta", async () => {
    const s = await setupThinking();
    const chat = (await (
      await call(
        s.handler,
        "/api/chats",
        send("POST", {
          session_id: "console:u1",
          user_id: "u1",
          channel: "console",
          name: "T",
        }),
      )
    ).json()) as JsonObj;
    const id = String(chat.id);

    const badModel = await call(
      s.handler,
      `/api/chats/${id}/model`,
      send("PUT", { provider_id: "ghost", model: "m1" }),
    );
    expect(badModel.status).toBe(422);

    const set = await call(
      s.handler,
      `/api/chats/${id}/model`,
      send("PUT", { provider_id: "myprov", model: "m2" }),
    );
    expect(set.status).toBe(200);
    const setBody = (await set.json()) as JsonObj;
    expect(setBody.model).toBe("m2");
    expect(setBody.effective.level).toBe("budget");
    expect(setBody.effective.budget_tokens).toBe(2048);

    const staleKey = await call(
      s.handler,
      `/api/chats/${id}/thinking?model_key=myprov:m1`,
      send("PUT", { level: "medium", budget_tokens: null }),
    );
    expect(staleKey.status).toBe(409);

    const offBudget = await call(
      s.handler,
      `/api/chats/${id}/thinking`,
      send("PUT", { level: "off", budget_tokens: null }),
    );
    expect(offBudget.status).toBe(422);

    const effortOnBudget = await call(
      s.handler,
      `/api/chats/${id}/thinking?model_key=myprov:m2`,
      send("PUT", { level: "high", budget_tokens: null }),
    );
    expect(effortOnBudget.status).toBe(422);
    const ok = await call(
      s.handler,
      `/api/chats/${id}/thinking?model_key=myprov:m2`,
      send("PUT", { level: "budget", budget_tokens: 4096 }),
    );
    expect(ok.status).toBe(200);
    const okBody = (await ok.json()) as JsonObj;
    expect(okBody.effective).toEqual({ level: "budget", budget_tokens: 4096 });
    expect(okBody.source).toBe("session");

    const got = await call(s.handler, `/api/chats/${id}/thinking`);
    expect(((await got.json()) as JsonObj).value.level).toBe("budget");

    const cleared = await call(
      s.handler,
      `/api/chats/${id}/model`,
      send("PUT", null),
    );
    expect(cleared.status).toBe(200);
    const clearedBody = (await cleared.json()) as JsonObj;
    expect(clearedBody.provider_id).toBeNull();
  });

  test("thinking on unknown chat is 404", async () => {
    const s = await setupThinking();
    const res = await call(s.handler, "/api/chats/ghost/thinking");
    expect(res.status).toBe(404);
  });
});

test("status and archive checks pass resource and runtime identities separately", async () => {
  const s = await setup(false, {
    chatStatusFor: (_agent, id, session) =>
      session === "session-42" && id !== session ? "running" : "idle",
  });
  const chat = await createChat(s, { session_id: "session-42" });
  const path = "/api/chats/" + chat.id;
  expect(await (await call(s.handler, path + "/status")).json()).toEqual({
    status: "running",
  });
  expect((await call(s.handler, path + "/archive", send("POST"))).status).toBe(
    409,
  );
});
test("concurrent group creation and chat edits preserve independent fields", async () => {
  const s = await setup();
  const chat = await createChat(s);
  const path = "/api/chats/" + chat.id;
  const results = await Promise.all([
    call(s.handler, path, send("PUT", { name: "Renamed" })),
    call(s.handler, path, send("PUT", { pinned: true })),
    ...Array.from({ length: 8 }, (_, i) =>
      call(s.handler, "/api/chats/groups", send("POST", { name: "G" + i })),
    ),
  ]);
  expect(results.every((r) => r.ok)).toBe(true);
  const data = chatsDoc(s.workspace);
  expect(data.chats[0]).toMatchObject({ name: "Renamed", pinned: true });
  expect(data.groups.filter((g: JsonObj) => g.kind === "custom")).toHaveLength(
    8,
  );
});

describe("channel chat registration", () => {
  test("creates a chat spec for a channel session and reuses it on the next turn", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "qp-chanchat-"));
    const store = new ChatsStore(workspace);
    const event = {
      user_id: "someone@im.wechat",
      content_parts: [{ type: "text" as const, text: "你好，帮我查一下天气" }],
    };
    const chatId = await registerChannelChat(
      store,
      "wechat",
      event,
      "wechat:someone@im.wechat",
    );
    expect(chatId).not.toBeNull();
    const chats = store.load().chats;
    expect(chats).toHaveLength(1);
    expect(chats[0]).toMatchObject({
      id: chatId,
      session_id: "wechat:someone@im.wechat",
      user_id: "someone@im.wechat",
      channel: "wechat",
      name: "你好，帮我查一下天气",
      source: "chat",
      group_id: "default",
    });
    expect(chats[0]!.storage_id).toBe(chatId);

    await Bun.sleep(5);
    const again = await registerChannelChat(
      store,
      "wechat",
      {
        user_id: "someone@im.wechat",
        content_parts: [{ type: "text" as const, text: "第二条" }],
      },
      "wechat:someone@im.wechat",
    );
    expect(again).toBe(chatId);
    expect(store.load().chats).toHaveLength(1);
    expect(store.getChat(chatId!)!.name).toBe("你好，帮我查一下天气");

    await markChannelChatFinished(store, chatId);
    const finished = store.getChat(chatId!)!;
    expect(finished.last_finished_at).not.toBeNull();
    expect(finished.updated_at >= (finished.last_finished_at as string)).toBe(
      true,
    );
  });

  test("storage_id matches an existing transcript file for the session", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "qp-chanchat-"));
    const store = new ChatsStore(workspace);
    const storageId = "ac44718b-a452-48b6-af7f-0ba76cbde80e";
    const transcriptPath = join(workspace, "transcripts", storageId + ".db");
    const db = initializeTranscriptDb(transcriptPath);
    db.close();
    const catalogDb = new Database(join(workspace, "transcript_catalog.db"));
    catalogDb.exec(
      "CREATE TABLE transcript_files (storage_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, user_id TEXT NOT NULL, channel TEXT NOT NULL)",
    );
    catalogDb
      .query("INSERT INTO transcript_files VALUES (?, ?, ?, ?)")
      .run(
        storageId,
        "wechat:someone@im.wechat",
        "someone@im.wechat",
        "wechat",
      );
    catalogDb.close();

    const chatId = await registerChannelChat(
      store,
      "wechat",
      {
        user_id: "someone@im.wechat",
        content_parts: [{ type: "text" as const, text: "历史会话" }],
      },
      "wechat:someone@im.wechat",
    );
    const chat = store.getChat(chatId!)!;
    expect(chat.storage_id).toBe(storageId);
    expect(chat.id).not.toBe(storageId);
  });

  test("empty user_id falls back to the session identity", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "qp-chanchat-"));
    const store = new ChatsStore(workspace);
    const chatId = await registerChannelChat(
      store,
      "discord",
      { user_id: "", content_parts: [{ type: "text" as const, text: "hi" }] },
      "discord:123",
    );
    const chat = store.getChat(chatId!)!;
    expect(chat.user_id).toBe("discord:123");
    expect(chat.session_id).toBe("discord:123");
  });
});
