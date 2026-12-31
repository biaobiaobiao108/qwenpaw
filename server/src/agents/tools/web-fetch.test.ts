import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildFcbArgv,
  formatWebFetchResult,
  normalizeFetchUrl,
  parseWebFetchRequest,
  resolveFcbPath,
  webFetchTool,
} from "./web-fetch.ts";

const FAKE_FCB = `#!/bin/sh
printf '%s\\n' "$@" > "$FAKE_FCB_ARGV"
printf 'CLOUD=%s KEY=%s\\n' "$FIRECRAWL_CLOUD" "\${FIRECRAWL_API_KEY:-unset}" >> "$FAKE_FCB_ARGV"
case " $* " in
  *"fail.example"*)
    printf '{"success":false,"url":"https://fail.example/","code":"FETCH_FAILED","error":"boom"}'
    exit 1
    ;;
  *"empty.example"*)
    printf '{"success":true,"data":{"markdown":"","metadata":{"title":"Empty","url":"https://empty.example/","statusCode":200}}}'
    exit 0
    ;;
  *"big.example"*)
    python3 -c "import json,sys; print(json.dumps({'success':True,'data':{'markdown':'x'*60000,'metadata':{'title':'Big','url':'https://big.example/','statusCode':200}}}))"
    exit 0
    ;;
esac
printf '{"success":true,"data":{"markdown":"# Hello body","links":["https://example.com/a"],"html":"<h1>Hello</h1>","metadata":{"title":"Example","url":"https://example.com/","statusCode":200}}}'
`;

let dir: string;
let fakeFcb: string;
let argvFile: string;

function withFcbEnv<T>(fn: () => Promise<T> | T): Promise<T> {
  const prevPath = process.env["QWENPAW_FCB_PATH"];
  const prevArgv = process.env["FAKE_FCB_ARGV"];
  const prevKey = process.env["FIRECRAWL_API_KEY"];
  process.env["QWENPAW_FCB_PATH"] = fakeFcb;
  process.env["FAKE_FCB_ARGV"] = argvFile;
  process.env["FIRECRAWL_API_KEY"] = "should-not-leak";
  const restore = () => {
    if (prevPath === undefined) delete process.env["QWENPAW_FCB_PATH"];
    else process.env["QWENPAW_FCB_PATH"] = prevPath;
    if (prevArgv === undefined) delete process.env["FAKE_FCB_ARGV"];
    else process.env["FAKE_FCB_ARGV"] = prevArgv;
    if (prevKey === undefined) delete process.env["FIRECRAWL_API_KEY"];
    else process.env["FIRECRAWL_API_KEY"] = prevKey;
  };
  try {
    const result = fn();
    if (result instanceof Promise) return result.finally(restore);
    restore();
    return Promise.resolve(result);
  } catch (err) {
    restore();
    throw err;
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-web-fetch-"));
  fakeFcb = join(dir, "fcb");
  argvFile = join(dir, "argv.txt");
  writeFileSync(fakeFcb, FAKE_FCB);
  chmodSync(fakeFcb, 0o755);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("normalizeFetchUrl", () => {
  test("adds https to bare hosts and protocol-relative URLs", () => {
    expect(normalizeFetchUrl("example.com/path")).toBe(
      "https://example.com/path",
    );
    expect(normalizeFetchUrl("//example.com/a")).toBe("https://example.com/a");
    expect(normalizeFetchUrl("http://127.0.0.1:8080/x")).toBe(
      "http://127.0.0.1:8080/x",
    );
  });

  test("rejects non-http schemes and credentialed URLs", () => {
    expect(() => normalizeFetchUrl("file:///etc/passwd")).toThrow(
      "Only http and https",
    );
    expect(() => normalizeFetchUrl("gopher://example.com/")).toThrow(
      "Only http and https",
    );
    expect(() => normalizeFetchUrl("https://user:pass@example.com/")).toThrow(
      "must not contain credentials",
    );
    expect(() => normalizeFetchUrl("")).toThrow("No `url` provided");
    expect(() => normalizeFetchUrl(undefined)).toThrow("No `url` provided");
  });
});

describe("parseWebFetchRequest", () => {
  test("defaults format to markdown and trims tags", () => {
    const req = parseWebFetchRequest({
      url: "example.com",
      include_tags: " article ",
      headers: { "Accept-Language": "en" },
    });
    expect(req).toEqual({
      url: "https://example.com/",
      format: "markdown",
      includeTags: "article",
      excludeTags: undefined,
      headers: { "Accept-Language": "en" },
    });
  });

  test("rejects bad format, headers, and oversized tags", () => {
    expect(() =>
      parseWebFetchRequest({ url: "example.com", format: "pdf" }),
    ).toThrow("`format` must be one of");
    expect(() =>
      parseWebFetchRequest({
        url: "example.com",
        headers: { "Bad Name": "x" },
      }),
    ).toThrow('Invalid header name "Bad Name"');
    expect(() =>
      parseWebFetchRequest({
        url: "example.com",
        headers: { "Accept-Language": "a\nb" },
      }),
    ).toThrow('Header "Accept-Language" value');
    expect(() =>
      parseWebFetchRequest({
        url: "example.com",
        include_tags: "x".repeat(513),
      }),
    ).toThrow("at most 512 characters");
  });

  test("accepts credential header names with literal values", () => {
    const req = parseWebFetchRequest({
      url: "example.com",
      headers: { Authorization: "Bearer token", Cookie: "session=abc" },
    });
    expect(req.headers).toEqual({
      Authorization: "Bearer token",
      Cookie: "session=abc",
    });
  });

  test("resolves header_refs host-side and overrides literal headers", () => {
    const env = { QWENPAW_BROWSER_HEADER_MYSITE: "Bearer secret-token" };
    const req = parseWebFetchRequest(
      {
        url: "example.com",
        headers: { Authorization: "placeholder" },
        header_refs: { Authorization: "mysite" },
      },
      env,
    );
    expect(req.headers).toEqual({ Authorization: "Bearer secret-token" });
  });

  test("header_refs rejects unconfigured and malformed references", () => {
    expect(() =>
      parseWebFetchRequest(
        { url: "example.com", header_refs: { Authorization: "missing" } },
        {},
      ),
    ).toThrow(/QWENPAW_BROWSER_HEADER_MISSING/);
    expect(() =>
      parseWebFetchRequest(
        { url: "example.com", header_refs: { Authorization: "bad ref!" } },
        {},
      ),
    ).toThrow(/invalid header reference/);
    expect(() =>
      parseWebFetchRequest(
        { url: "example.com", header_refs: { "Bad Name": "mysite" } },
        { QWENPAW_BROWSER_HEADER_MYSITE: "x" },
      ),
    ).toThrow(/invalid header name/);
  });
});

describe("buildFcbArgv", () => {
  test("builds scrape argv with tags and headers, no cloud or tls flags", () => {
    const argv = buildFcbArgv(
      {
        url: "https://example.com/",
        format: "links",
        includeTags: "article",
        excludeTags: "nav",
        headers: { "Accept-Language": "en", "User-Agent": "probe/1" },
      },
      "/usr/local/bin/fcb",
    );
    expect(argv).toEqual([
      "/usr/local/bin/fcb",
      "scrape",
      "https://example.com/",
      "--format",
      "links",
      "--include-tags",
      "article",
      "--exclude-tags",
      "nav",
      "--header",
      "Accept-Language: en",
      "--user-agent",
      "probe/1",
    ]);
  });
});

describe("resolveFcbPath", () => {
  test("missing binary raises a ToolResultError naming QWENPAW_FCB_PATH", () => {
    expect(() =>
      resolveFcbPath({
        QWENPAW_FCB_PATH: join(dir, "nope"),
        PATH: join(dir, "empty-bin"),
      }),
    ).toThrow("QWENPAW_FCB_PATH");
  });

  test("env override wins over the default path", () => {
    expect(resolveFcbPath({ QWENPAW_FCB_PATH: fakeFcb, PATH: "" })).toBe(
      fakeFcb,
    );
  });
});

describe("formatWebFetchResult", () => {
  const req = parseWebFetchRequest({ url: "example.com" });

  test("formats header lines plus markdown body", () => {
    const text = formatWebFetchResult(
      {
        success: true,
        data: {
          markdown: "# Hello\n\nbody",
          metadata: {
            title: "Example",
            url: "https://example.com/",
            statusCode: 200,
          },
        },
      },
      req,
    );
    expect(text).toBe(
      "URL: https://example.com/\nTitle: Example\nStatus: 200\n\n# Hello\n\nbody",
    );
  });

  test("failed envelope throws with the browser hint", () => {
    expect(() =>
      formatWebFetchResult(
        { success: false, code: "BLOCKED_TARGET", error: "no" },
        req,
      ),
    ).toThrow("BLOCKED_TARGET: no");
  });
});

describe("webFetchTool", () => {
  test("runs fcb directly with cloud off and no leaked API key", async () => {
    await withFcbEnv(async () => {
      const text = await webFetchTool(
        { url: "example.com" },
        { workingDir: dir },
      );
      expect(text).toContain("URL: https://example.com/");
      expect(text).toContain("# Hello body");
      const argvLog = readFileSync(argvFile, "utf8");
      expect(argvLog).toContain("scrape");
      expect(argvLog).toContain("--format");
      expect(argvLog).toContain("markdown");
      expect(argvLog).toContain("CLOUD=off KEY=unset");
      expect(argvLog).not.toContain("--public-only");
      expect(argvLog).not.toContain("should-not-leak");
    });
  });

  test("failure envelope maps code and hints at browser", async () => {
    await withFcbEnv(async () => {
      await expect(
        webFetchTool({ url: "https://fail.example/" }, { workingDir: dir }),
      ).rejects.toThrow("FETCH_FAILED: boom");
      await expect(
        webFetchTool({ url: "https://fail.example/" }, { workingDir: dir }),
      ).rejects.toThrow("browser tool");
    });
  });

  test("empty markdown yields the JS-rendering notice", async () => {
    await withFcbEnv(async () => {
      const text = await webFetchTool(
        { url: "https://empty.example/" },
        { workingDir: dir },
      );
      expect(text).toContain("no readable content");
      expect(text).toContain("browser tool");
    });
  });

  test("oversized output is capped at 50 KB with a narrowing hint", async () => {
    await withFcbEnv(async () => {
      const text = await webFetchTool(
        { url: "https://big.example/" },
        { workingDir: dir },
      );
      expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(51_200);
      expect(text).toContain("[Output truncated.");
      expect(text).toContain("include_tags");
    });
  });

  test("sandbox seam: argv is quoted into one command, cloud pinned in-command", async () => {
    await withFcbEnv(async () => {
      const seen: string[] = [];
      const text = await webFetchTool(
        {
          url: "https://example.com/a'b?x=1&y=2",
          headers: { "Accept-Language": "a'b; rm -rf /" },
        },
        {
          workingDir: dir,
          workspaceDir: dir,
          sandboxConfig: {},
          sandboxExecutor: async (req) => {
            seen.push(req.command);
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                success: true,
                data: {
                  markdown: "sandboxed",
                  metadata: {
                    url: "https://example.com/",
                    title: "T",
                    statusCode: 200,
                  },
                },
              }),
              stderr: "",
            };
          },
        },
      );
      expect(text).toContain("sandboxed");
      expect(seen).toHaveLength(1);
      expect(seen[0]).toContain("FIRECRAWL_CLOUD=off");
      expect(seen[0]).toContain("'https://example.com/a'\\''b?x=1&y=2'");
      expect(seen[0]).toContain("Accept-Language: a'\\''b; rm -rf /");
    });
  });

  test("sandbox requested without executor fails closed", async () => {
    await withFcbEnv(async () => {
      await expect(
        webFetchTool(
          { url: "example.com" },
          { workingDir: dir, sandboxConfig: {} },
        ),
      ).rejects.toThrow("no sandbox executor is configured");
    });
  });

  test("abort kills the process group instead of waiting out grandchildren", async () => {
    const sleeper = join(dir, "fcb-sleeper");
    writeFileSync(sleeper, "#!/bin/sh\nsleep 30\n");
    chmodSync(sleeper, 0o755);
    const prev = process.env["QWENPAW_FCB_PATH"];
    process.env["QWENPAW_FCB_PATH"] = sleeper;
    const controller = new AbortController();
    try {
      const started = Date.now();
      const pending = webFetchTool({ url: "https://example.com/" }, {
        signal: controller.signal,
      } as never);
      setTimeout(() => controller.abort(), 150);
      await expect(pending).rejects.toThrow(/exit -1/);
      expect(Date.now() - started).toBeLessThan(5000);
    } finally {
      if (prev === undefined) delete process.env["QWENPAW_FCB_PATH"];
      else process.env["QWENPAW_FCB_PATH"] = prev;
    }
  });
});
