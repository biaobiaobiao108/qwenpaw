// Port of mail_client.py: core IMAP/SMTP logic. Every operation opens a
// fresh connection (NetEase server-side state), mirroring the Python
// strategy. SMTP is RFC 5321 over implicit TLS (EHLO/AUTH LOGIN).
import { basename, resolve, sep } from "node:path";
import { mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import type { Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import {
  CLIENT_NAME,
  CLIENT_VENDOR,
  CLIENT_VERSION,
  type MailConfig,
} from "./config.ts";
import {
  AuthError,
  CapabilityError,
  MailError,
  PermanentSendError,
  RateLimitError,
  UnsafeLoginError,
} from "./errors.ts";
import {
  ImapConnection,
  quoteImap,
  type CommandResult,
} from "./imap-connection.ts";
import {
  checkResponse,
  ensureFolder,
  moveMessageOnConnection,
  uidExpunge,
} from "./imap-ops.ts";
import {
  buildMessage,
  decodeMimeHeader,
  parseAddress,
  parseMessage,
  type ParsedMessage,
} from "./mime.ts";
import { decodeImapUtf7, encodeFolder } from "./utf7.ts";

export const WORKSPACE_DIR_ENV = "QWENPAWMAIL_WORKSPACE_DIR";
export const STATE_DIR_ENV = "QWENPAWMAIL_STATE_DIR";

const ID_COMMAND_ARGS = `("name" "${CLIENT_NAME}" "version" "${CLIENT_VERSION}" "vendor" "${CLIENT_VENDOR}")`;

export function resolveAttachmentsBase(
  emailAddress?: string | null,
  env: Record<string, string | undefined> = process.env,
): string {
  const workspaceDir = (env[WORKSPACE_DIR_ENV] ?? "").trim();
  if (workspaceDir) return workspaceDir;
  const stateDir = (env[STATE_DIR_ENV] ?? "").trim();
  if (stateDir) return resolve(stateDir, "..");
  const safe = (emailAddress || "default").replace(/[^A-Za-z0-9@._+-]/g, "_");
  return resolve(homedir(), ".qwenpawmail-mcp", "state", safe, "attachments");
}

export function resolveSavePath(savePath: string, base: string): string {
  const baseReal = realpathSync(base);
  const candidate = resolve(baseReal, savePath);
  const resolved = realpathLoose(candidate);
  if (resolved !== baseReal && !resolved.startsWith(baseReal + sep)) {
    throw new MailError(
      `save_path '${savePath}' resolves to '${resolved}', which is ` +
        `outside the allowed workspace directory '${baseReal}'. ` +
        "Attachments can only be saved inside the agent workspace: pass " +
        "a relative path (e.g. 'finance/attachments/') or an absolute " +
        "path under the workspace.",
    );
  }
  return resolved;
}

function realpathLoose(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    // Resolve the nearest existing ancestor, then re-append the rest.
    let current = path;
    const rest: string[] = [];
    for (;;) {
      const parent = resolve(current, "..");
      if (parent === current) return path;
      rest.unshift(current.slice(parent.length + 1));
      current = parent;
      try {
        return resolve(realpathSync(current), ...rest);
      } catch {
        continue;
      }
    }
  }
}

export function decodeFolder(raw: string | Buffer): string {
  return decodeImapUtf7(raw);
}

type SmtpRule = {
  test: (code: number, upperText: string) => boolean;
  make: (message: string) => MailError;
  advice: string;
};

const SMTP_RULES: SmtpRule[] = [
  {
    test: (code, text) =>
      code === 554 && (text.includes("MI:STC") || text.includes("HL:IHU")),
    make: (m) => new RateLimitError(m),
    advice:
      "temporary sending limit or IP/account flagged. This is usually a " +
      "daily quota or temporary blacklist. Wait a few hours (or until the " +
      "next day) and retry; reduce sending frequency.",
  },
  {
    test: (code, text) => code === 451 && text.includes("MI:SFQ"),
    make: (m) => new RateLimitError(m),
    advice:
      "sending frequency limit reached. The server throttles per 15-minute " +
      "window. Wait 15+ minutes and retry.",
  },
  {
    test: (code, text) => code === 550 && text.includes("DT:SPM"),
    make: (m) => new PermanentSendError(m),
    advice:
      "message rejected as spam-like. Review the subject/body content, " +
      "avoid promotional wording and mass identical messages, then send a " +
      "revised message.",
  },
  {
    test: (_code, text) =>
      text.includes("AUTH") &&
      (text.includes("FAIL") || text.includes("INVALID")),
    make: (m) => new AuthError(m),
    advice:
      "authentication failed. Verify QWENPAWMAIL_AUTH_CODE is the correct " +
      "credential for your provider (authorization code / app-specific " +
      "password / login password); regenerate it in your provider's webmail " +
      "settings and confirm SMTP service is enabled.",
  },
  {
    test: (code) => [421, 450, 451, 452].includes(code),
    make: (m) => new RateLimitError(m),
    advice:
      "temporary failure or throttling. Wait a while (15+ minutes is a safe " +
      "default) and retry; reduce sending frequency.",
  },
  {
    test: (code, text) =>
      [550, 554].includes(code) &&
      ["SPAM", "CONTENT", "REJECT"].some((k) => text.includes(k)),
    make: (m) => new PermanentSendError(m),
    advice:
      "message permanently rejected. Review the subject/body content and " +
      "recipients, then send a revised message.",
  },
  {
    test: (code) => code === 554,
    make: (m) => new RateLimitError(m),
    advice:
      "message refused, likely a temporary restriction. Wait and retry, or " +
      "check your provider's webmail for notices.",
  },
];

export function classifySmtpError(code: number, message: string): MailError {
  const upper = message.toUpperCase();
  for (const rule of SMTP_RULES) {
    if (rule.test(code, upper)) {
      return rule.make(`SMTP ${code}: ${rule.advice} (${message})`);
    }
  }
  return new MailError(`SMTP ${code}: ${message}`);
}

function mapImapLoginError(exc: unknown): MailError {
  const text = exc instanceof Error ? exc.message : String(exc);
  const lowered = text.toLowerCase();
  if (lowered.includes("unsafe login")) {
    return new UnsafeLoginError(
      `NetEase rejected the login as 'Unsafe Login' (${text}). The RFC ` +
        "2971 ID command was not accepted before SELECT. Make sure IMAP " +
        "is enabled for this account in NetEase webmail settings.",
    );
  }
  if (
    ["authenticat", "login fail", "password", "invalid credentials"].some((k) =>
      lowered.includes(k),
    )
  ) {
    return new AuthError(
      `IMAP authentication failed (${text}). Verify QWENPAWMAIL_EMAIL ` +
        "and QWENPAWMAIL_AUTH_CODE. Depending on your provider, " +
        "the credential may be an authorization code, an " +
        "app-specific password, or your login password. Please " +
        "confirm IMAP/SMTP service is enabled in your " +
        "provider's webmail settings and regenerate the " +
        "credential if needed.",
    );
  }
  return new MailError(`IMAP login error: ${text}`);
}

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

export function imapDate(dateStr: string): string {
  const [y, m, d] = dateStr.split("-").map((part) => Number.parseInt(part, 10));
  const month = MONTHS[(m ?? 1) - 1] ?? "Jan";
  return `${String(d).padStart(2, "0")}-${month}-${y}`;
}

function isAscii(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

export interface ImapConnectionFactory {
  (host: string, port: number): Promise<ImapConnection>;
}

export interface FolderInfo {
  name: string;
  raw_name: string;
  flags: string[];
}

export interface Envelope {
  uid: string;
  subject: string;
  from: string;
  to: string;
  date: string;
  message_id: string;
  in_reply_to: string;
  references: string;
  size: number | null;
  flags: string[];
  seen: boolean;
  flagged: boolean;
  has_attachment?: boolean;
  folder?: string;
}

const ENVELOPE_FIELDS =
  "FROM TO SUBJECT DATE MESSAGE-ID IN-REPLY-TO REFERENCES";

class SmtpConnection {
  private buffer = "";
  private readonly waiters: {
    resolve: (line: string) => void;
    reject: (err: Error) => void;
  }[] = [];
  private closed = false;

  private readonly socket: Socket;

  constructor(socket: Socket) {
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString("utf8");
      this.pump();
    });
    const fail = (err: Error) => {
      this.closed = true;
      for (const waiter of this.waiters.splice(0)) waiter.reject(err);
    };
    socket.on("error", fail);
    socket.on("close", () => fail(new MailError("SMTP connection closed")));
  }

  private pump(): void {
    for (;;) {
      const idx = this.buffer.indexOf("\n");
      if (idx === -1) return;
      const line = this.buffer.slice(0, idx).replace(/\r$/, "");
      this.buffer = this.buffer.slice(idx + 1);
      // Multi-line replies: "250-..." continues until "250 ...".
      if (/^\d{3}-/.test(line)) {
        this.pendingLines.push(line);
        continue;
      }
      const lines = this.pendingLines.splice(0);
      lines.push(line);
      const waiter = this.waiters.shift();
      if (waiter) waiter.resolve(lines.join("\n"));
      else this.extraLines.push(lines.join("\n"));
    }
  }

  private pendingLines: string[] = [];
  private extraLines: string[] = [];

  private readReply(): Promise<string> {
    const extra = this.extraLines.shift();
    if (extra !== undefined) return Promise.resolve(extra);
    if (this.closed) {
      return Promise.reject(new MailError("SMTP connection closed"));
    }
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  private write(line: string): void {
    this.socket.write(line + "\r\n");
  }

  private async command(line: string): Promise<{ code: number; text: string }> {
    this.write(line);
    const reply = await this.readReply();
    const code = Number.parseInt(reply.slice(0, 3), 10);
    const text = reply
      .split("\n")
      .map((part) => part.slice(4))
      .join("\n")
      .trim();
    return { code, text };
  }

  async login(user: string, password: string): Promise<void> {
    const greeting = await this.readReply();
    const greetingCode = Number.parseInt(greeting.slice(0, 3), 10);
    if (greetingCode !== 220) {
      throw new MailError(`Cannot connect to SMTP server: ${greeting}`);
    }
    const ehlo = await this.command("EHLO localhost");
    if (ehlo.code !== 250) throw classifySmtpError(ehlo.code, ehlo.text);
    const auth = await this.command("AUTH LOGIN");
    if (auth.code !== 334) throw classifySmtpError(auth.code, auth.text);
    const userReply = await this.command(
      Buffer.from(user, "utf8").toString("base64"),
    );
    if (userReply.code !== 334) {
      throw new AuthError(
        `SMTP authentication failed (${userReply.code} '${userReply.text}'). Depending on your provider, the credential may be an authorization code, an app-specific password, or your login password. Please confirm SMTP service is enabled in your provider's webmail settings and regenerate the credential if needed.`,
      );
    }
    const passReply = await this.command(
      Buffer.from(password, "utf8").toString("base64"),
    );
    if (passReply.code !== 235) {
      throw new AuthError(
        `SMTP authentication failed (${passReply.code} '${passReply.text}'). Depending on your provider, the credential may be an authorization code, an app-specific password, or your login password. Please confirm SMTP service is enabled in your provider's webmail settings and regenerate the credential if needed.`,
      );
    }
  }

  async send(
    from: string,
    recipients: string[],
    message: string,
  ): Promise<void> {
    const mail = await this.command(`MAIL FROM:<${from}>`);
    if (mail.code !== 250) throw classifySmtpError(mail.code, mail.text);
    for (const recipient of recipients) {
      const rcpt = await this.command(`RCPT TO:<${recipient}>`);
      if (rcpt.code !== 250 && rcpt.code !== 251) {
        throw classifySmtpError(rcpt.code, rcpt.text);
      }
    }
    const data = await this.command("DATA");
    if (data.code !== 354) throw classifySmtpError(data.code, data.text);
    const stuffed = message.replace(/^\./gm, "..");
    this.write(stuffed.endsWith("\r\n") ? stuffed + "." : stuffed + "\r\n.");
    const end = await this.readReply();
    const code = Number.parseInt(end.slice(0, 3), 10);
    if (code !== 250) {
      throw classifySmtpError(code, end.slice(4).trim());
    }
  }

  async quit(): Promise<void> {
    try {
      await this.command("QUIT");
    } catch {
      // Already closed.
    }
    this.closed = true;
    this.socket.destroy();
  }
}

export class MailClient {
  readonly config: MailConfig;
  private readonly imapFactory: ImapConnectionFactory;
  private static lastConnectByHost = new Map<string, number>();
  private static readonly THROTTLE_MS = 500;

  constructor(config: MailConfig, imapFactory?: ImapConnectionFactory) {
    this.config = config;
    this.imapFactory =
      imapFactory ??
      (async (host, port) => {
        const conn = new ImapConnection(host, port, { secure: true });
        await conn.connect();
        return conn;
      });
  }

  private async throttle(): Promise<void> {
    const host = this.config.imapHost;
    const now = Date.now();
    const last = MailClient.lastConnectByHost.get(host) ?? 0;
    const wait = MailClient.THROTTLE_MS - (now - last);
    if (wait > 0) await Bun.sleep(wait);
    MailClient.lastConnectByHost.set(host, Date.now());
  }

  private async imapConnect(): Promise<ImapConnection> {
    await this.throttle();
    let conn: ImapConnection;
    try {
      conn = await this.imapFactory(this.config.imapHost, this.config.imapPort);
    } catch (exc) {
      throw new MailError(
        `Cannot connect to IMAP server: ${exc instanceof Error ? exc.message : String(exc)}`,
      );
    }
    try {
      try {
        await conn.login(this.config.email, this.config.authCode);
      } catch (exc) {
        throw mapImapLoginError(exc);
      }
      if (this.config.requiresIdCommand) {
        await conn.sendId(ID_COMMAND_ARGS);
      }
    } catch (exc) {
      conn.destroy();
      throw exc;
    }
    return conn;
  }

  private async withImap<T>(
    fn: (conn: ImapConnection) => Promise<T>,
  ): Promise<T> {
    const conn = await this.imapConnect();
    try {
      return await fn(conn);
    } finally {
      await conn.logout().catch(() => undefined);
    }
  }

  private selectedUidvalidity: number | null = null;

  private async select(
    conn: ImapConnection,
    folder: string,
    readonly = false,
  ): Promise<number> {
    const result = await conn.select(encodeFolder(folder), readonly);
    this.selectedUidvalidity = result.uidvalidity;
    if (result.typ !== "OK") {
      const detail = result.text;
      if (detail.toLowerCase().includes("unsafe login")) {
        throw new UnsafeLoginError(
          `NetEase 'Unsafe Login' on SELECT (${detail}). The ID ` +
            "command was rejected or IMAP access is not enabled for " +
            "this account. Enable IMAP in NetEase webmail settings.",
        );
      }
      throw new MailError(
        `Cannot open folder '${folder}': ${detail}. ` +
          "Use list_folders to see available folder names.",
      );
    }
    return result.exists ?? 0;
  }

  private selectFolder = async (
    conn: ImapConnection,
    folder: string,
  ): Promise<CommandResult> => {
    return conn.select(encodeFolder(folder), false);
  };

  private async smtpConnect(): Promise<SmtpConnection> {
    let socket: Socket;
    try {
      socket = await new Promise<Socket>((resolvePromise, rejectPromise) => {
        const s = tlsConnect({
          host: this.config.smtpHost,
          port: this.config.smtpPort,
          servername: this.config.smtpHost,
        });
        s.once("secureConnect", () => resolvePromise(s));
        s.once("error", rejectPromise);
        s.setTimeout(30_000, () =>
          s.destroy(new Error("SMTP connection timed out")),
        );
      });
    } catch (exc) {
      throw new MailError(
        `Cannot connect to SMTP server: ${exc instanceof Error ? exc.message : String(exc)}`,
      );
    }
    const conn = new SmtpConnection(socket);
    await conn.login(this.config.email, this.config.authCode);
    return conn;
  }

  private async smtpSend(message: string, recipients: string[]): Promise<void> {
    let conn: SmtpConnection | null = null;
    try {
      conn = await this.smtpConnect();
      await conn.send(this.config.email, recipients, message);
    } finally {
      await conn?.quit().catch(() => undefined);
    }
  }

  async listFolders(): Promise<FolderInfo[]> {
    return this.withImap(async (conn) => {
      const result = await conn.list();
      checkResponse(result, "LIST");
      const folders: FolderInfo[] = [];
      for (const rawLine of result.untagged) {
        const m = /^\(([^)]*)\)\s+"([^"]*)"\s+(.+)$/.exec(
          rawLine.replace(/^\* LIST /, ""),
        );
        if (!m) continue;
        const rawName = (m[3] as string).trim().replace(/^"|"$/g, "");
        folders.push({
          name: decodeFolder(rawName),
          raw_name: rawName,
          flags: (m[1] as string).split(/\s+/).filter(Boolean),
        });
      }
      return folders;
    });
  }

  async createFolder(
    name: string,
  ): Promise<{ created: string; already_exists: boolean }> {
    return this.withImap(async (conn) => {
      const result = await ensureFolder(conn, name);
      return { created: name, already_exists: result.alreadyExists };
    });
  }

  async listMessages(
    folder = "INBOX",
    limit = 20,
    offset = 0,
  ): Promise<Record<string, unknown>> {
    const lim = Math.max(1, Math.min(Math.trunc(limit), 100));
    const off = Math.max(0, Math.trunc(offset));
    return this.withImap(async (conn) => {
      await this.select(conn, folder, true);
      const result = await conn.uid("SEARCH", "ALL");
      checkResponse(result, "SEARCH");
      const uids = [...result.searchUids].reverse();
      const page = uids.slice(off, off + lim);
      const messages: Envelope[] = [];
      for (const uid of page) {
        messages.push(await this.fetchEnvelope(conn, uid));
      }
      return {
        folder,
        total: uids.length,
        offset: off,
        limit: lim,
        messages,
      };
    });
  }

  private async fetchEnvelope(
    conn: ImapConnection,
    uid: string,
    withStructure = false,
  ): Promise<Envelope> {
    const items =
      `UID FLAGS RFC822.SIZE BODY.PEEK[HEADER.FIELDS (${ENVELOPE_FIELDS})]` +
      (withStructure ? " BODYSTRUCTURE" : "");
    const result = await conn.uid("FETCH", uid, `(${items})`);
    checkResponse(result, "FETCH envelope");
    const item = result.fetchItems[0];
    const metaText = item ? item.meta + item.suffix : result.untagged.join(" ");
    const headerBlock = item?.literal
      ? item.literal
      : extractInlineBody(metaText);
    const flagsMatch = /FLAGS \(([^)]*)\)/.exec(metaText);
    const sizeMatch = /RFC822\.SIZE (\d+)/.exec(metaText);
    const flags = flagsMatch
      ? (flagsMatch[1] as string).split(/\s+/).filter(Boolean)
      : [];
    const headerText = headerBlock.toString("utf8");
    const getHeader = (name: string): string => {
      const match = new RegExp(`^${name}:\\s*(.+)$`, "im").exec(headerText);
      return match?.[1]?.trim() ?? "";
    };
    const envelope: Envelope = {
      uid,
      subject: decodeMimeHeader(getHeader("Subject")),
      from: decodeMimeHeader(getHeader("From")),
      to: decodeMimeHeader(getHeader("To")),
      date: getHeader("Date"),
      message_id: getHeader("Message-ID"),
      in_reply_to: getHeader("In-Reply-To"),
      references: getHeader("References"),
      size: sizeMatch ? Number.parseInt(sizeMatch[1] as string, 10) : null,
      flags,
      seen: flags.includes("\\Seen"),
      flagged: flags.includes("\\Flagged"),
    };
    if (withStructure) {
      const blob = (metaText + " " + result.untagged.join(" ")).toUpperCase();
      envelope.has_attachment =
        blob.includes("ATTACHMENT") || blob.includes("FILENAME");
    }
    return envelope;
  }

  private async fetchRaw(conn: ImapConnection, uid: string): Promise<Buffer> {
    const result = await conn.uid("FETCH", uid, "(BODY.PEEK[])");
    checkResponse(result, "FETCH body");
    for (const item of result.fetchItems) {
      if (item.literal && item.literal.length > 0) return item.literal;
    }
    for (const line of result.untagged) {
      const payload = extractInlineBody(line);
      if (payload.length > 0) return payload;
    }
    throw new MailError(
      `Message UID ${uid} not found. It may have been moved or deleted; ` +
        "run list_messages to refresh UIDs.",
    );
  }

  async getMessage(
    folder: string,
    uid: string,
  ): Promise<Record<string, unknown>> {
    return this.withImap(async (conn) => {
      await this.select(conn, folder, true);
      const raw = await this.fetchRaw(conn, uid);
      return this.messageToFull(raw, uid, folder);
    });
  }

  private messageToFull(
    raw: Buffer,
    uid: string,
    folder: string,
  ): Record<string, unknown> {
    const parsed: ParsedMessage = parseMessage(raw);
    const get = (name: string) =>
      parsed.headers.get(name.toLowerCase())?.[0] ?? "";
    const toList = parseAddress(get("To")).address
      ? [parseAddress(get("To"))]
      : [];
    void toList;
    const toAddresses = splitAddresses(get("To"));
    const ccAddresses = splitAddresses(get("Cc"));
    return {
      uid,
      folder,
      subject: decodeMimeHeader(get("Subject")),
      from: (() => {
        const pairs = splitAddressPairs(get("From"));
        return pairs[0] ?? "";
      })(),
      to: toAddresses,
      cc: ccAddresses,
      date: get("Date"),
      message_id: get("Message-ID").trim(),
      text: parsed.text,
      html: parsed.html,
      attachments: parsed.attachments.map((att, i) => ({
        index: i,
        filename: att.filename,
        content_type: att.contentType,
        size: att.payload.length,
      })),
    };
  }

  async getAttachment(
    folder: string,
    uid: string,
    attachment: string,
    savePath?: string,
  ): Promise<Record<string, unknown>> {
    return this.withImap(async (conn) => {
      await this.select(conn, folder, true);
      const raw = await this.fetchRaw(conn, uid);
      const parsed = parseMessage(raw);
      const atts = parsed.attachments;
      let target: ParsedMessage["attachments"][number] | undefined;
      if (/^\d+$/.test(attachment)) {
        const idx = Number.parseInt(attachment, 10);
        if (idx >= 0 && idx < atts.length) target = atts[idx];
      } else {
        target = atts.find((att) => att.filename === attachment);
      }
      if (!target) {
        throw new MailError(
          `Attachment '${attachment}' not found in message UID ${uid}. ` +
            `Available attachments: ${JSON.stringify(atts.map((a) => a.filename))}.`,
        );
      }
      const payload = target.payload;
      const result: Record<string, unknown> = {
        filename: target.filename,
        content_type: target.contentType,
        size: payload.length,
      };
      if (savePath) {
        const base = resolveAttachmentsBase(this.config.email);
        mkdirSync(base, { recursive: true });
        const treatAsDir =
          savePath.trimEnd().endsWith("/") || savePath.endsWith(sep);
        let path = resolveSavePath(savePath, base);
        let isDir = treatAsDir;
        try {
          isDir = isDir || statSync(path).isDirectory();
        } catch {
          // Not existing yet.
        }
        if (isDir) {
          const safeName = basename(target.filename) || `attachment-${uid}`;
          path = resolve(path, safeName);
        }
        mkdirSync(resolve(path, ".."), { recursive: true });
        writeFileSync(path, payload);
        result.saved_to = path;
      } else {
        result.content_base64 = payload.toString("base64");
      }
      return result;
    });
  }

  async searchMessages(
    opts: {
      folder?: string;
      keyword?: string | null;
      fromAddress?: string | null;
      since?: string | null;
      before?: string | null;
      limit?: number;
    } = {},
  ): Promise<Record<string, unknown>> {
    const folder = opts.folder ?? "INBOX";
    const limit = Math.max(1, Math.min(Math.trunc(opts.limit ?? 20), 100));
    const caps = this.config.capabilities;
    const providerName = this.config.email.slice(
      this.config.email.lastIndexOf("@") + 1,
    );
    if (opts.keyword && !caps.searchText) {
      throw new CapabilityError({
        operation: "search_messages(keyword)",
        providerName,
        alternatives: [
          "Narrow the date range with since/before, then browse with `list_messages`",
          "Perform a full-text search in webmail",
        ],
      });
    }
    if (opts.fromAddress && !caps.searchFrom) {
      throw new CapabilityError({
        operation: "search_messages(from_address)",
        providerName,
        alternatives: [
          "Fetch messages with `list_messages`, then filter locally by sender",
          "Search by date with since/before",
        ],
      });
    }
    const criteria: string[] = [];
    let literal: Buffer | null = null;
    if (opts.keyword) {
      if (isAscii(opts.keyword)) {
        criteria.push("TEXT", quoteImap(opts.keyword));
      } else {
        literal = Buffer.from(opts.keyword, "utf8");
        criteria.push("TEXT");
      }
    }
    if (opts.fromAddress) {
      if (!isAscii(opts.fromAddress)) {
        throw new MailError(
          "Non-ASCII from_address is not supported; use the ASCII " +
            "email address instead of a display name.",
        );
      }
      criteria.push("FROM", quoteImap(opts.fromAddress));
    }
    if (opts.since) criteria.push("SINCE", imapDate(opts.since));
    if (opts.before) criteria.push("BEFORE", imapDate(opts.before));
    if (criteria.length === 0) criteria.push("ALL");
    return this.withImap(async (conn) => {
      await this.select(conn, folder, true);
      let result: CommandResult;
      if (literal) {
        result = await conn.uidSearchLiteral(
          `CHARSET UTF-8 ${criteria.join(" ")}`,
          literal,
        );
      } else {
        result = await conn.uid("SEARCH", ...criteria);
      }
      checkResponse(result, "SEARCH");
      const uids = [...result.searchUids].reverse();
      const messages: Envelope[] = [];
      for (const uid of uids.slice(0, limit)) {
        messages.push(await this.fetchEnvelope(conn, uid));
      }
      return { folder, matched: uids.length, messages };
    });
  }

  async fetchEnvelopesAfter(opts: {
    folder: string;
    lastSeenUid?: number | null;
    since?: string | null;
    limit?: number | null;
  }): Promise<{ envelopes: Envelope[]; uidvalidity: number | null }> {
    return this.withImap(async (conn) => {
      await this.select(conn, opts.folder, true);
      const uidvalidity = this.selectedUidvalidity;
      let result: CommandResult;
      if (opts.lastSeenUid !== null && opts.lastSeenUid !== undefined) {
        result = await conn.uid("SEARCH", "UID", `${opts.lastSeenUid + 1}:*`);
      } else if (opts.since) {
        result = await conn.uid("SEARCH", "SINCE", imapDate(opts.since));
      } else {
        result = await conn.uid("SEARCH", "ALL");
      }
      checkResponse(result, "SEARCH");
      let uids = result.searchUids;
      if (opts.lastSeenUid !== null && opts.lastSeenUid !== undefined) {
        const lastSeen = opts.lastSeenUid;
        uids = uids.filter((u) => Number.parseInt(u, 10) > lastSeen);
      }
      uids = [...uids].sort(
        (a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10),
      );
      if (
        opts.limit !== null &&
        opts.limit !== undefined &&
        uids.length > opts.limit
      ) {
        uids = uids.slice(-opts.limit);
      }
      const envelopes: Envelope[] = [];
      for (const uid of uids) {
        const env = await this.fetchEnvelope(conn, uid);
        env.folder = opts.folder;
        envelopes.push(env);
      }
      return { envelopes, uidvalidity };
    });
  }

  async scanFolderStats(
    folder: string,
    since: string,
    maxScan = 1000,
  ): Promise<{ envelopes: Envelope[]; truncated: boolean }> {
    return this.withImap(async (conn) => {
      await this.select(conn, folder, true);
      const result = await conn.uid("SEARCH", "SINCE", imapDate(since));
      checkResponse(result, "SEARCH");
      let uids = [...result.searchUids].sort(
        (a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10),
      );
      const truncated = uids.length > maxScan;
      if (truncated) uids = uids.slice(-maxScan);
      const envelopes: Envelope[] = [];
      for (const uid of uids) {
        const env = await this.fetchEnvelope(conn, uid, true);
        env.folder = folder;
        envelopes.push(env);
      }
      return { envelopes, truncated };
    });
  }

  private buildRawMessage(opts: {
    to: string[];
    subject: string;
    body: string;
    cc?: string[];
    extraHeaders?: Record<string, string>;
    attachmentRaw?: Buffer;
  }): { raw: string; messageId: string } {
    const raw = buildMessage({
      from: this.config.email,
      to: opts.to,
      ...(opts.cc ? { cc: opts.cc } : {}),
      subject: opts.subject,
      body: opts.body,
      ...(opts.extraHeaders ? { extraHeaders: opts.extraHeaders } : {}),
      ...(opts.attachmentRaw ? { attachmentRaw: opts.attachmentRaw } : {}),
    });
    const match = /^Message-ID:\s*(.+)$/m.exec(raw);
    return { raw, messageId: match?.[1]?.trim() ?? "" };
  }

  async sendMessage(opts: {
    to: string[];
    subject: string;
    body: string;
    cc?: string[];
    bcc?: string[];
  }): Promise<Record<string, unknown>> {
    if (opts.to.length === 0) {
      throw new MailError("At least one recipient is required in 'to'.");
    }
    const { raw, messageId } = this.buildRawMessage(opts);
    const recipients = [...opts.to, ...(opts.cc ?? []), ...(opts.bcc ?? [])];
    await this.smtpSend(raw, recipients);
    return {
      sent: true,
      to: opts.to,
      cc: opts.cc ?? [],
      bcc: opts.bcc ?? [],
      subject: opts.subject,
      message_id: messageId,
    };
  }

  async replyMessage(
    folder: string,
    uid: string,
    body: string,
  ): Promise<Record<string, unknown>> {
    const rawOriginal = await this.withImap(async (conn) => {
      await this.select(conn, folder, true);
      return this.fetchRaw(conn, uid);
    });
    const parsed = parseMessage(rawOriginal);
    const get = (name: string) =>
      parsed.headers.get(name.toLowerCase())?.[0] ?? "";
    const origId = get("Message-ID").trim();
    const origRefs = get("References").trim();
    const replyTo = get("Reply-To") || get("From");
    const { address } = parseAddress(decodeMimeHeader(replyTo));
    if (!address) {
      throw new MailError(
        "Cannot determine reply address from the original message.",
      );
    }
    let subject = decodeMimeHeader(get("Subject"));
    if (!subject.toLowerCase().startsWith("re:")) subject = `Re: ${subject}`;
    const extraHeaders: Record<string, string> = {};
    if (origId) {
      extraHeaders["In-Reply-To"] = origId;
      extraHeaders.References = `${origRefs} ${origId}`.trim();
    }
    const { raw, messageId } = this.buildRawMessage({
      to: [address],
      subject,
      body,
      extraHeaders,
    });
    await this.smtpSend(raw, [address]);
    return {
      sent: true,
      to: [address],
      subject,
      in_reply_to: origId,
      message_id: messageId,
    };
  }

  async forwardMessage(
    folder: string,
    uid: string,
    to: string[],
    body = "",
  ): Promise<Record<string, unknown>> {
    if (to.length === 0) {
      throw new MailError("At least one recipient is required in 'to'.");
    }
    const rawOriginal = await this.withImap(async (conn) => {
      await this.select(conn, folder, true);
      return this.fetchRaw(conn, uid);
    });
    const parsed = parseMessage(rawOriginal);
    const origSubject = decodeMimeHeader(
      parsed.headers.get("subject")?.[0] ?? "",
    );
    const subject = origSubject.toLowerCase().startsWith("fwd:")
      ? origSubject
      : `Fwd: ${origSubject}`;
    const { raw, messageId } = this.buildRawMessage({
      to,
      subject,
      body: body || `Forwarded message: ${subject}`,
      attachmentRaw: rawOriginal,
    });
    await this.smtpSend(raw, [...to]);
    return { sent: true, to, subject, message_id: messageId };
  }

  private static MARKS: Record<string, [string, string]> = {
    read: ["+FLAGS", "\\Seen"],
    unread: ["-FLAGS", "\\Seen"],
    flagged: ["+FLAGS", "\\Flagged"],
    unflagged: ["-FLAGS", "\\Flagged"],
  };

  async markMessages(
    folder: string,
    uids: string[],
    mark: string,
  ): Promise<Record<string, unknown>> {
    const normalized = mark.toLowerCase();
    const entry = MailClient.MARKS[normalized];
    if (!entry) {
      throw new MailError(
        `Unknown mark '${mark}'. Use one of: ${JSON.stringify(Object.keys(MailClient.MARKS))}.`,
      );
    }
    const [op, flag] = entry as [string, string];
    return this.withImap(async (conn) => {
      await this.select(conn, folder);
      const result = await conn.uid("STORE", uids.join(","), op, `(${flag})`);
      checkResponse(result, "STORE");
      return { folder, uids: [...uids], mark: normalized };
    });
  }

  async moveMessage(
    folder: string,
    uid: string,
    targetFolder: string,
  ): Promise<Record<string, unknown>> {
    return this.withImap(async (conn) => {
      await this.select(conn, folder);
      return moveMessageOnConnection(conn, {
        sourceFolder: folder,
        uid,
        targetFolder,
        capabilities: this.config.capabilities,
        selectFolder: this.selectFolder,
        providerName: this.config.email.slice(
          this.config.email.lastIndexOf("@") + 1,
        ),
      });
    });
  }

  async deleteMessage(
    folder: string,
    uid: string,
  ): Promise<Record<string, unknown>> {
    return this.withImap(async (conn) => {
      await this.select(conn, folder);
      const result = await conn.uid("STORE", uid, "+FLAGS", "(\\Deleted)");
      checkResponse(result, "STORE \\Deleted");
      const expunge = await uidExpunge(
        conn,
        uid,
        this.config.capabilities.uidExpunge,
      );
      const out: Record<string, unknown> = {
        deleted: true,
        uid,
        folder,
        expunged: expunge.expunged,
      };
      if (!expunge.expunged) {
        if (!this.config.capabilities.uidExpunge) {
          out.note =
            "This provider does not support immediate cleanup " +
            "with UID EXPUNGE. The message was marked " +
            "for deletion and will be cleaned up by the server " +
            "or another client.";
        } else {
          out.note = "marked \\Deleted; UID EXPUNGE did not complete";
          if (expunge.detail) out.expunge_error = expunge.detail;
        }
      }
      return out;
    });
  }

  async checkAuth(): Promise<Record<string, unknown>> {
    const result: Record<string, unknown> = {
      email: this.config.email,
      imap_host: this.config.imapHost,
      smtp_host: this.config.smtpHost,
    };
    await this.withImap(async (conn) => {
      await this.select(conn, "INBOX", true);
    });
    result.imap_ok = true;
    const conn = await this.smtpConnect();
    await conn.quit().catch(() => undefined);
    result.smtp_ok = true;
    return result;
  }
}

function extractInlineBody(metaText: string): Buffer {
  const idx = metaText.indexOf("BODY[HEADER.FIELDS");
  if (idx === -1) return Buffer.alloc(0);
  const open = metaText.indexOf("(", idx);
  if (open === -1) return Buffer.alloc(0);
  // Inline string form: BODY[HEADER.FIELDS (...)] "..." with escapes.
  const rest = metaText.slice(open + 1);
  const match = /^"((?:\\.|[^"\\])*)"/.exec(rest);
  if (!match) return Buffer.alloc(0);
  const unescaped = (match[1] as string).replace(/\\(.)/g, "$1");
  return Buffer.from(unescaped, "utf8");
}

function splitAddresses(value: string): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((part) => parseAddress(part).address)
    .filter((addr) => addr.length > 0);
}

function splitAddressPairs(value: string): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}
