import { afterEach, describe, expect, test } from "bun:test";
import { createServer, request as httpRequest } from "node:http";
import { connect as netConnect } from "node:net";
import {
  createValidationProxy,
  type ValidationProxy,
} from "./validation-proxy.ts";

let proxy: ValidationProxy | null = null;
let target: ReturnType<typeof createServer> | null = null;

afterEach(() => {
  proxy?.close();
  proxy = null;
  target?.close();
  target = null;
});

async function startTarget(): Promise<number> {
  target = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("target-ok");
  });
  await new Promise<void>((resolvePromise) =>
    target!.listen(0, "127.0.0.1", resolvePromise),
  );
  const address = target.address();
  return typeof address === "object" && address !== null ? address.port : 0;
}

async function startProxy(): Promise<ValidationProxy> {
  proxy = createValidationProxy();
  await proxy.ready;
  return proxy;
}

describe("validation proxy", () => {
  test("CONNECT tunnel reaches an allowed loopback target", async () => {
    const p = await startProxy();
    const port = await startTarget();
    const socket = netConnect(p.port, "127.0.0.1");
    await new Promise<void>((resolvePromise) =>
      socket.on("connect", resolvePromise),
    );
    socket.write(
      `CONNECT 127.0.0.1:${port} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
    );
    const banner = await new Promise<string>((resolvePromise) => {
      let data = "";
      socket.on("data", (chunk: Buffer) => {
        data += chunk.toString("utf8");
        if (data.includes("target-ok")) resolvePromise(data);
      });
      socket.write(
        "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
      );
    });
    expect(banner).toContain("200 Connection Established");
    expect(banner).toContain("target-ok");
    socket.destroy();
  });

  test("CONNECT to a metadata address is refused without dialing", async () => {
    const p = await startProxy();
    const socket = netConnect(p.port, "127.0.0.1");
    await new Promise<void>((resolvePromise) =>
      socket.on("connect", resolvePromise),
    );
    const reply = await new Promise<string>((resolvePromise) => {
      socket.on("data", (chunk: Buffer) =>
        resolvePromise(chunk.toString("utf8")),
      );
      socket.write(
        `CONNECT 169.254.169.254:80 HTTP/1.1\r\nHost: 169.254.169.254\r\n\r\n`,
      );
    });
    expect(reply).toContain("403");
    socket.destroy();
  });

  test("absolute-form http is forwarded to the validated address", async () => {
    const p = await startProxy();
    const port = await startTarget();
    const body = await new Promise<string>((resolvePromise, rejectPromise) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port: p.port,
          path: `http://127.0.0.1:${port}/`,
          method: "GET",
        },
        (res) => {
          let data = "";
          res.on("data", (chunk: Buffer) => (data += chunk.toString("utf8")));
          res.on("end", () => resolvePromise(data));
        },
      );
      req.on("error", rejectPromise);
      req.end();
    });
    expect(body).toBe("target-ok");
    expect(new URL(p.url).hostname).toBe("127.0.0.1");
  });
});
