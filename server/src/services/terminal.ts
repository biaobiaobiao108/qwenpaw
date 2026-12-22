import { existsSync } from "node:fs";
import { basename } from "node:path";

// Port of src/qwenpaw/services/terminal.py using Bun's native PTY
// (Bun.spawn terminal option) instead of ptyprocess/PosixPty. Buffer,
// cursor, limits and reap semantics are unchanged.

export const TERMINAL_MAX_BUFFER = 262144;
export const TERMINAL_MAX_CHUNK = 32768;
export const TERMINAL_DETACHED_TTL_SECONDS = 3600;
const OUTPUT_WAIT_MS = 20_000;

export type TerminalOwner = [string, string, string];

export interface TerminalInfo {
  id: string;
  title: string;
  cwd: string;
  exited: boolean;
  exit_code: number | null;
}

export interface TerminalOutput {
  data: string;
  cursor: number;
  reset: boolean;
  exited: boolean;
  exit_code: number | null;
}

export function shellCommand(env: NodeJS.ProcessEnv = process.env): string[] {
  let shell = env.SHELL || "/bin/sh";
  if (!existsSync(shell)) shell = "/bin/sh";
  return [shell, "-i"];
}

export class TerminalSession {
  readonly id: string = crypto.randomUUID();
  readonly cwd: string;
  readonly command: string[];
  title: string;
  exited = false;
  exitCode: number | null = null;
  lastSeen = performance.now() / 1000;
  private owner: TerminalOwner;
  private proc: ReturnType<typeof Bun.spawn>;
  private buffer = "";
  private cursor = 0;
  private closed = false;
  private decoder = new TextDecoder("utf-8");
  private waiters = new Set<() => void>();
  private ioTail: Promise<void> = Promise.resolve();

  constructor(
    owner: TerminalOwner,
    cwd: string,
    env: NodeJS.ProcessEnv = process.env,
  ) {
    this.owner = owner;
    this.cwd = cwd;
    this.command = shellCommand(env);
    this.title = basename(this.command[0]!);
    const childEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) continue;
      if (key.startsWith("QWENPAW_RUNTIME_") || key.includes("SHUTDOWN_TOKEN"))
        continue;
      childEnv[key] = value;
    }
    childEnv.TERM = "xterm-256color";
    childEnv.COLORTERM = "truecolor";
    this.proc = Bun.spawn(this.command, {
      cwd,
      env: childEnv,
      terminal: {
        cols: 80,
        rows: 24,
        data: (_term, data) => {
          this.append(this.decoder.decode(data, { stream: true }));
        },
      },
    });
    void this.proc.exited.then((code) => {
      this.exitCode = code;
      this.exited = true;
      this.append("");
    });
  }

  info(): TerminalInfo {
    return {
      id: this.id,
      title: this.title,
      cwd: this.cwd,
      exited: this.exited,
      exit_code: this.exitCode,
    };
  }

  private notify(): void {
    for (const resolve of this.waiters) resolve();
    this.waiters.clear();
  }

  private append(data: string): void {
    this.buffer = (this.buffer + data).slice(-TERMINAL_MAX_BUFFER);
    this.cursor += data.length;
    this.notify();
  }

  async output(after: number): Promise<TerminalOutput> {
    this.lastSeen = performance.now() / 1000;
    if (after === this.cursor && !this.exited) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.waiters.delete(resolve);
          resolve();
        }, OUTPUT_WAIT_MS);
        this.waiters.add(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    const start = this.cursor - this.buffer.length;
    const reset = after < start || after > this.cursor;
    const offset = reset ? 0 : Math.max(0, after - start);
    const data = this.buffer.slice(offset, offset + TERMINAL_MAX_CHUNK);
    const cursor = start + offset + data.length;
    return {
      data,
      cursor,
      reset,
      exited: this.exited && cursor === this.cursor,
      exit_code: this.exitCode,
    };
  }

  write(data: string): Promise<void> {
    const run = this.ioTail.then(() => {
      if (this.closed || this.exited) throw new Error("Terminal has exited");
      this.lastSeen = performance.now() / 1000;
      const term = this.proc.terminal;
      if (!term) throw new Error("Terminal has exited");
      term.write(data);
    });
    this.ioTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  resize(rows: number, cols: number): void {
    if (this.closed || this.exited) return;
    this.proc.terminal?.resize(cols, rows);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      Bun.spawnSync(["kill", "-9", "-" + String(this.proc.pid)], {
        stdout: "pipe",
        stderr: "pipe",
      });
    } catch {
      // Process group may already be gone.
    }
    try {
      this.proc.kill(9);
    } catch {
      // Already exited.
    }
    this.exited = true;
    this.append("");
  }

  touch(): void {
    this.lastSeen = performance.now() / 1000;
  }

  get ownerKey(): string {
    return this.owner.join("\u0000");
  }
}

export class TerminalManager {
  private sessions = new Map<string, TerminalSession>();
  private creating = new Map<string, number>();
  private stopping = false;

  list(owner: TerminalOwner): TerminalInfo[] {
    const key = owner.join("\u0000");
    const found = [...this.sessions.values()].filter((s) => s.ownerKey === key);
    for (const s of found) s.touch();
    return found.map((s) => s.info());
  }

  create(owner: TerminalOwner, cwd: string): TerminalInfo {
    if (this.stopping) throw new Error("Terminal service is shutting down");
    const key = owner.join("\u0000");
    const ownCount = [...this.sessions.values()].filter(
      (s) => s.ownerKey === key,
    ).length;
    const creatingOwn = this.creating.get(key) ?? 0;
    if (ownCount + creatingOwn >= 8) {
      throw new Error("Terminal limit reached for this conversation");
    }
    const creatingTotal = [...this.creating.values()].reduce(
      (a, b) => a + b,
      0,
    );
    if (this.sessions.size + creatingTotal >= 32) {
      throw new Error("Terminal service capacity reached; try again later");
    }
    this.creating.set(key, creatingOwn + 1);
    let session: TerminalSession;
    try {
      session = new TerminalSession(owner, cwd);
    } catch (exc) {
      this.releaseCreation(key);
      throw exc;
    }
    this.releaseCreation(key);
    if (this.stopping) {
      session.close();
      throw new Error("Terminal service is shutting down");
    }
    this.sessions.set(session.id, session);
    return session.info();
  }

  private releaseCreation(key: string): void {
    const remaining = (this.creating.get(key) ?? 0) - 1;
    if (remaining > 0) this.creating.set(key, remaining);
    else this.creating.delete(key);
  }

  get(owner: TerminalOwner, terminalId: string): TerminalSession {
    const session = this.sessions.get(terminalId);
    if (!session || session.ownerKey !== owner.join("\u0000")) {
      throw new Error("Terminal not found");
    }
    session.touch();
    return session;
  }

  close(owner: TerminalOwner, terminalId: string): void {
    const session = this.get(owner, terminalId);
    this.sessions.delete(terminalId);
    session.close();
  }

  reap(nowSeconds: number = performance.now() / 1000): void {
    const expired: TerminalSession[] = [];
    for (const [id, session] of this.sessions) {
      if (nowSeconds - session.lastSeen > TERMINAL_DETACHED_TTL_SECONDS) {
        this.sessions.delete(id);
        expired.push(session);
      }
    }
    for (const s of expired) s.close();
  }

  shutdown(): void {
    this.stopping = true;
    const all = [...this.sessions.values()];
    this.sessions.clear();
    for (const s of all) s.close();
  }
}
