import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeTranscriptDb } from "../chats/store.ts";
import { CheckpointService } from "../checkpoints/service.ts";
import { createFetchHandler } from "./server.ts";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonObj = Record<string, any>;
type Handler = ReturnType<typeof createFetchHandler>;
interface Setup {
  dir: string;
  workspace: string;
  handler: Handler;
  service: CheckpointService;
}
function seedSessionDb(workspace: string, text: string): void {
  const dbPath = join(workspace, "transcripts", "storage-1.db");
  const db = initializeTranscriptDb(dbPath);
  try {
    db.query(
      "INSERT INTO transcript_sessions(session_id, storage_id, user_id, channel, next_turn_seq) VALUES (?, ?, ?, ?, 2)",
    ).run("s1", "storage-1", "u1", "console");
    db.query(
      "INSERT INTO transcript_turns(session_id, turn_seq, turn_id, status, created_at, finished_at) VALUES (?, 1, 'turn-1', 'completed', ?, ?)",
    ).run("s1", "2026-01-01T00:00:00+00:00", "2026-01-01T00:00:00+00:00");
    const envelope = JSON.stringify({
      id: "msg-1",
      type: "message",
      role: "user",
      status: "completed",
      metadata: { timestamp: "2026-01-01T00:00:00+00:00" },
    });
    db.query(
      "INSERT INTO transcript_messages(session_id, turn_id, message_id, ordinal, role, envelope_json, client_message_id, created_at, finished_at) VALUES (?, 'turn-1', 'msg-1', 0, 'user', ?, NULL, ?, ?)",
    ).run(
      "s1",
      envelope,
      "2026-01-01T00:00:00+00:00",
      "2026-01-01T00:00:00+00:00",
    );
    db.query(
      "INSERT INTO transcript_blocks(session_id, message_id, block_id, ordinal, kind, content_hash, payload_json, byte_length, version) VALUES (?, 'msg-1', 'msg-1-b0', 0, 'text', 'h-msg-1', ?, ?, 1)",
    ).run(
      "s1",
      JSON.stringify({ type: "text", text }),
      Buffer.byteLength(text, "utf8"),
    );
    db.query(
      "INSERT INTO session_runtime(session_id, state_json, updated_at) VALUES (?, ?, ?)",
    ).run(
      "s1",
      JSON.stringify({
        agent: {
          state: {
            context: [{ role: "user", content: [{ type: "text", text }] }],
          },
        },
      }),
      "2026-01-01T00:00:00+00:00",
    );
  } finally {
    db.close();
  }
  const catalog = new Database(join(workspace, "transcript_catalog.db"));
  try {
    catalog.exec(
      "CREATE TABLE IF NOT EXISTS transcript_files (storage_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, user_id TEXT NOT NULL, channel TEXT NOT NULL, UNIQUE(channel, user_id, session_id));",
    );
    catalog
      .query(
        "INSERT INTO transcript_files(storage_id, session_id, user_id, channel) VALUES (?, ?, ?, ?)",
      )
      .run("storage-1", "s1", "u1", "console");
  } finally {
    catalog.close();
  }
}
async function setup(): Promise<Setup> {
  const dir = mkdtempSync(join(tmpdir(), "qp-ckpt-routes-"));
  const workspace = join(dir, "workspaces", "default");
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, "note.txt"), "v1", "utf8");
  writeFileSync(
    join(workspace, "agent.json"),
    JSON.stringify({ id: "default", name: "Main", backend: "qwenpaw" }),
    "utf8",
  );
  writeFileSync(
    join(workspace, "chats.json"),
    JSON.stringify({
      version: 1,
      chats: [
        {
          id: "chat-1",
          storage_id: "storage-1",
          name: "First chat",
          session_id: "s1",
          user_id: "u1",
          channel: "console",
        },
      ],
      groups: [],
    }),
    "utf8",
  );
  await Bun.write(
    join(dir, "config.json"),
    JSON.stringify({
      agents: {
        active_agent: "default",
        profiles: { default: { id: "default", workspace_dir: workspace } },
      },
    }),
  );
  seedSessionDb(workspace, "hello");
  const service = new CheckpointService({ workspaceDir: workspace });
  const handler = createFetchHandler({
    health: { startupReady: true, startedAt: 0, listLoadedAgents: () => [] },
    workingDir: dir,
    checkpointServiceFor: () => service,
  });
  return { dir, workspace, handler, service };
}
const call = (s: Setup, path: string, init?: RequestInit) =>
  s.handler(new Request("http://localhost" + path, init));
const send = (method: string, body?: unknown): RequestInit => ({
  method,
  headers: body === undefined ? {} : { "content-type": "application/json" },
  body: body === undefined ? undefined : JSON.stringify(body),
});
const BASE = "/api/workspace/checkpoints";
describe("checkpoint routes", () => {
  test("status and auto toggle", async () => {
    const s = await setup();
    const status = (await (await call(s, `${BASE}/status`)).json()) as JsonObj;
    expect(status.auto_enabled).toBe(false);
    expect(status.has_checkpoints).toBe(false);
    expect(status.workspace_dir).toBe(s.workspace);
    const bad = await call(
      s,
      `${BASE}/auto`,
      send("PATCH", { enabled: "yes" }),
    );
    expect(bad.status).toBe(422);
    const on = await call(s, `${BASE}/auto`, send("PATCH", { enabled: true }));
    expect(on.status).toBe(200);
    expect(await on.json()).toEqual({ auto_enabled: true });
    const after = (await (await call(s, `${BASE}/status`)).json()) as JsonObj;
    expect(after.auto_enabled).toBe(true);
  });
  test("empty graph carries sessions and zero summary", async () => {
    const s = await setup();
    const res = await call(s, `${BASE}/graph`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as JsonObj;
    expect(body.nodes).toEqual([]);
    expect(body.sessions).toHaveLength(1);
    expect(body.sessions[0].chat_id).toBe("chat-1");
    expect(body.sessions[0].title).toBe("First chat");
    expect(body.summary).toEqual({
      total: 0,
      auto: 0,
      snapshots: 0,
      safety: 0,
      heads: 0,
    });
    expect(body.truncated).toBe(false);
    expect((await call(s, `${BASE}/graph?limit=0`)).status).toBe(422);
    expect((await call(s, `${BASE}/graph?limit=1001`)).status).toBe(422);
  });
  test("snapshot validation and graph node enrichment", async () => {
    const s = await setup();
    expect(
      (await call(s, `${BASE}/snapshot`, send("POST", { session_id: "" })))
        .status,
    ).toBe(422);
    expect(
      (
        await call(
          s,
          `${BASE}/snapshot`,
          send("POST", { session_id: "s1", name: "x".repeat(201) }),
        )
      ).status,
    ).toBe(422);
    const created = await call(
      s,
      `${BASE}/snapshot`,
      send("POST", {
        session_id: "s1",
        user_id: "u1",
        channel: "console",
        name: "my save",
      }),
    );
    expect(created.status).toBe(200);
    const snap = (await created.json()) as JsonObj;
    expect(snap.ref).toContain("/my-save");
    const graph = (await (await call(s, `${BASE}/graph`)).json()) as JsonObj;
    expect(graph.nodes).toHaveLength(1);
    const node = graph.nodes[0] as JsonObj;
    expect(node.sha).toBe(String(snap.commit).slice(0, 12));
    expect(node.session_title).toBe("First chat");
    expect(node.chat_id).toBe("chat-1");
    expect(node.is_head).toBe(true);
    expect(graph.summary.snapshots).toBe(1);
    expect(graph.summary.heads).toBe(1);
  });
  test("restore preview, apply guard, and conversation restore", async () => {
    const s = await setup();
    const snap = (await (
      await call(
        s,
        `${BASE}/snapshot`,
        send("POST", {
          session_id: "s1",
          user_id: "u1",
          channel: "console",
          name: "v1",
        }),
      )
    ).json()) as JsonObj;
    expect(
      (
        await call(
          s,
          `${BASE}/restore`,
          send("POST", { commit: "abc", session_id: "s1" }),
        )
      ).status,
    ).toBe(422);
    const unknown = await call(
      s,
      `${BASE}/restore/preview`,
      send("POST", {
        commit: "ffffffffffffff",
        session_id: "s1",
        user_id: "u1",
        channel: "console",
      }),
    );
    expect(unknown.status).toBe(400);
    writeFileSync(join(s.workspace, "note.txt"), "v2", "utf8");
    const preview = await call(
      s,
      `${BASE}/restore/preview`,
      send("POST", {
        commit: snap.commit,
        session_id: "s1",
        user_id: "u1",
        channel: "console",
        include_files: true,
      }),
    );
    expect(preview.status).toBe(200);
    const previewBody = (await preview.json()) as JsonObj;
    expect(previewBody.file_paths).toContain("note.txt");
    expect(previewBody.dry_run).toBe(true);
    expect(readFileSync(join(s.workspace, "note.txt"), "utf8")).toBe("v2");
    const noFiles = await call(
      s,
      `${BASE}/restore`,
      send("POST", {
        commit: snap.commit,
        session_id: "s1",
        user_id: "u1",
        channel: "console",
        include_files: true,
      }),
    );
    expect(noFiles.status).toBe(400);
    const db = new Database(join(s.workspace, "transcripts", "storage-1.db"));
    try {
      db.query(
        "UPDATE session_runtime SET state_json = ? WHERE session_id = 's1'",
      ).run(
        JSON.stringify({
          agent: { state: { context: [{ role: "user", content: "changed" }] } },
        }),
      );
    } finally {
      db.close();
    }
    const applied = await call(
      s,
      `${BASE}/restore`,
      send("POST", {
        commit: snap.commit,
        session_id: "s1",
        user_id: "u1",
        channel: "console",
      }),
    );
    expect(applied.status).toBe(200);
    const appliedBody = (await applied.json()) as JsonObj;
    expect(appliedBody.pre_restore_ref).toStartWith("refs/pre-restore/");
    const check = new Database(
      join(s.workspace, "transcripts", "storage-1.db"),
      { readonly: true },
    );
    try {
      const row = check
        .query("SELECT state_json FROM session_runtime WHERE session_id = 's1'")
        .get() as { state_json: string };
      expect(row.state_json).toContain("hello");
    } finally {
      check.close();
    }
    expect(readFileSync(join(s.workspace, "note.txt"), "utf8")).toBe("v2");
  });
  test("gc preview/apply and gc settings roundtrip", async () => {
    const s = await setup();
    await s.service.makeSnapshotResult({
      kind: "auto",
      session_id: "s1",
      user_id: "u1",
      channel: "console",
      message: "auto one",
    });
    writeFileSync(join(s.workspace, "note.txt"), "after auto", "utf8");
    await s.service.makeSnapshotResult({
      kind: "snap",
      session_id: "s1",
      user_id: "u1",
      channel: "console",
      name: "second",
      message: "second",
    });
    const preview = (await (
      await call(s, `${BASE}/gc/preview`, send("POST", { compact: true }))
    ).json()) as JsonObj;
    expect(
      preview.deleted_refs.some((ref: string) => ref.startsWith("refs/auto/")),
    ).toBe(true);
    const applied = (await (
      await call(s, `${BASE}/gc`, send("POST", { compact: true }))
    ).json()) as JsonObj;
    expect(applied.deleted_refs.length).toBeGreaterThan(0);
    const settings = (await (
      await call(s, `${BASE}/gc/settings`)
    ).json()) as JsonObj;
    expect(settings.gc_keep_count).toBe(20);
    const bad = await call(
      s,
      `${BASE}/gc/settings`,
      send("PATCH", {
        gc_keep_count: -1,
        gc_keep_days: 7,
        pre_restore_retention_days: 7,
      }),
    );
    expect(bad.status).toBe(422);
    const patched = await call(
      s,
      `${BASE}/gc/settings`,
      send("PATCH", {
        gc_keep_count: 5,
        gc_keep_days: 3,
        pre_restore_retention_days: 2,
      }),
    );
    expect(patched.status).toBe(200);
    expect(await patched.json()).toEqual({
      gc_keep_count: 5,
      gc_keep_days: 3,
      pre_restore_retention_days: 2,
    });
    expect(
      (await call(s, `${BASE}/gc`, send("POST", { keep_count: -2 }))).status,
    ).toBe(422);
  });
  test("delete resets checkpoints", async () => {
    const s = await setup();
    await call(
      s,
      `${BASE}/snapshot`,
      send("POST", {
        session_id: "s1",
        user_id: "u1",
        channel: "console",
        name: "gone",
      }),
    );
    const res = await call(s, BASE, send("DELETE"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ reset: true, auto_enabled: false });
    const graph = (await (await call(s, `${BASE}/graph`)).json()) as JsonObj;
    expect(graph.nodes).toEqual([]);
  });
});
