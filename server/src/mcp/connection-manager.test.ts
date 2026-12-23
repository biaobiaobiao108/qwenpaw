import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SecretStore } from "../security/secret-store.ts";
import type {
  McpClientConnection,
  McpClientConnector,
  McpClientHooks,
  McpToolInfo,
  McpToolsClientDeps,
} from "./client.ts";
import { McpConnectionManager } from "./connection-manager.ts";
import { CredentialStore } from "./stores.ts";
import type { DriverCard } from "./types.ts";

function credentialStore(): CredentialStore {
  const dir = mkdtempSync(join(tmpdir(), "qp-mcp-manager-"));
  const secretDir = join(dir, "secret");
  mkdirSync(secretDir, { recursive: true });
  return new CredentialStore(
    join(dir, "credentials.yaml"),
    new SecretStore(secretDir, { QWENPAW_DISABLE_KEYRING: "1" }),
  );
}

function card(overrides: Partial<DriverCard> = {}): DriverCard {
  return {
    name: "remote",
    protocol: "mcp",
    endpoint: {
      transport: "streamable_http",
      url: "http://mcp.test/mcp",
      headers: {},
      http_timeout: 2,
    },
    credentials: {},
    config: { display_name: "Remote", description: "", tools: null },
    enabled: true,
    policy: { default_effect: "allow", rules: [] },
    ...overrides,
  };
}

interface TrackedConnection extends McpClientConnection {
  readonly id: number;
  readonly hooks: McpClientHooks;
  readonly calls: Array<{ name: string; input: Record<string, unknown> }>;
  listCalls: number;
  closeCalls: number;
  closed: boolean;
  failure: Error | null;
}

function trackedConnection(
  id: number,
  hooks: McpClientHooks,
): TrackedConnection {
  const connection: TrackedConnection = {
    id,
    hooks,
    calls: [],
    listCalls: 0,
    closeCalls: 0,
    closed: false,
    failure: null,
    isClosed: () => connection.closed,
    async listTools(): Promise<McpToolInfo[]> {
      connection.listCalls += 1;
      if (connection.failure) throw connection.failure;
      return [
        {
          name: "echo",
          description: `connection-${id}:list-${connection.listCalls}`,
          enabled: true,
          input_schema: { type: "object" },
        },
      ];
    },
    async callTool(name, input) {
      connection.calls.push({ name, input });
      return { content: [{ type: "text", text: `connection-${id}` }] };
    },
    async close(): Promise<void> {
      connection.closeCalls += 1;
      connection.closed = true;
    },
  };
  return connection;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe("McpConnectionManager", () => {
  test("coalesces concurrent connects, reuses connections, and rebuilds on changes", async () => {
    const store = credentialStore();
    const ref = "mcp/remote/static/1";
    store.put({
      ref,
      kind: "static",
      public: {},
      secrets: { TOKEN: "one" },
      meta: {},
    });
    const value = card({
      credentials: { token: { kind: "static", ref } },
    });
    const deps: McpToolsClientDeps = { credentialStore: store };
    const gate = deferred<void>();
    const created: TrackedConnection[] = [];
    const connect: McpClientConnector = async (_card, _deps, hooks) => {
      const connection = trackedConnection(created.length + 1, hooks);
      created.push(connection);
      await gate.promise;
      return connection;
    };
    const manager = new McpConnectionManager({ connect });

    const pending = Promise.all([
      manager.listTools(value, deps),
      manager.listTools(value, deps),
      manager.callTool(value, "echo", { value: 1 }, deps),
    ]);
    await Promise.resolve();
    expect(created).toHaveLength(1);
    gate.resolve();
    const [first, second, called] = await pending;
    expect(first[0]?.description).toBe("connection-1:list-1");
    expect(second[0]?.description).toBe("connection-1:list-2");
    expect(called).toEqual({
      content: [{ type: "text", text: "connection-1" }],
    });
    expect(created).toHaveLength(1);

    await manager.listTools(value, deps);
    expect(created).toHaveLength(1);
    expect(created[0]?.listCalls).toBe(3);

    store.put({
      ref,
      kind: "static",
      public: {},
      secrets: { TOKEN: "two" },
      meta: {},
    });
    expect((await manager.listTools(value, deps))[0]?.description).toBe(
      "connection-2:list-1",
    );
    expect(created).toHaveLength(2);
    expect(created[0]?.closed).toBe(true);

    manager.invalidate(value.name);
    expect(created[1]?.closed).toBe(true);
    expect((await manager.listTools(value, deps))[0]?.description).toBe(
      "connection-3:list-1",
    );
    await manager.closeAll();
    expect(created[2]?.closed).toBe(true);
  });

  test("serves stale tools during cooldown and honors explicit errors and refresh", async () => {
    let now = 0;
    let connectCount = 0;
    let connection: TrackedConnection | null = null;
    const connect: McpClientConnector = async (_card, _deps, hooks) => {
      connectCount += 1;
      connection = trackedConnection(connectCount, hooks);
      return connection;
    };
    const manager = new McpConnectionManager({
      now: () => now,
      failureCooldownMs: 5_000,
      connect,
    });
    const deps: McpToolsClientDeps = { credentialStore: credentialStore() };
    const value = card();

    expect((await manager.listTools(value, deps))[0]?.description).toBe(
      "connection-1:list-1",
    );
    if (!connection) throw new Error("connection was not created");
    (connection as TrackedConnection).failure = new Error("upstream down");
    now = 1_000;
    expect((await manager.listTools(value, deps))[0]?.description).toBe(
      "connection-1:list-1",
    );
    expect(connectCount).toBe(1);

    expect((await manager.listTools(value, deps))[0]?.description).toBe(
      "connection-1:list-1",
    );
    expect((connection as TrackedConnection).listCalls).toBe(2);
    await expect(
      manager.listTools(value, deps, {
        forceRefresh: true,
        throwOnError: true,
      }),
    ).rejects.toThrow("upstream down");
    expect((connection as TrackedConnection).listCalls).toBe(3);
    expect(
      (await manager.listTools(value, deps, { throwOnError: true }))[0]
        ?.description,
    ).toBe("connection-1:list-1");
    expect((connection as TrackedConnection).listCalls).toBe(3);

    (connection as TrackedConnection).failure = null;
    now = 10_000;
    expect((await manager.listTools(value, deps))[0]?.description).toBe(
      "connection-1:list-4",
    );
    expect(connectCount).toBe(1);
    await manager.closeAll();
  });

  test("evicts stale fallback on list changes and reconnects after close", async () => {
    let now = 0;
    let connectCount = 0;
    const created: TrackedConnection[] = [];
    const connect: McpClientConnector = async (_card, _deps, hooks) => {
      connectCount += 1;
      const connection = trackedConnection(connectCount, hooks);
      created.push(connection);
      return connection;
    };
    const manager = new McpConnectionManager({
      now: () => now,
      failureCooldownMs: 5_000,
      connect,
    });
    const deps: McpToolsClientDeps = { credentialStore: credentialStore() };
    const value = card();

    await manager.listTools(value, deps);
    const first = created[0];
    if (!first) throw new Error("connection was not created");
    first.hooks.onToolsChanged();
    first.failure = new Error("refresh failed");
    now = 100;
    await expect(manager.listTools(value, deps)).rejects.toThrow(
      "refresh failed",
    );
    expect(first.listCalls).toBe(2);

    now = 6_000;
    first.failure = null;
    first.closed = true;
    first.hooks.onClosed?.();
    expect((await manager.listTools(value, deps))[0]?.description).toBe(
      "connection-2:list-1",
    );
    expect(connectCount).toBe(2);
    await manager.closeAll();
  });

  test("notifies the runtime when tools change and isolates callback failures", async () => {
    const warning = spyOn(console, "warn").mockImplementation(() => undefined);
    const changed: string[] = [];
    let first: TrackedConnection | null = null;
    const connect: McpClientConnector = async (_card, _deps, hooks) => {
      first = trackedConnection(1, hooks);
      return first;
    };
    const manager = new McpConnectionManager({
      connect,
      onToolsChanged: (name) => {
        changed.push(name);
        throw new Error("reload failed");
      },
    });
    const deps: McpToolsClientDeps = { credentialStore: credentialStore() };
    try {
      await manager.listTools(card(), deps);
      expect(first).not.toBeNull();
      expect(() => first!.hooks.onToolsChanged()).not.toThrow();
      expect(changed).toEqual(["remote"]);
      expect(warning).toHaveBeenCalledTimes(1);
    } finally {
      warning.mockRestore();
      await manager.closeAll();
    }
  });

  test("discards the old result when a pending connect is superseded", async () => {
    const store = credentialStore();
    const ref = "mcp/remote/static/1";
    store.put({
      ref,
      kind: "static",
      public: {},
      secrets: { TOKEN: "one" },
      meta: {},
    });
    const value = card({
      credentials: { token: { kind: "static", ref } },
    });
    const deps: McpToolsClientDeps = { credentialStore: store };
    const pending: Array<{
      deferred: ReturnType<typeof deferred<TrackedConnection>>;
      hooks: McpClientHooks;
      signal?: AbortSignal;
    }> = [];
    const connect: McpClientConnector = (_card, _deps, hooks, signal) => {
      const entry = deferred<TrackedConnection>();
      pending.push({ deferred: entry, hooks, ...(signal ? { signal } : {}) });
      return entry.promise;
    };
    const manager = new McpConnectionManager({ connect });

    const first = manager.listTools(value, deps);
    await Promise.resolve();
    store.put({
      ref,
      kind: "static",
      public: {},
      secrets: { TOKEN: "two" },
      meta: {},
    });
    const second = manager.listTools(value, deps);
    await Promise.resolve();
    expect(pending[0]?.signal?.aborted).toBe(true);

    const oldEntry = pending[0];
    const newEntry = pending[1];
    if (!oldEntry || !newEntry) throw new Error("missing pending connects");
    const oldConnection = trackedConnection(1, oldEntry.hooks);
    pending[0]?.deferred.resolve(oldConnection);
    await expect(first).rejects.toThrow("configuration changed");
    expect(oldConnection.closed).toBe(true);

    const newConnection = trackedConnection(2, newEntry.hooks);
    newEntry.deferred.resolve(newConnection);
    expect((await second)[0]?.description).toBe("connection-2:list-1");
    await manager.closeAll();
    expect(newConnection.closed).toBe(true);
  });

  test("closeAll aborts pending connects and awaits live connection closure", async () => {
    const gate = deferred<void>();
    const liveConnections: TrackedConnection[] = [];
    let pendingAborted = false;
    const connect: McpClientConnector = async (_card, _deps, hooks, signal) => {
      if (liveConnections.length === 0) {
        const live = trackedConnection(1, hooks);
        live.close = async () => {
          live.closeCalls += 1;
          await gate.promise;
          live.closed = true;
        };
        liveConnections.push(live);
        return live;
      }
      await new Promise<never>((_resolve, reject) => {
        signal?.addEventListener(
          "abort",
          () => {
            pendingAborted = true;
            const error = new Error("cancelled");
            error.name = "AbortError";
            reject(error);
          },
          { once: true },
        );
      });
      return trackedConnection(2, hooks);
    };
    const manager = new McpConnectionManager({ connect });
    const deps: McpToolsClientDeps = { credentialStore: credentialStore() };

    await manager.listTools(card({ name: "live" }), deps);
    const closing = manager.closeAll();
    expect(liveConnections[0]?.closed).toBe(false);
    gate.resolve();
    await closing;
    expect(liveConnections[0]?.closed).toBe(true);

    const pending = manager.listTools(card({ name: "pending" }), deps);
    await Promise.resolve();
    await manager.closeAll();
    expect(pendingAborted).toBe(true);
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });
});
