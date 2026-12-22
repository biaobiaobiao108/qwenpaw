import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

interface RpcResponse {
  id: number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

interface PipeSink {
  write(data: string): number | Promise<number>;
  flush(): Promise<number>;
  end(): number | Promise<number>;
}

class StdioClient {
  private proc: ReturnType<typeof Bun.spawn>;
  private readonly stdin: PipeSink;
  private buffer = "";
  private waiters = new Map<number, (r: RpcResponse) => void>();
  private nextId = 1;
  private readerDone: Promise<void>;

  constructor(env: Record<string, string>) {
    this.proc = Bun.spawn(["bun", "run", join(import.meta.dir, "index.ts")], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ...env },
    });
    this.stdin = this.proc.stdin as unknown as PipeSink;
    this.readerDone = this.readLoop();
  }

  private async readLoop(): Promise<void> {
    const reader = (this.proc.stdout as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      this.buffer += decoder.decode(value, { stream: true });
      let idx = this.buffer.indexOf("\n");
      while (idx >= 0) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        idx = this.buffer.indexOf("\n");
        if (!line) continue;
        const parsed = JSON.parse(line) as RpcResponse;
        const waiter = this.waiters.get(parsed.id);
        if (waiter) {
          this.waiters.delete(parsed.id);
          waiter(parsed);
        }
      }
    }
  }

  async request(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<RpcResponse> {
    const id = this.nextId++;
    const promise = new Promise<RpcResponse>((resolvePromise) => {
      this.waiters.set(id, resolvePromise);
    });
    this.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
    );
    await this.stdin.flush();
    return promise;
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    this.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  async close(): Promise<string> {
    await this.stdin.end();
    const code = await this.proc.exited;
    const stderr = await new Response(
      this.proc.stderr as ReadableStream<Uint8Array>,
    ).text();
    await this.readerDone.catch(() => undefined);
    expect(code).toBe(0);
    return stderr;
  }
}

describe("qwenpawmail MCP stdio server", () => {
  test("initialize, tools/list, create_mailbox, credential guidance", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "qp-mail-state-"));
    const client = new StdioClient({
      QWENPAWMAIL_STATE_DIR: stateDir,
    });
    try {
      const init = await client.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "test", version: "0" },
      });
      expect(init.error).toBeUndefined();
      const serverInfo = init.result?.serverInfo as Record<string, unknown>;
      expect(serverInfo.name).toBe("qwenpawmail-mcp");
      client.notify("notifications/initialized");

      const ping = await client.request("ping");
      expect(ping.result).toEqual({});

      const list = await client.request("tools/list");
      const tools = list.result?.tools as Record<string, unknown>[];
      expect(tools.length).toBe(22);
      const names = tools.map((t) => t.name);
      expect(names).toContain("create_mailbox");
      expect(names).toContain("delete_thread");
      expect(names).toContain("set_credentials");
      const createMailbox = tools.find((t) => t.name === "create_mailbox");
      const schema = createMailbox?.inputSchema as Record<string, unknown>;
      expect(schema.required).toEqual(["domain"]);

      const callGuide = await client.request("tools/call", {
        name: "create_mailbox",
        arguments: { domain: "163.com", username: "abc123" },
      });
      const guideResult = callGuide.result as Record<string, unknown>;
      expect(guideResult.isError).toBe(false);
      const structured = guideResult.structuredContent as Record<
        string,
        unknown
      >;
      expect(structured.username).toBe("abc123");
      expect(structured.can_be_automated).toBe(false);
      expect(structured.steps).toBeArrayOfSize(9);

      const callBadDomain = await client.request("tools/call", {
        name: "create_mailbox",
        arguments: { domain: "example.org" },
      });
      expect((callBadDomain.result as Record<string, unknown>).isError).toBe(
        true,
      );

      const auth = await client.request("tools/call", {
        name: "check_auth",
        arguments: {},
      });
      const authResult = auth.result as Record<string, unknown>;
      expect(authResult.isError).toBe(true);
      const authText = (authResult.content as Record<string, unknown>[])[0]
        ?.text as string;
      expect(authText).toContain("Credentials are not configured");
      expect(authText).toContain("set_credentials");

      const setCreds = await client.request("tools/call", {
        name: "set_credentials",
        arguments: { email: "me@163.com", auth_code: "0123456789abcdef" },
      });
      const setResult = setCreds.result as Record<string, unknown>;
      expect(setResult.isError).toBe(false);
      const setBody = setResult.structuredContent as Record<string, unknown>;
      expect(setBody.imap_host).toBe("imap.163.com");

      const cleared = await client.request("tools/call", {
        name: "clear_credentials",
        arguments: {},
      });
      expect((cleared.result as Record<string, unknown>).isError).toBe(false);

      const unknown = await client.request("tools/call", {
        name: "nope",
        arguments: {},
      });
      expect((unknown.result as Record<string, unknown>).isError).toBe(true);

      const unknownMethod = await client.request("resources/list");
      expect(unknownMethod.error?.code).toBe(-32601);
    } finally {
      await client.close();
    }
  });
});
