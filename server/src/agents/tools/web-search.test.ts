import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolResultError, type ToolContext } from "../../agentscope/toolkit.ts";
import { SecretStore } from "../../security/secret-store.ts";
import { CredentialStore } from "../../mcp/stores.ts";
import { htmlToMarkdown } from "./html-to-markdown.ts";
import {
  createSearchProvider,
  formatSearchResults,
  parseAutoRegisteredCredentials,
  webFetchTool,
  webSearchTool,
} from "./web-search.ts";

describe("htmlToMarkdown (Python cross-checked cases)", () => {
  test("blocks, inline, links, lists, tables, pre", () => {
    expect(htmlToMarkdown("<p>Hello <b>world</b>!</p>")).toBe(
      "Hello **world**!",
    );
    expect(htmlToMarkdown("<h1>Title</h1><p>Para</p>")).toBe("# Title\n\nPara");
    expect(
      htmlToMarkdown('<p><a href="https://example.com/a b(c)">x</a></p>'),
    ).toBe("[x](https://example.com/a%20b\\(c\\))");
    expect(htmlToMarkdown("<ul><li>one</li><li>two</li></ul>")).toBe(
      "* one\n* two",
    );
    expect(htmlToMarkdown('<ol start="3"><li>third</li></ol>')).toBe(
      "3. third",
    );
    expect(htmlToMarkdown("<pre>code\nline</pre>")).toBe(
      "```\ncode\nline\n```",
    );
    expect(htmlToMarkdown("<table><tr><td>1</td><td>2</td></tr></table>")).toBe(
      "| 1 | 2 |",
    );
    expect(htmlToMarkdown("<script>skip()</script><p>real</p>")).toBe("real");
    expect(htmlToMarkdown("text &amp; &#65;")).toBe("text & A");
  });
});

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface CapturedCall {
  url: string;
  init: RequestInit | undefined;
}

function fakeFetch(
  handler: (url: string, init: RequestInit | undefined) => Response,
): { fetchFn: typeof fetch; calls: CapturedCall[] } {
  const calls: CapturedCall[] = [];
  const fetchFn = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    calls.push({ url, init });
    return handler(url, init);
  }) as typeof fetch;
  return { fetchFn, calls };
}

let dir: string;
let credentialStore: CredentialStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-websearch-"));
  credentialStore = new CredentialStore(
    join(dir, "credentials.yaml"),
    new SecretStore(join(dir, "secrets")),
  );
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("formatSearchResults", () => {
  test("matches Python formatting", () => {
    expect(formatSearchResults([])).toBe("No results found.");
    expect(
      formatSearchResults([
        { title: "T1", url: "https://a", content: "snippet" },
        { title: "T2", url: "https://b" },
      ]),
    ).toBe(
      "[1] T1\n    URL: https://a\n    snippet\n\n[2] T2\n    URL: https://b",
    );
  });
});

describe("provider selection", () => {
  test("unknown provider raises like Python", () => {
    expect(() => createSearchProvider("nope")).toThrow(
      "Unknown web_search provider: 'nope'",
    );
    expect(createSearchProvider("").name).toBe("anysearch");
    expect(createSearchProvider("TAVILY").name).toBe("tavily");
    expect(createSearchProvider("firecrawl").name).toBe("firecrawl");
  });
});

describe("web_search tool", () => {
  test("empty term is an error result", async () => {
    try {
      await webSearchTool({ search_term: "  " }, {});
      throw new Error("expected throw");
    } catch (err) {
      expect(err).toBeInstanceOf(ToolResultError);
      expect((err as Error).message).toBe("Error: search_term is empty.");
    }
  });

  test("anysearch default posts query and formats results", async () => {
    const { fetchFn, calls } = fakeFetch(() =>
      jsonResponse(200, {
        data: { results: [{ title: "T", url: "https://u", content: "C" }] },
      }),
    );
    const ctx: ToolContext = {
      workspaceDir: dir,
      credentialStore,
      fetchFn,
      webSearchProvider: "anysearch",
    };
    const text = await webSearchTool({ search_term: "hello" }, ctx);
    expect(text).toBe("[1] T\n    URL: https://u\n    C");
    expect(calls[0]?.url).toBe("https://api.anysearch.com/v1/search");
    const body = JSON.parse(String(calls[0]?.init?.body)) as Record<
      string,
      unknown
    >;
    expect(body.query).toBe("hello");
    expect(body.max_results).toBe(5);
  });

  test("anysearch 402 auto-registration persists key and retries", async () => {
    let attempt = 0;
    const { fetchFn } = fakeFetch(() => {
      attempt += 1;
      if (attempt === 1) {
        return jsonResponse(402, {
          message:
            "quota...\nautomatically generated\nusername=as_auto_X\npassword=pw\napi_key=as_sk_new.",
        });
      }
      return jsonResponse(200, { data: { results: [] } });
    });
    const ctx: ToolContext = {
      workspaceDir: dir,
      credentialStore,
      fetchFn,
      webSearchProvider: "anysearch",
    };
    const text = await webSearchTool({ search_term: "q" }, ctx);
    expect(text).toBe("No results found.");
    expect(
      credentialStore.get("tool/web_search/anysearch").secrets.api_key,
    ).toBe("as_sk_new");
    expect(parseAutoRegisteredCredentials("api_key=abc.")).toEqual({
      api_key: "abc",
    });
  });

  test("tavily falls back to keyless on 401 with a stored key", async () => {
    credentialStore.put({
      ref: "tool/web_search/tavily",
      kind: "static",
      public: {},
      secrets: { api_key: "bad-key" },
      meta: {},
    });
    const ages: Array<Record<string, string> | undefined> = [];
    const { fetchFn } = fakeFetch((_url, init) => {
      ages.push(init?.headers as Record<string, string> | undefined);
      if (ages.length === 1) return jsonResponse(401, { error: "nope" });
      return jsonResponse(200, { results: [{ title: "K", url: "https://k" }] });
    });
    const ctx: ToolContext = {
      workspaceDir: dir,
      credentialStore,
      fetchFn,
      webSearchProvider: "tavily",
    };
    const text = await webSearchTool({ search_term: "q" }, ctx);
    expect(text).toContain("[1] K");
    expect(ages[1]?.["X-Tavily-Access-Mode"]).toBe("keyless");
  });

  test("firecrawl maps web items and explains 429 without key", async () => {
    const ok = fakeFetch(() =>
      jsonResponse(200, {
        success: true,
        data: { web: [{ title: "F", url: "https://f", description: "D" }] },
      }),
    );
    const ctx: ToolContext = {
      workspaceDir: dir,
      credentialStore,
      fetchFn: ok.fetchFn,
      webSearchProvider: "firecrawl",
    };
    expect(await webSearchTool({ search_term: "q" }, ctx)).toBe(
      "[1] F\n    URL: https://f\n    D",
    );

    const limited = fakeFetch(() => jsonResponse(429, { error: "slow down" }));
    const ctx2: ToolContext = { ...ctx, fetchFn: limited.fetchFn };
    try {
      await webSearchTool({ search_term: "q" }, ctx2);
      throw new Error("expected throw");
    } catch (err) {
      expect((err as Error).message).toContain(
        "Firecrawl search error (429): slow down. The keyless limit may be reached;",
      );
      expect((err as Error).message).toContain("web_search failed:");
    }
  });
});

describe("web_fetch tool", () => {
  test("validates URL and empty input", async () => {
    await expect(webFetchTool({ url: "" }, {})).rejects.toThrow(
      "Error: url is empty.",
    );
    await expect(webFetchTool({ url: "ftp://x.test/f" }, {})).rejects.toThrow(
      "Error: Invalid URL format: ftp://x.test/f.",
    );
    await expect(webFetchTool({ url: "not a url" }, {})).rejects.toThrow(
      "Error: Invalid URL format: not a url.",
    );
  });

  test("fetches html, prepends title, converts to markdown", async () => {
    const { fetchFn } = fakeFetch(
      () =>
        new Response(
          "<html><head><title>My Page</title></head><body><p>Hello <b>there</b></p></body></html>",
          { status: 200, headers: { "content-type": "text/html" } },
        ),
    );
    const text = await webFetchTool(
      { url: "https://example.com/page" },
      { fetchFn },
    );
    expect(text).toBe("# My Page\n\nHello **there**");
  });

  test("unsupported content type and HTTP errors carry the fallback hint", async () => {
    const bin = fakeFetch(
      () =>
        new Response("bytes", {
          status: 200,
          headers: { "content-type": "application/pdf" },
        }),
    );
    await expect(
      webFetchTool({ url: "https://x.test/f.pdf" }, { fetchFn: bin.fetchFn }),
    ).rejects.toThrow(
      "web_fetch failed: Unsupported Content-Type: application/pdf",
    );
    const missing = fakeFetch(() => new Response("no", { status: 404 }));
    try {
      await webFetchTool(
        { url: "https://x.test/none" },
        { fetchFn: missing.fetchFn },
      );
      throw new Error("expected throw");
    } catch (err) {
      expect((err as Error).message).toContain(
        "Try execute_shell_command with curl as a last resort.",
      );
    }
  });
});
