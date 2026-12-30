// Host worker process: owns Chromium via BrowserEngine and executes
// model cells in a separate runner subprocess (see runner.ts). One
// worker serves one (workspace, session) key; the kernel serializes
// requests. Wire to the kernel: newline-delimited JSON on
// stdin/stdout. Wire to the runner: IPC messages (exec / rpc).
import { spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  BrowserEngine,
  type FrameLocatorView,
  type LocatorView,
  type PageHandle,
} from "./engine.ts";
import {
  Browser,
  setExecutionContext,
  type BrowserExecutionContext,
} from "./facade.ts";
import { BrowserError, fatal } from "./errors.ts";
import { resourceRoot } from "../config/resource-root.ts";
import { expandHome, findOnPath } from "../sandbox/config.ts";
import { filterEnvForChild } from "../utils/child-env.ts";
import type {
  BrowserErrorFields,
  LocatorScope,
  LocatorStepSpec,
  RpcErrorPayload,
  RunnerMessage,
} from "./runner-protocol.ts";

const MAX_FRAME_BYTES = 1024 * 1024;
const PKG_DIR = dirname(fileURLToPath(import.meta.url));

export interface ExecRequestPayload {
  request_id: string;
  code: string;
  owner_workspace_id: string;
  owner_session_id: string;
  workspace_dir: string;
  executable_path?: string | null;
  proxy_server?: string | null;
  deny_paths?: string[];
  control?: string;
}

export interface ExecResultPayload {
  request_id: string;
  value: unknown;
  stdout: string;
  error: Record<string, unknown> | null;
}

// stdout is the kernel protocol channel; never write SDK logs there.
console.log = (...args: unknown[]): void => {
  console.error(...args);
};

function emit(packet: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(packet)}\n`);
}

function spillStdout(requestId: string, text: string): string {
  const directory = join(dirname(resourceRoot()), ".browser-wire");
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

interface RunnerHandle {
  proc: ChildProcess;
  pendingExec: Map<
    number,
    {
      resolve: (message: Extract<RunnerMessage, { kind: "exec_done" }>) => void;
      reject: (err: Error) => void;
    }
  >;
  nextExecId: number;
  exited: boolean;
}

interface SessionState {
  engine: BrowserEngine | null;
  ctx: BrowserExecutionContext | null;
  browser: Browser | null;
  pages: Map<string, PageHandle>;
  runner: RunnerHandle | null;
  workspaceDir: string;
  ownerWorkspaceId: string;
  ownerSessionId: string;
  executablePath: string | null;
  proxyServer: string | null;
  denyPaths: string[];
}

const sessions = new Map<string, SessionState>();

function sessionState(sessionId: string): SessionState {
  let state = sessions.get(sessionId);
  if (state === undefined) {
    state = {
      engine: null,
      ctx: null,
      browser: null,
      pages: new Map(),
      runner: null,
      workspaceDir: process.cwd(),
      ownerWorkspaceId: "",
      ownerSessionId: sessionId,
      executablePath: null,
      proxyServer: null,
      denyPaths: [],
    };
    sessions.set(sessionId, state);
  }
  return state;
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

function ensureContext(
  state: SessionState,
  request: ExecRequestPayload,
): BrowserExecutionContext {
  state.workspaceDir = request.workspace_dir;
  state.ownerWorkspaceId = request.owner_workspace_id;
  state.ownerSessionId = request.owner_session_id;
  state.executablePath = request.executable_path ?? null;
  state.proxyServer = request.proxy_server ?? null;
  state.denyPaths = request.deny_paths ?? [];
  if (state.ctx === null) {
    state.ctx = {
      owner: {
        workspaceId: request.owner_workspace_id,
        sessionId: request.owner_session_id,
      },
      engineFactory: () => {
        if (state.engine === null) {
          state.engine = new BrowserEngine({
            workspaceDir: state.workspaceDir,
            sessionId: state.ownerSessionId,
            executablePath: state.executablePath,
            proxyServer: state.proxyServer,
          });
        }
        return state.engine;
      },
      browser: null,
      connecting: null,
      perceived: false,
    };
  } else {
    state.ctx.owner = {
      workspaceId: request.owner_workspace_id,
      sessionId: request.owner_session_id,
    };
  }
  return state.ctx;
}

let warnedRunnerUnsandboxed = false;

function buildRunnerSpec(state: SessionState): {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
} {
  const workspaceDir = resolve(state.workspaceDir);
  mkdirSync(workspaceDir, { recursive: true });
  const runnerPath = join(
    PKG_DIR,
    existsSync(join(PKG_DIR, "runner.js")) ? "runner.js" : "runner.ts",
  );
  const env = filterEnvForChild(process.env, { HOME: workspaceDir });
  // Header secrets belong to this host process only, never the runner.
  for (const key of Object.keys(env)) {
    if (
      key.startsWith("QWENPAW_BROWSER_HEADER_") ||
      key === "QWENPAW_BROWSER_IN_SANDBOX"
    )
      delete env[key];
  }
  env.HOME = workspaceDir;
  if (process.env["QWENPAW_BROWSER_IN_SANDBOX"] === "1") {
    // Already inside the kernel's bubblewrap sandbox: nested
    // bubblewrap cannot create namespaces there, so the runner
    // inherits the outer sandbox mounts and deny masks directly.
    return {
      command: process.execPath,
      args: [runnerPath],
      cwd: workspaceDir,
      env,
    };
  }
  const bwrap = findOnPath("bwrap");
  if (bwrap === null) {
    if (!warnedRunnerUnsandboxed) {
      warnedRunnerUnsandboxed = true;
      console.error(
        "browser runner: bwrap not found, running cell runner without OS sandbox (dev fallback)",
      );
    }
    return {
      command: process.execPath,
      args: [runnerPath],
      cwd: workspaceDir,
      env,
    };
  }
  const args: string[] = ["--die-with-parent", "--new-session", "--tmpfs", "/"];
  for (const dir of ["/usr", "/lib", "/lib64", "/bin", "/sbin", "/etc"]) {
    if (existsSync(dir)) args.push("--ro-bind", dir, dir);
  }
  const runnerBindDir = runnerPath.endsWith(".js")
    ? dirname(runnerPath)
    : resolve(PKG_DIR, "..", "..", "..");
  args.push("--ro-bind", runnerBindDir, runnerBindDir);
  const execDir = dirname(process.execPath);
  const execUnderBound = [
    "/usr",
    "/lib",
    "/lib64",
    "/bin",
    "/sbin",
    "/etc",
  ].some((prefix) => execDir === prefix || execDir.startsWith(`${prefix}/`));
  if (
    !execUnderBound &&
    execDir !== runnerBindDir &&
    !execDir.startsWith(`${runnerBindDir}/`)
  ) {
    args.push("--ro-bind", execDir, execDir);
  }
  // /tmp must be mounted before the workspace bind: a tmpfs mounted
  // afterwards would hide a workspace located under /tmp.
  args.push("--dev", "/dev", "--tmpfs", "/tmp");
  args.push("--bind", workspaceDir, workspaceDir);
  // Re-apply deny masks inside bound trees: a plain bind does not
  // replicate submounts, so without this a masked secret directory
  // inside the workspace would reappear in the runner.
  for (const raw of state.denyPaths) {
    let target = resolve(expandHome(raw));
    try {
      if (lstatSync(target).isSymbolicLink()) target = realpathSync(target);
    } catch {
      continue;
    }
    if (!existsSync(target)) continue;
    let isDir: boolean;
    try {
      isDir = statSync(target).isDirectory();
    } catch {
      continue;
    }
    if (isDir) args.push("--tmpfs", target);
    else args.push("--ro-bind", "/dev/null", target);
  }
  args.push(
    "--unshare-user",
    "--uid",
    "0",
    "--gid",
    "0",
    "--unshare-pid",
    "--unshare-net",
    "--proc",
    "/proc",
    "--chdir",
    workspaceDir,
    "--",
    process.execPath,
    runnerPath,
  );
  return { command: bwrap, args, cwd: workspaceDir, env };
}

function serializeRpcError(err: unknown): RpcErrorPayload {
  if (err instanceof BrowserError) {
    return {
      message: err.message,
      category: err.category,
      reason: err.reason,
      detail: err.detail,
      cause: err.cause,
      example: err.example,
      suggestedAction: err.suggestedAction,
    };
  }
  return { message: err instanceof Error ? err.message : String(err) };
}

function requireBrowser(state: SessionState): Browser {
  if (state.browser === null) {
    throw new BrowserError({
      category: "RETRYABLE",
      cause: "state_stale",
      suggestedAction: "Reconnect first: browser = await Browser.connect()",
      reason: "browser session is not connected",
      detail: "call Browser.connect() before using the browser",
    });
  }
  return state.browser;
}

function requirePage(state: SessionState, pageId: unknown): PageHandle {
  const handle =
    typeof pageId === "string" ? state.pages.get(pageId) : undefined;
  if (handle === undefined) {
    throw new BrowserError({
      category: "RETRYABLE",
      cause: "state_stale",
      suggestedAction: "Open a fresh page with await browser.open(url)",
      reason: "no active page in this session",
      detail: "pages are released when a response cycle ends",
    });
  }
  return handle;
}

function applyLocatorStep(
  view: LocatorView | FrameLocatorView,
  step: LocatorStepSpec,
): LocatorView {
  const args = step.args ?? [];
  switch (step.method) {
    case "getByRole":
      return view.getByRole(args[0] as string, args[1] as { name?: string });
    case "getByText":
      return view.getByText(args[0] as string);
    case "getByLabel":
      return view.getByLabel(args[0] as string);
    case "getByPlaceholder":
      return view.getByPlaceholder(args[0] as string);
    case "locator":
      return view.locator(args[0] as string);
    case "filter":
      return (view as LocatorView).filter(args[0] as { hasText: string });
    case "nth":
      return (view as LocatorView).nth(args[0] as number);
    case "first":
      return (view as LocatorView).first;
    case "last":
      return (view as LocatorView).last;
    default:
      throw fatal(`unknown locator step ${step.method}`);
  }
}

async function dispatchRpc(
  state: SessionState,
  op: string,
  rawPayload: unknown,
): Promise<unknown> {
  const p = (rawPayload ?? {}) as Record<string, unknown>;
  switch (op) {
    case "browser.connect": {
      const ctx = ensureContext(state, {
        request_id: "",
        code: "",
        owner_workspace_id: state.ownerWorkspaceId,
        owner_session_id: state.ownerSessionId,
        workspace_dir: state.workspaceDir,
        executable_path: state.executablePath,
        proxy_server: state.proxyServer,
        deny_paths: state.denyPaths,
      });
      setExecutionContext(ctx);
      try {
        const headerRefs = p["headerRefs"] as
          Record<string, string> | null | undefined;
        const browser = await Browser.connect(
          typeof p["identity"] === "string" ? p["identity"] : "auto",
          headerRefs ? { headerRefs } : undefined,
        );
        state.browser = browser;
        return true;
      } finally {
        setExecutionContext(null);
      }
    }
    case "browser.close":
      await requireBrowser(state).close();
      return true;
    case "browser.handoff":
      return requireBrowser(state).handoff(
        String(p["reason"] ?? ""),
        String(p["instructions"] ?? ""),
      );
    case "browser.sessionStatus":
      return requireBrowser(state).sessionStatus();
    case "browser.pages":
      return requireBrowser(state).pages();
    case "browser.open": {
      const handle = await requireBrowser(state).open(
        (p["url"] as string | null) ?? null,
      );
      state.pages.set(handle.id, handle);
      return { pageId: handle.id };
    }
    case "browser.present": {
      const handle = await requireBrowser(state).present(
        (p["url"] as string | null) ?? null,
      );
      state.pages.set(handle.id, handle);
      return { pageId: handle.id };
    }
    case "browser.switchPage":
      await requireBrowser(state).switchPage(
        p["ref"] as { id: string; url: string; title: string; active: boolean },
      );
      return true;
    case "browser.closePage": {
      const ref = p["ref"] as { id: string };
      await requireBrowser(state).closePage(ref as never);
      state.pages.delete(ref.id);
      return true;
    }
    case "page.goto":
      return requirePage(state, p["pageId"]).goto(String(p["url"] ?? ""));
    case "page.goBack":
      return requirePage(state, p["pageId"]).goBack();
    case "page.goForward":
      return requirePage(state, p["pageId"]).goForward();
    case "page.reload":
      return requirePage(state, p["pageId"]).reload();
    case "page.keep":
      await requirePage(state, p["pageId"]).keep();
      return true;
    case "page.waitForTimeout":
      await requirePage(state, p["pageId"]).waitForTimeout(Number(p["ms"]));
      return true;
    case "page.waitForLoadState":
      await requirePage(state, p["pageId"]).waitForLoadState(
        typeof p["state"] === "string" ? p["state"] : "load",
        (p["timeoutMs"] as number | null) ?? null,
      );
      return true;
    case "page.screenshot":
      return requirePage(state, p["pageId"]).screenshot();
    case "page.snapshot":
      return requirePage(state, p["pageId"]).snapshot(
        (p["query"] as string | null) ?? null,
      );
    case "page.currentSurface":
      return requirePage(state, p["pageId"]).currentSurface();
    case "page.mouseClick":
      return requirePage(state, p["pageId"]).mouse.click(
        Number(p["x"]),
        Number(p["y"]),
      );
    case "page.mouseWheel":
      return requirePage(state, p["pageId"]).mouse.wheel(
        Number(p["dx"] ?? 0),
        Number(p["dy"] ?? 0),
      );
    case "page.keyboardPress":
      return requirePage(state, p["pageId"]).keyboard.press(
        String(p["key"] ?? ""),
      );
    case "locator.call": {
      const scope = p["scope"] as LocatorScope;
      const handle = requirePage(state, scope.pageId);
      let view: LocatorView | FrameLocatorView =
        scope.kind === "frame"
          ? handle.frameLocator(scope.selector)
          : state.engine!.locatorFor(scope.pageId);
      for (const step of (p["steps"] as LocatorStepSpec[]) ?? []) {
        view = applyLocatorStep(view, step);
      }
      const locator = view as LocatorView;
      const params = (p["params"] ?? {}) as Record<string, unknown>;
      switch (p["action"]) {
        case "count":
          return locator.count();
        case "innerText":
          return locator.innerText();
        case "textContent":
          return locator.textContent();
        case "allTextContents":
          return locator.allTextContents();
        case "getAttribute":
          return locator.getAttribute(String(params["name"] ?? ""));
        case "inputValue":
          return locator.inputValue();
        case "isVisible":
          return locator.isVisible();
        case "isEnabled":
          return locator.isEnabled();
        case "boundingBox":
          return locator.boundingBox();
        case "click":
          return locator.click();
        case "fill":
          return locator.fill(String(params["value"] ?? ""));
        case "type":
          return locator.type(String(params["value"] ?? ""));
        case "press":
          return locator.press(String(params["key"] ?? ""));
        case "check":
          return locator.check();
        case "uncheck":
          return locator.uncheck();
        case "setChecked":
          return locator.setChecked(params["value"] === true);
        case "select_option":
          return locator.selectOption(
            ...((params["values"] as string[]) ?? []),
          );
        case "hover":
          return locator.hover();
        case "dblclick":
          return locator.dblclick();
        case "scroll":
          return locator.scroll();
        case "focus":
          return locator.focus();
        case "blur":
          return locator.blur();
        case "clear":
          return locator.clear();
        case "wait_for":
          return locator.waitFor(
            typeof params["state"] === "string" ? params["state"] : "attached",
          );
        case "screenshot":
          return locator.screenshot();
        default:
          throw fatal(`unknown locator action ${String(p["action"])}`);
      }
    }
    default:
      throw fatal(`unknown browser rpc op ${op}`);
  }
}

function ensureRunner(state: SessionState): RunnerHandle {
  if (state.runner !== null && !state.runner.exited) return state.runner;
  const spec = buildRunnerSpec(state);
  const proc = spawn(spec.command, spec.args, {
    cwd: spec.cwd,
    env: spec.env,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  const handle: RunnerHandle = {
    proc,
    pendingExec: new Map(),
    nextExecId: 0,
    exited: false,
  };
  proc.stdout?.on("data", () => undefined);
  proc.stderr?.on("data", (data: Buffer) => {
    process.stderr.write(`[browser-runner] ${String(data)}`);
  });
  proc.on("message", (message: RunnerMessage) => {
    if (message.kind === "exec_done") {
      const pending = handle.pendingExec.get(message.id);
      if (pending !== undefined) {
        handle.pendingExec.delete(message.id);
        pending.resolve(message);
      }
      return;
    }
    if (message.kind === "rpc") {
      void (async () => {
        try {
          const value = await dispatchRpc(state, message.op, message.payload);
          proc.send?.({ kind: "rpc_result", id: message.id, ok: true, value });
        } catch (err) {
          proc.send?.({
            kind: "rpc_result",
            id: message.id,
            ok: false,
            error: serializeRpcError(err),
          });
        }
      })();
    }
  });
  const onExit = () => {
    handle.exited = true;
    if (state.runner === handle) state.runner = null;
    const err = new Error("runner exited");
    for (const pending of handle.pendingExec.values()) pending.reject(err);
    handle.pendingExec.clear();
  };
  proc.on("exit", onExit);
  proc.on("error", onExit);
  state.runner = handle;
  return handle;
}

function runnerCrashedResult(
  request: ExecRequestPayload,
  err: unknown,
): ExecResultPayload {
  return {
    request_id: request.request_id,
    value: null,
    stdout: "",
    error: {
      category: "RETRYABLE",
      reason: "browser runner terminated unexpectedly",
      detail: err instanceof Error ? err.message : String(err),
      teaching:
        "The browser worker crashed and its session was reset. Run browser = await Browser.connect() and reopen the page; variables from the old worker no longer exist.",
    },
  };
}

async function executeRequest(
  request: ExecRequestPayload,
): Promise<ExecResultPayload> {
  const state = sessionState(request.owner_session_id);
  ensureContext(state, request);
  let runner: RunnerHandle;
  try {
    runner = ensureRunner(state);
  } catch (err) {
    return {
      request_id: request.request_id,
      value: null,
      stdout: "",
      error: {
        category: "FATAL",
        cause: "internal",
        reason: "browser runner unavailable",
        detail: err instanceof Error ? err.message : String(err),
        teaching:
          "The browser cell runner could not start. Check bubblewrap availability, then retry Browser.connect().",
      },
    };
  }
  runner.nextExecId += 1;
  const execId = runner.nextExecId;
  const donePromise = new Promise<
    Extract<RunnerMessage, { kind: "exec_done" }>
  >((resolvePromise, rejectPromise) => {
    runner.pendingExec.set(execId, {
      resolve: resolvePromise,
      reject: rejectPromise,
    });
  });
  try {
    runner.proc.send?.({ kind: "exec", id: execId, code: request.code });
  } catch (err) {
    runner.pendingExec.delete(execId);
    return runnerCrashedResult(request, err);
  }
  let done: Extract<RunnerMessage, { kind: "exec_done" }>;
  try {
    done = await donePromise;
  } catch (err) {
    return runnerCrashedResult(request, err);
  }
  const stdout = done.stdout;
  const errInfo = done.error;
  if (errInfo !== undefined) {
    if (errInfo.parse === true) {
      return {
        request_id: request.request_id,
        value: null,
        stdout,
        error: {
          category: "API_MISUSE",
          reason: "code did not parse as JavaScript",
          detail: errInfo.message,
          teaching:
            'This tool runs module-level async JavaScript. Write it like:\nconst browser = await Browser.connect()\nconst page = await browser.open(url)\nconst obs = await page.snapshot()\nIf available, use load_skill(name="browser") for the full API.',
        },
      };
    }
    if (errInfo.browserError !== undefined) {
      const fields: BrowserErrorFields = errInfo.browserError;
      const err = new BrowserError({
        category: fields.category as BrowserError["category"],
        suggestedAction: fields.suggestedAction,
        reason: fields.reason,
        detail: fields.detail,
        cause: fields.cause as BrowserError["cause"],
        example: fields.example,
      });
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
      });
    }
    if (errInfo.name === "ReferenceError") {
      return overflowGuard({
        request_id: request.request_id,
        value: null,
        stdout,
        error: {
          category: "API_MISUSE",
          reason: errInfo.hadBrowser
            ? "used a name not defined in this session"
            : "browser session is new or was reset",
          detail: errInfo.message,
          teaching: errInfo.hadBrowser
            ? "That name is not defined in this browser session. Assign it first (variables persist across calls), or check the closed API surface in the browser skill reference."
            : "Start with: browser = await Browser.connect(); page = await browser.open(url). Variables do not survive a worker reset.",
        },
      });
    }
    if (errInfo.name === "TypeError") {
      return overflowGuard({
        request_id: request.request_id,
        value: null,
        stdout,
        error: {
          category: "API_MISUSE",
          reason: "called a method on the wrong object or type",
          detail: errInfo.message,
          teaching:
            "That call does not exist on this object. The Browser SDK surface is closed; use only the methods listed in the browser skill reference.",
        },
      });
    }
    return overflowGuard({
      request_id: request.request_id,
      value: null,
      stdout,
      error: {
        category: "FATAL",
        reason: errInfo.name,
        detail: errInfo.message,
        teaching: `unexpected error: ${errInfo.message}`,
      },
    });
  }
  const result: ExecResultPayload = {
    request_id: request.request_id,
    value: renderValue(
      done.valueText !== undefined ? done.valueText : done.value,
      false,
    ),
    stdout,
    error: null,
  };
  return overflowGuard(result);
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
        stdout: "",
        error: {
          category: "FATAL",
          cause: "internal",
          reason: "QwenPaw Browser SDK internal failure",
          detail:
            err instanceof Error ? `${err.name}: ${err.message}` : String(err),
          teaching:
            "QwenPaw Browser SDK internal failure - retrying the same call will not help.",
        },
      });
    }
  }
  // stdin EOF means the kernel is discarding this worker.
  await shutdownWorker();
}

async function shutdownWorker(): Promise<void> {
  for (const state of sessions.values()) {
    try {
      state.runner?.proc.kill("SIGKILL");
    } catch {
      // runner already gone
    }
    if (state.engine !== null) {
      await state.engine.close().catch(() => undefined);
    }
  }
  process.exit(0);
}

let shuttingDown = false;
function onShutdownSignal(): void {
  if (shuttingDown) {
    process.exit(0);
  }
  shuttingDown = true;
  void shutdownWorker();
}
// A parent that ignores SIGTERM (for example under `bun test`) passes
// the ignored disposition across exec; registering a handler here is
// what makes kernel discard terminate this worker at all.
process.on("SIGTERM", onShutdownSignal);
process.on("SIGINT", onShutdownSignal);

main().catch(() => {
  // Worker exits; the host kernel discards and respawns it.
});
