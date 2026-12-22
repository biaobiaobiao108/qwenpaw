import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HistoryStore } from "./history.ts";
import {
  MIGRATION_KEY,
  PENDING_MIGRATION,
  importSessionHistory,
  invalidateAgentMigration,
  loadChatSessionIdMap,
  migrateAgentHistory,
  sessionRelativePaths,
  syncSessionsToHistory,
} from "./sync.ts";

let dir: string;
let ws: string;
let dbPath: string;
let sessionsDir: string;
let chatsPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-sync-"));
  ws = join(dir, "ws");
  sessionsDir = join(ws, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  dbPath = join(dir, "history.db");
  chatsPath = join(ws, "chats.json");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeSession(rel: string, msgs: unknown[]): void {
  const full = join(sessionsDir, ...rel.split("/"));
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(
    full,
    JSON.stringify({
      agent: { state: { session_id: "embedded-1", context: msgs } },
    }),
    "utf8",
  );
}

function writeChats(chats: unknown[]): void {
  writeFileSync(chatsPath, JSON.stringify({ version: 1, chats }), "utf8");
}

const MSG1 = {
  id: "m1",
  role: "user",
  content: [{ type: "text", text: "hello tank world" }],
  timestamp: "2026-01-01T00:00:00+00:00",
};
const MSG2 = {
  id: "m2",
  role: "assistant",
  content: [
    { type: "text", text: "working on it" },
    {
      type: "tool_use",
      id: "call-1",
      name: "shell",
      input: { command: "ls" },
    },
  ],
  timestamp: "2026-01-01T00:01:00+00:00",
};
const MSG3 = {
  id: "m3",
  role: "user",
  content: [
    {
      type: "tool_result",
      id: "call-1",
      name: "shell",
      output: "file.txt",
      state: "success",
    },
  ],
  timestamp: "2026-01-01T00:02:00+00:00",
};

describe("sessionRelativePaths", () => {
  test("filename and channel variants", () => {
    expect([...sessionRelativePaths("s1", "u1", "console")].sort()).toEqual([
      "console/u1_s1.json",
      "u1_s1.json",
    ]);
    expect([...sessionRelativePaths("s1", "s1")]).toEqual(["s1.json"]);
    expect(sessionRelativePaths("discord:dm:123", "", "")).toEqual(
      new Set(["discord--dm--123.json"]),
    );
  });
});

describe("loadChatSessionIdMap", () => {
  test("missing path is an explicit error", () => {
    const reg = loadChatSessionIdMap(null);
    expect(reg.error).toContain("not supplied");
  });
  test("unreadable/invalid registry errors", () => {
    expect(loadChatSessionIdMap(join(dir, "nope.json")).error).toContain(
      "cannot read",
    );
    writeFileSync(chatsPath, "{broken", "utf8");
    expect(loadChatSessionIdMap(chatsPath).error).toContain("cannot read");
    writeChats([{ session_id: "s1" }]);
    expect(loadChatSessionIdMap(chatsPath).error).toContain("invalid");
  });
});

describe("syncSessionsToHistory", () => {
  test("imports registered session, dedups on rerun via manifest skip", () => {
    writeSession("console/s1.json", [MSG1, MSG2, MSG3]);
    writeChats([{ session_id: "s1", user_id: "s1", channel: "console" }]);
    const history = new HistoryStore(dbPath);
    const report = syncSessionsToHistory({
      history,
      sessionsDir,
      chatsPath,
      agentId: "agent-a",
    });
    expect(report.registryError).toBeNull();
    expect(report.sessions).toBe(1);
    expect(report.rowsInserted).toBe(3);
    expect(history.count("s1")).toBe(3);
    expect(existsSync(join(sessionsDir, ".synced.json"))).toBe(true);

    const again = syncSessionsToHistory({
      history,
      sessionsDir,
      chatsPath,
      agentId: "agent-a",
    });
    expect(again.skippedFiles).toBe(1);
    expect(again.rowsInserted).toBe(0);
    expect(history.count("s1")).toBe(3);
    history.close();
  });

  test("orphan file not imported; missing registry blocks all", () => {
    writeSession("orphan.json", [MSG1]);
    writeChats([{ session_id: "other", user_id: "u", channel: "console" }]);
    const history = new HistoryStore(dbPath);
    const report = syncSessionsToHistory({
      history,
      sessionsDir,
      chatsPath,
      agentId: "agent-a",
    });
    expect(report.orphanedFiles).toBe(1);
    expect(history.count("orphan")).toBe(0);

    const blocked = syncSessionsToHistory({
      history,
      sessionsDir,
      chatsPath: join(dir, "missing.json"),
      agentId: "agent-a",
    });
    expect(blocked.registryError).not.toBeNull();
    expect(blocked.files[0]?.blocked).toBe(true);
    expect(blocked.summary()).toContain("migration blocked");
    history.close();
  });

  test("retention cutoff skips old messages", () => {
    writeSession("s1.json", [MSG1, MSG2]);
    writeChats([{ session_id: "s1", user_id: "s1", channel: "console" }]);
    const history = new HistoryStore(dbPath);
    const report = syncSessionsToHistory({
      history,
      sessionsDir,
      chatsPath,
      agentId: "agent-a",
      retentionDays: 1,
    });
    expect(report.agedOut).toBe(2);
    history.close();
  });

  test("dry run inserts nothing", () => {
    writeSession("s1.json", [MSG1]);
    writeChats([{ session_id: "s1", user_id: "s1", channel: "console" }]);
    const history = new HistoryStore(dbPath);
    const report = syncSessionsToHistory({
      history,
      sessionsDir,
      chatsPath,
      agentId: "agent-a",
      dryRun: true,
    });
    expect(report.files[0]?.rowsProcessed).toBe(1);
    expect(history.count("s1")).toBe(0);
    history.close();
  });

  test("legacy memory shape and bad messages tolerated", () => {
    writeFileSync(
      join(sessionsDir, "leg.json"),
      JSON.stringify({
        agent: {
          memory: {
            content: [[MSG1, ["mark"]], { garbage: true }, "nonsense"],
          },
        },
      }),
      "utf8",
    );
    writeChats([{ session_id: "leg", user_id: "leg", channel: "console" }]);
    const history = new HistoryStore(dbPath);
    const report = syncSessionsToHistory({
      history,
      sessionsDir,
      chatsPath,
      agentId: "agent-a",
      useManifest: false,
    });
    expect(report.files[0]?.messages).toBe(1);
    expect(report.files[0]?.unparseable).toBe(2);
    expect(history.count("leg")).toBe(1);
    history.close();
  });
});

describe("migrateAgentHistory / invalidate / import", () => {
  test("migration completes once then skips; pending forces resync", () => {
    writeSession("s1.json", [MSG1]);
    writeChats([{ session_id: "s1", user_id: "s1", channel: "console" }]);
    const history = new HistoryStore(dbPath);
    migrateAgentHistory(history, ws, "agent-a", 0);
    expect(history.migrationComplete("agent-a", MIGRATION_KEY)).toBe(true);
    expect(history.count("s1")).toBe(1);
    migrateAgentHistory(history, ws, "agent-a", 0);
    expect(history.count("s1")).toBe(1);

    invalidateAgentMigration(ws);
    expect(existsSync(join(ws, PENDING_MIGRATION))).toBe(true);
    migrateAgentHistory(history, ws, "agent-a", 0);
    expect(existsSync(join(ws, PENDING_MIGRATION))).toBe(false);
    expect(history.count("s1")).toBe(1);
    history.close();
  });

  test("importSessionHistory backfills one session", () => {
    writeSession("console/u1_s1.json", [MSG1, MSG2]);
    const history = new HistoryStore(dbPath);
    importSessionHistory({
      history,
      workspaceDir: ws,
      agentId: "agent-a",
      sessionId: "s1",
      userId: "u1",
      channel: "console",
      retentionDays: 0,
    });
    expect(history.count("s1")).toBe(2);
    expect(() =>
      importSessionHistory({
        history,
        workspaceDir: ws,
        agentId: "agent-a",
        sessionId: "missing",
        userId: "u1",
        channel: "console",
        retentionDays: 0,
      }),
    ).toThrow("missing");
    history.close();
  });

  test("manifest content survives on disk", () => {
    writeSession("s1.json", [MSG1]);
    writeChats([{ session_id: "s1", user_id: "s1", channel: "console" }]);
    const history = new HistoryStore(dbPath);
    syncSessionsToHistory({ history, sessionsDir, chatsPath, agentId: "a" });
    const manifest = JSON.parse(
      readFileSync(join(sessionsDir, ".synced.json"), "utf8"),
    ) as { files: Record<string, { sha256?: string }> };
    expect(manifest.files["s1.json"]?.sha256).toBeTruthy();
    history.close();
  });
});
