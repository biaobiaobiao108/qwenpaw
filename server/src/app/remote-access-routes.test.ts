import { describe, expect, test } from "bun:test";
import { RelayRuns } from "../remote-access/run-state.ts";
import type { PlatformRuntimeConnection } from "../remote-access/runtime.ts";
import { handleRemoteAccessRoute } from "./remote-access-routes.ts";

function fakeService() {
  const calls: string[] = [];
  const service = {
    account: {
      status: async () => ({
        status: "bound",
        platform_url: "https://platform.example.com",
        qwenpaw_id: "qp-1",
        name: "node",
        authorization_url: null,
        node_id: "11111111-2222-3333-4444-555555555555",
        account_id: "u1",
        account_name: "User",
        logged_in: true,
      }),
      start: async (args: { name: string }) => {
        calls.push(`start:${args.name}`);
        return {
          status: "pending",
          platform_url: "https://platform.example.com",
          qwenpaw_id: "qp-1",
          name: args.name,
          authorization_url: "https://platform.example.com/cli/login?x",
          node_id: null,
          account_id: null,
          account_name: null,
          logged_in: false,
        };
      },
      bind: async () => {
        calls.push("bind");
        return { status: "bound" };
      },
      logout: async () => {
        calls.push("logout");
      },
      completeOauth: async () => {
        calls.push("complete");
      },
      accountRequest: async (method: string, path: string) => {
        calls.push(`account:${method}:${path}`);
        return { request_id: "r1" };
      },
    },
    supervisor: {
      status: "online",
      transportError: null,
      retryNow: () => {
        calls.push("retry");
      },
    },
    close: async () => {
      calls.push("close");
    },
    start: async () => {
      calls.push("startsvc");
    },
    disconnect: async () => {
      calls.push("disconnect");
      return true;
    },
    mobileLogin: async () => {
      calls.push("mobile");
      return { url: "https://platform.example.com/m/?node_id=x#ticket=t" };
    },
  };
  return { service: service as unknown as PlatformRuntimeConnection, calls };
}

function req(path: string, init?: RequestInit): Request {
  return new Request(`http://127.0.0.1:8088${path}`, init);
}

const NODE_UUID = "11111111-2222-3333-4444-555555555555";

describe("remote-access console routes", () => {
  test("status merges account status with transport state", async () => {
    const { service } = fakeService();
    const runs = new RelayRuns();
    const res = await handleRemoteAccessRoute(
      req("/api/remote-access/platform"),
      { platformFor: async () => service, relayRuns: runs },
      "/api/remote-access/platform",
    );
    expect(res?.status).toBe(200);
    const body = (await res!.json()) as Record<string, unknown>;
    expect(body["status"]).toBe("bound");
    expect(body["transport_status"]).toBe("online");
    expect(body["transport_error"]).toBeNull();
  });

  test("login validates name and records trimmed start", async () => {
    const { service, calls } = fakeService();
    const deps = {
      platformFor: async () => service,
      relayRuns: new RelayRuns(),
    };
    const bad = await handleRemoteAccessRoute(
      req("/api/remote-access/platform/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "" }),
      }),
      deps,
      "/api/remote-access/platform/login",
    );
    expect(bad?.status).toBe(422);
    const ok = await handleRemoteAccessRoute(
      req("/api/remote-access/platform/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "  my node  " }),
      }),
      deps,
      "/api/remote-access/platform/login",
    );
    expect(ok?.status).toBe(200);
    expect(calls).toContain("start:my node");
  });

  test("cross-origin POST is rejected", async () => {
    const { service } = fakeService();
    const res = await handleRemoteAccessRoute(
      req("/api/remote-access/platform/reconnect", {
        method: "POST",
        headers: { origin: "https://evil.example.com" },
      }),
      { platformFor: async () => service, relayRuns: new RelayRuns() },
      "/api/remote-access/platform/reconnect",
    );
    expect(res?.status).toBe(403);
    expect(((await res!.json()) as { detail: string }).detail).toBe(
      "Invalid request origin",
    );
  });

  test("reconnect returns 204 and wakes supervisor", async () => {
    const { service, calls } = fakeService();
    const res = await handleRemoteAccessRoute(
      req("/api/remote-access/platform/reconnect", { method: "POST" }),
      { platformFor: async () => service, relayRuns: new RelayRuns() },
      "/api/remote-access/platform/reconnect",
    );
    expect(res?.status).toBe(204);
    expect(calls).toContain("retry");
  });

  test("DELETE disconnects and reports cleanup", async () => {
    const { service, calls } = fakeService();
    const res = await handleRemoteAccessRoute(
      req("/api/remote-access/platform", { method: "DELETE" }),
      { platformFor: async () => service, relayRuns: new RelayRuns() },
      "/api/remote-access/platform",
    );
    expect(res?.status).toBe(200);
    expect(
      ((await res!.json()) as Record<string, unknown>)[
        "remote_cleanup_confirmed"
      ],
    ).toBe(true);
    expect(calls).toContain("disconnect");
  });

  test("mobile approve validates the 6-digit code", async () => {
    const { service } = fakeService();
    const deps = {
      platformFor: async () => service,
      relayRuns: new RelayRuns(),
    };
    const bad = await handleRemoteAccessRoute(
      req(`/api/remote-access/platform/mobile/${NODE_UUID}/approve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ verification_code: "12ab" }),
      }),
      deps,
      `/api/remote-access/platform/mobile/${NODE_UUID}/approve`,
    );
    expect(bad?.status).toBe(422);
  });

  test("missing runtime endpoint yields 503", async () => {
    const res = await handleRemoteAccessRoute(
      req("/api/remote-access/platform"),
      { platformFor: async () => null, relayRuns: new RelayRuns() },
      "/api/remote-access/platform",
    );
    expect(res?.status).toBe(503);
  });

  test("callback completes oauth and returns the HTML page", async () => {
    const { service, calls } = fakeService();
    const res = await handleRemoteAccessRoute(
      req("/callback/nonce123?state=s&code=c"),
      { platformFor: async () => service, relayRuns: new RelayRuns() },
      "/callback/nonce123",
    );
    expect(res?.status).toBe(200);
    expect(res?.headers.get("cache-control")).toBe("no-store");
    expect(await res!.text()).toContain("Platform connected");
    expect(calls).toEqual(["complete", "startsvc"]);
  });
});

describe("relay-runs sync route", () => {
  test("rejects calls without the runtime token", async () => {
    const res = await handleRemoteAccessRoute(
      req(`/api/remote-access/relay-runs/${NODE_UUID}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(["run-1"]),
      }),
      { platformFor: async () => null, relayRuns: new RelayRuns() },
      `/api/remote-access/relay-runs/${NODE_UUID}`,
    );
    expect(res?.status).toBe(403);
  });

  test("accepts token-matched calls and returns the report", async () => {
    const previous = process.env.QWENPAW_RUNTIME_INTERNAL_TOKEN;
    process.env.QWENPAW_RUNTIME_INTERNAL_TOKEN = "test-token";
    try {
      const runs = new RelayRuns();
      runs.selectNode(NODE_UUID);
      runs.track(`${NODE_UUID}.run-a`, new Promise(() => undefined));
      const res = await handleRemoteAccessRoute(
        req(`/api/remote-access/relay-runs/${NODE_UUID}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-qwenpaw-runtime-token": "test-token",
          },
          body: JSON.stringify([`${NODE_UUID}.run-z`]),
        }),
        { platformFor: async () => null, relayRuns: runs },
        `/api/remote-access/relay-runs/${NODE_UUID}`,
      );
      expect(res?.status).toBe(200);
      const body = (await res!.json()) as Record<string, unknown>;
      expect(body["runs"]).toEqual([`${NODE_UUID}.run-a`]);
      expect(body["finished"]).toEqual([]);
    } finally {
      if (previous === undefined) {
        delete process.env.QWENPAW_RUNTIME_INTERNAL_TOKEN;
      } else {
        process.env.QWENPAW_RUNTIME_INTERNAL_TOKEN = previous;
      }
    }
  });
});
