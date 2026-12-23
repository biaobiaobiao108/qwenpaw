import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelManager } from "../channels/manager.ts";
import type {
  ChannelDriver,
  ChannelInboundEvent,
  OnMessage,
  OnState,
} from "../channels/protocol.ts";
import type { ContentPart } from "../channel-protocol/content-part.ts";
import { validateBuiltinChannelConfig } from "./channel-routes.ts";
import { createFetchHandler } from "./server.ts";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonObj = Record<string, any>;
type Handler = ReturnType<typeof createFetchHandler>;

class FakeDriver implements ChannelDriver {
  readonly key: string;
  started = false;
  stopped = false;
  constructor(key: string) {
    this.key = key;
  }
  async start(_onMessage: OnMessage, onState?: OnState): Promise<void> {
    this.started = true;
    await onState?.("connected");
  }
  async stop(): Promise<void> {
    this.stopped = true;
  }
  async sendParts(
    _route: Record<string, string>,
    _parts: ContentPart[],
  ): Promise<void> {
    void _route;
    void _parts;
  }
  emit(event: ChannelInboundEvent): void {
    void event;
  }
}

interface Setup {
  handler: Handler;
  dir: string;
  workspace: string;
  drivers: FakeDriver[];
  manager: ChannelManager;
}

async function setup(
  opts: {
    channels?: JsonObj;
    peers?: Array<{
      agentId: string;
      agentName: string;
      config: Record<string, unknown> | null;
    }>;
  } = {},
): Promise<Setup> {
  const dir = mkdtempSync(join(tmpdir(), "qp-chanroute-"));
  const workspace = join(dir, "workspaces", "default");
  mkdirSync(workspace, { recursive: true });
  await Bun.write(
    join(dir, "config.json"),
    JSON.stringify({
      agents: {
        active_agent: "default",
        profiles: { default: { id: "default", workspace_dir: workspace } },
      },
    }),
  );
  const agentDoc: JsonObj = {
    id: "default",
    name: "Main",
    backend: "qwenpaw",
  };
  if (opts.channels !== undefined) agentDoc.channels = opts.channels;
  await Bun.write(join(workspace, "agent.json"), JSON.stringify(agentDoc));
  const drivers: FakeDriver[] = [];
  const manager = new ChannelManager({
    workspaceDir: workspace,
    loadConfigs: async () => {
      try {
        const raw = JSON.parse(
          readFileSync(join(workspace, "agent.json"), "utf8"),
        ) as JsonObj;
        return (raw.channels ?? {}) as Record<string, Record<string, unknown>>;
      } catch {
        return {};
      }
    },
    createDriver: (key) => {
      const d = new FakeDriver(key);
      drivers.push(d);
      return d;
    },
  });
  await manager.startAll();
  const handler = createFetchHandler({
    health: { startupReady: true, startedAt: 0, listLoadedAgents: () => [] },
    workingDir: dir,
    channelManagerFor: () => manager,
    channelConflictPeers: async () => opts.peers ?? [],
  });
  return { handler, dir, workspace, drivers, manager };
}

const call = (handler: Handler, path: string, init?: RequestInit) =>
  handler(new Request("http://localhost" + path, init));
const put = (body: unknown): RequestInit => ({
  method: "PUT",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

describe("validateBuiltinChannelConfig", () => {
  test("fills defaults and coerces pydantic-style scalars", () => {
    const out = validateBuiltinChannelConfig("telegram", {
      enabled: "true",
      tool_call_max_length: "42",
    });
    expect(out.enabled).toBe(true);
    expect(out.tool_call_max_length).toBe(42);
    expect(out.dm_policy).toBe("allowlist");
    expect(out.bot_prefix).toBe("");
    expect(out.show_tool_calls).toBe(true);
    expect(out.access_control_dm).toBe(true);
  });

  test("rejects bad enum, bad minimum, wrong types, non-object", () => {
    expect(() =>
      validateBuiltinChannelConfig("telegram", { dm_policy: "bogus" }),
    ).toThrow("dm_policy:");
    expect(() =>
      validateBuiltinChannelConfig("telegram", { tool_call_max_length: -1 }),
    ).toThrow("tool_call_max_length:");
    expect(() =>
      validateBuiltinChannelConfig("telegram", { bot_token: 123 }),
    ).toThrow("bot_token:");
    expect(() => validateBuiltinChannelConfig("telegram", "nope")).toThrow(
      "must be an object",
    );
  });

  test("response fields dropped, unknown keys preserved", () => {
    const out = validateBuiltinChannelConfig("telegram", {
      isBuiltin: false,
      availability: "running",
      custom_extra: 1,
    });
    expect(out.isBuiltin).toBeUndefined();
    expect(out.availability).toBeUndefined();
    expect(out.custom_extra).toBe(1);
  });
});

describe("channel routes", () => {
  test("list returns defaults for all five; types lists keys", async () => {
    const { handler, manager } = await setup();
    try {
      const res = await call(handler, "/api/channels");
      expect(res.status).toBe(200);
      const body = (await res.json()) as JsonObj;
      expect(Object.keys(body).sort()).toEqual([
        "discord",
        "feishu",
        "qq",
        "telegram",
        "wechat",
      ]);
      expect(body.telegram.enabled).toBe(false);
      expect(body.telegram.isBuiltin).toBe(true);
      expect(body.telegram.bot_token).toBe("");
      const types = await call(handler, "/api/channels/types");
      expect(await types.json()).toEqual([
        "telegram",
        "discord",
        "feishu",
        "qq",
        "wechat",
      ]);
    } finally {
      await manager.stopAll();
    }
  });

  test("schemas rows carry qrcode availability per descriptor", async () => {
    const { handler, manager } = await setup();
    try {
      const res = await call(handler, "/api/channels/schemas");
      const body = (await res.json()) as JsonObj;
      expect((body.feishu as JsonObj).qrcode_available).toBe(true);
      expect((body.qq as JsonObj).qrcode_available).toBe(true);
      expect((body.wechat as JsonObj).qrcode_available).toBe(true);
      expect((body.discord as JsonObj).qrcode_available).toBe(false);
      expect((body.telegram as JsonObj).qrcode_available).toBe(false);
      const fields = (body.telegram as JsonObj).config_fields as JsonObj[];
      expect(fields.some((f) => f.name === "bot_token")).toBe(true);
    } finally {
      await manager.stopAll();
    }
  });

  test("get one: not configured, then filled after PUT", async () => {
    const { handler, manager } = await setup();
    try {
      let res = await call(handler, "/api/channels/telegram");
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({
        detail: "Channel 'telegram' not configured",
      });
      res = await call(handler, "/api/channels/nope");
      expect(res.status).toBe(404);
      res = await call(
        handler,
        "/api/channels",
        put({ telegram: { enabled: true, bot_token: "tok" } }),
      );
      expect(res.status).toBe(200);
      const saved = (await res.json()) as JsonObj;
      expect((saved.telegram as JsonObj).bot_token).toBe("tok");
      res = await call(handler, "/api/channels/telegram");
      const one = (await res.json()) as JsonObj;
      expect(one.enabled).toBe(true);
      expect(one.dm_policy).toBe("allowlist");
      expect(one.allow_from).toEqual([]);
    } finally {
      await manager.stopAll();
    }
  });

  test("PUT validation errors are 422 and do not persist", async () => {
    const { handler, workspace, manager } = await setup();
    try {
      let res = await call(
        handler,
        "/api/channels",
        put({ telegram: { dm_policy: "bogus" } }),
      );
      expect(res.status).toBe(422);
      res = await call(handler, "/api/channels", put({ telegram: "nope" }));
      expect(res.status).toBe(422);
      const doc = JSON.parse(
        readFileSync(join(workspace, "agent.json"), "utf8"),
      ) as JsonObj;
      expect(doc.channels).toBeUndefined();
    } finally {
      await manager.stopAll();
    }
  });

  test("PUT merges into existing channels and applies to manager", async () => {
    const { handler, workspace, drivers, manager } = await setup({
      channels: { discord: { enabled: false, bot_token: "d-tok" } },
    });
    try {
      expect(drivers.length).toBe(0);
      const res = await call(
        handler,
        "/api/channels",
        put({ telegram: { enabled: true, bot_token: "t-tok" } }),
      );
      expect(res.status).toBe(200);
      const saved = (await res.json()) as JsonObj;
      expect((saved.discord as JsonObj).bot_token).toBe("d-tok");
      expect((saved.telegram as JsonObj).enabled).toBe(true);
      expect(drivers.some((d) => d.key === "telegram" && d.started)).toBe(true);
      const doc = JSON.parse(
        readFileSync(join(workspace, "agent.json"), "utf8"),
      ) as JsonObj;
      expect((doc.channels as JsonObj).telegram.enabled).toBe(true);
      // Disable again -> driver stopped.
      const res2 = await call(
        handler,
        "/api/channels",
        put({ telegram: { enabled: false } }),
      );
      expect(res2.status).toBe(200);
      const tgDriver = drivers.find((d) => d.key === "telegram") as FakeDriver;
      expect(tgDriver.stopped).toBe(true);
    } finally {
      await manager.stopAll();
    }
  });

  test("canonical /config/channels prefix works like /channels", async () => {
    const { handler, manager } = await setup();
    try {
      const res = await call(handler, "/api/config/channels/types");
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual([
        "telegram",
        "discord",
        "feishu",
        "qq",
        "wechat",
      ]);
      const one = await call(
        handler,
        "/api/config/channels/telegram",
        put({ enabled: true, bot_token: "tok" }),
      );
      expect(one.status).toBe(200);
      const body = (await one.json()) as JsonObj;
      expect(body.bot_token).toBe("tok");
      expect(body.dm_policy).toBe("allowlist");
      const got = await call(handler, "/api/config/channels/telegram");
      expect(((await got.json()) as JsonObj).bot_token).toBe("tok");
    } finally {
      await manager.stopAll();
    }
  });

  test("conflict-check reports a peer with the same bot identity", async () => {
    const { handler, manager } = await setup({
      peers: [
        {
          agentId: "other",
          agentName: "Other",
          config: { bot_token: "shared-tok" },
        },
        {
          agentId: "fine",
          agentName: "Fine",
          config: { bot_token: "different" },
        },
      ],
    });
    try {
      const post = (body: unknown): RequestInit => ({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      let res = await call(
        handler,
        "/api/config/channels/telegram/conflict-check",
        post({ enabled: true, bot_token: "shared-tok" }),
      );
      expect(await res.json()).toEqual({
        conflict: true,
        agents: [{ agent_id: "other", agent_name: "Other" }],
      });
      res = await call(
        handler,
        "/api/config/channels/telegram/conflict-check",
        post({ enabled: false, bot_token: "shared-tok" }),
      );
      expect(await res.json()).toEqual({ conflict: false, agents: [] });
      res = await call(
        handler,
        "/api/config/channels/telegram/conflict-check",
        post({ enabled: true }),
      );
      expect(await res.json()).toEqual({ conflict: false, agents: [] });
    } finally {
      await manager.stopAll();
    }
  });

  test("health and restart reflect manager state", async () => {
    const { handler, drivers, manager } = await setup({
      channels: { telegram: { enabled: true, bot_token: "t" } },
    });
    try {
      let res = await call(handler, "/api/channels/telegram/health");
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        channel: "telegram",
        status: "healthy",
        detail: "Channel is loaded and running.",
      });
      res = await call(handler, "/api/channels/discord/health");
      expect(res.status).toBe(404);
      res = await call(handler, "/api/channels/nope/health");
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({
        detail: "Channel 'nope' not available",
      });
      const before = drivers.length;
      res = await call(handler, "/api/channels/telegram/restart", {
        method: "POST",
      });
      expect(res.status).toBe(200);
      expect(drivers.length).toBe(before + 1);
      res = await call(handler, "/api/channels/discord/restart", {
        method: "POST",
      });
      expect(res.status).toBe(404);
    } finally {
      await manager.stopAll();
    }
  });
});
