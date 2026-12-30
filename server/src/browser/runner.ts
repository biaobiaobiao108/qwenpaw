// Cell runner subprocess: executes model-written JavaScript against
// RPC stubs of the Browser SDK. Spawned by the host worker under
// bwrap (no network, workspace-only writes) when available. The
// runner never touches Chromium, the secret store, or header secret
// env vars; every SDK operation is an IPC call the host validates.
import { browserCell as compileCell } from "../agentscope/cell-compile.ts";
import {
  BLOCKED_SCOPE_NAMES,
  type BrowserErrorFields,
  type HostMessage,
  type LocatorScope,
  type LocatorStepSpec,
  type RunnerErrorPayload,
  type RunnerMessage,
} from "./runner-protocol.ts";

const MAX_STDOUT_BUFFER_CHARS = 2 * 1024 * 1024;
let stdoutBuffer = "";

function appendStdout(text: string): void {
  if (stdoutBuffer.length >= MAX_STDOUT_BUFFER_CHARS) return;
  stdoutBuffer += text;
}

const print = (...args: unknown[]): void => {
  appendStdout(`${args.map((a) => String(a)).join(" ")}\n`);
};

let nextRpcId = 0;
const pendingRpc = new Map<
  number,
  { resolve: (value: unknown) => void; reject: (err: unknown) => void }
>();

function send(message: RunnerMessage): void {
  process.send?.(message);
}

function browserError(
  fields: BrowserErrorFields,
): Error & { browserErrorFields: BrowserErrorFields } {
  const err = new Error(fields.reason) as Error & {
    browserErrorFields: BrowserErrorFields;
  };
  err.name = "BrowserError";
  err.browserErrorFields = fields;
  return err;
}

function rpc<T>(op: string, payload: unknown): Promise<T> {
  nextRpcId += 1;
  const id = nextRpcId;
  return new Promise<T>((resolvePromise, rejectPromise) => {
    pendingRpc.set(id, {
      resolve: (value) => resolvePromise(value as T),
      reject: rejectPromise,
    });
    send({ kind: "rpc", id, op, payload });
  });
}

const namespace: Record<string, unknown> = {};

interface PageRefLike {
  id: string;
  url?: string;
  title?: string;
  active?: boolean;
}

class StubBrowser {
  static async connect(
    identity = "auto",
    opts?: { headerRefs?: Record<string, string> },
  ): Promise<StubBrowser> {
    await rpc("browser.connect", {
      identity,
      headerRefs: opts?.headerRefs ?? null,
    });
    namespace["__activeBrowser"] = browserSingleton;
    return browserSingleton;
  }

  async close(): Promise<void> {
    await rpc("browser.close", {});
    delete namespace["__activeBrowser"];
  }

  async handoff(
    reason: string,
    instructions = "",
  ): Promise<{ status: string; reason: string; instructions: string }> {
    return rpc("browser.handoff", { reason, instructions });
  }

  async sessionStatus(): Promise<unknown> {
    return rpc("browser.sessionStatus", {});
  }

  async pages(): Promise<PageRefLike[]> {
    return rpc("browser.pages", {});
  }

  async open(url?: string | null): Promise<StubPageHandle> {
    const result = await rpc<{ pageId: string }>("browser.open", {
      url: url ?? null,
    });
    return new StubPageHandle(result.pageId);
  }

  async present(url?: string | null): Promise<StubPageHandle> {
    const result = await rpc<{ pageId: string }>("browser.present", {
      url: url ?? null,
    });
    return new StubPageHandle(result.pageId);
  }

  async switchPage(ref: PageRefLike): Promise<void> {
    await rpc("browser.switchPage", { ref });
  }

  async closePage(ref: PageRefLike): Promise<void> {
    await rpc("browser.closePage", { ref });
  }
}

const browserSingleton = new StubBrowser();

class StubPageHandle {
  readonly id: string;
  constructor(id: string) {
    this.id = id;
  }

  get mouse(): {
    click: (x: number, y: number) => Promise<unknown>;
    wheel: (dx: number, dy: number) => Promise<unknown>;
  } {
    const id = this.id;
    return {
      click: (x, y) => rpc("page.mouseClick", { pageId: id, x, y }),
      wheel: (dx, dy) =>
        rpc("page.mouseWheel", { pageId: id, dx: dx ?? 0, dy: dy ?? 0 }),
    };
  }

  get keyboard(): { press: (key: string) => Promise<unknown> } {
    const id = this.id;
    return {
      press: (key: string) => rpc("page.keyboardPress", { pageId: id, key }),
    };
  }

  goto(url: string): Promise<unknown> {
    return rpc("page.goto", { pageId: this.id, url });
  }
  goBack(): Promise<unknown> {
    return rpc("page.goBack", { pageId: this.id });
  }
  goForward(): Promise<unknown> {
    return rpc("page.goForward", { pageId: this.id });
  }
  reload(): Promise<unknown> {
    return rpc("page.reload", { pageId: this.id });
  }
  keep(): Promise<unknown> {
    return rpc("page.keep", { pageId: this.id });
  }
  waitForTimeout(ms: number): Promise<unknown> {
    return rpc("page.waitForTimeout", { pageId: this.id, ms });
  }
  waitForLoadState(
    state = "load",
    timeoutMs?: number | null,
  ): Promise<unknown> {
    return rpc("page.waitForLoadState", {
      pageId: this.id,
      state,
      timeoutMs: timeoutMs ?? null,
    });
  }
  screenshot(): Promise<{ path: string }> {
    return rpc("page.screenshot", { pageId: this.id });
  }
  snapshot(query?: string | null): Promise<unknown> {
    return rpc("page.snapshot", { pageId: this.id, query: query ?? null });
  }
  currentSurface(): Promise<unknown> {
    return rpc("page.currentSurface", { pageId: this.id });
  }

  private root(): StubLocator {
    return new StubLocator({ kind: "page", pageId: this.id }, []);
  }
  getByRole(role: string, opts?: { name?: string }): StubLocator {
    return this.root().getByRole(role, opts);
  }
  getByText(text: string): StubLocator {
    return this.root().getByText(text);
  }
  getByLabel(text: string): StubLocator {
    return this.root().getByLabel(text);
  }
  getByPlaceholder(text: string): StubLocator {
    return this.root().getByPlaceholder(text);
  }
  locator(selector: string): StubLocator {
    return this.root().locator(selector);
  }
  frameLocator(selector: string): StubFrameLocator {
    return new StubFrameLocator(this.id, selector);
  }
}

class StubLocator {
  constructor(
    private readonly scope: LocatorScope,
    private readonly steps: LocatorStepSpec[] = [],
  ) {}

  private extend(step: LocatorStepSpec): StubLocator {
    return new StubLocator(this.scope, [...this.steps, step]);
  }
  getByRole(role: string, opts?: { name?: string }): StubLocator {
    return this.extend({ method: "getByRole", args: [role, opts ?? {}] });
  }
  getByText(text: string): StubLocator {
    return this.extend({ method: "getByText", args: [text] });
  }
  getByLabel(text: string): StubLocator {
    return this.extend({ method: "getByLabel", args: [text] });
  }
  getByPlaceholder(text: string): StubLocator {
    return this.extend({ method: "getByPlaceholder", args: [text] });
  }
  locator(selector: string): StubLocator {
    return this.extend({ method: "locator", args: [selector] });
  }
  filter(opts: { hasText: string }): StubLocator {
    return this.extend({ method: "filter", args: [opts] });
  }
  nth(index: number): StubLocator {
    return this.extend({ method: "nth", args: [index] });
  }
  get first(): StubLocator {
    return this.extend({ method: "first", args: [] });
  }
  get last(): StubLocator {
    return this.extend({ method: "last", args: [] });
  }
  frameLocator(selector: string): StubFrameLocator {
    if (this.scope.kind !== "page" || this.steps.length > 0) {
      throw browserError({
        category: "FATAL",
        reason: "frame_locator is only available directly on a page",
        detail: "",
        cause: null,
        example: "",
        suggestedAction: "fatal",
      });
    }
    return new StubFrameLocator(this.scope.pageId, selector);
  }

  private call(
    action: string,
    params: Record<string, unknown> = {},
  ): Promise<unknown> {
    return rpc("locator.call", {
      scope: this.scope,
      steps: this.steps,
      action,
      params,
    });
  }

  count(): Promise<unknown> {
    return this.call("count");
  }
  innerText(): Promise<unknown> {
    return this.call("innerText");
  }
  textContent(): Promise<unknown> {
    return this.call("textContent");
  }
  allTextContents(): Promise<unknown> {
    return this.call("allTextContents");
  }
  getAttribute(name: string): Promise<unknown> {
    return this.call("getAttribute", { name });
  }
  inputValue(): Promise<unknown> {
    return this.call("inputValue");
  }
  isVisible(): Promise<unknown> {
    return this.call("isVisible");
  }
  isEnabled(): Promise<unknown> {
    return this.call("isEnabled");
  }
  boundingBox(): Promise<unknown> {
    return this.call("boundingBox");
  }
  click(): Promise<unknown> {
    return this.call("click");
  }
  fill(value: string): Promise<unknown> {
    return this.call("fill", { value });
  }
  type(value: string): Promise<unknown> {
    return this.call("type", { value });
  }
  press(key: string): Promise<unknown> {
    return this.call("press", { key });
  }
  check(): Promise<unknown> {
    return this.call("check");
  }
  uncheck(): Promise<unknown> {
    return this.call("uncheck");
  }
  setChecked(value: boolean): Promise<unknown> {
    return this.call("setChecked", { value });
  }
  selectOption(...values: string[]): Promise<unknown> {
    return this.call("select_option", { values });
  }
  hover(): Promise<unknown> {
    return this.call("hover");
  }
  dblclick(): Promise<unknown> {
    return this.call("dblclick");
  }
  scroll(): Promise<unknown> {
    return this.call("scroll");
  }
  focus(): Promise<unknown> {
    return this.call("focus");
  }
  blur(): Promise<unknown> {
    return this.call("blur");
  }
  clear(): Promise<unknown> {
    return this.call("clear");
  }
  waitFor(state = "attached"): Promise<unknown> {
    return this.call("wait_for", { state });
  }
  screenshot(): Promise<unknown> {
    return this.call("screenshot");
  }
}

class StubFrameLocator {
  constructor(
    private readonly pageId: string,
    private readonly selector: string,
  ) {}
  private view(): StubLocator {
    return new StubLocator(
      { kind: "frame", pageId: this.pageId, selector: this.selector },
      [],
    );
  }
  getByRole(role: string, opts?: { name?: string }): StubLocator {
    return this.view().getByRole(role, opts);
  }
  getByText(text: string): StubLocator {
    return this.view().getByText(text);
  }
  getByLabel(text: string): StubLocator {
    return this.view().getByLabel(text);
  }
  getByPlaceholder(text: string): StubLocator {
    return this.view().getByPlaceholder(text);
  }
  locator(selector: string): StubLocator {
    return this.view().locator(selector);
  }
}

namespace["Browser"] = StubBrowser;
namespace["print"] = print;
namespace["console"] = { log: print, info: print, warn: print, error: print };

function serializeError(err: unknown, hadBrowser: boolean): RunnerErrorPayload {
  if (err !== null && typeof err === "object" && "browserErrorFields" in err) {
    const fields = (err as { browserErrorFields: BrowserErrorFields })
      .browserErrorFields;
    return {
      name: "BrowserError",
      message: fields.reason,
      hadBrowser,
      browserError: fields,
    };
  }
  const error = err instanceof Error ? err : null;
  return {
    name: error?.name ?? "Error",
    message: error?.message ?? String(err),
    hadBrowser,
  };
}

async function runExec(id: number, code: string): Promise<void> {
  stdoutBuffer = "";
  const hadBrowser = namespace["__activeBrowser"] !== undefined;
  let fn: (...args: unknown[]) => Promise<unknown>;
  try {
    fn = compileCell(code);
  } catch (err) {
    send({
      kind: "exec_done",
      id,
      stdout: stdoutBuffer,
      error: {
        name: "Error",
        message: err instanceof Error ? err.message : String(err),
        hadBrowser,
        parse: true,
      },
    });
    return;
  }
  const scope = new Proxy(namespace, {
    has(target, key) {
      if (typeof key === "string" && BLOCKED_SCOPE_NAMES.has(key)) return true;
      if (key === Symbol.unscopables) return false;
      return key in target;
    },
    get(target, key) {
      if (typeof key === "string" && BLOCKED_SCOPE_NAMES.has(key))
        return undefined;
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
    let cloned: unknown = value;
    let valueText: string | undefined;
    try {
      structuredClone(value);
    } catch {
      cloned = undefined;
      valueText = String(value);
    }
    send({
      kind: "exec_done",
      id,
      value: cloned,
      valueText,
      stdout: stdoutBuffer,
    });
  } catch (err) {
    send({
      kind: "exec_done",
      id,
      stdout: stdoutBuffer,
      error: serializeError(err, hadBrowser),
    });
  }
}

process.on("message", (message: HostMessage) => {
  if (message.kind === "rpc_result") {
    const pending = pendingRpc.get(message.id);
    if (pending === undefined) return;
    pendingRpc.delete(message.id);
    if (message.ok) {
      pending.resolve(message.value);
    } else {
      const e = message.error;
      if (e.category !== undefined) {
        pending.reject(
          browserError({
            category: e.category,
            reason: e.reason ?? e.message,
            detail: e.detail ?? "",
            cause: e.cause ?? null,
            example: e.example ?? "",
            suggestedAction: e.suggestedAction ?? "fatal",
          }),
        );
      } else {
        pending.reject(new Error(e.message));
      }
    }
    return;
  }
  if (message.kind === "exec") {
    void runExec(message.id, message.code);
  }
});

process.on("disconnect", () => {
  process.exit(0);
});
