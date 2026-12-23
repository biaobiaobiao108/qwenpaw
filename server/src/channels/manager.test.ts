import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ChannelDriver,
  ChannelInboundEvent,
  OnMessage,
  OnState,
} from "./protocol.ts";
import type { ContentPart } from "../channel-protocol/content-part.ts";
import {
  ChannelManager,
  splitBatchByAclIdentity,
  mergeEvents,
  type ChannelDispatchRequest,
} from "./manager.ts";
import { UnifiedQueueManager } from "./queue.ts";

class FakeDriver implements ChannelDriver {
  readonly key: string;
  started = false;
  stopped = false;
  onMessage: OnMessage | null = null;
  sent: { route: Record<string, string>; parts: ContentPart[] }[] = [];
  typing: string[] = [];
  failStart = false;
  constructor(key: string) {
    this.key = key;
  }
  async start(onMessage: OnMessage, onState?: OnState): Promise<void> {
    this.onMessage = onMessage;
    if (this.failStart) throw new Error("boom");
    this.started = true;
    await onState?.("connected");
  }
  async stop(): Promise<void> {
    this.stopped = true;
    this.onMessage = null;
  }
  async sendParts(
    route: Record<string, string>,
    parts: ContentPart[],
  ): Promise<void> {
    this.sent.push({ route, parts });
  }
  startTyping(handle: string, route: Record<string, string>): void {
    this.typing.push(`start:${handle}:${route.session_id ?? ""}`);
  }
  async finishTyping(handle: string): Promise<void> {
    this.typing.push(`finish:${handle}`);
  }
  async emit(event: ChannelInboundEvent): Promise<void> {
    await this.onMessage?.(event);
  }
}

function makeEvent(
  over: Partial<ChannelInboundEvent> = {},
): ChannelInboundEvent {
  return {
    event_id: "e1",
    sender_id: "user1",
    acl_sender_id: "user1",
    session_id: "sess-1",
    user_id: "user1",
    content_parts: [{ type: "text", text: "hello" }],
    meta: { is_group: "false" },
    ...over,
  };
}

async function until(fn: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeoutMs) throw new Error("until timeout");
    await Bun.sleep(2);
  }
}

function makeManager(
  configs: Record<string, Record<string, unknown>>,
  opts: { failKeys?: string[] } = {},
) {
  const ws = mkdtempSync(join(tmpdir(), "qp-chanmgr-"));
  const drivers = new Map<string, FakeDriver>();
  const dispatched: ChannelDispatchRequest[] = [];
  const manager = new ChannelManager({
    workspaceDir: ws,
    loadConfigs: async () => configs,
    createDriver: (key) => {
      const d = new FakeDriver(key);
      if (opts.failKeys?.includes(key)) d.failStart = true;
      drivers.set(key, d);
      return d;
    },
  });
  manager.setDispatchHandler(async (req) => {
    dispatched.push(req);
  });
  return { manager, drivers, dispatched, ws };
}

describe("UnifiedQueueManager", () => {
  test("serializes per key, parallel across keys, drains batches", async () => {
    const order: string[] = [];
    const qm = new UnifiedQueueManager<string>(
      async (batch) => {
        for (const item of batch) {
          await Bun.sleep(item === "slow" ? 20 : 1);
          order.push(item);
        }
      },
      { queueMaxsize: 10 },
    );
    qm.startCleanupLoop();
    try {
      await qm.enqueue("ch", "s1", 0, "slow");
      await qm.enqueue("ch", "s1", 0, "a");
      await qm.enqueue("ch", "s1", 0, "b");
      await qm.enqueue("ch", "s2", 0, "fast");
      const ok = await qm.drain(null, { timeoutMs: 2000 });
      expect(ok).toBe(true);
      expect(order.indexOf("slow")).toBeLessThan(order.indexOf("a"));
      expect(order.indexOf("a")).toBeLessThan(order.indexOf("b"));
      expect(order).toContain("fast");
      const metrics = qm.getMetrics();
      expect(metrics.total_queues).toBeGreaterThan(0);
      const s1 = metrics.queues.find((q) => q.session_id === "s1");
      expect(s1?.processed_count).toBe(3);
    } finally {
      await qm.stopAll();
    }
  });

  test("capacity timeout rejects with QUEUE_CAPACITY_TIMEOUT", async () => {
    let release: () => void = () => undefined;
    const qm = new UnifiedQueueManager<string>(
      async () => {
        await new Promise<void>((r) => {
          release = r;
        });
      },
      { queueMaxsize: 1 },
    );
    try {
      await qm.enqueue("ch", "s", 0, "first");
      await qm.enqueue("ch", "s", 0, "second");
      const res = await qm.admit("ch", "s", 0, "third", { timeoutMs: 30 });
      expect(res.accepted).toBe(false);
      expect(res.reasonCode).toBe("QUEUE_CAPACITY_TIMEOUT");
      release();
      await qm.drain(null, { timeoutMs: 1000 });
    } finally {
      release();
      await qm.stopAll().catch(() => undefined);
    }
  });

  test("guard rejection returns immediately; closed rejects QUEUE_CLOSED", async () => {
    const qm = new UnifiedQueueManager<string>(async () => undefined);
    const res = await qm.admit("ch", "s", 0, "x", {
      admissionGuard: () => ({
        accepted: false,
        reasonCode: "QUEUE_UNAVAILABLE",
        retryable: true,
      }),
    });
    expect(res.reasonCode).toBe("QUEUE_UNAVAILABLE");
    await qm.stopAll();
    const after = await qm.admit("ch", "s", 0, "x");
    expect(after.reasonCode).toBe("QUEUE_CLOSED");
  });

  test("clearQueue drops pending items", async () => {
    let release: () => void = () => undefined;
    const handled: string[] = [];
    const qm = new UnifiedQueueManager<string>(
      async (batch) => {
        handled.push(...batch);
        await new Promise<void>((r) => {
          release = r;
        });
      },
      { queueMaxsize: 10 },
    );
    try {
      await qm.enqueue("ch", "s", 0, "inflight");
      await until(() => handled.length === 1);
      await qm.enqueue("ch", "s", 0, "pending1");
      await qm.enqueue("ch", "s", 0, "pending2");
      const cleared = await qm.clearQueue("ch", "s", 0);
      expect(cleared).toBe(2);
      release();
      await qm.drain(null, { timeoutMs: 1000 });
      expect(handled).toEqual(["inflight"]);
    } finally {
      release();
      await qm.stopAll().catch(() => undefined);
    }
  });
});

describe("batch merge helpers", () => {
  test("splits runs by acl identity", () => {
    const a1 = makeEvent({ event_id: "1", acl_sender_id: "a" });
    const a2 = makeEvent({ event_id: "2", acl_sender_id: "a" });
    const b1 = makeEvent({ event_id: "3", acl_sender_id: "b" });
    const a3 = makeEvent({ event_id: "4", acl_sender_id: "a" });
    const groups = splitBatchByAclIdentity([a1, a2, b1, a3]);
    expect(groups.map((g) => g.length)).toEqual([2, 1, 1]);
  });

  test("mergeEvents concatenates parts, later message_id wins", () => {
    const merged = mergeEvents([
      makeEvent({ meta: { message_id: "m1", keep: "k" } }),
      makeEvent({
        event_id: "2",
        meta: { message_id: "m2" },
        content_parts: [{ type: "text", text: "second" }],
      }),
    ]);
    expect(merged.content_parts.length).toBe(2);
    expect(merged.meta.message_id).toBe("m2");
    expect(merged.meta.keep).toBe("k");
  });
});

describe("ChannelManager", () => {
  test("starts enabled channels only; failed start recorded", async () => {
    const { manager, drivers } = makeManager(
      {
        telegram: { enabled: true },
        discord: { enabled: false },
        feishu: { enabled: true },
      },
      { failKeys: ["feishu"] },
    );
    try {
      await manager.startAll();
      expect(drivers.get("telegram")?.started).toBe(true);
      expect(drivers.has("discord")).toBe(false);
      expect(manager.channelState("telegram")).toBe("connected");
      expect(manager.channelState("feishu")).toBe("failed");
      const health = manager.getChannelHealth("telegram");
      expect(health.status).toBe("healthy");
      expect(() => manager.getChannelHealth("discord")).toThrow(
        "Channel not found",
      );
    } finally {
      await manager.stopAll();
    }
  });

  test("dispatches inbound events with reply routed to driver", async () => {
    const { manager, drivers, dispatched } = makeManager({
      telegram: {
        enabled: true,
        access_control_dm: false,
        access_control_group: false,
      },
    });
    try {
      await manager.startAll();
      const driver = drivers.get("telegram") as FakeDriver;
      await driver.emit(makeEvent());
      await until(() => dispatched.length === 1);
      const req = dispatched[0] as ChannelDispatchRequest;
      expect(req.channel).toBe("telegram");
      expect(req.event.content_parts).toEqual([
        { type: "text", text: "hello" },
      ]);
      await req.reply([{ type: "text", text: "hi back" }]);
      expect(driver.sent.length).toBe(1);
      expect(driver.sent[0]?.parts).toEqual([
        { type: "text", text: "hi back" },
      ]);
      await until(() => driver.typing.length === 2);
      expect(driver.typing[0]).toStartWith("start:turn:");
      const handle = (driver.typing[0] as string)
        .slice("start:".length)
        .replace(/:$/, "");
      expect(driver.typing[1]).toBe(`finish:${handle}`);
    } finally {
      await manager.stopAll();
    }
  });

  test("typing finishes even when the dispatch handler throws", async () => {
    const { manager, drivers } = makeManager({
      telegram: {
        enabled: true,
        access_control_dm: false,
        access_control_group: false,
      },
    });
    manager.setDispatchHandler(async () => {
      throw new Error("turn exploded");
    });
    try {
      await manager.startAll();
      const driver = drivers.get("telegram") as FakeDriver;
      await driver.emit(makeEvent({ event_id: "e-typing" }));
      await until(() => driver.typing.length === 2);
      expect(driver.typing[0]).toStartWith("start:turn:");
      expect(driver.typing[1]).toStartWith("finish:turn:");
    } finally {
      await manager.stopAll();
    }
  });

  test("access control pending blocks and sends deny notice", async () => {
    const { manager, drivers, dispatched } = makeManager({
      telegram: { enabled: true, access_control_dm: true },
    });
    try {
      await manager.startAll();
      const driver = drivers.get("telegram") as FakeDriver;
      await driver.emit(makeEvent({ meta: { is_group: "false" } }));
      await until(() => driver.sent.length === 1);
      await Bun.sleep(30);
      expect(dispatched.length).toBe(0);
      expect(driver.sent[0]?.parts[0]?.type).toBe("text");
      const notice = driver.sent[0]?.parts[0] as { text: string };
      expect(notice.text).toContain("user1");
      const store = manager.accessStoreRef();
      expect(store.getAllPending().map((p) => p.user_id)).toEqual(["user1"]);
      store.approvePending("telegram", "user1");
      await driver.emit(makeEvent({ event_id: "e2" }));
      await until(() => dispatched.length === 1);
    } finally {
      await manager.stopAll();
    }
  });

  test("open policy with legacy allow_from does not block; unknown sender blocked when controlled", async () => {
    const { manager, drivers, dispatched } = makeManager({
      telegram: {
        enabled: true,
        allow_from: ["someone-else"],
        access_control_dm: true,
      },
    });
    try {
      await manager.startAll();
      const driver = drivers.get("telegram") as FakeDriver;
      await driver.emit(
        makeEvent({
          acl_sender_id: "",
          sender_id: "",
          meta: { is_group: "false" },
        }),
      );
      await Bun.sleep(40);
      expect(dispatched.length).toBe(0);
      const store = manager.accessStoreRef();
      expect(store.getAllPending().length).toBe(0);
    } finally {
      await manager.stopAll();
    }
  });

  test("unknown sender blocked by default policy even without explicit allowlist config", async () => {
    const { manager, drivers, dispatched } = makeManager({
      telegram: { enabled: true },
    });
    try {
      await manager.startAll();
      const driver = drivers.get("telegram") as FakeDriver;
      await driver.emit(
        makeEvent({
          acl_sender_id: "",
          sender_id: "",
          meta: { is_group: "false" },
        }),
      );
      await Bun.sleep(40);
      expect(dispatched.length).toBe(0);
    } finally {
      await manager.stopAll();
    }
  });

  test("open policy still dispatches unknown sender when explicitly configured", async () => {
    const { manager, drivers, dispatched } = makeManager({
      telegram: {
        enabled: true,
        dm_policy: "open",
        group_policy: "open",
        access_control_dm: false,
        access_control_group: false,
      },
    });
    try {
      await manager.startAll();
      const driver = drivers.get("telegram") as FakeDriver;
      await driver.emit(
        makeEvent({
          acl_sender_id: "",
          sender_id: "",
          meta: { is_group: "false" },
        }),
      );
      await until(() => dispatched.length === 1);
    } finally {
      await manager.stopAll();
    }
  });

  test("no-text debounce buffers media until text arrives", async () => {
    const { manager, drivers, dispatched } = makeManager({
      telegram: {
        enabled: true,
        access_control_dm: false,
        access_control_group: false,
      },
    });
    try {
      await manager.startAll();
      const driver = drivers.get("telegram") as FakeDriver;
      await driver.emit(
        makeEvent({
          event_id: "m1",
          content_parts: [{ type: "image", image_url: "/tmp/x.png" }],
        }),
      );
      await Bun.sleep(40);
      expect(dispatched.length).toBe(0);
      await driver.emit(
        makeEvent({
          event_id: "m2",
          content_parts: [{ type: "text", text: "look" }],
        }),
      );
      await until(() => dispatched.length === 1);
      const parts = dispatched[0]?.event.content_parts ?? [];
      expect(parts.map((p) => p.type)).toEqual(["image", "text"]);
    } finally {
      await manager.stopAll();
    }
  });

  test("require_mention drops group messages without mention", async () => {
    const { manager, drivers, dispatched } = makeManager({
      telegram: {
        enabled: true,
        require_mention: true,
        access_control_dm: false,
        access_control_group: false,
      },
    });
    try {
      await manager.startAll();
      const driver = drivers.get("telegram") as FakeDriver;
      await driver.emit(
        makeEvent({ meta: { is_group: "true", bot_mentioned: "false" } }),
      );
      await Bun.sleep(40);
      expect(dispatched.length).toBe(0);
      await driver.emit(
        makeEvent({
          event_id: "e2",
          meta: { is_group: "true", bot_mentioned: "true" },
        }),
      );
      await until(() => dispatched.length === 1);
    } finally {
      await manager.stopAll();
    }
  });

  test("applyChannelConfig restarts enabled and stops disabled", async () => {
    const { manager, drivers } = makeManager({
      telegram: { enabled: true },
    });
    try {
      await manager.startAll();
      const first = drivers.get("telegram") as FakeDriver;
      await manager.applyChannelConfig("telegram", { enabled: true });
      expect(first.stopped).toBe(true);
      const second = drivers.get("telegram") as FakeDriver;
      expect(second).not.toBe(first);
      expect(manager.channelState("telegram")).toBe("connected");
      await manager.applyChannelConfig("telegram", { enabled: false });
      expect(second.stopped).toBe(true);
      expect(manager.channelState("telegram")).toBe("stopped");
      expect(() => manager.getChannelHealth("telegram")).toThrow();
    } finally {
      await manager.stopAll();
    }
  });

  test("allow_from imported into fresh store on startAll", async () => {
    const { manager } = makeManager({
      telegram: { enabled: false, allow_from: ["legacy-user"] },
    });
    try {
      await manager.startAll();
      expect(
        manager.accessStoreRef().isWhitelisted("telegram", "legacy-user"),
      ).toBe(true);
    } finally {
      await manager.stopAll();
    }
  });

  test("missing access-control fields use the secure schema defaults", async () => {
    const { manager, drivers, dispatched } = makeManager({
      telegram: { enabled: true },
    });
    try {
      await manager.startAll();
      const driver = drivers.get("telegram") as FakeDriver;
      await driver.emit(
        makeEvent({ sender_id: "stranger", acl_sender_id: "stranger" }),
      );
      await until(() => driver.sent.length === 1);
      expect(dispatched.length).toBe(0);
      expect(manager.accessStoreRef().getAllPending().length).toBe(1);
    } finally {
      await manager.stopAll();
    }
  });
});

describe("ChannelManager.sendEvent", () => {
  async function startedManager(
    configs: Record<string, Record<string, unknown>>,
  ) {
    const made = makeManager(configs);
    await made.manager.startAll();
    return made;
  }
  test("completed message is rendered and sent with route meta", async () => {
    const { manager, drivers } = await startedManager({
      telegram: { enabled: true, bot_prefix: "Bot" },
    });
    const driver = drivers.get("telegram")!;
    await manager.sendEvent({
      channel: "telegram",
      userId: "u1",
      sessionId: "s1",
      event: {
        object: "message",
        type: "message",
        status: "completed",
        content: [{ type: "text", text: "done" }],
      },
      meta: { extra: "x" },
    });
    expect(driver.sent.length).toBe(1);
    expect(driver.sent[0]!.route).toEqual({
      extra: "x",
      session_id: "s1",
      user_id: "u1",
      bot_prefix: "Bot",
    });
    expect(driver.sent[0]!.parts).toEqual([{ type: "text", text: "done" }]);
  });
  test("non-completed and non-message events are dropped", async () => {
    const { manager, drivers } = await startedManager({
      telegram: { enabled: true },
    });
    const driver = drivers.get("telegram")!;
    await manager.sendEvent({
      channel: "telegram",
      userId: "u1",
      sessionId: "s1",
      event: { object: "response", status: "completed", content: [] },
    });
    await manager.sendEvent({
      channel: "telegram",
      userId: "u1",
      sessionId: "s1",
      event: {
        object: "message",
        type: "message",
        status: "in_progress",
        content: [{ type: "text", text: "partial" }],
      },
    });
    expect(driver.sent.length).toBe(0);
  });
  test("unknown channel throws channel not found", async () => {
    const { manager } = await startedManager({ telegram: { enabled: true } });
    await expect(
      manager.sendEvent({
        channel: "nope",
        userId: "u1",
        sessionId: "s1",
        event: { object: "message", status: "completed", content: [] },
      }),
    ).rejects.toThrow("channel not found: nope");
  });
  test("console channel without driver appends to push sink", async () => {
    const pushed: Array<{ sessionId: string; text: string }> = [];
    const ws = mkdtempSync(join(tmpdir(), "qp-chanmgr-console-"));
    const manager = new ChannelManager({
      workspaceDir: ws,
      loadConfigs: async () => ({}),
      consolePushAppend: (sessionId, text) => {
        pushed.push({ sessionId, text });
      },
    });
    await manager.sendText({
      channel: "console",
      userId: "u1",
      sessionId: "s1",
      text: "  hello  ",
    });
    await manager.sendText({
      channel: "console",
      userId: "u1",
      sessionId: "s1",
      text: "suppressed",
      meta: { suppress_console_push: true },
    });
    await manager.sendEvent({
      channel: "console",
      userId: "u1",
      sessionId: "s2",
      event: {
        object: "message",
        type: "message",
        status: "completed",
        content: [{ type: "text", text: "done" }],
      },
    });
    expect(pushed).toEqual([
      { sessionId: "s1", text: "hello" },
      { sessionId: "s2", text: "done" },
    ]);
  });
  test("model fallback and media omission notices sent once per turn", async () => {
    const { manager, drivers } = await startedManager({
      telegram: { enabled: true },
    });
    const driver = drivers.get("telegram")!;
    const event = {
      object: "message",
      type: "message",
      status: "completed",
      content: [{ type: "text", text: "hi" }],
      metadata: {
        metadata: {
          qwenpaw_model_fallbacks: [
            {
              type: "model_fallback",
              from_provider_id: "p1",
              from_model_id: "m1",
              to_provider_id: "p2",
              to_model_id: "m2",
              reason_kind: "rate_limit",
            },
            {
              type: "model_fallback",
              from_provider_id: "p1",
              from_model_id: "m1",
              to_provider_id: "p2",
              to_model_id: "m2",
              reason_kind: "rate_limit",
            },
          ],
          qwenpaw_media_omitted: { count: 2, reason: "too large" },
        },
      },
    };
    const dispatched: Record<string, unknown> = {};
    await manager.sendEvent({
      channel: "telegram",
      userId: "u1",
      sessionId: "s1",
      event,
      dispatched,
    });
    await manager.sendEvent({
      channel: "telegram",
      userId: "u1",
      sessionId: "s1",
      event,
      dispatched,
    });
    expect(driver.sent.length).toBe(4);
    expect(driver.sent[1]!.parts).toEqual([
      {
        type: "text",
        text: "Model switched from p1:m1 to p2:m2 (rate_limit).\n2 media item(s) did not reach the model (too large). The original files are still available.",
      },
    ]);
    // Second event: content again, fallback again, omission deduped.
    expect(driver.sent[3]!.parts).toEqual([
      {
        type: "text",
        text: "Model switched from p1:m1 to p2:m2 (rate_limit).",
      },
    ]);
  });
});
