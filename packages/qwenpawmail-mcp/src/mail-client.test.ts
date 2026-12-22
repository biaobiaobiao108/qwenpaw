import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server, type Socket } from "node:net";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config.ts";
import { CapabilityError, MailError } from "./errors.ts";
import { ImapConnection } from "./imap-connection.ts";
import { MailClient } from "./mail-client.ts";
import { decodeImapUtf7 } from "./utf7.ts";

interface FakeMessage {
  uid: number;
  flags: Set<string>;
  raw: Buffer;
}

interface FakeFolder {
  uidvalidity: number;
  nextUid: number;
  messages: FakeMessage[];
}

function headerBlock(raw: Buffer): Buffer {
  const text = raw.toString("utf8");
  const idx = text.indexOf("\r\n\r\n");
  return Buffer.from(idx === -1 ? text : text.slice(0, idx + 4), "utf8");
}

function makeMessage(headers: string, body: string): Buffer {
  return Buffer.from(`${headers}\r\n\r\n${body}`, "utf8");
}

const MSG1 = makeMessage(
  [
    "From: Alice <alice@example.com>",
    "To: tester@163.com",
    "Subject: =?UTF-8?B?5L2g5aW9?=",
    "Date: Mon, 05 Jan 2026 10:00:00 +0800",
    "Message-ID: <m1@example.com>",
    'Content-Type: text/plain; charset="utf-8"',
  ].join("\r\n"),
  "hello world",
);

const MSG2 = makeMessage(
  [
    "From: Bob <bob@example.com>",
    "To: tester@163.com",
    "Subject: Report",
    "Date: Mon, 05 Jan 2026 11:00:00 +0800",
    "Message-ID: <m2@example.com>",
    'Content-Type: multipart/mixed; boundary="BB"',
  ].join("\r\n"),
  [
    "--BB",
    'Content-Type: text/plain; charset="utf-8"',
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from("see attachment").toString("base64"),
    "--BB",
    'Content-Type: text/plain; name="note.txt"',
    'Content-Disposition: attachment; filename="note.txt"',
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from("file-body").toString("base64"),
    "--BB--",
  ].join("\r\n"),
);

class FakeImapServer {
  folders = new Map<string, FakeFolder>();
  port = 0;
  private server: Server | null = null;

  constructor() {
    this.folders.set("INBOX", {
      uidvalidity: 7,
      nextUid: 3,
      messages: [
        { uid: 1, flags: new Set<string>(), raw: MSG1 },
        { uid: 2, flags: new Set<string>(["\\Flagged"]), raw: MSG2 },
      ],
    });
    this.folders.set("Trash", {
      uidvalidity: 9,
      nextUid: 1,
      messages: [],
    });
  }

  async start(): Promise<void> {
    this.server = createServer((socket) => this.handle(socket));
    await new Promise<void>((resolvePromise) => {
      this.server?.listen(0, "127.0.0.1", resolvePromise);
    });
    const address = this.server.address();
    if (typeof address !== "object" || address === null) {
      throw new Error("fake server has no address");
    }
    this.port = address.port;
  }

  private sockets = new Set<Socket>();

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolvePromise) => {
      this.server?.close(() => resolvePromise());
    });
  }

  private folder(name: string): FakeFolder {
    let found = this.folders.get(name);
    if (!found) {
      found = { uidvalidity: 1, nextUid: 1, messages: [] };
      this.folders.set(name, found);
    }
    return found;
  }

  private handle(socket: Socket): void {
    this.sockets.add(socket);
    socket.on("close", () => this.sockets.delete(socket));
    let buffer = Buffer.alloc(0);
    let currentFolder = "INBOX";
    let literalRemaining = -1;
    let pendingAppend: {
      tag: string;
      folder: string;
      flags: Set<string>;
    } | null = null;
    socket.write("* OK IMAP fake ready\r\n");
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (literalRemaining > 0) {
          if (buffer.length < literalRemaining + 2) return;
          const data = Buffer.from(buffer.subarray(0, literalRemaining));
          buffer = Buffer.from(buffer.subarray(literalRemaining + 2));
          literalRemaining = -1;
          if (pendingAppend) {
            const target = this.folder(pendingAppend.folder);
            target.messages.push({
              uid: target.nextUid++,
              flags: new Set(pendingAppend.flags),
              raw: data,
            });
            socket.write(
              `${pendingAppend.tag} OK [APPENDUID ${target.uidvalidity} ${target.nextUid - 1}] APPEND done\r\n`,
            );
            pendingAppend = null;
          }
          continue;
        }
        const nl = buffer.indexOf(0x0a);
        if (nl === -1) return;
        const line = buffer.subarray(0, nl).toString("utf8").trim();
        buffer = Buffer.from(buffer.subarray(nl + 1));
        const literalMatch = /\{(\d+)\}$/.exec(line);
        if (literalMatch) {
          literalRemaining = Number.parseInt(literalMatch[1] as string, 10);
          const quoted = /"([^"]+)"/.exec(line);
          const flagsMatch = /\(([^)]*)\)/.exec(line);
          pendingAppend = {
            tag: line.split(/\s+/)[0] as string,
            folder: decodeImapFolder(quoted?.[1] ?? currentFolder),
            flags: new Set(
              flagsMatch
                ? (flagsMatch[1] as string).split(/\s+/).filter(Boolean)
                : [],
            ),
          };
          socket.write("+ Ready for literal\r\n");
          continue;
        }
        const response = this.execute(line, {
          setFolder: (name) => {
            currentFolder = name;
          },
          getFolder: () => currentFolder,
        });
        if (response !== null) socket.write(response);
        if (line.includes("LOGOUT")) {
          socket.end();
          return;
        }
      }
    });
    socket.on("error", () => undefined);
  }

  private execute(
    line: string,
    ctx: { setFolder: (n: string) => void; getFolder: () => string },
  ): string | null {
    const parts = line.split(/\s+/);
    const tag = parts[0] as string;
    const command = (parts[1] ?? "").toUpperCase();
    const rest = parts.slice(2).join(" ");
    const ok = (text: string) => `${tag} OK ${text}\r\n`;
    const no = (text: string) => `${tag} NO ${text}\r\n`;

    if (command === "LOGIN") return ok("LOGIN done");
    if (command === "ID") return ok("ID done");
    if (command === "LOGOUT") return `* BYE bye\r\n${ok("LOGOUT done")}`;
    if (command === "SELECT" || command === "EXAMINE") {
      const name = unquote(rest.trim());
      ctx.setFolder(name);
      const folder = this.folder(name);
      return (
        `* ${folder.messages.length} EXISTS\r\n` +
        `* OK [UIDVALIDITY ${folder.uidvalidity}] UIDs valid\r\n` +
        ok("SELECT done")
      );
    }
    if (command === "LIST") {
      let out = "";
      for (const name of this.folders.keys()) {
        out += `* LIST (\\HasNoChildren) "/" "${name}"\r\n`;
      }
      return out + ok("LIST done");
    }
    if (command === "STATUS") {
      const name = unquote(rest.split(" (")[0] ?? "");
      const folder = this.folder(name);
      return (
        `* STATUS "${name}" (MESSAGES ${folder.messages.length})\r\n` +
        ok("STATUS done")
      );
    }
    if (command === "CREATE") {
      const name = unquote(rest.trim());
      if (this.folders.has(name)) return no("[ALREADYEXISTS] Folder exists");
      this.folders.set(name, { uidvalidity: 1, nextUid: 1, messages: [] });
      return ok("CREATE done");
    }
    if (command === "APPEND") {
      // Literal handled in handle(); the tag line ends with {n} so it
      // never reaches execute(). This branch is unreachable.
      return ok("APPEND done");
    }
    if (command === "UID") {
      const sub = (parts[2] ?? "").toUpperCase();
      const args = parts.slice(3);
      const folder = this.folder(ctx.getFolder());
      if (sub === "SEARCH") {
        const uids = this.search(folder, rest);
        return `* SEARCH ${uids.join(" ")}\r\n${ok("SEARCH done")}`;
      }
      if (sub === "FETCH") {
        const uid = Number.parseInt(args[0] ?? "0", 10);
        const items = args.slice(1).join(" ");
        const message = folder.messages.find((m) => m.uid === uid);
        if (!message) return no("No such message");
        return (
          this.fetchResponse(
            message,
            items,
            folder.messages.indexOf(message) + 1,
          ) + ok("FETCH done")
        );
      }
      if (sub === "STORE") {
        const uidSet = (args[0] ?? "")
          .split(",")
          .map((v) => Number.parseInt(v, 10));
        const op = (args[1] ?? "").toUpperCase();
        const flagMatch = /\(([^)]*)\)/.exec(rest);
        const flags = flagMatch
          ? (flagMatch[1] as string).split(/\s+/).filter(Boolean)
          : [];
        let out = "";
        for (const message of folder.messages) {
          if (!uidSet.includes(message.uid)) continue;
          for (const flag of flags) {
            if (op.startsWith("+")) message.flags.add(flag);
            else if (op.startsWith("-")) message.flags.delete(flag);
          }
          out += `* ${folder.messages.indexOf(message) + 1} FETCH (UID ${message.uid} FLAGS (${[...message.flags].join(" ")}))\r\n`;
        }
        return out + ok("STORE done");
      }
      if (sub === "COPY" || sub === "MOVE") {
        const uid = Number.parseInt(args[0] ?? "0", 10);
        const targetName = decodeImapFolder(unquote(args.slice(1).join(" ")));
        const target = this.folder(targetName);
        const source = folder.messages.find((m) => m.uid === uid);
        if (!source) return no("No such message");
        target.messages.push({
          uid: target.nextUid++,
          flags: new Set(source.flags),
          raw: source.raw,
        });
        if (sub === "MOVE") {
          folder.messages = folder.messages.filter((m) => m.uid !== uid);
        }
        return ok(`${sub} done`);
      }
      if (sub === "EXPUNGE") {
        const uid = Number.parseInt(args[0] ?? "0", 10);
        folder.messages = folder.messages.filter(
          (m) => !(m.uid === uid && m.flags.has("\\Deleted")),
        );
        return ok("EXPUNGE done");
      }
      return ok(`${sub} done`);
    }
    return ok(`${command} done`);
  }

  private search(folder: FakeFolder, criteria: string): number[] {
    const upper = criteria.toUpperCase();
    let messages = [...folder.messages];
    const textMatch = /TEXT "?([^"]+)"?/i.exec(criteria);
    if (upper.includes("ALL")) return messages.map((m) => m.uid);
    if (textMatch) {
      const needle = textMatch[1] as string;
      messages = messages.filter((m) =>
        m.raw.toString("utf8").includes(needle),
      );
    }
    const fromMatch = /FROM "?([^"]+)"?/i.exec(criteria);
    if (fromMatch) {
      const needle = (fromMatch[1] as string).toLowerCase();
      messages = messages.filter((m) =>
        /^From:.*$/im
          .exec(m.raw.toString("utf8"))?.[0]
          ?.toLowerCase()
          .includes(needle),
      );
    }
    const headerMatch = /HEADER Message-ID "?([^"]+)"?/i.exec(criteria);
    if (headerMatch) {
      const needle = headerMatch[1] as string;
      messages = messages.filter((m) =>
        m.raw.toString("utf8").includes(`Message-ID: ${needle}`),
      );
    }
    const uidRange = /UID (\d+):\*/.exec(criteria);
    if (uidRange) {
      const min = Number.parseInt(uidRange[1] as string, 10);
      messages = messages.filter((m) => m.uid >= min);
    }
    return messages.map((m) => m.uid);
  }

  private fetchResponse(
    message: FakeMessage,
    items: string,
    seq: number,
  ): string {
    const flags = [...message.flags].join(" ");
    if (items.includes("HEADER.FIELDS")) {
      const headers = headerBlock(message.raw);
      let meta = `* ${seq} FETCH (UID ${message.uid} FLAGS (${flags}) RFC822.SIZE ${message.raw.length} BODY[HEADER.FIELDS (FROM TO SUBJECT DATE MESSAGE-ID IN-REPLY-TO REFERENCES)] {${headers.length}}\r\n`;
      if (items.includes("BODYSTRUCTURE")) {
        meta += ` BODYSTRUCTURE ("MIXED" ("TEXT" "PLAIN")${message.raw.toString("utf8").includes("attachment") ? ' ("APPLICATION" "OCTET-STREAM" ("NAME" "note.txt") ("FILENAME" "note.txt"))' : ""})`;
        return meta + ")\r\n";
      }
      return meta + headers.toString("utf8") + ")\r\n";
    }
    if (/\(FLAGS\)/.test(items)) {
      return `* ${seq} FETCH (UID ${message.uid} FLAGS (${flags}))\r\n`;
    }
    if (items.includes("BODY.PEEK[]") || items.includes("BODY[]")) {
      return `* ${seq} FETCH (UID ${message.uid} BODY[] {${message.raw.length}}\r\n${message.raw.toString("utf8")})\r\n`;
    }
    return `* ${seq} FETCH (UID ${message.uid} FLAGS (${flags}))\r\n`;
  }
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/\\(.)/g, "$1");
  }
  return trimmed;
}

function decodeImapFolder(value: string): string {
  return decodeImapUtf7(value);
}

let fake: FakeImapServer;
let workspace: string;

beforeAll(async () => {
  fake = new FakeImapServer();
  await fake.start();
  workspace = mkdtempSync(join(tmpdir(), "qp-mail-ws-"));
  process.env.QWENPAWMAIL_WORKSPACE_DIR = workspace;
});

afterAll(async () => {
  await fake.stop();
  delete process.env.QWENPAWMAIL_WORKSPACE_DIR;
});

function makeClient(): MailClient {
  const config = loadConfig({
    QWENPAWMAIL_EMAIL: "tester@163.com",
    QWENPAWMAIL_AUTH_CODE: "secret",
    QWENPAWMAIL_IMAP_HOST: "127.0.0.1",
    QWENPAWMAIL_IMAP_PORT: String(fake.port),
    QWENPAWMAIL_SMTP_HOST: "127.0.0.1",
  });
  return new MailClient(config, async (host, port) => {
    const conn = new ImapConnection(host, port, { secure: false });
    await conn.connect();
    return conn;
  });
}

describe("MailClient against fake IMAP server", () => {
  test("list_folders and list_messages envelopes", async () => {
    const client = makeClient();
    const folders = await client.listFolders();
    expect(folders.map((f) => f.name)).toContain("INBOX");

    const listed = await client.listMessages("INBOX", 20, 0);
    expect(listed.total).toBe(2);
    const messages = listed.messages as Record<string, unknown>[];
    expect(messages.map((m) => m.uid)).toEqual(["2", "1"]);
    expect(messages[1]?.subject).toBe("你好");
    expect(messages[0]?.flagged).toBe(true);
    expect(messages[0]?.seen).toBe(false);
  });

  test("get_message and get_attachment", async () => {
    const client = makeClient();
    const message = await client.getMessage("INBOX", "2");
    expect(message.subject).toBe("Report");
    expect(message.text).toContain("see attachment");
    const attachments = message.attachments as Record<string, unknown>[];
    expect(attachments[0]?.filename).toBe("note.txt");

    const attachment = await client.getAttachment("INBOX", "2", "0");
    expect(attachment.filename).toBe("note.txt");
    expect(
      Buffer.from(String(attachment.content_base64), "base64").toString("utf8"),
    ).toBe("file-body");

    const saved = await client.getAttachment(
      "INBOX",
      "2",
      "note.txt",
      "docs/note.txt",
    );
    expect(String(saved.saved_to)).toContain(
      join(workspace, "docs", "note.txt"),
    );
    expect(readFileSync(String(saved.saved_to), "utf8")).toBe("file-body");

    await expect(
      client.getAttachment("INBOX", "2", "0", "../escape.txt"),
    ).rejects.toThrow(MailError);
    expect(existsSync(join(workspace, "..", "escape.txt"))).toBe(false);
  });

  test("restricted provider rejects keyword search with CapabilityError", async () => {
    const client = makeClient();
    await expect(
      client.searchMessages({ folder: "INBOX", keyword: "hello" }),
    ).rejects.toBeInstanceOf(CapabilityError);
  });

  test("mark, move via fetch/append, delete on restricted provider", async () => {
    const client = makeClient();
    const marked = await client.markMessages("INBOX", ["1"], "read");
    expect(marked.mark).toBe("read");

    const moved = await client.moveMessage("INBOX", "1", "Trash");
    expect(moved.via).toBe("fetch_append_delete");
    expect(moved.moved).toBe(true);
    expect(moved.cleanup_pending).toBe(true);
    const trash = fake.folders.get("Trash");
    expect(trash?.messages).toHaveLength(1);
    expect(trash?.messages[0]?.raw.toString("utf8")).toContain(
      "Message-ID: <m1@example.com>",
    );

    const deleted = await client.deleteMessage("INBOX", "2");
    expect(deleted.deleted).toBe(true);
    expect(deleted.expunged).toBe(false);
    expect(String(deleted.note)).toContain("UID EXPUNGE");
  });

  test("create_folder idempotent", async () => {
    const client = makeClient();
    const first = await client.createFolder("Archive2026");
    expect(first.already_exists).toBe(false);
    const second = await client.createFolder("Archive2026");
    expect(second.already_exists).toBe(true);
  });
});
