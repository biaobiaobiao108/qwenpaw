import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { BrowserError } from "./errors.ts";
import {
  BrowserKernel,
  deriveWorkspaceId,
  relocateOverflowOutput,
  renderErrorText,
} from "./kernel.ts";
import { runBrowserTool } from "./tool.ts";
import { isBlockedBrowserIp, isBlockedBrowserUrlLiteral } from "./engine.ts";
import { compileSandboxConfig } from "../sandbox/compile.ts";
import { probeSandboxSupport } from "../sandbox/config.ts";

function findChromium(): string | null {
  const envPath = process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH"];
  if (envPath && existsSync(envPath)) return envPath;
  const cacheDir = join(homedir(), ".cache", "ms-playwright");
  try {
    for (const name of readdirSync(cacheDir)) {
      const candidate = join(
        cacheDir,
        name,
        "chrome-headless-shell-linux64",
        "chrome-headless-shell",
      );
      if (existsSync(candidate)) return candidate;
      const candidate2 = join(cacheDir, name, "chrome-linux", "chrome");
      if (existsSync(candidate2)) return candidate2;
    }
  } catch {
    // no cache
  }
  for (const name of ["chromium", "chromium-browser", "google-chrome"]) {
    for (const dir of (process.env["PATH"] ?? "").split(":")) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

const chromiumPath = findChromium();

describe("browser errors", () => {
  test("BrowserError renders suggested action, reason, example", () => {
    const err = new BrowserError({
      category: "RETRYABLE",
      cause: "locate_failed",
      suggestedAction: "Scope it.",
      reason: "two matches",
      example: 'page.getByRole("dialog")',
    });
    expect(err.category).toBe("RETRYABLE");
    expect(err.toString()).toBe(
      'Scope it. — two matches — Example:\npage.getByRole("dialog")',
    );
  });

  test("renderErrorText keeps detail outside teaching only once", () => {
    const text = renderErrorText(
      { category: "FATAL", reason: "boom", detail: "boom", teaching: "fix it" },
      "out",
    );
    expect(text).toBe("[FATAL] boom\nboom\nfix it\n\n[stdout]\nout");
  });

  test("relocateOverflowOutput moves staged stdout into workspace", () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-browser-"));
    try {
      const staged = join(dir, "stage.txt");
      writeFileSync(staged, "big output\n");
      const error = relocateOverflowOutput(
        {
          category: "FATAL",
          reason: "output_too_large",
          teaching: "Filter.",
          overflow_stdout_path: staged,
        },
        dir,
      );
      expect(error["teaching"]).toContain("Full output saved to");
      expect(error["overflow_stdout_path"]).toBeUndefined();
      const moved = readdirSync(dir).filter((n) =>
        n.startsWith("browser_output_"),
      );
      expect(moved.length).toBe(1);
      expect(existsSync(staged)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("deriveWorkspaceId is stable sha256 prefix", () => {
    expect(deriveWorkspaceId("/tmp/ws")).toBe(deriveWorkspaceId("/tmp/ws"));
    expect(deriveWorkspaceId("/tmp/ws")).not.toBe(
      deriveWorkspaceId("/tmp/other"),
    );
    expect(deriveWorkspaceId(null)).toBe("default");
  });
});

describe("browser tool live (headless Chromium)", () => {
  const workspaceDir = mkdtempSync(join(tmpdir(), "qp-browser-ws-"));
  const fixturePath = join(workspaceDir, "fixture.html");
  writeFileSync(
    fixturePath,
    [
      "<!doctype html><title>Fixture</title>",
      "<h1>Browser Fixture</h1>",
      '<label>Search <input id="q" placeholder="Search the site"></label>',
      '<button id="go">Go now</button><button id="cancel">Cancel</button>',
      '<p id="status">idle</p>',
      "<script>document.getElementById('go').addEventListener('click', () => {",
      "  document.getElementById('status').textContent = 'clicked:' + document.getElementById('q').value;",
      "});</script>",
    ].join("\n"),
  );
  const fixtureUrl = `file://${fixturePath}`;

  let kernel: BrowserKernel | null = null;
  const kernelFor = (execTimeoutSeconds = 120): BrowserKernel => {
    if (kernel === null) {
      kernel = new BrowserKernel({
        idleTtlSeconds: 600,
        sessionIdleTtlSeconds: 900,
        execTimeoutSeconds,
      });
    }
    return kernel;
  };

  afterAll(async () => {
    await kernel?.closeWorkspace(deriveWorkspaceId(workspaceDir));
    kernel?.discardAllWorkersSync();
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  const ctxFor = (
    sessionId: string,
    extra: Record<string, unknown> = {},
    workspace = workspaceDir,
    activeKernel = kernelFor(),
  ) => ({
    sessionId,
    workspaceDir: workspace,
    workingDir: workspace,
    browserKernel: activeKernel,
    browserExecutablePath: chromiumPath,
    ...extra,
  });

  test("connect/open/snapshot/click flow with persistent namespace", async () => {
    if (chromiumPath === null) return;
    const ctx = ctxFor("sess-main");
    const opened = await runBrowserTool(
      {
        code: `browser = await Browser.connect()\npage = await browser.open(${JSON.stringify(fixtureUrl)})\nobs = await page.snapshot()\nreturn obs.text`,
      },
      ctx as never,
    );
    expect(opened).toContain("Browser Fixture");
    expect(opened).toContain("Caveat: this snapshot");

    const acted = await runBrowserTool(
      {
        code: [
          "await page.getByPlaceholder('Search the site').fill('laptop')",
          "await page.getByRole('button', { name: 'Go now' }).click()",
          "return await page.locator('#status').innerText()",
        ].join("\n"),
      },
      ctx as never,
    );
    expect(acted).toContain("clicked:laptop");
  }, 60_000);

  test("cycle end releases pages and lazily reconnects", async () => {
    if (chromiumPath === null) return;
    const activeKernel = kernelFor();
    const ctx = ctxFor("sess-cycle", {}, workspaceDir, activeKernel);
    await runBrowserTool(
      {
        code: `browser = await Browser.connect()\npage = await browser.open(${JSON.stringify(fixtureUrl)})\nreturn (await page.snapshot()).text`,
      },
      ctx as never,
    );
    await activeKernel.onResponseCycleEnd(
      deriveWorkspaceId(workspaceDir),
      "sess-cycle",
    );
    const count = await runBrowserTool(
      { code: "return String((await browser.pages()).length)" },
      ctx as never,
    );
    expect(count).toBe("0");
    const reopened = await runBrowserTool(
      {
        code: `page = await browser.open(${JSON.stringify(fixtureUrl)})\nreturn (await page.snapshot()).text`,
      },
      ctx as never,
    );
    expect(reopened).toContain("Browser Fixture");
  }, 60_000);

  test("present keeps the page and browser alive across cycle end", async () => {
    if (chromiumPath === null) return;
    const activeKernel = kernelFor();
    const ctx = ctxFor("sess-keep", {}, workspaceDir, activeKernel);
    await runBrowserTool(
      {
        code: `browser = await Browser.connect()\npage = await browser.present(${JSON.stringify(fixtureUrl)})\nreturn (await page.snapshot()).text`,
      },
      ctx as never,
    );
    await activeKernel.onResponseCycleEnd(
      deriveWorkspaceId(workspaceDir),
      "sess-keep",
    );
    const count = await runBrowserTool(
      { code: "return String((await browser.pages()).length)" },
      ctx as never,
    );
    expect(count).toBe("1");
  }, 60_000);

  test("sessions are isolated per session id", async () => {
    if (chromiumPath === null) return;
    const a = await runBrowserTool(
      {
        code: `browser = await Browser.connect()\npage = await browser.open(${JSON.stringify(fixtureUrl)})\nreturn 'A:' + (await page.snapshot()).text.includes('Browser Fixture')`,
      },
      ctxFor("sess-a") as never,
    );
    expect(a).toContain("A:true");
    await expect(
      runBrowserTool({ code: "return page.id" }, ctxFor("sess-b") as never),
    ).rejects.toThrow(/Start with: browser = await Browser.connect/);
  }, 60_000);

  test("strict mode violation carries scoping teaching", async () => {
    if (chromiumPath === null) return;
    await expect(
      runBrowserTool(
        { code: "await page.getByRole('button').click()" },
        ctxFor("sess-main") as never,
      ),
    ).rejects.toThrow(/Scope to a stable container/);
  }, 60_000);

  test("headless handoff raises ASK_HUMAN teaching", async () => {
    if (chromiumPath === null) return;
    await expect(
      runBrowserTool(
        { code: "await browser.handoff('login')" },
        ctxFor("sess-main") as never,
      ),
    ).rejects.toThrow(/cannot hand off in a headless session/);
  }, 60_000);

  test("invalid parameters are rejected with code-only guidance", async () => {
    await expect(
      runBrowserTool({ action: "open" }, ctxFor("sess-main") as never),
    ).rejects.toThrow(/only accepts `code`/);
  });

  test("navigation failure is reported instead of swallowed", async () => {
    if (chromiumPath === null) return;
    const missing = `file://${join(workspaceDir, "definitely-missing-qp-page.html")}`;
    await expect(
      runBrowserTool(
        {
          code: `browser = await Browser.connect(); await browser.open(${JSON.stringify(missing)})`,
        },
        ctxFor("sess-navfail") as never,
      ),
    ).rejects.toThrow(/open failed/);
  }, 60_000);

  test("navigation guard blocks metadata, foreign files, and odd schemes", async () => {
    if (chromiumPath === null) return;
    for (const url of [
      "http://169.254.169.254/latest/meta-data/",
      "http://[fe80::1]/",
      "file:///etc/hostname",
      "javascript:alert(1)",
    ]) {
      await expect(
        runBrowserTool(
          {
            code: `browser = await Browser.connect(); await browser.open(${JSON.stringify(url)})`,
          },
          ctxFor("sess-guard") as never,
        ),
      ).rejects.toThrow(/blocked/);
    }
    expect(isBlockedBrowserIp("100.100.100.200")).toBe(true);
    expect(isBlockedBrowserIp("192.168.1.1")).toBe(false);
    expect(isBlockedBrowserIp("::ffff:169.254.169.254")).toBe(true);
    expect(
      isBlockedBrowserUrlLiteral(
        `file://${join(workspaceDir, "a.html")}`,
        workspaceDir,
      ),
    ).toBe(false);
  }, 60_000);

  test("header references resolve host-side from dedicated env vars", async () => {
    if (chromiumPath === null) return;
    const server = createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        `<html><body><h1>AUTH:${req.headers.authorization ?? "none"}</h1></body></html>`,
      );
    });
    await new Promise<void>((resolvePromise) =>
      server.listen(0, "127.0.0.1", resolvePromise),
    );
    const address = server.address();
    const port =
      typeof address === "object" && address !== null ? address.port : 0;
    const prev = process.env["QWENPAW_BROWSER_HEADER_TESTSITE"];
    process.env["QWENPAW_BROWSER_HEADER_TESTSITE"] = "Bearer TESTTOKEN42";
    const freshKernel = new BrowserKernel({
      idleTtlSeconds: 600,
      sessionIdleTtlSeconds: 900,
      execTimeoutSeconds: 60,
    });
    try {
      const ctx = ctxFor("sess-headers", {}, workspaceDir, freshKernel);
      const text = await runBrowserTool(
        {
          code: `browser = await Browser.connect('auto', { headerRefs: { Authorization: 'testsite' } }); page = await browser.open('http://127.0.0.1:${port}/'); return (await page.snapshot()).text`,
        },
        ctx as never,
      );
      expect(text).toContain("AUTH:Bearer TESTTOKEN42");
    } finally {
      if (prev === undefined)
        delete process.env["QWENPAW_BROWSER_HEADER_TESTSITE"];
      else process.env["QWENPAW_BROWSER_HEADER_TESTSITE"] = prev;
      await freshKernel.dispose();
      server.close();
    }
  }, 60_000);

  test("navigation still works with the validation proxy disabled", async () => {
    if (chromiumPath === null) return;
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><body><h1>PROXY-OFF-OK</h1></body></html>");
    });
    await new Promise<void>((resolvePromise) =>
      server.listen(0, "127.0.0.1", resolvePromise),
    );
    const address = server.address();
    const port =
      typeof address === "object" && address !== null ? address.port : 0;
    const prev = process.env["QWENPAW_BROWSER_PROXY"];
    process.env["QWENPAW_BROWSER_PROXY"] = "off";
    const freshKernel = new BrowserKernel({
      idleTtlSeconds: 600,
      sessionIdleTtlSeconds: 900,
      execTimeoutSeconds: 60,
    });
    try {
      const ctx = ctxFor("sess-proxy-off", {}, workspaceDir, freshKernel);
      const text = await runBrowserTool(
        {
          code: `browser = await Browser.connect(); page = await browser.open('http://127.0.0.1:${port}/'); return (await page.snapshot()).text`,
        },
        ctx as never,
      );
      expect(text).toContain("PROXY-OFF-OK");
    } finally {
      if (prev === undefined) delete process.env["QWENPAW_BROWSER_PROXY"];
      else process.env["QWENPAW_BROWSER_PROXY"] = prev;
      await freshKernel.dispose();
      server.close();
    }
  }, 60_000);

  test("oversized stdout errors as output_too_large and relocates", async () => {
    if (chromiumPath === null) return;
    await expect(
      runBrowserTool(
        { code: "print('x'.repeat(2 * 1024 * 1024))" },
        ctxFor("sess-main") as never,
      ),
    ).rejects.toThrow(/output_too_large|Full output saved to/);
  }, 60_000);

  test("browser worker runs Chromium inside bubblewrap when configured", async () => {
    if (chromiumPath === null) return;
    const capability = probeSandboxSupport();
    if (!capability.supported) return;
    const dir = mkdtempSync(join(tmpdir(), "qp-browser-sbx-"));
    const secretDir = join(dir, "secret");
    mkdirSync(secretDir, { recursive: true });
    const secretFile = join(secretDir, "token.txt");
    writeFileSync(secretFile, "top-secret");
    const pagePath = join(dir, "page.html");
    writeFileSync(pagePath, "<h1>Sandboxed Fixture</h1>");
    const sandboxKernel = new BrowserKernel({
      idleTtlSeconds: 600,
      sessionIdleTtlSeconds: 900,
      execTimeoutSeconds: 120,
    });
    try {
      const sandbox = compileSandboxConfig({ workspaceDir: dir, secretDir });
      const ctx = ctxFor(
        "sess-sandbox",
        { sandboxConfig: sandbox },
        dir,
        sandboxKernel,
      );
      const text = await runBrowserTool(
        {
          code: `browser = await Browser.connect(); page = await browser.open(${JSON.stringify(`file://${pagePath}`)}); return (await page.snapshot()).text`,
        },
        ctx as never,
      );
      expect(text).toContain("Sandboxed Fixture");
      await expect(
        runBrowserTool(
          {
            code: `const fs = await import("node:fs"); return fs.readFileSync(${JSON.stringify(secretFile)}, "utf8")`,
          },
          ctx as never,
        ),
      ).rejects.toThrow(/ENOENT|EACCES|no such file/i);
    } finally {
      await sandboxKernel.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("browser kernel timeout and idle sweep", () => {
  test("exec past deadline resets the session and later calls get reset guidance", async () => {
    if (chromiumPath === null) return;
    const dir = mkdtempSync(join(tmpdir(), "qp-browser-timeout-"));
    const activeKernel = new BrowserKernel({
      idleTtlSeconds: 600,
      sessionIdleTtlSeconds: 900,
      execTimeoutSeconds: 2,
    });
    try {
      const ctx = {
        sessionId: "sess-timeout",
        workspaceDir: dir,
        workingDir: dir,
        browserKernel: activeKernel,
        browserExecutablePath: chromiumPath,
      };
      await expect(
        runBrowserTool(
          { code: "await new Promise((r) => setTimeout(r, 30000))" },
          ctx as never,
        ),
      ).rejects.toThrow(/resetting the browser session/);
      await expect(
        runBrowserTool({ code: "return page.id" }, ctx as never),
      ).rejects.toThrow(/Start with: browser = await Browser.connect/);
    } finally {
      await activeKernel.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("background sweep discards idle workers without another execute", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-browser-sweep-"));
    const activeKernel = new BrowserKernel(
      {
        idleTtlSeconds: 0.05,
        sessionIdleTtlSeconds: 0.05,
        execTimeoutSeconds: 20,
      },
      10,
    );
    try {
      await runBrowserTool({ code: "return 'ok'" }, {
        sessionId: "sess-sweep",
        workspaceDir: dir,
        workingDir: dir,
        browserKernel: activeKernel,
      } as never);
      expect(activeKernel.workerCount()).toBe(1);
      await Bun.sleep(120);
      expect(activeKernel.workerCount()).toBe(0);
    } finally {
      await activeKernel.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("worker crash resets the session and reports reset guidance", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-browser-crash-"));
    const activeKernel = new BrowserKernel({
      idleTtlSeconds: 60,
      sessionIdleTtlSeconds: 60,
      execTimeoutSeconds: 20,
    });
    try {
      const ctx = {
        sessionId: "sess-crash",
        workspaceDir: dir,
        workingDir: dir,
        browserKernel: activeKernel,
      };
      await expect(
        runBrowserTool(
          { code: "(await import('node:process')).default.exit(1)" },
          ctx as never,
        ),
      ).rejects.toThrow(/worker crashed and its session was reset/);
      await expect(
        runBrowserTool({ code: "return page.id" }, ctx as never),
      ).rejects.toThrow(/Start with: browser = await Browser.connect/);
    } finally {
      await activeKernel.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
