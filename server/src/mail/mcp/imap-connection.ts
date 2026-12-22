// Minimal IMAP4rev1 client over node:tls/net. Supports exactly the command
// set the mail client uses: LOGIN, ID, SELECT, LIST, STATUS, CREATE,
// UID SEARCH/FETCH/STORE/COPY/MOVE/EXPUNGE, APPEND, LOGOUT, plus literal
// sending for SEARCH CHARSET and APPEND.
import { connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { MailError } from "./errors.ts";

export interface FetchItem {
  /** Response text before the literal (e.g. '* 1 FETCH (UID 5 BODY[] '). */
  meta: string;
  /** Text after the literal (usually ')'). */
  suffix: string;
  literal: Buffer | null;
}

export interface CommandResult {
  typ: string;
  text: string;
  untagged: string[];
  searchUids: string[];
  fetchItems: FetchItem[];
  exists: number | null;
  uidvalidity: number | null;
}

export class ImapCommandError extends Error {
  readonly typ: string;
  readonly detail: string;
  constructor(typ: string, detail: string) {
    super(`IMAP command failed: ${typ} ${detail}`.trim());
    this.typ = typ;
    this.detail = detail;
  }
}

interface PendingLine {
  resolve: (line: Buffer) => void;
  reject: (err: Error) => void;
}

export interface ImapConnectOpts {
  secure?: boolean;
  timeoutMs?: number;
}

export class ImapConnection {
  private socket: Socket | null = null;
  private buffer: Buffer = Buffer.alloc(0);
  private lineWaiters: PendingLine[] = [];
  private tagCounter = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;
  private readonly host: string;
  private readonly port: number;
  private readonly secure: boolean;
  private readonly timeoutMs: number;

  constructor(host: string, port: number, opts: ImapConnectOpts = {}) {
    this.host = host;
    this.port = port;
    this.secure = opts.secure ?? true;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
  }

  async connect(): Promise<string> {
    const socket = this.secure
      ? tlsConnect({ host: this.host, port: this.port, servername: this.host })
      : netConnect({ host: this.host, port: this.port });
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.pumpWaiters();
    });
    const onError = (err: Error) => {
      this.closed = true;
      const waiters = this.lineWaiters.splice(0);
      for (const waiter of waiters) waiter.reject(err);
    };
    socket.on("error", onError);
    socket.on("close", () => {
      this.closed = true;
      const waiters = this.lineWaiters.splice(0);
      for (const waiter of waiters) {
        waiter.reject(new MailError("IMAP connection closed"));
      }
    });
    socket.setTimeout(this.timeoutMs, () => {
      socket.destroy(new MailError("IMAP connection timed out"));
    });
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        socket.off("secureConnect", onReady);
        socket.off("connect", onReady);
        socket.off("error", onEarlyError);
      };
      const onReady = () => {
        cleanup();
        resolve();
      };
      const onEarlyError = (err: Error) => {
        cleanup();
        reject(err);
      };
      socket.once(this.secure ? "secureConnect" : "connect", onReady);
      socket.once("error", onEarlyError);
    });
    const greeting = await this.readLogicalLine();
    return greeting.toString("utf8");
  }

  private pumpWaiters(): void {
    while (this.lineWaiters.length > 0) {
      const line = this.tryExtractLogicalLine();
      if (line === null) return;
      const waiter = this.lineWaiters.shift() as PendingLine;
      waiter.resolve(line);
    }
  }

  private tryExtractLogicalLine(): Buffer | null {
    const buf = this.buffer;
    let offset = 0;
    for (;;) {
      const nl = buf.indexOf(0x0a, offset);
      if (nl === -1) return null;
      let lineEnd = nl;
      if (lineEnd > offset && buf[lineEnd - 1] === 0x0d) lineEnd--;
      const segment = buf.subarray(offset, lineEnd).toString("ascii");
      const literalMatch = /\{(\d+)\}$/.exec(segment);
      if (!literalMatch) {
        const line = Buffer.from(buf.subarray(0, nl + 1));
        this.buffer = Buffer.from(buf.subarray(nl + 1));
        return line;
      }
      const literalLen = Number.parseInt(literalMatch[1] as string, 10);
      const literalStart = nl + 1;
      const literalEnd = literalStart + literalLen;
      if (buf.length < literalEnd) return null;
      offset = literalEnd;
    }
  }

  private readLogicalLine(): Promise<Buffer> {
    const existing = this.tryExtractLogicalLine();
    if (existing !== null) return Promise.resolve(existing);
    if (this.closed) {
      return Promise.reject(new MailError("IMAP connection closed"));
    }
    return new Promise<Buffer>((resolve, reject) => {
      this.lineWaiters.push({ resolve, reject });
    });
  }

  private write(data: Buffer | string): void {
    if (!this.socket || this.closed) {
      throw new MailError("IMAP connection is closed");
    }
    this.socket.write(data);
  }

  private nextTag(): string {
    this.tagCounter++;
    return `a${String(this.tagCounter).padStart(3, "0")}`;
  }

  /** Run one tagged command; concurrent calls are serialized. */
  execute(line: string, literal?: Buffer): Promise<CommandResult> {
    const run = async (): Promise<CommandResult> => {
      const tag = this.nextTag();
      if (literal) {
        this.write(`${tag} ${line} {${literal.length}}\r\n`);
        await this.waitContinuation(tag);
        this.write(literal);
        this.write("\r\n");
      } else {
        this.write(`${tag} ${line}\r\n`);
      }
      const result: CommandResult = {
        typ: "BAD",
        text: "",
        untagged: [],
        searchUids: [],
        fetchItems: [],
        exists: null,
        uidvalidity: null,
      };
      for (;;) {
        const rawLine = await this.readLogicalLine();
        const { text, fetchItem } = splitLiteral(rawLine);
        const trimmed = text.replace(/\r?\n$/, "");
        if (trimmed.startsWith(`${tag} `) || trimmed === tag) {
          const rest = trimmed.slice(tag.length).trim();
          const space = rest.indexOf(" ");
          result.typ = (
            space === -1 ? rest : rest.slice(0, space)
          ).toUpperCase();
          result.text = space === -1 ? "" : rest.slice(space + 1);
          const validity = /\[UIDVALIDITY (\d+)\]/i.exec(result.text);
          if (validity)
            result.uidvalidity = Number.parseInt(validity[1] as string, 10);
          return result;
        }
        if (fetchItem) {
          result.fetchItems.push(fetchItem);
        }
        result.untagged.push(trimmed);
        if (trimmed.startsWith("* SEARCH ")) {
          result.searchUids = trimmed
            .slice(9)
            .trim()
            .split(/\s+/)
            .filter(Boolean);
        }
        const existsMatch = /^\* (\d+) EXISTS$/i.exec(trimmed);
        if (existsMatch)
          result.exists = Number.parseInt(existsMatch[1] as string, 10);
        const validity = /\[UIDVALIDITY (\d+)\]/i.exec(trimmed);
        if (validity)
          result.uidvalidity = Number.parseInt(validity[1] as string, 10);
      }
    };
    const queued = this.queue.then(run, run);
    this.queue = queued.catch(() => undefined);
    return queued;
  }

  private async waitContinuation(tag: string): Promise<void> {
    void tag;
    for (;;) {
      const rawLine = await this.readLogicalLine();
      const text = splitLiteral(rawLine).text.replace(/\r?\n$/, "");
      if (text.startsWith("+")) return;
      if (/^a\d+ (NO|BAD|OK)/i.test(text)) {
        throw new ImapCommandError("NO", text);
      }
      // Other untagged lines during literal wait are unexpected; ignore.
    }
  }

  async capability(): Promise<CommandResult> {
    return this.execute("CAPABILITY");
  }

  /**
   * Enter IDLE (RFC 2177) and wait up to timeoutMs for an EXISTS
   * notification. Returns true when EXISTS arrived. Always sends
   * DONE and drains the tagged completion before returning.
   * isStopped is polled between slices so callers can abandon the
   * wait (the socket timeout remains the hard bound).
   */
  async idleWait(
    timeoutMs: number,
    isStopped: () => boolean = () => false,
  ): Promise<boolean> {
    const tag = this.nextTag();
    this.write(`${tag} IDLE\r\n`);
    for (;;) {
      const raw = await this.readLogicalLine();
      const line = raw.toString("utf8").replace(/\r?\n$/, "");
      if (line.startsWith("+")) break;
      if (line.startsWith(`${tag} `)) {
        throw new ImapCommandError(
          line.slice(tag.length + 1).split(" ")[0] ?? "BAD",
          line,
        );
      }
    }
    let gotExists = false;
    const deadline = Date.now() + timeoutMs;
    try {
      while (!isStopped() && Date.now() < deadline) {
        const remaining = Math.min(deadline - Date.now(), 5000);
        const line = await this.readLineOrNull(remaining);
        if (line === null) continue;
        if (/EXISTS/i.test(line)) {
          gotExists = true;
          break;
        }
      }
    } finally {
      try {
        this.write("DONE\r\n");
        for (;;) {
          const line = await this.readLineOrNull(5000);
          if (line === null || line.startsWith(tag)) break;
        }
      } catch {
        // Socket may already be dead; never mask the original error.
      }
    }
    return gotExists;
  }

  private readLineOrNull(timeoutMs: number): Promise<string | null> {
    const existing = this.tryExtractLogicalLine();
    if (existing !== null) {
      return Promise.resolve(existing.toString("utf8").replace(/\r?\n$/, ""));
    }
    if (this.closed) {
      return Promise.reject(new MailError("IMAP connection closed"));
    }
    return new Promise((resolve, reject) => {
      const waiter: PendingLine = {
        resolve: (line: Buffer) => {
          clearTimeout(timer);
          resolve(line.toString("utf8").replace(/\r?\n$/, ""));
        },
        reject: (err: Error) => {
          clearTimeout(timer);
          reject(err);
        },
      };
      const timer = setTimeout(() => {
        const idx = this.lineWaiters.indexOf(waiter);
        if (idx >= 0) this.lineWaiters.splice(idx, 1);
        resolve(null);
      }, timeoutMs);
      this.lineWaiters.push(waiter);
    });
  }

  async login(user: string, password: string): Promise<CommandResult> {
    const result = await this.execute(
      `LOGIN ${quoteImap(user)} ${quoteImap(password)}`,
    );
    if (result.typ !== "OK") {
      throw new ImapCommandError(result.typ, result.text);
    }
    return result;
  }

  async sendId(argsLiteral: string): Promise<CommandResult> {
    return this.execute(`ID ${argsLiteral}`);
  }

  async select(
    folderQuoted: string,
    readonly: boolean,
  ): Promise<CommandResult> {
    return this.execute(`${readonly ? "EXAMINE" : "SELECT"} ${folderQuoted}`);
  }

  async list(): Promise<CommandResult> {
    return this.execute('LIST "" "*"');
  }

  async status(folderQuoted: string): Promise<CommandResult> {
    return this.execute(`STATUS ${folderQuoted} (MESSAGES)`);
  }

  async create(folderQuoted: string): Promise<CommandResult> {
    return this.execute(`CREATE ${folderQuoted}`);
  }

  async uid(sub: string, ...args: string[]): Promise<CommandResult> {
    return this.execute(`UID ${sub}${args.length ? ` ${args.join(" ")}` : ""}`);
  }

  async uidSearchLiteral(
    charsetArgs: string,
    literal: Buffer,
  ): Promise<CommandResult> {
    return this.execute(`UID SEARCH ${charsetArgs}`, literal);
  }

  async append(
    folderQuoted: string,
    flags: string | null,
    raw: Buffer,
  ): Promise<CommandResult> {
    const parts = [folderQuoted];
    if (flags) parts.push(flags);
    return this.execute(`APPEND ${parts.join(" ")}`, raw);
  }

  async logout(): Promise<void> {
    try {
      await this.execute("LOGOUT");
    } catch {
      // Connection is being torn down either way.
    } finally {
      this.closed = true;
      this.socket?.destroy();
      this.socket = null;
    }
  }

  destroy(): void {
    this.closed = true;
    this.socket?.destroy();
    this.socket = null;
  }
}

export function quoteImap(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function splitLiteral(rawLine: Buffer): {
  text: string;
  fetchItem: FetchItem | null;
} {
  const textFull = rawLine.toString("utf8");
  const literalStartRegex = /\{(\d+)\}\r\n/;
  const match = literalStartRegex.exec(textFull);
  if (!match || !/FETCH/i.test(textFull.slice(0, match.index))) {
    return { text: textFull, fetchItem: null };
  }
  const meta = textFull.slice(0, match.index);
  const literalLen = Number.parseInt(match[1] as string, 10);
  const byteOffset = Buffer.byteLength(
    textFull.slice(0, match.index + match[0].length),
    "utf8",
  );
  const literal = Buffer.from(
    rawLine.subarray(byteOffset, byteOffset + literalLen),
  );
  const suffix = rawLine
    .subarray(byteOffset + literalLen)
    .toString("utf8")
    .replace(/\r?\n$/, "");
  return { text: meta + suffix, fetchItem: { meta, suffix, literal } };
}
