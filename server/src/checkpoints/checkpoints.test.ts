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
import { CheckpointPolicy, sessionKey } from "./policy.ts";
import { CheckpointService } from "./service.ts";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonObj = Record<string, any>;
const IDENTITY = { session_id: "s1", user_id: "u1", channel: "console" };
function makeWorkspace(withText = "before"): {
  dir: string;
  workspace: string;
} {
  const dir = mkdtempSync(join(tmpdir(), "qp-ckpt-"));
  const workspace = join(dir, "workspace");
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, "note.txt"), withText, "utf8");
  const chats = {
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
  };
  writeFileSync(join(workspace, "chats.json"), JSON.stringify(chats), "utf8");
  writeFileSync(
    join(workspace, "agent.json"),
    JSON.stringify({ id: "default" }),
    "utf8",
  );
  return { dir, workspace };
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
describe("checkpoint policy", () => {
  test("session_key matches the Python derivation", () => {
    expect(sessionKey({ channel: "a-b", user_id: "c", session_id: "d" })).toBe(
      "a-b-c-d-aef09c28d51c41ea752b878cfcdbbebe0aa1df384b21781339f04ee82345907d",
    );
    expect(sessionKey({ channel: "a", user_id: "b-c", session_id: "d" })).toBe(
      "a-b-c-d-6fc6d2f75a3cc6c9e60b4a232d0f7be9c2014a3790b48323b65a1b04f1ea3148",
    );
    expect(
      sessionKey({ channel: "console", user_id: "u1", session_id: "s1" }),
    ).toBe(
      "console-u1-s1-d085d4ee8c2931a98acedd6b49f7d124956ab8a462676540ba14f0a925f4f195",
    );
  });
  test("session_key keeps punctuation variants distinct and bounded", () => {
    const keys = new Set([
      sessionKey({ channel: "a-b", user_id: "c", session_id: "d" }),
      sessionKey({ channel: "a", user_id: "b-c", session_id: "d" }),
      sessionKey({ channel: "a:b", user_id: "c", session_id: "d" }),
      sessionKey({ channel: "a--b", user_id: "c", session_id: "d" }),
    ]);
    expect(keys.size).toBe(4);
    const longKey = sessionKey({
      channel: "频".repeat(300),
      user_id: "user".repeat(300),
      session_id: "session".repeat(300),
    });
    expect(Buffer.byteLength(longKey, "ascii")).toBeLessThanOrEqual(89);
    expect(longKey.split("-").pop()).toMatch(/^[0-9a-f]{64}$/);
  });
  test("gc settings persist without overwriting other sections", async () => {
    const { workspace } = makeWorkspace();
    const service = new CheckpointService({ workspaceDir: workspace });
    await service.setGcSettings({
      gc_keep_count: 3,
      gc_keep_days: 2,
      pre_restore_retention_days: 4,
    });
    await service.setAutoEnabled(true);
    const policy = new CheckpointPolicy(service.repository.configFile);
    expect(
      policy.number("gc", "gc_keep_count", 20, {
        minimum: 0,
        maximum: 1000000,
      }),
    ).toBe(3);
    expect(policy.boolean("auto", "enabled", false)).toBe(true);
    expect(
      policy.number("timeline", "default_limit", 20, {
        minimum: 1,
        maximum: 200,
      }),
    ).toBe(20);
    const text = readFileSync(service.repository.configFile, "utf8");
    expect(text).toContain("[gc]");
    expect(text).toContain("gc_keep_count = 3");
    expect(text).toContain("[auto]");
    expect(text).toContain("enabled = true");
  });
});
describe("checkpoint service", () => {
  test("shadow git preserves CRLF content despite user git rules", async () => {
    const { workspace } = makeWorkspace();
    const crlfPath = join(workspace, "sample.txt");
    const expected = Buffer.from("first\r\nsecond\r\n", "utf8");
    writeFileSync(crlfPath, expected);
    writeFileSync(
      join(workspace, ".gitattributes"),
      "*.txt text eol=lf\n",
      "utf8",
    );
    const service = new CheckpointService({ workspaceDir: workspace });
    const tree = service.repository.writeWorkspaceTree();
    expect(
      Buffer.from(service.repository.readBlob(tree, "sample.txt")),
    ).toEqual(expected);
    writeFileSync(crlfPath, "changed\n", "utf8");
    const restored = service.repository.restoreTreePaths(
      tree,
      new Set(["sample.txt"]),
    );
    expect(restored.restored).toEqual(["sample.txt"]);
    expect(restored.deleted).toEqual([]);
    expect(readFileSync(crlfPath)).toEqual(expected);
  });
  test("snapshot and timeline cover a named checkpoint, gc compacts autos", async () => {
    const { workspace } = makeWorkspace();
    seedSessionDb(workspace, "hello");
    const service = new CheckpointService({ workspaceDir: workspace });
    const snap = await service.makeSnapshotResult({
      kind: "snap",
      ...IDENTITY,
      name: "first save",
      message: "first save",
    });
    expect(snap.ref).toContain("/first-save");
    const entries = await service.timeline({ ...IDENTITY });
    expect(entries.length).toBeGreaterThanOrEqual(1);
    expect(entries[0]?.kind).toBe("snap");
    expect(entries[0]?.query).toBe("hello");
    await service.makeSnapshotResult({
      kind: "auto",
      ...IDENTITY,
      message: "auto one",
    });
    writeFileSync(join(workspace, "note.txt"), "after auto", "utf8");
    await service.makeSnapshotResult({
      kind: "snap",
      ...IDENTITY,
      name: "second",
      message: "second",
    });
    const preview: Awaited<ReturnType<CheckpointService["gc"]>> =
      await service.gc({
        session_id: "console",
        user_id: "console",
        channel: "console",
        compact: true,
        allSessions: true,
        dryRun: true,
      });
    expect(
      preview.deleted_refs.some((ref) => ref.startsWith("refs/auto/")),
    ).toBe(true);
    const applied = await service.gc({
      session_id: "console",
      user_id: "console",
      channel: "console",
      compact: true,
      allSessions: true,
      dryRun: false,
    });
    expect(applied.deleted_refs.length).toBeGreaterThan(0);
    const after = await service.graphEntries(10);
    expect(after.some((entry) => entry.kind === "auto")).toBe(false);
    expect(after.some((entry) => entry.kind === "snap")).toBe(true);
  });
  test("restore brings back workspace files and leaves state paths alone", async () => {
    const { workspace } = makeWorkspace("v1");
    seedSessionDb(workspace, "hello");
    const service = new CheckpointService({ workspaceDir: workspace });
    const snap = await service.makeSnapshotResult({
      kind: "snap",
      ...IDENTITY,
      name: "v1 state",
      message: "v1 state",
    });
    writeFileSync(join(workspace, "note.txt"), "v2", "utf8");
    writeFileSync(
      join(workspace, "agent.json"),
      JSON.stringify({ id: "default", edited: true }),
      "utf8",
    );
    const preview = await service.restoreWithFiles({
      target: snap.commit,
      ...IDENTITY,
      dry_run: true,
    });
    expect(preview.file_paths).toContain("note.txt");
    expect(preview.file_paths).not.toContain("agent.json");
    const result = await service.restoreWithFiles({
      target: snap.commit,
      ...IDENTITY,
      selected_files: ["note.txt"],
    });
    expect(result.pre_restore_ref).toStartWith("refs/pre-restore/");
    expect(readFileSync(join(workspace, "note.txt"), "utf8")).toBe("v1");
    const agentDoc = JSON.parse(
      readFileSync(join(workspace, "agent.json"), "utf8"),
    ) as JsonObj;
    expect(agentDoc.edited).toBe(true);
  });
  test("restore with a stale file selection is rejected", async () => {
    const { workspace } = makeWorkspace("v1");
    seedSessionDb(workspace, "hello");
    const service = new CheckpointService({ workspaceDir: workspace });
    const snap = await service.makeSnapshotResult({
      kind: "snap",
      ...IDENTITY,
      name: "v1 state",
      message: "v1 state",
    });
    await expect(
      service.restoreWithFiles({
        target: snap.commit,
        ...IDENTITY,
        selected_files: ["note.txt"],
      }),
    ).rejects.toThrow("not changed between the target checkpoint");
  });
  test("memory restore restores MEMORY.md and memory/ only", async () => {
    const { workspace } = makeWorkspace();
    seedSessionDb(workspace, "hello");
    writeFileSync(join(workspace, "MEMORY.md"), "mem v1", "utf8");
    mkdirSync(join(workspace, "memory"), { recursive: true });
    writeFileSync(join(workspace, "memory", "day.md"), "day v1", "utf8");
    const service = new CheckpointService({ workspaceDir: workspace });
    const snap = await service.makeSnapshotResult({
      kind: "snap",
      ...IDENTITY,
      name: "mem state",
      message: "mem state",
    });
    writeFileSync(join(workspace, "MEMORY.md"), "mem v2", "utf8");
    writeFileSync(join(workspace, "memory", "day.md"), "day v2", "utf8");
    const result = await service.restoreWithMemory({
      target: snap.commit,
      ...IDENTITY,
    });
    expect(result.restored_paths).toContain("MEMORY.md");
    expect(readFileSync(join(workspace, "MEMORY.md"), "utf8")).toBe("mem v1");
    expect(readFileSync(join(workspace, "memory", "day.md"), "utf8")).toBe(
      "day v1",
    );
  });
  test("reset deletes checkpoint state and recreates it empty", async () => {
    const { workspace } = makeWorkspace();
    seedSessionDb(workspace, "hello");
    const service = new CheckpointService({ workspaceDir: workspace });
    await service.makeSnapshotResult({
      kind: "snap",
      ...IDENTITY,
      name: "gone",
      message: "gone",
    });
    expect(existsSync(join(workspace, "checkpoints", "shadow.git"))).toBe(true);
    await service.reset();
    expect(await service.graphEntries(10)).toEqual([]);
  });
  test("delete_sessions removes only target refs and heads", async () => {
    const { workspace } = makeWorkspace();
    seedSessionDb(workspace, "hello");
    const service = new CheckpointService({ workspaceDir: workspace });
    await service.makeSnapshotResult({
      kind: "snap",
      ...IDENTITY,
      name: "bye",
      message: "bye",
    });
    const key = sessionKey({
      channel: IDENTITY.channel,
      user_id: IDENTITY.user_id,
      session_id: IDENTITY.session_id,
    });
    expect(service.repository.getSessionHead(key)).toBeTruthy();
    const deleted = await service.deleteSessions([
      [IDENTITY.session_id, IDENTITY.user_id, IDENTITY.channel],
    ]);
    expect(deleted.length).toBeGreaterThan(0);
    expect(service.repository.getSessionHead(key)).toBeNull();
    expect(await service.graphEntries(10)).toEqual([]);
  });
});
