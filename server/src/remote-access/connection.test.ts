import { describe, expect, test } from "bun:test";
import {
  RelayNodeSupervisor,
  TransportError,
  type RelayNodeConnectionService,
} from "./connection.ts";
import { RelaySocketClosedError } from "./node-transport.ts";
import { RelayPlatformError } from "./platform-client.ts";

describe("TransportError.fromException", () => {
  test("maps platform statuses like Python", () => {
    const auth = TransportError.fromException(
      new RelayPlatformError("unauthorized", "no", { statusCode: 401 }),
    );
    expect(auth.reason).toBe("authorization");
    const notFound = TransportError.fromException(
      new RelayPlatformError("not_found", "no", { statusCode: 404 }),
    );
    expect(notFound.reason).toBe("authorization");
    const service = TransportError.fromException(
      new RelayPlatformError("internal", "boom", { statusCode: 500 }),
    );
    expect(service.reason).toBe("service");
  });

  test("maps wrapped fetch failures to network", () => {
    const err = new RelayPlatformError("platform_unavailable", "down", {
      statusCode: 503,
      retryable: true,
    });
    err.cause = new TypeError("fetch failed");
    expect(TransportError.fromException(err).reason).toBe("network");
    expect(
      TransportError.fromException(new RelaySocketClosedError()).reason,
    ).toBe("closed");
    expect(
      TransportError.fromException(new TypeError("fetch failed")).reason,
    ).toBe("network");
    expect(TransportError.fromException(new Error("other")).reason).toBe(
      "unknown",
    );
  });
});

function stubConnection(connectOnce: () => Promise<void>) {
  const connection = {
    connected: false,
    connectedAt: 0,
    connectOnce,
  } as unknown as RelayNodeConnectionService;
  return connection;
}

async function waitFor(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (cond()) return;
    await Bun.sleep(5);
  }
  throw new Error("waitFor timed out");
}

describe("RelayNodeSupervisor", () => {
  test("authorization failures park in authorization_required", async () => {
    const supervisor = new RelayNodeSupervisor(
      stubConnection(async () => {
        throw new RelayPlatformError("unauthorized", "no", {
          statusCode: 403,
        });
      }),
      { jitter: (delay) => delay },
    );
    supervisor.start();
    await waitFor(() => supervisor.status === "authorization_required");
    expect(supervisor.transportError?.reason).toBe("authorization");
    await supervisor.stop();
    expect(supervisor.status).toBe("stopped");
    expect(supervisor.transportError).toBeNull();
  });

  test("retryNow wakes a reconnecting loop", async () => {
    let attempts = 0;
    const supervisor = new RelayNodeSupervisor(
      stubConnection(async () => {
        attempts += 1;
        throw new Error("boom");
      }),
      { jitter: (delay) => delay },
    );
    supervisor.start();
    await waitFor(() => supervisor.status === "reconnecting");
    expect(attempts).toBe(1);
    supervisor.retryNow();
    await waitFor(() => attempts >= 2);
    await supervisor.stop();
    expect(supervisor.status).toBe("stopped");
  });

  test("start is idempotent and stop is clean", async () => {
    let attempts = 0;
    let releaseConnect: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseConnect = resolve;
    });
    const supervisor = new RelayNodeSupervisor(
      stubConnection(async () => {
        attempts += 1;
        await gate;
      }),
      { jitter: (delay) => delay },
    );
    supervisor.start();
    supervisor.start();
    await waitFor(() => attempts === 1);
    expect(supervisor.status).toBe("connecting");
    const stopping = supervisor.stop();
    releaseConnect();
    await stopping;
    expect(supervisor.status).toBe("stopped");
  });
});
