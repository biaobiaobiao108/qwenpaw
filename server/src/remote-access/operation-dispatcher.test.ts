import { describe, expect, test } from "bun:test";
import { RelayLocalApi, route } from "./operation-dispatcher.ts";
import { RelayOperation } from "./protocol.ts";

describe("route allowlist", () => {
  test("accepts console roots and auth/status GET", () => {
    expect(route({ method: "GET", path: "/chats" })).toEqual(["GET", "/chats"]);
    expect(route({ method: "GET", path: "/auth/status" })).toEqual([
      "GET",
      "/auth/status",
    ]);
    expect(route({ method: "POST", path: "/tool-calls/x" })).toEqual([
      "POST",
      "/tool-calls/x",
    ]);
  });

  test("rejects unknown roots, traversal, bad methods", () => {
    expect(() => route({ method: "GET", path: "/unknown" })).toThrow(
      "not available remotely",
    );
    expect(() => route({ method: "GET", path: "/chats/../secret" })).toThrow(
      "Invalid Console path",
    );
    expect(() => route({ method: "TRACE", path: "/chats" })).toThrow(
      "Invalid Console request",
    );
    expect(() => route({ method: "POST", path: "/auth/status" })).toThrow(
      "not available remotely",
    );
  });

  test("rejects OpenRouter oauth start locally", () => {
    expect(() =>
      route({ method: "POST", path: "/providers/openrouter/oauth/start" }),
    ).toThrow("Connect OpenRouter from the local Console");
  });
});

describe("RelayLocalApi consoleRequest", () => {
  test("forwards filtered headers and streams the reply", async () => {
    let seenUrl = "";
    let seenHeaders: Record<string, string> = {};
    const fetchFn = (async (url: string, init?: RequestInit) => {
      seenUrl = url;
      seenHeaders = init?.headers as Record<string, string>;
      return new Response("reply-body", {
        status: 201,
        headers: {
          "content-type": "text/plain",
          "content-disposition": "attachment",
          "x-secret": "nope",
        },
      });
    }) as unknown as typeof fetch;
    const api = new RelayLocalApi("http://127.0.0.1:8088/base", { fetchFn });
    const payload = new TextEncoder().encode(
      JSON.stringify({
        method: "POST",
        path: "/chats/run",
        query: "a=1",
        agent_id: "agent-1",
        body: Buffer.from("ping").toString("base64"),
        headers: { "x-chat-id": "c1", authorization: "Bearer drop-me" },
      }),
    );
    const response = await api
      .dispatcher()
      .dispatch(RelayOperation.ConsoleRequest, payload);
    expect(response.status).toBe(201);
    expect(response.contentType).toBe("text/plain");
    expect(response.headers).toEqual({ "content-disposition": "attachment" });
    expect(seenUrl).toBe("http://127.0.0.1:8088/base/api/chats/run?a=1");
    expect(seenHeaders["X-Agent-Id"]).toBe("agent-1");
    expect(seenHeaders["x-chat-id"]).toBe("c1");
    expect(seenHeaders["authorization"]).toBeUndefined();
    const chunks: Uint8Array[] = [];
    for await (const chunk of response.body) chunks.push(chunk);
    expect(new TextDecoder().decode(Buffer.concat(chunks))).toBe("reply-body");
  });

  test("rejects invalid agent and run identities", async () => {
    const api = new RelayLocalApi("http://127.0.0.1:8088", {
      fetchFn: (async () => new Response("")) as unknown as typeof fetch,
    });
    const call = (record: Record<string, unknown>) =>
      api
        .dispatcher()
        .dispatch(
          RelayOperation.ConsoleRequest,
          new TextEncoder().encode(JSON.stringify(record)),
        );
    await expect(
      call({ method: "GET", path: "/chats", agent_id: "../x" }),
    ).rejects.toThrow("Invalid Console agent");
    await expect(
      call({ method: "GET", path: "/chats", run_id: "bogus" }),
    ).rejects.toThrow("Invalid Relay run identity");
  });
});
