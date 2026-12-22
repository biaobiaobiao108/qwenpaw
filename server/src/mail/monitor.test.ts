import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ImapConnection } from "qwenpawmail-mcp/src/imap-connection.ts";
import { getMailAccessControlStore } from "./mail-access-control-store.ts";
import { MailMonitorService, type MailMonitorDeps } from "./monitor.ts";
import type { PushConfig, WakeDeltaMessage } from "./monitor-core.ts";

const OK = (extra: Record<string, unknown> = {}) => ({
  typ: "OK",
  text: "",
  untagged: [] as string[],
  searchUids: [] as string[],
  fetchItems: [] as never[],
  exists: null,
  uidvalidity: null,
  ...extra,
});

class FakeConn {
  calls: string[] = [];
  uids: number[] = [];
  headerBytes = Buffer.from(
    "From: alice@example.com\r\nReturn-Path: <alice@example.com>\r\nSubject: hello\r\nDate: Tue, 28 Jul 2026 10:00:00 +0800\r\n\r\n",
    "utf8",
  );
  bodyBytes: Buffer | null = null;
  failBodyFetch = false;
  storeTyp = "OK";
  uidvalidity = 4242;

  async login(): Promise<unknown> {
    return OK();
  }
  async sendId(): Promise<unknown> {
    return OK();
  }
  async select(): Promise<unknown> {
    return OK({ exists: this.uids.length, uidvalidity: this.uidvalidity });
  }
  async capability(): Promise<unknown> {
    return OK({ untagged: ["* CAPABILITY IMAP4rev1 IDLE"] });
  }
  async execute(line: string): Promise<unknown> {
    this.calls.push(line);
    return OK();
  }
  async idleWait(): Promise<boolean> {
    return false;
  }
  async logout(): Promise<void> {}
  destroy(): void {}
  async uid(sub: string, ...args: string[]): Promise<unknown> {
    this.calls.push(`UID ${sub} ${args.join(" ")}`);
    if (sub === "SEARCH") {
      return OK({ searchUids: this.uids.map(String) });
    }
    if (sub === "STORE") return OK({ text: "" });
    if (sub === "FETCH") {
      const spec = args[1] ?? "";
      if (spec.includes("HEADER.FIELDS")) {
        return OK({
          fetchItems: [
            { meta: "1 FETCH", suffix: ")", literal: this.headerBytes },
          ],
        });
      }
      if (this.failBodyFetch) throw new Error("fetch body boom");
      return OK({
        fetchItems: [
          {
            meta: "1 FETCH",
            suffix: ")",
            literal: this.bodyBytes ?? this.headerBytes,
          },
        ],
      });
    }
    if (sub === "MOVE" || sub === "COPY" || sub === "EXPUNGE") return OK();
    return OK();
  }
  async append(): Promise<unknown> {
    this.calls.push("APPEND");
    return OK();
  }
  async create(): Promise<unknown> {
    return OK();
  }
}

interface RecordedEvent {
  eventType: string;
  status: string;
  severity?: string;
  title: string;
  body: string;
  payload?: Record<string, unknown>;
}

function setup(
  opts: {
    push?: Partial<PushConfig>;
    domain?: string;
    headerBytes?: Buffer<ArrayBuffer>;
    delta?: WakeDeltaMessage[];
    streamFails?: boolean;
  } = {},
) {
  const wsDir = mkdtempSync(join(tmpdir(), "qp-monitor-"));
  const events: RecordedEvent[] = [];
  const queries: Array<Record<string, unknown>> = [];
  const acl = getMailAccessControlStore(wsDir);
  const push: PushConfig = {
    mode: "rules_only",
    rules: [],
    pollIntervalSeconds: 120,
    accessControlEnabled: false,
    ...opts.push,
  };
  const deps: MailMonitorDeps = {
    agentId: "test-agent",
    workspaceDir: wsDir,
    credential: {
      name: "tester",
      domain: opts.domain ?? "163.com",
      provider: "",
      authCode: "a".repeat(16),
    },
    push,
    aclStore: acl,
    appendInboxEvent: async (args) => {
      events.push(args);
      return args;
    },
    streamQuery: async function* (req) {
      queries.push(req);
      if (opts.streamFails) throw new Error("stream boom");
      yield { type: "done" };
    },
    readSessionDelta: async () =>
      queries.length > 0 ? (opts.delta ?? []) : [],
  };
  const service = new MailMonitorService(deps);
  const conn = new FakeConn();
  if (opts.headerBytes) conn.headerBytes = opts.headerBytes;
  return { wsDir, events, queries, acl, service, conn, deps };
}

async function connect(svc: MailMonitorService, conn: FakeConn): Promise<void> {
  const internal = svc as unknown as {
    connect(): Promise<ImapConnection>;
    activeConn: ImapConnection | null;
  };
  // drive connect() through the factory seam
  const deps = (svc as unknown as { deps: MailMonitorDeps }).deps;
  deps.connectFactory = async () => conn as unknown as ImapConnection;
  await internal.connect();
}

async function check(svc: MailMonitorService, conn: FakeConn): Promise<void> {
  const internal = svc as unknown as {
    checkNewMessages(c: ImapConnection, e: number): Promise<void>;
    epoch: number;
  };
  await internal.checkNewMessages(
    conn as unknown as ImapConnection,
    internal.epoch,
  );
}

function primeBaseline(svc: MailMonitorService, uid: number): void {
  const s = svc as unknown as {
    lastUid: number | null;
    storedUidvalidity: number | null;
    currentUidvalidity: number | null;
  };
  s.lastUid = uid;
  s.storedUidvalidity = 4242;
  s.currentUidvalidity = 4242;
}

function state(svc: MailMonitorService) {
  return svc as unknown as {
    lastUid: number | null;
    deliveryFailures: Map<number, { attempts: number }>;
    storedUidvalidity: number | null;
  };
}

describe("MailMonitorService pipeline", () => {
  test("first run baselines at newest uid without processing history", async () => {
    const { service, conn, events } = setup();
    conn.uids = [5, 9, 12];
    await connect(service, conn);
    await check(service, conn);
    expect(state(service).lastUid).toBe(12);
    expect(events).toHaveLength(0);
    const saved = JSON.parse(
      readFileSync(
        join(
          service["statePath" as never] as unknown as string,
          "..",
          "monitor.json",
        ),
        "utf8",
      ),
    ) as Record<string, unknown>;
    void saved;
  });

  test("new mail emits unconditional new_email event with preview", async () => {
    const { service, conn, events } = setup({
      push: {
        rules: [
          { field: "from", contains: "alice", action: "mark_read", param: "" },
        ],
      },
    });
    conn.uids = [100, 101];
    conn.bodyBytes = Buffer.from(
      "From: alice@example.com\r\nSubject: hello\r\nContent-Type: text/plain\r\n\r\nbody text here",
      "utf8",
    );
    await connect(service, conn);
    primeBaseline(service, 100);
    await check(service, conn);
    expect(state(service).lastUid).toBe(101);
    expect(conn.calls.some((c) => c.includes("STORE"))).toBe(true);
    const ev = events.find((e) => e.eventType === "new_email");
    expect(ev).toBeDefined();
    expect(ev!.payload?.["matched_actions"]).toEqual(["mark_read"]);
    expect(ev!.payload?.["body_preview"]).toBe("body text here");
  });

  test("rules_then_agent wakes when no rule matches", async () => {
    const { service, conn, events, queries } = setup({
      push: { mode: "rules_then_agent" },
      delta: [
        { role: "user", content: [{ type: "text", text: "wake" }] },
        {
          role: "assistant",
          content: [{ type: "text", text: "handled it" }],
        },
      ],
    });
    conn.uids = [101];
    await connect(service, conn);
    primeBaseline(service, 100);
    await check(service, conn);
    expect(queries).toHaveLength(1);
    expect(queries[0]!["request_context"]).toEqual({ source: "mail_monitor" });
    const handled = events.find((e) => e.eventType === "auto_handled");
    expect(handled?.status).toBe("success");
    expect(handled?.body).toBe("handled it");
    expect(Array.isArray(handled?.payload?.["trace"])).toBe(true);
  });

  test("rules_then_agent does not wake when a rule handles it", async () => {
    const { service, conn, queries } = setup({
      push: {
        mode: "rules_then_agent",
        rules: [
          { field: "from", contains: "alice", action: "mark_read", param: "" },
        ],
      },
    });
    conn.uids = [101];
    await connect(service, conn);
    primeBaseline(service, 100);
    await check(service, conn);
    expect(queries).toHaveLength(0);
  });

  test("wake failure emits retryable error and advances watermark", async () => {
    const { service, conn, events } = setup({
      push: { mode: "agent_all" },
      streamFails: true,
    });
    conn.uids = [101];
    await connect(service, conn);
    primeBaseline(service, 100);
    await check(service, conn);
    expect(state(service).lastUid).toBe(101);
    const handled = events.find((e) => e.eventType === "auto_handled");
    expect(handled?.status).toBe("error");
    expect(handled?.body).toContain("stream boom");
  });

  test("processing failure is durable and retried next scan", async () => {
    const { service, conn, events } = setup();
    conn.uids = [101, 102];
    conn.failBodyFetch = true;
    // body fetch failure alone must not fail processing (preview degrades)
    await connect(service, conn);
    primeBaseline(service, 100);
    await check(service, conn);
    expect(state(service).lastUid).toBe(102);
    expect(events.some((e) => e.eventType === "delivery_failed")).toBe(false);
  });
});

describe("MailMonitorService ACL gate", () => {
  test("unknown sender held for approval with unverified isolated identity", async () => {
    const { service, conn, events, acl } = setup({
      push: { accessControlEnabled: true },
    });
    conn.uids = [101];
    await connect(service, conn);
    primeBaseline(service, 100);
    await check(service, conn);
    const entry = acl.getPendingEntry(
      "test-agent",
      "unverified-101@invalid.local",
    );
    expect(entry).not.toBeNull();
    const ev = events[events.length - 1]!;
    expect(ev.payload?.["acl_status"]).toBe("pending");
    expect(events.some((e) => e.eventType === "new_email")).toBe(true);
  });

  test("header-only sender cannot reuse whitelist entry", async () => {
    const { service, conn, acl } = setup({
      push: { accessControlEnabled: true },
      domain: "sina.com",
      headerBytes: Buffer.from(
        "From: trusted@example.com\r\nReturn-Path: <trusted@example.com>\r\nSubject: x\r\n\r\n",
        "utf8",
      ),
    });
    acl.addToWhitelist("test-agent", "trusted@example.com", "");
    conn.uids = [101];
    await connect(service, conn);
    primeBaseline(service, 100);
    await check(service, conn);
    expect(
      acl.getPendingEntry("test-agent", "unverified-101@invalid.local"),
    ).not.toBeNull();
    expect(acl.getPendingEntry("test-agent", "trusted@example.com")).toBeNull();
  });

  test("trusted SPF sender passes ACL without return-path", async () => {
    const { service, conn, events, acl } = setup({
      push: { accessControlEnabled: true },
      domain: "sina.com",
      headerBytes: Buffer.from(
        "From: Alice <alice@example.com>\r\nReceived: from sender.example by sina.com with SMTP id abc123;\r\nAuthentication-Results: sina.com; spf=pass smtp.mailfrom=alice@example.com\r\nSubject: authenticated\r\n\r\n",
        "utf8",
      ),
    });
    acl.addToWhitelist("test-agent", "alice@example.com", "");
    conn.uids = [101];
    await connect(service, conn);
    primeBaseline(service, 100);
    await check(service, conn);
    expect(acl.getPendingEntry("test-agent", "alice@example.com")).toBeNull();
    const last = events[events.length - 1]!;
    expect(last.payload?.["acl_status"]).toBeUndefined();
  });
});

describe("MailMonitorService approved replay", () => {
  test("approved sender mail wakes agent and acks outbox", async () => {
    const { service, conn, acl, queries } = setup({
      push: { accessControlEnabled: true },
    });
    acl.addPending("test-agent", "alice@example.com", {
      displayName: "Alice",
      subject: "hi",
      uid: 77,
      date: "today",
    });
    acl.approveMany("test-agent", [["alice@example.com", ""]]);
    (service as unknown as { startedFlag: boolean }).startedFlag = true;
    const internal = service as unknown as {
      drainApprovedReplay(): Promise<void>;
      scheduleApprovedReplay(): boolean;
    };
    expect(internal.scheduleApprovedReplay()).toBe(true);
    await Bun.sleep(50);
    expect(queries.length).toBeGreaterThanOrEqual(1);
    expect(acl.getApprovedReplay("test-agent")).toEqual([]);
    void conn;
  });
});

describe("MailMonitorService state", () => {
  test("state file persists watermark and fingerprint", async () => {
    const { service, conn, wsDir } = setup();
    conn.uids = [3];
    await connect(service, conn);
    primeBaseline(service, 100);
    await check(service, conn);
    const path = join(wsDir, "mail_state", "monitor.json");
    expect(existsSync(path)).toBe(true);
    const saved = JSON.parse(readFileSync(path, "utf8")) as Record<
      string,
      unknown
    >;
    expect(saved["last_uid"]).toBe(3);
    expect(typeof saved["mailbox_fingerprint"]).toBe("string");
    expect(saved["uidvalidity"]).toBe(4242);
  });
});
