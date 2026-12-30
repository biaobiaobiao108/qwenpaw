// Loopback HTTP proxy that is the browser's only DNS resolver for
// http(s) targets. For every CONNECT tunnel or absolute-form request
// it resolves the host once, rejects blocked addresses (cloud
// metadata / link-local), and dials the validated IP itself, so the
// address that was checked is the address that gets connected to.
// The listener is loopback-only and unauthenticated: Chromium's
// --proxy-server switch rejects embedded credentials, and any
// same-host process is inside the same trust boundary. Chromium
// keeps end-to-end TLS (SNI and certificates are untouched);
// the proxy only moves bytes after the tunnel is established.
import { createServer, request as httpRequest, type Server } from "node:http";
import { connect as tcpConnect, type Socket } from "node:net";
import { resolveAllowedIp } from "./net-guard.ts";

export interface ValidationProxy {
  url: string;
  port: number;
  ready: Promise<void>;
  close(): void;
}

function parseAuthority(
  authority: string,
): { host: string; port: number } | null {
  if (authority.startsWith("[")) {
    const end = authority.indexOf("]");
    if (end < 0) return null;
    const host = authority.slice(1, end);
    const rest = authority.slice(end + 1);
    const port = rest.startsWith(":") ? Number(rest.slice(1)) : 443;
    return Number.isFinite(port) && port > 0 ? { host, port } : null;
  }
  const idx = authority.lastIndexOf(":");
  if (idx < 0) return { host: authority, port: 443 };
  const port = Number(authority.slice(idx + 1));
  if (!Number.isFinite(port) || port <= 0) return null;
  return { host: authority.slice(0, idx), port };
}

export function createValidationProxy(): ValidationProxy {
  const server: Server = createServer((req, res) => {
    void handleHttpRequest(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
  });

  async function handleHttpRequest(
    req: import("node:http").IncomingMessage,
    res: import("node:http").ServerResponse,
  ): Promise<void> {
    let target: URL;
    try {
      target = new URL(req.url ?? "");
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }
    if (target.protocol !== "http:") {
      // HTTPS must arrive as CONNECT so TLS stays end-to-end.
      res.writeHead(400);
      res.end();
      return;
    }
    const resolved = await resolveAllowedIp(target.hostname);
    if (resolved.status === "blocked") {
      res.writeHead(403);
      res.end();
      return;
    }
    if (resolved.status === "unresolvable") {
      res.writeHead(502);
      res.end();
      return;
    }
    const headers = { ...req.headers };
    delete headers["proxy-authorization"];
    headers.host = target.host;
    const upstream = httpRequest(
      {
        host: resolved.ip,
        port: target.port === "" ? 80 : Number(target.port),
        method: req.method,
        path: `${target.pathname}${target.search}`,
        headers,
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(upstream);
  }

  server.on("connect", (req, clientSocket: Socket, head: Buffer) => {
    void (async () => {
      const reject = (status: number) => {
        clientSocket.write(`HTTP/1.1 ${status} Proxy Error\r\n\r\n`);
        clientSocket.destroy();
      };
      const authority = parseAuthority(req.url ?? "");
      if (authority === null) {
        reject(400);
        return;
      }
      const resolved = await resolveAllowedIp(authority.host);
      if (resolved.status === "blocked") {
        reject(403);
        return;
      }
      if (resolved.status === "unresolvable") {
        reject(502);
        return;
      }
      const upstream = tcpConnect({ host: resolved.ip, port: authority.port });
      upstream.on("error", () => {
        clientSocket.destroy();
      });
      clientSocket.on("error", () => upstream.destroy());
      upstream.on("connect", () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
    })().catch(() => clientSocket.destroy());
  });

  let port = 0;
  let resolveReady: () => void = () => undefined;
  const ready = new Promise<void>((resolvePromise) => {
    resolveReady = resolvePromise;
  });
  server.listen(0, "127.0.0.1");
  server.on("listening", () => {
    const address = server.address();
    if (address !== null && typeof address === "object") port = address.port;
    resolveReady();
  });
  server.on("error", () => resolveReady());
  (server as { unref?: () => void }).unref?.();

  return {
    ready,
    get url() {
      return `http://127.0.0.1:${port}`;
    },
    get port() {
      return port;
    },
    close(): void {
      server.close();
    },
  };
}
