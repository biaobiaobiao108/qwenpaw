// Headless-only: one playwright-core BrowserContext per worker
// session, launched from the system Chromium
// (PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, then config executable_path,
// then PATH names). No Chrome-extension or CDP attach backend.
import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import {
  basename,
  delimiter,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { fileURLToPath } from "node:url";
import {
  chromium,
  type Browser as PwBrowser,
  type BrowserContext,
  type Locator,
  type Page as PwPage,
} from "playwright-core";
import { BrowserError, fatal } from "./errors.ts";
import {
  BLOCKED_HOSTNAMES,
  assertHostAllowed,
  blockedTargetError,
  isBlockedBrowserIp,
} from "./net-guard.ts";
export { isBlockedBrowserIp };
import {
  SNAPSHOT_CAVEAT,
  type ActionResult,
  type CurrentSurface,
  type Observation,
  type PageRef,
  type SessionStatus,
} from "./contracts.ts";

export interface BrowserEngineConfig {
  workspaceDir: string;
  sessionId: string;
  executablePath?: string | null;
  proxyServer?: string | null;
}

const ACTION_TIMEOUT_MS = 5000;
const LOAD_STATES = new Set(["load", "domcontentloaded", "networkidle"]);

function findOnPath(name: string): string | null {
  if (name.includes("/")) return existsSync(name) ? name : null;
  for (const dir of (process.env["PATH"] ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function resolveExecutable(configured?: string | null): string | null {
  const envPath = process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH"];
  for (const candidate of [envPath, configured ?? undefined]) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  for (const name of ["chromium", "chromium-browser", "google-chrome"]) {
    const found = findOnPath(name);
    if (found !== null) return found;
  }
  return null;
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    try {
      return join(realpathSync(dirname(path)), basename(path));
    } catch {
      return resolve(path);
    }
  }
}

function isInsideDirectory(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

export function isBlockedBrowserUrlLiteral(
  rawUrl: string,
  workspaceDir: string,
): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return true;
  }
  if (url.protocol === "about:") return url.href !== "about:blank";
  if (url.protocol === "file:") {
    try {
      const host = url.hostname.toLowerCase();
      if (host !== "" && host !== "localhost") return true;
      const path = canonicalPath(fileURLToPath(url));
      return !isInsideDirectory(path, canonicalPath(resolve(workspaceDir)));
    } catch {
      return true;
    }
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return true;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (BLOCKED_HOSTNAMES.has(host)) return true;
  return isIP(host) !== 0 && isBlockedBrowserIp(host);
}

// Credential references: model code names a header and a reference;
// the value is resolved host-side from a dedicated server env var
// (QWENPAW_BROWSER_HEADER_<REF>) so secrets never appear in model
// code, transcripts, or process argv. Values travel to Chromium over
// the Playwright CDP pipe as extraHTTPHeaders.
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HEADER_REF_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function resolveBrowserHeaderRefs(
  refs: Record<string, string>,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const entries = Object.entries(refs);
  if (entries.length > 8) {
    throw new BrowserError({
      category: "FATAL",
      cause: "api_misuse",
      suggestedAction: "Pass at most 8 header references to Browser.connect().",
      reason: "too many header references",
    });
  }
  const resolved: Record<string, string> = {};
  for (const [name, ref] of entries) {
    if (!HEADER_NAME_RE.test(name)) {
      throw new BrowserError({
        category: "FATAL",
        cause: "api_misuse",
        suggestedAction: "Use valid HTTP header names.",
        reason: `invalid header name "${name}"`,
      });
    }
    if (!HEADER_REF_RE.test(ref)) {
      throw new BrowserError({
        category: "FATAL",
        cause: "api_misuse",
        suggestedAction:
          'Reference a configured header secret by name, e.g. { Authorization: "mysite" }.',
        reason: `invalid header reference "${ref}"`,
      });
    }
    const envKey = `QWENPAW_BROWSER_HEADER_${ref.toUpperCase().replace(/-/g, "_")}`;
    const value = env[envKey]?.trim();
    if (value === undefined || value === "") {
      throw new BrowserError({
        category: "FATAL",
        cause: "api_misuse",
        suggestedAction: `Set ${envKey} in the server environment, then reconnect.`,
        reason: `header reference "${ref}" is not configured`,
      });
    }
    if (/[\0\r\n]/.test(value)) {
      throw new BrowserError({
        category: "FATAL",
        cause: "api_misuse",
        suggestedAction: `Fix the value of ${envKey} (no line breaks).`,
        reason: `header reference "${ref}" has an invalid value`,
      });
    }
    resolved[name] = value;
  }
  return resolved;
}

function teachingFromStrictViolation(err: unknown): BrowserError | null {
  const text = err instanceof Error ? err.message : String(err);
  const lower = text.toLowerCase();
  if (
    !lower.includes("strict mode violation") &&
    !lower.includes("resolved to")
  ) {
    return null;
  }
  return new BrowserError({
    category: "RETRYABLE",
    cause: "locate_failed",
    suggestedAction:
      "Scope to a stable container, then locate its child element.",
    reason: text,
    example: 'page.getByRole("dialog").getByRole("button", { name: "OK" })',
  });
}

async function applyLocatorAction(
  locator: Locator,
  action: string,
  params: Record<string, unknown>,
): Promise<ActionResult> {
  try {
    switch (action) {
      case "click":
        await locator.click({ timeout: ACTION_TIMEOUT_MS });
        break;
      case "fill":
        await locator.fill(String(params["value"] ?? ""), {
          timeout: ACTION_TIMEOUT_MS,
        });
        break;
      case "type":
        await locator.type(String(params["value"] ?? ""), {
          timeout: ACTION_TIMEOUT_MS,
        });
        break;
      case "press":
        await locator.press(String(params["value"] ?? ""), {
          timeout: ACTION_TIMEOUT_MS,
        });
        break;
      case "check":
        await locator.check({ timeout: ACTION_TIMEOUT_MS });
        break;
      case "uncheck":
        await locator.uncheck({ timeout: ACTION_TIMEOUT_MS });
        break;
      case "set_checked":
        await locator.setChecked(params["value"] === true, {
          timeout: ACTION_TIMEOUT_MS,
        });
        break;
      case "select_option": {
        const values = Array.isArray(params["values"])
          ? (params["values"] as string[])
          : [];
        await locator.selectOption(values, { timeout: ACTION_TIMEOUT_MS });
        break;
      }
      case "hover":
        await locator.hover({ timeout: ACTION_TIMEOUT_MS });
        break;
      case "dblclick":
        await locator.dblclick({ timeout: ACTION_TIMEOUT_MS });
        break;
      case "focus":
        await locator.focus({ timeout: ACTION_TIMEOUT_MS });
        break;
      case "blur":
        await locator.blur({ timeout: ACTION_TIMEOUT_MS });
        break;
      case "clear":
        await locator.fill("", { timeout: ACTION_TIMEOUT_MS });
        break;
      case "scroll":
        await locator.evaluate((el: unknown) => {
          (
            el as { scrollIntoView: (o: { block: string }) => void }
          ).scrollIntoView({ block: "center" });
        });
        break;
      case "wait_for":
        await locator.waitFor({
          state: (params["state"] as "attached") ?? "attached",
          timeout: ACTION_TIMEOUT_MS,
        });
        break;
      case "screenshot": {
        const image = await locator.screenshot({
          timeout: ACTION_TIMEOUT_MS,
        });
        void image;
        return { evidence: "screenshot captured" };
      }
      case "bounding_box": {
        await locator
          .waitFor({
            state: "visible",
            timeout: ACTION_TIMEOUT_MS,
          })
          .catch(() => undefined);
        const box = await locator.boundingBox();
        return { evidence: JSON.stringify(box) };
      }
      default:
        throw fatal(`unknown locator action ${action}`);
    }
  } catch (err) {
    if (err instanceof BrowserError) throw err;
    const taught = teachingFromStrictViolation(err);
    if (taught !== null) throw taught;
    throw fatal(
      `${action} failed`,
      err instanceof Error ? err.message : String(err),
    );
  }
  return {
    evidence: `${action} event dispatched; verify the intended effect with a fresh snapshot()`,
  };
}

interface PageEntry {
  page: PwPage;
  cycle: number;
  retained: boolean;
}

export class PageHandle {
  readonly engine: BrowserEngine;
  readonly id: string;

  constructor(engine: BrowserEngine, id: string) {
    this.engine = engine;
    this.id = id;
  }

  get mouse(): {
    click: (x: number, y: number) => Promise<unknown>;
    wheel: (dx: number, dy: number) => Promise<unknown>;
  } {
    const engine = this.engine;
    const id = this.id;
    return {
      click: (x, y) => engine.mouseClick(id, x, y),
      wheel: (dx = 0, dy = 0) => engine.mouseWheel(id, dx, dy),
    };
  }

  get keyboard(): { press: (key: string) => Promise<unknown> } {
    const engine = this.engine;
    const id = this.id;
    return {
      press: (key: string) => engine.keyboardPress(id, key),
    };
  }

  goto(url: string): Promise<Record<string, unknown>> {
    return this.engine.navigate(this.id, "navigate", url);
  }

  goBack(): Promise<Record<string, unknown>> {
    return this.engine.navigate(this.id, "go_back");
  }

  goForward(): Promise<Record<string, unknown>> {
    return this.engine.navigate(this.id, "go_forward");
  }

  reload(): Promise<Record<string, unknown>> {
    return this.engine.navigate(this.id, "reload");
  }

  keep(): Promise<void> {
    return this.engine.keepPage(this.id);
  }

  async waitForTimeout(ms: number): Promise<void> {
    const capped = Math.min(Number(ms) || 0, 30_000);
    await Bun.sleep(Math.max(0, capped));
  }

  async waitForLoadState(
    state = "load",
    timeoutMs?: number | null,
  ): Promise<void> {
    await this.engine.waitForLoadState(this.id, state, timeoutMs);
  }

  screenshot(): Promise<{ path: string }> {
    return this.engine.screenshot(this.id);
  }

  getByRole(role: string, opts?: { name?: string }): LocatorView {
    return this.engine.locatorFor(this.id).getByRole(role, opts);
  }

  getByText(text: string): LocatorView {
    return this.engine.locatorFor(this.id).getByText(text);
  }

  getByLabel(text: string): LocatorView {
    return this.engine.locatorFor(this.id).getByLabel(text);
  }

  getByPlaceholder(text: string): LocatorView {
    return this.engine.locatorFor(this.id).getByPlaceholder(text);
  }

  locator(selector: string): LocatorView {
    return this.engine.locatorFor(this.id).locator(selector);
  }

  frameLocator(selector: string): FrameLocatorView {
    return this.engine.locatorFor(this.id).frameLocator(selector);
  }

  snapshot(query?: string | null): Promise<Observation> {
    return this.engine.snapshot(this.id, query);
  }

  currentSurface(): Promise<CurrentSurface> {
    return this.engine.currentSurface(this.id);
  }
}

type LocatorStep =
  | { method: "getByRole"; args: [string, { name?: string }] }
  | {
      method: "getByText" | "getByLabel" | "getByPlaceholder" | "locator";
      args: [string];
    }
  | { method: "filter"; args: [{ hasText: string }] }
  | { method: "nth"; args: [number] }
  | { method: "first" | "last"; args: [] };

type Scope =
  | { kind: "page"; pageId: string }
  | { kind: "frame"; pageId: string; selector: string };

function applyStep(locator: Locator, step: LocatorStep): Locator {
  switch (step.method) {
    case "getByRole":
      return locator.getByRole(
        roleOf(step.args[0]),
        step.args[1]?.name !== undefined
          ? { name: step.args[1].name }
          : undefined,
      );
    case "getByText":
      return locator.getByText(step.args[0]);
    case "getByLabel":
      return locator.getByLabel(step.args[0]);
    case "getByPlaceholder":
      return locator.getByPlaceholder(step.args[0]);
    case "locator":
      return locator.locator(step.args[0]);
    case "filter":
      return locator.filter({ hasText: step.args[0].hasText });
    case "nth":
      return locator.nth(step.args[0]);
    case "first":
      return locator.first();
    case "last":
      return locator.last();
  }
}

export class LocatorView {
  private readonly engine: BrowserEngine;
  private readonly scope: Scope;
  private readonly steps: LocatorStep[];

  constructor(engine: BrowserEngine, scope: Scope, steps: LocatorStep[] = []) {
    this.engine = engine;
    this.scope = scope;
    this.steps = steps;
  }

  private extend(step: LocatorStep): LocatorView {
    return new LocatorView(this.engine, this.scope, [...this.steps, step]);
  }

  getByRole(role: string, opts?: { name?: string }): LocatorView {
    return this.extend({ method: "getByRole", args: [role, opts ?? {}] });
  }

  getByText(text: string): LocatorView {
    return this.extend({ method: "getByText", args: [text] });
  }

  getByLabel(text: string): LocatorView {
    return this.extend({ method: "getByLabel", args: [text] });
  }

  getByPlaceholder(text: string): LocatorView {
    return this.extend({ method: "getByPlaceholder", args: [text] });
  }

  locator(selector: string): LocatorView {
    return this.extend({ method: "locator", args: [selector] });
  }

  filter(opts: { hasText: string }): LocatorView {
    return this.extend({ method: "filter", args: [opts] });
  }

  nth(index: number): LocatorView {
    return this.extend({ method: "nth", args: [index] });
  }

  get first(): LocatorView {
    return this.extend({ method: "first", args: [] });
  }

  get last(): LocatorView {
    return this.extend({ method: "last", args: [] });
  }

  frameLocator(selector: string): FrameLocatorView {
    if (this.scope.kind !== "page" || this.steps.length > 0) {
      throw fatal("frame_locator is only available directly on a page");
    }
    return new FrameLocatorView(this.engine, this.scope.pageId, selector);
  }

  private resolve(): Locator {
    const page = this.engine.pageOrThrow(this.scope.pageId);
    if (this.steps.length === 0) {
      return this.scope.kind === "frame"
        ? page.frameLocator(this.scope.selector).locator("body")
        : page.locator("body");
    }
    let current: Locator | null = null;
    for (const step of this.steps) {
      if (current === null) {
        const root =
          this.scope.kind === "frame"
            ? page.frameLocator(this.scope.selector)
            : page;
        current = applyStepToRoot(root, step);
      } else {
        current = applyStep(current, step);
      }
    }
    return current ?? page.locator("body");
  }

  async count(): Promise<number> {
    return this.resolve().count();
  }

  async innerText(): Promise<string> {
    return this.resolve().innerText({ timeout: ACTION_TIMEOUT_MS });
  }

  async textContent(): Promise<string | null> {
    return this.resolve().textContent({ timeout: ACTION_TIMEOUT_MS });
  }

  async allTextContents(): Promise<string[]> {
    return this.resolve().allTextContents();
  }

  async getAttribute(name: string): Promise<string | null> {
    return this.resolve().getAttribute(name);
  }

  async inputValue(): Promise<string> {
    return this.resolve().inputValue({ timeout: ACTION_TIMEOUT_MS });
  }

  async isVisible(): Promise<boolean> {
    return this.resolve().isVisible();
  }

  async isEnabled(): Promise<boolean> {
    return this.resolve().isEnabled();
  }

  private act(
    action: string,
    params: Record<string, unknown> = {},
  ): Promise<ActionResult> {
    return applyLocatorAction(this.resolve(), action, params);
  }

  click(): Promise<ActionResult> {
    return this.act("click");
  }

  fill(value: string): Promise<ActionResult> {
    return this.act("fill", { value });
  }

  type(value: string): Promise<ActionResult> {
    return this.act("type", { value });
  }

  press(key: string): Promise<ActionResult> {
    return this.act("press", { value: key });
  }

  check(): Promise<ActionResult> {
    return this.act("check");
  }

  uncheck(): Promise<ActionResult> {
    return this.act("uncheck");
  }

  setChecked(checked: boolean): Promise<ActionResult> {
    return this.act("set_checked", { value: checked });
  }

  selectOption(...values: string[]): Promise<ActionResult> {
    return this.act("select_option", { values });
  }

  hover(): Promise<ActionResult> {
    return this.act("hover");
  }

  dblclick(): Promise<ActionResult> {
    return this.act("dblclick");
  }

  scroll(): Promise<ActionResult> {
    return this.act("scroll");
  }

  focus(): Promise<ActionResult> {
    return this.act("focus");
  }

  blur(): Promise<ActionResult> {
    return this.act("blur");
  }

  clear(): Promise<ActionResult> {
    return this.act("clear");
  }

  waitFor(state = "attached"): Promise<ActionResult> {
    return this.act("wait_for", { state });
  }

  screenshot(): Promise<ActionResult> {
    return this.act("screenshot");
  }

  async boundingBox(): Promise<{
    x: number;
    y: number;
    width: number;
    height: number;
  } | null> {
    const result = await this.act("bounding_box");
    try {
      const parsed = JSON.parse(result.evidence) as {
        x: number;
        y: number;
        width: number;
        height: number;
      } | null;
      return parsed;
    } catch {
      return null;
    }
  }
}

function roleOf(stepRole: string): Parameters<Locator["getByRole"]>[0] {
  return stepRole as Parameters<Locator["getByRole"]>[0];
}

type LocatorRoot = Pick<
  PwPage,
  "getByRole" | "getByText" | "getByLabel" | "getByPlaceholder" | "locator"
>;

function applyStepToRoot(root: LocatorRoot, step: LocatorStep): Locator {
  switch (step.method) {
    case "getByRole":
      return root.getByRole(
        roleOf(step.args[0]),
        step.args[1]?.name !== undefined
          ? { name: step.args[1].name }
          : undefined,
      );
    case "getByText":
      return root.getByText(step.args[0]);
    case "getByLabel":
      return root.getByLabel(step.args[0]);
    case "getByPlaceholder":
      return root.getByPlaceholder(step.args[0]);
    case "locator":
      return root.locator(step.args[0]);
    default:
      return applyStep(root.locator("body"), step);
  }
}

export class FrameLocatorView {
  private readonly engine: BrowserEngine;
  private readonly pageId: string;
  private readonly selector: string;

  constructor(engine: BrowserEngine, pageId: string, selector: string) {
    this.engine = engine;
    this.pageId = pageId;
    this.selector = selector;
  }

  private view(): LocatorView {
    return new LocatorView(this.engine, {
      kind: "frame",
      pageId: this.pageId,
      selector: this.selector,
    });
  }

  getByRole(role: string, opts?: { name?: string }): LocatorView {
    return this.view().getByRole(role, opts);
  }

  getByText(text: string): LocatorView {
    return this.view().getByText(text);
  }

  getByLabel(text: string): LocatorView {
    return this.view().getByLabel(text);
  }

  getByPlaceholder(text: string): LocatorView {
    return this.view().getByPlaceholder(text);
  }

  locator(selector: string): LocatorView {
    return this.view().locator(selector);
  }
}

let pageSequence = 0;

export class BrowserEngine {
  private browser: PwBrowser | null = null;
  private context: BrowserContext | null = null;
  private readonly pages = new Map<string, PageEntry>();
  private activeId: string | null = null;
  private cycle = 0;
  connected = false;
  identity = "guest";

  private readonly config: BrowserEngineConfig;

  constructor(config: BrowserEngineConfig) {
    this.config = config;
  }

  async connect(
    identityKind: string,
    headerRefs?: Record<string, string>,
  ): Promise<void> {
    if (identityKind !== "auto" && identityKind !== "guest") {
      throw new BrowserError({
        category: "RETRYABLE",
        cause: "capability_unsupported",
        suggestedAction:
          "Use the guest identity in the headless deployment: browser = await Browser.connect()",
        reason: `identity '${identityKind}' is unavailable headless`,
        detail: "the headless deployment only supports guest incognito",
      });
    }
    if (this.connected) return;
    const extraHTTPHeaders =
      headerRefs !== undefined && Object.keys(headerRefs).length > 0
        ? resolveBrowserHeaderRefs(headerRefs)
        : undefined;
    const executablePath = resolveExecutable(this.config.executablePath);
    if (executablePath === null) {
      throw new BrowserError({
        category: "RETRYABLE",
        cause: "timing",
        suggestedAction:
          "Install Chromium in the deployment image or set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH to its binary.",
        reason: "no Chromium executable found",
        detail:
          "checked PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, config executable_path, then chromium/chromium-browser/google-chrome on PATH",
      });
    }
    try {
      const launchArgs = [
        ...(process.env["QWENPAW_RUNNING_IN_CONTAINER"] === "1"
          ? ["--disable-dev-shm-usage", "--no-sandbox"]
          : ["--disable-dev-shm-usage"]),
      ];
      if (this.config.proxyServer) {
        launchArgs.push(`--proxy-server=${this.config.proxyServer}`);
      }
      this.browser = await chromium.launch({
        executablePath,
        headless: true,
        // In the container the browser runs unprivileged under bwrap
        // or as uid 10001; Docker's default seccomp profile can still
        // block Chromium's own syscall sandbox, so disable it there.
        // Outside the container keep Chromium's sandbox enabled.
        args: launchArgs,
      });
    } catch (err) {
      throw new BrowserError({
        category: "RETRYABLE",
        cause: "timing",
        suggestedAction:
          "Check the Chromium binary runs headless, then retry Browser.connect().",
        reason: "Chromium launch failed",
        detail: err instanceof Error ? err.message : String(err),
      });
    }
    try {
      this.context = await this.browser.newContext(
        extraHTTPHeaders ? { extraHTTPHeaders } : undefined,
      );
      await this.installRequestGuard(this.context);
    } catch (err) {
      // Do not leak a launched browser when context creation fails;
      // the next connect() would overwrite this.browser.
      await this.browser?.close().catch(() => undefined);
      this.browser = null;
      this.context = null;
      throw err instanceof BrowserError
        ? err
        : new BrowserError({
            category: "RETRYABLE",
            cause: "timing",
            suggestedAction:
              "Check the Chromium binary runs headless, then retry Browser.connect().",
            reason: "browser context creation failed",
            detail: err instanceof Error ? err.message : String(err),
          });
    }
    this.connected = true;
    this.identity = "guest";
  }

  // Abort requests to blocked literal targets and, for hostnames,
  // targets resolving to blocked addresses. Covers redirects and
  // subresources that the initial navigation check cannot see.
  private async installRequestGuard(context: BrowserContext): Promise<void> {
    const checkedHosts = new Set<string>();
    await context.route("**/*", async (route) => {
      const url = route.request().url();
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        await route.abort("blockedbyclient");
        return;
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        if (isBlockedBrowserUrlLiteral(url, this.config.workspaceDir)) {
          await route.abort("blockedbyclient");
          return;
        }
        await route.continue();
        return;
      }
      const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
      if (
        BLOCKED_HOSTNAMES.has(host) ||
        (isIP(host) !== 0 && isBlockedBrowserIp(host))
      ) {
        await route.abort("blockedbyclient");
        return;
      }
      if (
        isIP(host) === 0 &&
        host !== "localhost" &&
        !host.endsWith(".localhost") &&
        !checkedHosts.has(host)
      ) {
        checkedHosts.add(host);
        if (checkedHosts.size > 256) checkedHosts.clear();
        try {
          const resolved = await lookup(host, { all: true, verbatim: true });
          if (resolved.some((a) => isBlockedBrowserIp(a.address))) {
            await route.abort("blockedbyclient");
            return;
          }
        } catch {
          // Let Chromium surface DNS failures.
        }
      }
      await route.continue();
    });
  }

  private async assertNavigationAllowed(url: string): Promise<void> {
    if (url === "about:blank") return;
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw blockedTargetError("invalid navigation URL", url);
    }
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      await assertHostAllowed(parsed.hostname);
      return;
    }
    if (parsed.protocol === "file:") {
      if (isBlockedBrowserUrlLiteral(url, this.config.workspaceDir)) {
        throw blockedTargetError(
          "blocked navigation target",
          "file URLs must stay inside the workspace directory",
        );
      }
      return;
    }
    throw blockedTargetError(
      "blocked navigation scheme",
      `scheme ${parsed.protocol} is not allowed`,
    );
  }

  private requireContext(): BrowserContext {
    if (this.context === null) {
      throw new BrowserError({
        category: "RETRYABLE",
        cause: "state_stale",
        suggestedAction: "Reconnect first: browser = await Browser.connect()",
        reason: "browser session is closed",
        detail: "this session was closed earlier in the chat",
      });
    }
    return this.context;
  }

  pageOrThrow(pageId: string): PwPage {
    const entry = this.pages.get(pageId);
    if (entry !== undefined) return entry.page;
    throw new BrowserError({
      category: "RETRYABLE",
      cause: "state_stale",
      suggestedAction: "Open a fresh page with await browser.open(url)",
      reason: "no active page in this session",
      detail: "pages are released when a response cycle ends",
    });
  }

  locatorFor(pageId: string): LocatorView {
    return new LocatorView(this, { kind: "page", pageId });
  }

  private async navigateWith(
    action: string,
    run: () => Promise<unknown>,
  ): Promise<void> {
    try {
      await run();
    } catch (err) {
      throw new BrowserError({
        category: "RETRYABLE",
        cause: "timing",
        suggestedAction:
          action === "open" || action === "navigate"
            ? "Check the URL and network, then retry browser.open(url) or page.goto(url)."
            : "Retry the action or reopen the page with browser.open(url).",
        reason: `${action} failed`,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async gotoPage(
    page: PwPage,
    url: string,
    action = "navigate",
  ): Promise<void> {
    await this.assertNavigationAllowed(url);
    return this.navigateWith(action, () =>
      page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 }),
    );
  }

  private async newPage(url?: string | null): Promise<string> {
    const context = this.requireContext();
    const page = await context.newPage();
    pageSequence += 1;
    const id = `page-${pageSequence}`;
    this.pages.set(id, { page, cycle: this.cycle, retained: false });
    this.activeId = id;
    if (url) {
      await this.gotoPage(page, url, "open");
    }
    return id;
  }

  async open(url?: string | null): Promise<PageHandle> {
    const active =
      this.activeId !== null ? this.pages.get(this.activeId) : undefined;
    let id: string;
    if (active !== undefined && !active.page.isClosed()) {
      id = this.activeId as string;
      if (url) await this.gotoPage(active.page, url, "open");
    } else {
      id = await this.newPage(url);
    }
    return new PageHandle(this, id);
  }

  async present(url?: string | null): Promise<PageHandle> {
    const id = await this.newPage(url);
    const entry = this.pages.get(id);
    if (entry !== undefined) entry.retained = true;
    return new PageHandle(this, id);
  }

  async pagesList(): Promise<PageRef[]> {
    const refs: PageRef[] = [];
    for (const [id, entry] of this.pages) {
      if (entry.page.isClosed()) continue;
      refs.push({
        id,
        url: entry.page.url(),
        title: await entry.page.title().catch(() => ""),
        active: id === this.activeId,
      });
    }
    return refs;
  }

  async switchPage(ref: PageRef): Promise<void> {
    if (!this.pages.has(ref.id)) {
      throw fatal(`unknown page ref ${ref.id}`);
    }
    this.activeId = ref.id;
  }

  async closePage(ref: PageRef): Promise<void> {
    const entry = this.pages.get(ref.id);
    if (entry === undefined) return;
    this.pages.delete(ref.id);
    if (this.activeId === ref.id) {
      this.activeId = this.pages.keys().next().value ?? null;
    }
    await entry.page.close().catch(() => undefined);
  }

  async keepPage(pageId: string): Promise<void> {
    const entry = this.pages.get(pageId);
    if (entry !== undefined) entry.retained = true;
  }

  async navigate(
    pageId: string,
    action: string,
    url?: string,
  ): Promise<Record<string, unknown>> {
    const page = this.pageOrThrow(pageId);
    if (action === "navigate") await this.gotoPage(page, String(url ?? ""));
    else if (action === "go_back")
      await this.navigateWith(action, () => page.goBack({ timeout: 30_000 }));
    else if (action === "go_forward")
      await this.navigateWith(action, () =>
        page.goForward({ timeout: 30_000 }),
      );
    else if (action === "reload")
      await this.navigateWith(action, () => page.reload({ timeout: 30_000 }));
    return { url: page.url(), title: await page.title().catch(() => "") };
  }

  async waitForLoadState(
    pageId: string,
    state: string,
    timeoutMs?: number | null,
  ): Promise<void> {
    if (!LOAD_STATES.has(state)) {
      throw new BrowserError({
        category: "FATAL",
        cause: "api_misuse",
        suggestedAction: "Use one of: load, domcontentloaded, networkidle.",
        reason: `unknown load state '${state}'`,
      });
    }
    const page = this.pageOrThrow(pageId);
    await page.waitForLoadState(state as "load", {
      timeout: timeoutMs ?? 30_000,
    });
  }

  async snapshot(pageId: string, query?: string | null): Promise<Observation> {
    const page = this.pageOrThrow(pageId);
    let text: string;
    try {
      text = await page
        .locator("body")
        .ariaSnapshot({ timeout: ACTION_TIMEOUT_MS });
    } catch (ariaErr) {
      try {
        text = await page
          .locator("body")
          .innerText({ timeout: ACTION_TIMEOUT_MS });
      } catch {
        throw new BrowserError({
          category: "RETRYABLE",
          cause: "timing",
          suggestedAction:
            "The page is too large to snapshot at once. Scroll, or narrow with locator text/count queries before snapshotting again.",
          reason: "snapshot failed",
          detail: `ariaSnapshot: ${ariaErr instanceof Error ? ariaErr.message : String(ariaErr)}`,
        });
      }
    }
    let matchCount: number | null = null;
    if (query) {
      matchCount = await page
        .getByText(query)
        .count()
        .catch(() => null);
    }
    const body = text.trim()
      ? `${text.trim()}\n\n${SNAPSHOT_CAVEAT}`
      : SNAPSHOT_CAVEAT;
    return {
      text: body,
      matchCount,
      coverage: "PARTIAL",
      coverageNote: SNAPSHOT_CAVEAT,
      contextVersion: page.url(),
    };
  }

  async currentSurface(pageId: string): Promise<CurrentSurface> {
    const page = this.pageOrThrow(pageId);
    const loadState = await page
      .evaluate("document.readyState")
      .catch(() => "unknown");
    return {
      url: page.url(),
      title: await page.title().catch(() => ""),
      loadState: String(loadState),
    };
  }

  async screenshot(pageId: string): Promise<{ path: string }> {
    const page = this.pageOrThrow(pageId);
    const image = await page.screenshot({ timeout: 30_000 });
    const directory = resolve(this.config.workspaceDir);
    mkdirSync(directory, { recursive: true });
    const digest = createHash("sha256").update(image).digest("hex");
    const path = join(
      directory,
      `browser_screenshot_${digest.slice(0, 8)}.png`,
    );
    writeFileSync(path, image);
    return { path };
  }

  async mouseClick(pageId: string, x: number, y: number): Promise<unknown> {
    const page = this.pageOrThrow(pageId);
    try {
      await page.mouse.click(Number(x), Number(y));
    } catch (err) {
      throw fatal(
        "click failed",
        err instanceof Error ? err.message : String(err),
      );
    }
    return { status: "dispatched", kind: "mouse", action: "click" };
  }

  async mouseWheel(
    pageId: string,
    deltaX: number,
    deltaY: number,
  ): Promise<unknown> {
    const page = this.pageOrThrow(pageId);
    try {
      await page.mouse.wheel(Number(deltaX), Number(deltaY));
    } catch (err) {
      throw fatal(
        "wheel failed",
        err instanceof Error ? err.message : String(err),
      );
    }
    return { status: "dispatched", kind: "mouse", action: "wheel" };
  }

  async keyboardPress(pageId: string, key: string): Promise<unknown> {
    const page = this.pageOrThrow(pageId);
    try {
      await page.keyboard.press(String(key));
    } catch (err) {
      throw fatal(
        "press failed",
        err instanceof Error ? err.message : String(err),
      );
    }
    return { status: "dispatched", kind: "keyboard", action: "press" };
  }

  sessionStatus(): SessionStatus {
    return {
      owner: {
        workspaceId: "",
        sessionId: this.config.sessionId,
      },
      variant: "playwright",
      context: "incognito",
      connected: this.connected,
      identity: this.identity,
    };
  }

  async onResponseCycleEnd(): Promise<void> {
    this.cycle += 1;
    for (const [id, entry] of [...this.pages]) {
      if (entry.page.isClosed()) {
        this.pages.delete(id);
        continue;
      }
      if (entry.retained) continue;
      if (entry.cycle < this.cycle) {
        this.pages.delete(id);
        if (this.activeId === id) this.activeId = null;
        await entry.page.close().catch(() => undefined);
      }
    }
    if (this.activeId !== null && !this.pages.has(this.activeId)) {
      this.activeId = this.pages.keys().next().value ?? null;
    }
    if (this.pages.size === 0) await this.close();
  }

  async close(): Promise<void> {
    for (const entry of this.pages.values()) {
      await entry.page.close().catch(() => undefined);
    }
    this.pages.clear();
    this.activeId = null;
    await this.context?.close().catch(() => undefined);
    await this.browser?.close().catch(() => undefined);
    this.context = null;
    this.browser = null;
    this.connected = false;
  }
}
