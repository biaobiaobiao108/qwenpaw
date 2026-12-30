// Headless Chromium only with a guest identity; handoff raises ASK_HUMAN.
import { BrowserError } from "./errors.ts";
import {
  BrowserEngine,
  FrameLocatorView,
  LocatorView,
  PageHandle,
} from "./engine.ts";
import type { PageRef, SessionStatus } from "./contracts.ts";

export interface BrowserOwner {
  workspaceId: string;
  sessionId: string;
}

export type EngineFactory = () => BrowserEngine;

export interface BrowserExecutionContext {
  owner: BrowserOwner;
  engineFactory: EngineFactory;
  browser: Browser | null;
  connecting: Promise<Browser> | null;
  perceived: boolean;
}

let currentContext: BrowserExecutionContext | null = null;

export function setExecutionContext(
  ctx: BrowserExecutionContext | null,
): BrowserExecutionContext | null {
  const previous = currentContext;
  currentContext = ctx;
  return previous;
}

export function getExecutionContext(): BrowserExecutionContext | null {
  return currentContext;
}

export class Browser {
  private readonly engine: BrowserEngine;
  private readonly ctx: BrowserExecutionContext | null;

  private constructor(
    engine: BrowserEngine,
    ctx: BrowserExecutionContext | null,
  ) {
    this.engine = engine;
    this.ctx = ctx;
  }

  static async connect(
    identity = "auto",
    opts?: { headerRefs?: Record<string, string> },
  ): Promise<Browser> {
    const ctx = currentContext;
    if (ctx !== null && ctx.browser !== null) {
      await ctx.browser.engine.connect(identity, opts?.headerRefs);
      return ctx.browser;
    }
    if (ctx !== null && ctx.connecting !== null) {
      const browser = await ctx.connecting;
      await browser.engine.connect(identity, opts?.headerRefs);
      return browser;
    }
    const engine = BrowserEngineSingleton.forContext(ctx);
    const connecting = (async (): Promise<Browser> => {
      await engine.connect(identity, opts?.headerRefs);
      return new Browser(engine, ctx);
    })();
    if (ctx !== null) ctx.connecting = connecting;
    try {
      const browser = await connecting;
      if (ctx !== null) {
        if (ctx.browser !== null) return ctx.browser;
        ctx.browser = browser;
      }
      return browser;
    } finally {
      if (ctx !== null && ctx.connecting === connecting) {
        ctx.connecting = null;
      }
    }
  }

  async close(): Promise<void> {
    await this.engine.close();
    if (this.ctx !== null && this.ctx.browser === this) {
      this.ctx.browser = null;
    }
  }

  private async ensureConnected(): Promise<void> {
    if (!this.engine.connected) await this.engine.connect("auto");
  }

  async handoff(
    _reason: string,
    instructions = "",
  ): Promise<{ status: string; reason: string; instructions: string }> {
    void instructions;
    throw new BrowserError({
      category: "ASK_HUMAN",
      suggestedAction:
        "Browser handoff is unavailable in the headless deployment: there is no visible window for a human to take over.",
      reason: "cannot hand off in a headless session",
      detail: "no visible window for a human to take over",
    });
  }

  sessionStatus(): SessionStatus {
    const status = this.engine.sessionStatus();
    return {
      ...status,
      owner: {
        workspaceId: this.ctx?.owner.workspaceId ?? "",
        sessionId: this.ctx?.owner.sessionId ?? status.owner.sessionId,
      },
    };
  }

  pages(): Promise<PageRef[]> {
    return this.engine.pagesList();
  }

  async open(url?: string | null): Promise<PageHandle> {
    await this.ensureConnected();
    return this.engine.open(url);
  }

  async present(url?: string | null): Promise<PageHandle> {
    await this.ensureConnected();
    return this.engine.present(url);
  }

  switchPage(ref: PageRef): Promise<void> {
    return this.engine.switchPage(ref);
  }

  closePage(ref: PageRef): Promise<void> {
    return this.engine.closePage(ref);
  }
}

// The execution context's factory owns engine lifecycle: the
// worker creates one engine per worker process and returns it
// from every request context, so sessions and pages persist
// across calls.
class BrowserEngineSingleton {
  static forContext(ctx: BrowserExecutionContext | null): BrowserEngine {
    if (ctx === null) {
      return new BrowserEngine({
        workspaceDir: process.cwd(),
        sessionId: "standalone",
      });
    }
    return ctx.engineFactory();
  }
}

export type { FrameLocatorView, LocatorView, PageHandle };
