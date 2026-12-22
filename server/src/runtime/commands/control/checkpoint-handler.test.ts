// Ported subsets of the Python checkpoint handler/render tests.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CheckpointRuntime, Debouncer } from "../../../checkpoints/runtime.ts";
import { CheckpointService } from "../../../checkpoints/service.ts";
import {
  renderGc,
  renderRestore,
  renderTimeline,
} from "../../../checkpoints/render.ts";
import type { ControlContext } from "./base.ts";
import {
  CheckpointCommandHandler,
  parseLimit,
  parseSelectedFiles,
} from "./checkpoint-handler.ts";
import { CheckpointError } from "../../../checkpoints/models.ts";

function fakeWorkspace(dir: string) {
  return {
    workspaceDir: dir,
    chatManager: {
      getChatIdBySession: async () => null,
      setShellBackend: async () => true,
    },
    taskTracker: { requestStop: async () => false },
    channelManager: { clearQueue: async () => 0 },
  };
}

import { Database } from "bun:sqlite";
import { initializeTranscriptDb } from "../../../chats/store.ts";

function seedWorkspace(wsDir: string): void {
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(join(wsDir, "note.txt"), "hello\n");
  writeFileSync(
    join(wsDir, "chats.json"),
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
  );
  writeFileSync(join(wsDir, "agent.json"), JSON.stringify({ id: "default" }));
  const dbPath = join(wsDir, "transcripts", "storage-1.db");
  const db = initializeTranscriptDb(dbPath);
  try {
    db.query(
      "INSERT INTO transcript_sessions(session_id, storage_id, user_id, channel, next_turn_seq) VALUES (?, ?, ?, ?, 2)",
    ).run("s1", "storage-1", "u1", "console");
    db.query(
      "INSERT INTO transcript_turns(session_id, turn_seq, turn_id, status, created_at, finished_at) VALUES (?, 1, 'turn-1', 'completed', ?, ?)",
    ).run("s1", "2026-01-01T00:00:00+00:00", "2026-01-01T00:00:00+00:00");
    db.query(
      "INSERT INTO session_runtime(session_id, state_json, updated_at) VALUES (?, ?, ?)",
    ).run(
      "s1",
      JSON.stringify({
        agent: {
          state: {
            context: [
              { role: "user", content: [{ type: "text", text: "hello" }] },
            ],
          },
        },
      }),
      "2026-01-01T00:00:00+00:00",
    );
  } finally {
    db.close();
  }
  const catalog = new Database(join(wsDir, "transcript_catalog.db"));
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

describe("checkpoint argument parsing", () => {
  test("parseLimit defaults, caps, and errors", () => {
    expect(parseLimit("", 20, 100)).toBe(20);
    expect(parseLimit("--limit=500", 20, 100)).toBe(100);
    expect(() => parseLimit("--limit=abc", 20, 100)).toThrow(CheckpointError);
    expect(() => parseLimit("--limit=0", 20, 100)).toThrow(/at least 1/);
  });
  test("parseSelectedFiles repeated and comma forms", () => {
    expect(parseSelectedFiles("--files a.txt b.txt --files c.txt")).toEqual([
      "a.txt",
      "b.txt",
      "c.txt",
    ]);
    expect(parseSelectedFiles("--files=a.txt,b.txt")).toEqual([
      "a.txt",
      "b.txt",
    ]);
    expect(parseSelectedFiles("--dry-run")).toBe(null);
    expect(() => parseSelectedFiles("--files --dry-run")).toThrow(
      CheckpointError,
    );
  });
});

describe("checkpoint render", () => {
  const entry = {
    ref: "refs/snap/s1/named",
    kind: "snap",
    session_key: "s1",
    name: "named",
    commit: "abcdef1234567890",
    timestamp_ms: 1700000000000,
    subject: "snap",
    query: "hello   world this is a long query",
    channel: "console",
    restore_index: 1,
    parent_commit: null,
    is_head: true,
    user_id: "u1",
    session_id: "s1",
  };
  test("timeline empty and populated", () => {
    expect(renderTimeline([], { queryPreviewChars: 40 })).toContain(
      "No checkpoints found for this session",
    );
    expect(
      renderTimeline([], { queryPreviewChars: 40, includeAll: true }),
    ).toContain("this workspace");
    const out = renderTimeline([entry], { queryPreviewChars: 10 });
    expect(out).toContain("**Checkpoint timeline**");
    expect(out).toContain("`named`");
    expect(out).toContain("`abcdef12`");
    expect(out).toContain("... |");
    expect(out).toContain("ROOT");
  });
  test("restore preview and gc render", () => {
    const restored = renderRestore({
      target: "1",
      commit: "abcdef1234567890",
      restored_paths: [".qwenpaw-checkpoint/sessions/x.json"],
      pre_restore_ref: "refs/pre-restore/x",
      dry_run: true,
      include_memory: false,
      include_files: false,
      deleted_paths: [],
      file_paths: [],
    });
    expect(restored).toContain("Restore preview");
    expect(restored).toContain(
      "/checkpoint restore abcdef1234567890 --confirm",
    );
    const gc = renderGc({
      deleted_refs: ["refs/auto/s1/1700000000000"],
      kept_refs: ["a", "b"],
      dry_run: true,
    });
    expect(gc).toContain("Would remove: 1");
    expect(gc).toContain("Kept by retention policy: 2");
  });
});

describe("CheckpointRuntime", () => {
  test("caches service per workspace dir", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-ckpt-"));
    mkdirSync(join(dir, "ws"), { recursive: true });
    const rt = new CheckpointRuntime();
    const ws = fakeWorkspace(join(dir, "ws"));
    const a = await rt.getForWorkspaceAsync(ws as never);
    const b = await rt.getForWorkspaceAsync(ws as never);
    expect(a).toBe(b);
    expect(await rt.getExistingForWorkspaceAsync(ws as never)).toBe(a);
    await rt.flushAndCloseAll();
    expect(await rt.getExistingForWorkspaceAsync(ws as never)).toBe(null);
  });
  test("debouncer coalesces and cancelPending drops timer", async () => {
    const d = new Debouncer(0.01);
    let calls = 0;
    d.schedule("k", async () => {
      calls++;
    });
    d.schedule("k", async () => {
      calls++;
    });
    expect(d.cancelPending("k")).toEqual([]);
    await Bun.sleep(30);
    expect(calls).toBe(0);
    d.schedule("k", async () => {
      calls++;
    });
    await Bun.sleep(30);
    await d.waitAll();
    expect(calls).toBe(1);
  });
});

describe("CheckpointCommandHandler", () => {
  test("help, auto toggle, snapshot + timeline + gc flow", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-ckpt-"));
    const wsDir = join(dir, "ws");
    seedWorkspace(wsDir);
    const runtime = new CheckpointRuntime();
    const handler = new CheckpointCommandHandler(runtime);
    const ws = fakeWorkspace(wsDir);
    const ctx = (raw: string): ControlContext =>
      ({
        workspace: ws,
        payload: { channel: "console" },
        channel: { channel: "console" },
        sessionId: "s1",
        userId: "u1",
        agentId: "agent-A",
        args: { _raw_args: raw },
      }) as unknown as ControlContext;

    expect(await handler.handle(ctx(""))).toContain("**Checkpoint**");
    expect(await handler.handle(ctx("auto"))).toContain(
      "Auto checkpoint: disabled",
    );
    expect(await handler.handle(ctx("auto on"))).toContain(
      "Auto checkpoint enabled",
    );
    expect(await handler.handle(ctx("auto"))).toContain(
      "Auto checkpoint: enabled",
    );
    await expect(handler.handle(ctx("auto sideways"))).rejects.toThrow(
      CheckpointError,
    );

    const snap = await handler.handle(ctx("snapshot myname"));
    expect(snap).toContain("Snapshot created");
    const timeline = await handler.handle(ctx("timeline"));
    expect(timeline).toContain("Checkpoint timeline");
    expect(timeline).toContain("myname");

    expect(await handler.handle(ctx("gc"))).toContain("Confirmation required");
    expect(await handler.handle(ctx("gc --dry-run"))).toContain(
      "cleanup preview",
    );
    expect(await handler.handle(ctx("restore 1"))).toContain(
      "Confirmation required",
    );
    const preview = await handler.handle(ctx("restore 1 --dry-run"));
    expect(preview).toContain("Restore preview");

    expect(await handler.handle(ctx("reset"))).toContain(
      "Reset checkpoint data?",
    );
    expect(await handler.handle(ctx("reset --confirm"))).toContain(
      "Checkpoint data reset",
    );
    expect(await handler.handle(ctx("bogus"))).toContain("Unknown subcommand");
    await runtime.flushAndCloseAll();
  });

  test("service direct snapshot/timeline sanity", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-ckpt-"));
    const wsDir = join(dir, "ws");
    seedWorkspace(wsDir);
    const svc = new CheckpointService({ workspaceDir: wsDir });
    const name = await svc.snapshot({
      session_id: "s1",
      user_id: "u1",
      channel: "console",
      message: "direct",
    });
    expect(name).toContain("direct");
    const entries = await svc.timeline({
      session_id: "s1",
      user_id: "u1",
      channel: "console",
    });
    expect(entries.length).toBeGreaterThan(0);
  });
});
