import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserError, classifyBrowserError } from "./errors.ts";
import {
  BrowserKernel,
  deriveWorkspaceId,
  relocateOverflowOutput,
  renderErrorText,
} from "./kernel.ts";
import { runBrowserTool } from "./tool.ts";
import { setPending, takePending } from "./handoff-signal.ts";
import { checkPendingGates } from "../loop/gates/runner.ts";
import { currentSessionId } from "../runtime/turn-context.ts";
import { StopAction } from "../loop/gates/base.ts";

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

describe("browser error taxonomy", () => {
  test("classifyBrowserError maps transport codes like Python", () => {
    expect(classifyBrowserError("bridge_disconnected")).toMatchObject({
      category: "REROUTE",
      suggestedAction: "reroute",
      cause: "timing",
    });
    expect(classifyBrowserError("bridge_request_timeout").category).toBe(
      "RETRYABLE",
    );
    expect(classifyBrowserError("browser_tab_occupied").category).toBe(
      "RETRYABLE",
    );
    expect(
      classifyBrowserError("browser_protocol_version_mismatch").cause,
    ).toBe("capability_unsupported");
    expect(classifyBrowserError("unknown").category).toBe("FATAL");
  });

  test("BrowserError renders suggested action, reason, example", () => {
    const err = new BrowserError({
      category: "RETRYABLE",
      cause: "locate_failed",
      suggestedAction: "Scope it.",
      reason: "two matches",
      example: 'page.getByRole("dialog")',
    });
    expect(err.disposition).toBe("RETRYABLE");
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

describe("browser handoff gate seam", () => {
  test("pending handoff terminates with Browser handoff reason", () => {
    setPending("sess-gate", { reason: "login needed" });
    const agent: Record<string, unknown> = { state: { context: [] } };
    const result = currentSessionId.run("sess-gate", () =>
      checkPendingGates(agent as never, {
        takeBrowserHandoff: (sid: string) => takePending(sid),
      }),
    );
    expect(result?.action).toBe(StopAction.Terminate);
    expect(result?.reason).toBe("Browser handoff: login needed");
    expect(takePending("sess-gate")).toBeNull();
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

  const ctxFor = (sessionId: string) => ({
    sessionId,
    workspaceDir,
    workingDir: workspaceDir,
    browserKernel: kernelFor(),
    browserExecutablePath: chromiumPath,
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

  test("sessions are isolated per session id", async () => {
    if (chromiumPath === null) return;
    const a = await runBrowserTool(
      {
        code: `browser = await Browser.connect()\npage = await browser.open(${JSON.stringify(fixtureUrl)})\nreturn 'A:' + (await page.snapshot()).text.includes('Browser Fixture')`,
      },
      ctxFor("sess-a") as never,
    );
    expect(a).toContain("A:true");
    // Session B has no browser/page in its namespace yet.
    await expect(
      runBrowserTool({ code: "return page.id" }, ctxFor("sess-b") as never),
    ).rejects.toThrow(/is not defined/);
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

  test("legacy params rejected", async () => {
    await expect(
      runBrowserTool({ action: "open" }, ctxFor("sess-main") as never),
    ).rejects.toThrow(/stable-track browser tool/);
  });

  test("oversized stdout errors as output_too_large and relocates", async () => {
    if (chromiumPath === null) return;
    await expect(
      runBrowserTool(
        { code: "print('x'.repeat(2 * 1024 * 1024))" },
        ctxFor("sess-main") as never,
      ),
    ).rejects.toThrow(/output_too_large|Full output saved to/);
  }, 60_000);
});

describe("browser kernel timeout", () => {
  test("exec past deadline discards worker with TIMEOUT teaching", async () => {
    if (chromiumPath === null) return;
    const dir = mkdtempSync(join(tmpdir(), "qp-browser-timeout-"));
    const kernel = new BrowserKernel({
      idleTtlSeconds: 600,
      sessionIdleTtlSeconds: 900,
      execTimeoutSeconds: 2,
    });
    try {
      const ctx = {
        sessionId: "sess-timeout",
        workspaceDir: dir,
        workingDir: dir,
        browserKernel: kernel,
        browserExecutablePath: chromiumPath,
      };
      await expect(
        runBrowserTool(
          { code: "await new Promise((r) => setTimeout(r, 30000))" },
          ctx as never,
        ),
      ).rejects.toThrow(/ran past the time limit/);
    } finally {
      await kernel.closeWorkspace(deriveWorkspaceId(dir));
      kernel.discardAllWorkersSync();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
