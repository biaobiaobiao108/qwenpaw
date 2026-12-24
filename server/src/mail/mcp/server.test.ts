import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function transport(stateDir: string): StdioClientTransport {
  return new StdioClientTransport({
    command: process.execPath,
    args: ["run", join(import.meta.dir, "mail-mcp.ts")],
    env: {
      ...process.env,
      QWENPAWMAIL_STATE_DIR: stateDir,
    },
  });
}

describe("qwenpawmail MCP stdio server", () => {
  test("negotiates the modern protocol and serves all 22 tools", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "qp-mail-state-"));
    const client = new Client(
      { name: "mail-test", version: "1" },
      { versionNegotiation: { mode: "auto" } },
    );
    const stdio = transport(stateDir);
    try {
      await client.connect(stdio);
      expect(client.getProtocolEra()).toBe("modern");
      expect(client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
      expect(client.getInstructions()).toContain("create_mailbox");

      const listed = await client.listTools();
      expect(listed.tools).toHaveLength(22);
      const names = listed.tools.map((tool) => tool.name);
      expect(names).toContain("create_mailbox");
      expect(names).toContain("delete_thread");
      expect(names).toContain("set_credentials");
      const createMailbox = listed.tools.find(
        (tool) => tool.name === "create_mailbox",
      );
      expect(createMailbox?.inputSchema.required).toEqual(["domain"]);

      const guide = await client.callTool({
        name: "create_mailbox",
        arguments: { domain: "163.com", username: "abc123" },
      });
      expect(guide.isError).not.toBe(true);
      expect(guide.structuredContent).toMatchObject({
        username: "abc123",
        can_be_automated: false,
      });
      expect(
        (guide.structuredContent as { steps: unknown[] }).steps,
      ).toHaveLength(9);

      const badDomain = await client.callTool({
        name: "create_mailbox",
        arguments: { domain: "example.org" },
      });
      expect(badDomain.isError).toBe(true);

      const auth = await client.callTool({
        name: "check_auth",
        arguments: {},
      });
      expect(auth.isError).toBe(true);
      expect(auth.content).toEqual([
        expect.objectContaining({
          type: "text",
          text: expect.stringContaining("Credentials are not configured"),
        }),
      ]);
      expect(JSON.stringify(auth.content)).toContain("set_credentials");

      const saved = await client.callTool({
        name: "set_credentials",
        arguments: {
          email: "me@163.com",
          auth_code: "0123456789abcdef",
        },
      });
      expect(saved.isError).not.toBe(true);
      expect(saved.structuredContent).toMatchObject({
        imap_host: "imap.163.com",
      });
      const cleared = await client.callTool({
        name: "clear_credentials",
        arguments: {},
      });
      expect(cleared.isError).not.toBe(true);

      await expect(
        client.callTool({ name: "nope", arguments: {} }),
      ).rejects.toThrow();
    } finally {
      await client.close();
      await stdio.close().catch(() => undefined);
    }
  });

  test("rejects the removed legacy initialize handshake", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "qp-mail-legacy-"));
    const client = new Client(
      { name: "legacy-mail-test", version: "1" },
      { versionNegotiation: { mode: "legacy" } },
    );
    const stdio = transport(stateDir);
    try {
      await expect(client.connect(stdio)).rejects.toThrow();
    } finally {
      await client.close().catch(() => undefined);
      await stdio.close().catch(() => undefined);
    }
  });
});
