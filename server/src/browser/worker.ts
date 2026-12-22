// Browser worker process: port of browser/execution/worker.py
// execute_request semantics in the JS dialect. One worker
// process serves one (workspace, session) key; model code runs
// as an async function with Browser/print in a persistent
// namespace (variables assigned in one call are visible in the
// next). Wire: newline-delimited JSON on stdin/stdout, matching
// code-mode worker framing. Host-side stdout is captured here
// and returned in the result; oversized stdout spills to a file
// whose path rides back in error.overflow_stdout_path.
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { BrowserEngine } from "./engine.ts";
import {
  Browser,
  getExecutionContext,
  setExecutionContext,
  type BrowserExecutionContext,
} from "./facade.ts";
import { BrowserError } from "./errors.ts";

const MAX_FRAME_BYTES = 1024 * 1024;
const PKG_DIR = dirname(fileURLToPath(import.meta.url));

export interface ExecRequestPayload {
  request_id: string;
  code: string;
  owner_workspace_id: string;
  owner_session_id: string;
  workspace_dir: string;
  executable_path?: string | null;
  control?: string;
}

export interface ExecResultPayload {
  request_id: string;
  value: unknown;
  stdout: string;
  error: Record<string, unknown> | null;
  handoff: Record<string, unknown> | null;
}

class BlockReturn {
  readonly value: unknown;

  constructor(value: unknown) {
    this.value = value;
  }
}

let stdoutBuffer = "";
console.log = (...args: unknown[]): void => {
  stdoutBuffer += `${args.map((a) => String(a)).join(" ")}\n`;
};

function emit(packet: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(packet)}\n`);
}

function spillStdout(requestId: string, text: string): string {
  const directory = join(PKG_DIR, "..", "..", ".browser-wire");
  mkdirSync(directory, { recursive: true });
  const path = join(directory, `${requestId}-stdout.txt`);
  writeFileSync(path, text, "utf8");
  try {
    chmodSync(path, 0o600);
  } catch {
    // best effort on exotic filesystems
  }
  return path;
}

interface SessionState {
  namespace: Record<string, unknown>;
  engine: BrowserEngine | null;
  bannerEmitted: boolean;
}

const sessions = new Map<string, SessionState>();

function sessionState(sessionId: string): SessionState {
  let state = sessions.get(sessionId);
  if (state === undefined) {
    state = {
      namespace: {},
      engine: null,
      bannerEmitted: true,
    };
    sessions.set(sessionId, state);
  }
  return state;
}

function isSdkFrame(err: unknown): boolean {
  const stack = err instanceof Error ? (err.stack ?? "") : "";
  return (
    stack.includes("/src/browser/engine.") ||
    stack.includes("/src/browser/facade.")
  );
}

function internalErrorResult(
  request: ExecRequestPayload,
  stdout: string,
  err: unknown,
): ExecResultPayload {
  const name = err instanceof Error ? err.name : "Error";
  const detail = err instanceof Error ? err.message : String(err);
  return {
    request_id: request.request_id,
    value: null,
    stdout,
    error: {
      category: "FATAL",
      cause: "internal",
      reason: "QwenPaw Browser SDK internal failure",
      detail: `${name}: ${detail}`,
      teaching:
        "QwenPaw Browser SDK internal failure - retrying the same call will not help. Use a different listed API to finish the task, or report this step as blocked.",
    },
    handoff: null,
  };
}

const NO_PERCEPTION_NOTICE =
  "This block performed no perception call (snapshot). If you acted on the page, re-perceive before claiming success.";

function renderValue(value: unknown, perceived: boolean): string {
  if (value === null || value === undefined) {
    return perceived ? "" : NO_PERCEPTION_NOTICE;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record["text"] === "string" && "matchCount" in record) {
      const text = record["text"] as string;
      return text || "(empty observation)";
    }
    if (
      typeof record["evidence"] === "string" &&
      Object.keys(record).length === 1
    ) {
      return (record["evidence"] as string) || "(no evidence)";
    }
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

function isHandoffValue(value: unknown): Record<string, unknown> | null {
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (record["status"] === "handoff") return record;
  }
  return null;
}

type AsyncFunctionConstructor = new (
  ...args: string[]
) => (...f: unknown[]) => Promise<unknown>;

function compileCell(code: string): (...f: unknown[]) => Promise<unknown> {
  const AsyncFunction = Object.getPrototypeOf(async () => {})
    .constructor as AsyncFunctionConstructor;
  const trimmed = code.trim();
  if (trimmed) {
    try {
      new Function(`return (${trimmed}\n);`);
      return new AsyncFunction(
        "scope",
        `with (scope) { return (${trimmed}\n); }`,
      );
    } catch {
      // statement body: fall through
    }
  }
  return new AsyncFunction("scope", `with (scope) { ${code}\n }`);
}

async function executeRequest(
  request: ExecRequestPayload,
): Promise<ExecResultPayload> {
  const state = sessionState(request.owner_session_id);
  stdoutBuffer = "";
  const print = (...args: unknown[]): void => {
    stdoutBuffer += `${args.map((a) => String(a)).join(" ")}\n`;
  };
  if (state.namespace["Browser"] === undefined) {
    state.namespace["Browser"] = Browser;
  }
  state.namespace["print"] = print;
  state.namespace["console"] = {
    log: print,
    info: print,
    warn: print,
    error: print,
  };

  let fn: (...f: unknown[]) => Promise<unknown>;
  try {
    fn = compileCell(request.code);
  } catch (err) {
    return {
      request_id: request.request_id,
      value: null,
      stdout: stdoutBuffer,
      error: {
        category: "API_MISUSE",
        reason: "code did not parse as JavaScript",
        detail: err instanceof Error ? err.message : String(err),
        teaching:
          "This tool runs module-level async JavaScript. Write it like:\nconst browser = await Browser.connect()\nconst page = await browser.open(url)\nconst obs = await page.snapshot()\nre-load the browser skill (Skill tool) for the full API.",
      },
      handoff: null,
    };
  }

  const engineFactory = (): BrowserEngine => {
    if (state.engine === null) {
      state.engine = new BrowserEngine({
        workspaceDir: request.workspace_dir,
        sessionId: request.owner_session_id,
        executablePath: request.executable_path ?? null,
      });
    }
    return state.engine;
  };

  const ctx: BrowserExecutionContext = {
    owner: {
      workspaceId: request.owner_workspace_id,
      sessionId: request.owner_session_id,
    },
    engineFactory,
    browser: null,
    connecting: null,
    perceived: false,
  };
  // Carry the Browser instance across requests: model code
  // normally stores it in the namespace, but a fresh
  // Browser.connect() must resolve to the live session browser.
  const previousBrowser = state.namespace["__activeBrowser"] as
    import("./facade.ts").Browser | undefined;
  if (previousBrowser !== undefined) ctx.browser = previousBrowser;
  setExecutionContext(ctx);

  const scope = new Proxy(state.namespace, {
    has(target, key) {
      if (key === Symbol.unscopables) return false;
      return key in target;
    },
    get(target, key) {
      if (key === Symbol.unscopables) return undefined;
      return target[key as string];
    },
    set(target, key, value) {
      target[key as string] = value;
      return true;
    },
  });

  try {
    const value = await fn(scope);
    const active = getExecutionContext();
    if (active !== null && active.browser !== null) {
      state.namespace["__activeBrowser"] = active.browser;
    }
    const handoff = isHandoffValue(value);
    const result: ExecResultPayload = {
      request_id: request.request_id,
      value: handoff !== null ? value : renderValue(value, ctx.perceived),
      stdout: stdoutBuffer,
      error: null,
      handoff:
        handoff !== null
          ? {
              reason: String(handoff["reason"] ?? ""),
              instructions: String(handoff["instructions"] ?? ""),
            }
          : null,
    };
    return overflowGuard(result);
  } catch (err) {
    const stdout = stdoutBuffer;
    if (err instanceof BlockReturn) {
      const result: ExecResultPayload = {
        request_id: request.request_id,
        value: renderValue(err.value, ctx.perceived),
        stdout,
        error: null,
        handoff: null,
      };
      return overflowGuard(result);
    }
    if (err instanceof BrowserError) {
      return overflowGuard({
        request_id: request.request_id,
        value: null,
        stdout,
        error: {
          category: err.category,
          reason: err.reason,
          detail: err.detail,
          teaching: err.toString(),
          ...(err.cause !== null ? { cause: err.cause } : {}),
        },
        handoff: null,
      });
    }
    if (isSdkFrame(err)) {
      return internalErrorResult(request, stdout, err);
    }
    if (err instanceof ReferenceError) {
      return {
        request_id: request.request_id,
        value: null,
        stdout,
        error: {
          category: "API_MISUSE",
          reason: "used a name not defined in this session",
          detail: err.message,
          teaching:
            "That name is not defined in this browser session. Assign it first (variables persist across calls), or check the closed API surface in the browser skill reference.",
        },
        handoff: null,
      };
    }
    if (err instanceof TypeError) {
      return {
        request_id: request.request_id,
        value: null,
        stdout,
        error: {
          category: "API_MISUSE",
          reason: "called a method on the wrong object or type",
          detail: err.message,
          teaching:
            "That call does not exist on this object. The Browser SDK surface is closed; use only the methods listed in the browser skill reference.",
        },
        handoff: null,
      };
    }
    const name = err instanceof Error ? err.name : "Error";
    return {
      request_id: request.request_id,
      value: null,
      stdout,
      error: {
        category: "FATAL",
        reason: name,
        detail: err instanceof Error ? err.message : String(err),
        teaching: `unexpected error: ${err instanceof Error ? err.message : String(err)}`,
      },
      handoff: null,
    };
  } finally {
    setExecutionContext(null);
  }
}

function overflowGuard(result: ExecResultPayload): ExecResultPayload {
  const encoded = JSON.stringify(result);
  if (new TextEncoder().encode(encoded).length <= MAX_FRAME_BYTES) {
    return result;
  }
  const error: Record<string, unknown> = {
    category: "FATAL",
    reason: "output_too_large",
    detail: `browser output is ${new TextEncoder().encode(result.stdout).length} bytes, above the ${MAX_FRAME_BYTES}-byte single-frame limit`,
    teaching:
      "Filter the text before printing (for example by line matching) and print only what you need.",
  };
  if (result.stdout) {
    try {
      error["overflow_stdout_path"] = spillStdout(
        result.request_id,
        result.stdout,
      );
    } catch {
      error["teaching"] =
        "Filter the text before printing (for example by line matching) and print only what you need. The full output was lost; re-run this step.";
    }
  }
  return {
    request_id: result.request_id,
    value: null,
    stdout: "",
    error,
    handoff: null,
  };
}

async function main(): Promise<void> {
  const input = createInterface({ input: process.stdin, terminal: false });
  for await (const line of input) {
    if (!line.trim()) continue;
    let request: ExecRequestPayload;
    try {
      request = JSON.parse(line) as ExecRequestPayload;
    } catch {
      continue;
    }
    if (request === null || typeof request !== "object") continue;
    if (
      typeof request.request_id !== "string" ||
      typeof request.code !== "string"
    ) {
      continue;
    }
    if (request.control === "cycle_end") {
      const state = sessionState(request.owner_session_id);
      if (state.engine !== null) {
        await state.engine.onResponseCycleEnd().catch(() => undefined);
      }
      emit({
        request_id: request.request_id,
        value: null,
        stdout: "",
        error: null,
        handoff: null,
      });
      continue;
    }
    try {
      const result = await executeRequest(request);
      emit(result as unknown as Record<string, unknown>);
    } catch (err) {
      emit({
        request_id: request.request_id,
        value: null,
        stdout: stdoutBuffer,
        error: {
          category: "FATAL",
          cause: "internal",
          reason: "QwenPaw Browser SDK internal failure",
          detail:
            err instanceof Error ? `${err.name}: ${err.message}` : String(err),
          teaching:
            "QwenPaw Browser SDK internal failure - retrying the same call will not help.",
        },
        handoff: null,
      });
    }
  }
}

main().catch(() => {
  // Worker exits; the host kernel discards and respawns it.
});
