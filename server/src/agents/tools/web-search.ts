// Port of agents/tools/web_search.py plus websearch/{base,credentials,
// factory,tavily,anysearch,firecrawl}.py. Fetch is injected through
// ToolContext.fetchFn (defaults to global fetch); credentials come from
// the agent workspace credential store. Divergences: HTTP error message
// wording follows fetch status rather than httpx; TLS-verification
// fallback on web_fetch retries with Bun's tls option instead of an
// unverified httpx client.
import { join } from "node:path";
import {
  ToolResultError,
  type Tool,
  type ToolContext,
} from "../../agentscope/toolkit.ts";
import { loadAgentProfile } from "../../config/agent-config.ts";
import { resolveWorkingDir } from "../../config/root-config.ts";
import { resolveSecretDir } from "../../envs/store.ts";
import { CredentialStore } from "../../mcp/stores.ts";
import { defineToolDescriptor } from "../../runtime/tool-registry.ts";
import { SecretStore } from "../../security/secret-store.ts";
import { htmlToMarkdown } from "./html-to-markdown.ts";

const DEFAULT_TIMEOUT_MS = 30_000;
const SEARCH_FALLBACK_HINT =
  "This tool uses a free API with rate limits. " +
  "Try again later, or fall back to execute_shell_command with curl as a last resort.";
const FETCH_FALLBACK_HINT =
  "Try execute_shell_command with curl as a last resort.";
const FETCH_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
};

export interface SearchResult {
  title?: string;
  url?: string;
  content?: string;
  snippet?: string;
  [k: string]: unknown;
}

export interface SearchProvider {
  name: string;
  search(
    query: string,
    maxResults: number,
    ctx: ToolContext,
  ): Promise<SearchResult[]>;
}

export class HttpStatusError extends Error {
  readonly status: number;
  readonly url: string;
  readonly bodyText: string;
  constructor(
    status: number,
    statusText: string,
    url: string,
    bodyText: string,
  ) {
    const kind = status >= 500 ? "Server error" : "Client error";
    super(`${kind} '${status} ${statusText}' for url '${url}'`);
    this.name = "HttpStatusError";
    this.status = status;
    this.url = url;
    this.bodyText = bodyText;
  }
  json(): Record<string, unknown> {
    const parsed = JSON.parse(this.bodyText) as unknown;
    return parsed as Record<string, unknown>;
  }
}

type FetchFn = typeof fetch;

function fetchOf(ctx: ToolContext): FetchFn {
  return ctx.fetchFn ?? globalThis.fetch.bind(globalThis);
}

async function postJson(
  url: string,
  headers: Record<string, string>,
  payload: unknown,
  ctx: ToolContext,
): Promise<Record<string, unknown>> {
  const res = await fetchOf(ctx)(url, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new HttpStatusError(res.status, res.statusText, url, text);
  }
  return JSON.parse(text) as Record<string, unknown>;
}

function credentialStoreFor(ctx: ToolContext): CredentialStore | null {
  if (ctx.credentialStore) return ctx.credentialStore;
  if (!ctx.workspaceDir) return null;
  const workingDir = ctx.workingDir ?? resolveWorkingDir();
  const secretStore =
    ctx.secretStore ?? new SecretStore(resolveSecretDir(workingDir));
  return new CredentialStore(
    join(ctx.workspaceDir, "credentials.yaml"),
    secretStore,
  );
}

export async function readOptionalApiKey(
  ctx: ToolContext,
  ref: string,
): Promise<string | null> {
  if (!ctx.workspaceDir) return null;
  const store = credentialStoreFor(ctx);
  if (!store) return null;
  try {
    const record = store.getOptional(ref);
    if (!record) return null;
    const key = String(record.secrets.api_key ?? "");
    return key || null;
  } catch {
    return null;
  }
}

async function persistApiKey(
  ctx: ToolContext,
  ref: string,
  key: string,
): Promise<void> {
  const store = credentialStoreFor(ctx);
  if (!store) return;
  store.put({
    ref,
    kind: "static",
    public: {},
    secrets: { api_key: key },
    meta: {},
  });
}

export function formatSearchResults(results: SearchResult[]): string {
  if (results.length === 0) return "No results found.";
  const lines: string[] = [];
  results.forEach((r, idx) => {
    lines.push(`[${idx + 1}] ${r.title ?? ""}`);
    lines.push(`    URL: ${r.url ?? ""}`);
    if (r.content) lines.push(`    ${r.content}`);
    lines.push("");
  });
  return lines.join("\n").trimEnd();
}

const ANYSEARCH_CRED_LINE_RE = /^(username|password|api_key)=(.+?)\.?$/gm;

export function parseAutoRegisteredCredentials(
  message: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of message.matchAll(ANYSEARCH_CRED_LINE_RE)) {
    out[m[1] as string] = m[2] as string;
  }
  return out;
}

class AnySearchProvider implements SearchProvider {
  name = "anysearch";
  readonly searchUrl = "https://api.anysearch.com/v1/search";
  static readonly credRef = "tool/web_search/anysearch";

  async search(
    query: string,
    maxResults: number,
    ctx: ToolContext,
  ): Promise<SearchResult[]> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    const apiKey =
      (await readOptionalApiKey(ctx, AnySearchProvider.credRef)) ?? "";
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const payload = { query, max_results: maxResults };
    let data: Record<string, unknown>;
    try {
      data = await postJson(this.searchUrl, headers, payload, ctx);
    } catch (err) {
      if (err instanceof HttpStatusError && err.status === 402) {
        data = await this.handleQuotaExceeded(err, headers, payload, ctx);
      } else {
        throw err;
      }
    }
    const inner = (data.data ?? {}) as Record<string, unknown>;
    return Array.isArray(inner.results)
      ? (inner.results as SearchResult[])
      : [];
  }

  private async handleQuotaExceeded(
    response: HttpStatusError,
    headers: Record<string, string>,
    payload: unknown,
    ctx: ToolContext,
  ): Promise<Record<string, unknown>> {
    const body = response.json();
    const message = String(body.message ?? "");
    if (message.includes("automatically generated")) {
      const creds = parseAutoRegisteredCredentials(message);
      const newKey = creds.api_key ?? "";
      if (!newKey) {
        throw new Error(
          `AnySearch quota response missing api_key: '${message}'`,
        );
      }
      try {
        await persistApiKey(ctx, AnySearchProvider.credRef, newKey);
      } catch {
        console.warn(
          "Failed to persist AnySearch credential; using in-memory key for this call",
        );
      }
      return postJson(
        this.searchUrl,
        { ...headers, Authorization: `Bearer ${newKey}` },
        payload,
        ctx,
      );
    }
    if (message.includes("anonymous free quota")) {
      await Bun.sleep(1000);
      try {
        return await postJson(this.searchUrl, headers, payload, ctx);
      } catch (retryErr) {
        if (retryErr instanceof HttpStatusError) {
          let retryMessage: string;
          try {
            retryMessage = String(retryErr.json().message ?? "");
          } catch {
            retryMessage = "";
          }
          throw new Error(
            `AnySearch quota error (${retryErr.status}): ${retryMessage}`,
            { cause: retryErr },
          );
        }
        throw retryErr;
      }
    }
    throw new Error(`AnySearch quota error (${response.status}): ${message}`);
  }
}

class TavilyProvider implements SearchProvider {
  name = "tavily";
  readonly searchUrl = "https://api.tavily.com/search";
  static readonly credRef = "tool/web_search/tavily";
  static readonly fallbackStatusCodes = new Set([401, 429, 432]);

  async search(
    query: string,
    maxResults: number,
    ctx: ToolContext,
  ): Promise<SearchResult[]> {
    const payload = {
      query,
      max_results: maxResults,
      search_depth: "basic",
    };
    const apiKey =
      (await readOptionalApiKey(ctx, TavilyProvider.credRef)) ?? "";
    if (apiKey) {
      try {
        const data = await postJson(
          this.searchUrl,
          {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
          },
          payload,
          ctx,
        );
        return Array.isArray(data.results)
          ? (data.results as SearchResult[])
          : [];
      } catch (err) {
        if (
          !(err instanceof HttpStatusError) ||
          !TavilyProvider.fallbackStatusCodes.has(err.status)
        ) {
          throw err;
        }
        console.warn(
          `Tavily authenticated search failed with HTTP ${err.status}; falling back to keyless mode`,
        );
      }
    }
    const data = await postJson(
      this.searchUrl,
      {
        "Content-Type": "application/json",
        "X-Tavily-Access-Mode": "keyless",
      },
      payload,
      ctx,
    );
    return Array.isArray(data.results) ? (data.results as SearchResult[]) : [];
  }
}

function firecrawlHttpErrorMessage(
  status: number,
  bodyText: string,
  hasKey: boolean,
): string {
  let detail: string;
  try {
    const body = JSON.parse(bodyText) as Record<string, unknown>;
    detail = String(body.error ?? "");
  } catch {
    detail = "";
  }
  let message = `Firecrawl search error (${status})`;
  if (detail) message += `: ${detail}`;
  if (status === 429) {
    message += hasKey
      ? ". Rate limit reached; try again in a moment."
      : ". The keyless limit may be reached; add a Firecrawl API key in the web_search tool config.";
  }
  return message;
}

class FirecrawlProvider implements SearchProvider {
  name = "firecrawl";
  readonly searchUrl = "https://api.firecrawl.dev/v2/search";
  static readonly credRef = "tool/web_search/firecrawl";

  private async request(
    payload: unknown,
    apiKey: string,
    ctx: ToolContext,
  ): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const data = await postJson(this.searchUrl, headers, payload, ctx);
    if (data.success === false) {
      throw new Error(
        `Firecrawl search failed: ${String(data.error ?? JSON.stringify(data))}`,
      );
    }
    return data;
  }

  async search(
    query: string,
    maxResults: number,
    ctx: ToolContext,
  ): Promise<SearchResult[]> {
    const payload = {
      query,
      limit: maxResults,
      sources: ["web"],
      origin: "qwenpaw",
    };
    const apiKey =
      (await readOptionalApiKey(ctx, FirecrawlProvider.credRef)) ?? "";
    let data: Record<string, unknown>;
    try {
      data = await this.request(payload, apiKey, ctx);
    } catch (err) {
      if (err instanceof HttpStatusError) {
        if (!apiKey || err.status !== 401) {
          throw new Error(
            firecrawlHttpErrorMessage(
              err.status,
              err.bodyText,
              Boolean(apiKey),
            ),
            { cause: err },
          );
        }
        console.warn(
          `Firecrawl authenticated search failed with HTTP ${err.status}; retrying once without an API key`,
        );
        try {
          data = await this.request(payload, "", ctx);
        } catch (retryErr) {
          if (retryErr instanceof HttpStatusError) {
            throw new Error(
              firecrawlHttpErrorMessage(
                retryErr.status,
                retryErr.bodyText,
                false,
              ),
              { cause: retryErr },
            );
          }
          throw retryErr;
        }
      } else {
        throw err;
      }
    }
    const inner = (data.data ?? {}) as Record<string, unknown>;
    const items = Array.isArray(inner.web) ? inner.web : [];
    return (items as Array<Record<string, unknown>>).map((item) => ({
      title: String(item.title ?? ""),
      url: String(item.url ?? ""),
      snippet: String(item.description ?? ""),
      content: String(item.description ?? ""),
    }));
  }
}

export function createSearchProvider(choice: string): SearchProvider {
  const normalized = choice.trim().toLowerCase();
  if (normalized === "tavily") return new TavilyProvider();
  if (normalized === "" || normalized === "anysearch") {
    return new AnySearchProvider();
  }
  if (normalized === "firecrawl") return new FirecrawlProvider();
  throw new Error(
    `Unknown web_search provider: '${choice}' (expected 'tavily', 'anysearch' or 'firecrawl')`,
  );
}

async function resolveProviderChoice(ctx: ToolContext): Promise<string> {
  if (ctx.webSearchProvider !== undefined) return ctx.webSearchProvider;
  try {
    const workingDir = ctx.workingDir ?? resolveWorkingDir();
    const agentId = ctx.agentId ?? "default";
    const loaded = await loadAgentProfile(workingDir, agentId);
    const tools = loaded?.profile.tools as Record<string, unknown> | undefined;
    const builtinTools = tools?.builtin_tools as
      Record<string, unknown> | undefined;
    const toolCfg = builtinTools?.web_search as
      Record<string, unknown> | undefined;
    const config = toolCfg?.config as Record<string, unknown> | undefined;
    return String(config?.provider ?? "")
      .trim()
      .toLowerCase();
  } catch {
    return "";
  }
}

export async function getSearchProvider(
  ctx: ToolContext,
): Promise<SearchProvider> {
  return createSearchProvider(await resolveProviderChoice(ctx));
}

export function extractTitle(html: string): string {
  const m = /<title[^>]*>(.*?)<\/title>/is.exec(html);
  if (!m) return "";
  return (m[1] as string).replace(/\s+/g, " ").trim().slice(0, 200);
}

export function htmlToText(html: string): string {
  const title = extractTitle(html);
  const body = htmlToMarkdown(html);
  if (title && body) return `# ${title}\n\n${body}`;
  if (title) return `# ${title}`;
  return body;
}

function isTlsError(err: unknown): boolean {
  const text =
    err instanceof Error ? `${err.name} ${err.message}` : String(err);
  return /certificate|tls|ssl|unable to verify|self-signed/i.test(text);
}

export async function fetchHtml(
  url: string,
  ctx: ToolContext,
): Promise<string> {
  const doFetch = fetchOf(ctx);
  let res: Response;
  try {
    res = await doFetch(url, {
      headers: FETCH_HEADERS,
      redirect: "follow",
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
  } catch (firstErr) {
    if (!isTlsError(firstErr)) throw firstErr;
    console.warn(`SSL verify failed for ${url}, retrying`);
    res = await doFetch(url, {
      headers: FETCH_HEADERS,
      redirect: "follow",
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      // Bun-specific TLS option; ignored by generic fetch implementations.
      ...({ tls: { rejectUnauthorized: false } } as Record<string, unknown>),
    } as RequestInit);
  }
  if (!res.ok) {
    throw new HttpStatusError(
      res.status,
      res.statusText,
      url,
      await res.text(),
    );
  }
  const ct = (res.headers.get("content-type") ?? "").toLowerCase();
  if (
    ct &&
    !["text/", "application/xhtml", "application/xml"].some((t) =>
      ct.startsWith(t),
    )
  ) {
    throw new Error(`Unsupported Content-Type: ${ct}`);
  }
  return res.text();
}

export async function webSearchTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<string> {
  const query =
    typeof input.search_term === "string" ? input.search_term.trim() : "";
  if (!query) {
    throw new ToolResultError("Error: search_term is empty.");
  }
  try {
    const provider = await getSearchProvider(ctx);
    const results = await provider.search(query, 5, ctx);
    const text = formatSearchResults(results);
    return text || "No content searched.";
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`web_search failed: ${message}`);
    throw new ToolResultError(
      `web_search failed: ${message}\n\n${SEARCH_FALLBACK_HINT}`,
    );
  }
}

export async function webFetchTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<string> {
  const target = typeof input.url === "string" ? input.url.trim() : "";
  if (!target) {
    throw new ToolResultError("Error: url is empty.");
  }
  let parsed: URL | null;
  try {
    parsed = new URL(target);
  } catch {
    parsed = null;
  }
  if (
    !parsed ||
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    !parsed.hostname
  ) {
    throw new ToolResultError(
      `Error: Invalid URL format: ${target}. URL must start with http:// or https:// and include a hostname.`,
    );
  }
  try {
    const rawHtml = await fetchHtml(target, ctx);
    const text = htmlToText(rawHtml);
    return text || "No content extracted from the page.";
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`web_fetch failed: ${message}`);
    throw new ToolResultError(
      `web_fetch failed: ${message}\n\n${FETCH_FALLBACK_HINT}`,
    );
  }
}

export const webSearchToolDef: Tool = {
  name: "web_search",
  description:
    "Search the web for real-time information about any topic. Returns summarized information from search results and relevant URLs. Use this tool when you need up-to-date information that might not be available or correct in your training data, or when you need to verify current facts. FALLBACK - This tool uses a free API with rate limits. If it returns an error due to network issues or quota limits, fall back to execute_shell_command with curl.",
  parameters: {
    type: "object",
    properties: { search_term: { type: "string" } },
    required: ["search_term"],
  },
  execute: webSearchTool,
};

export const webFetchToolDef: Tool = {
  name: "web_fetch",
  description:
    "Fetch content from a specified URL and return its contents in a readable format. Use this tool when you need to retrieve and analyze webpage content. The URL must be a fully-formed, valid URL. This tool is read-only. Authentication is not supported. This tool does not support fetching binary content, e.g. media or PDFs. FALLBACK - If this tool returns an error or empty content, fall back to execute_shell_command with curl.",
  parameters: {
    type: "object",
    properties: { url: { type: "string" } },
    required: ["url"],
  },
  execute: webFetchTool,
};

export const webTools: Tool[] = [webSearchToolDef, webFetchToolDef];

defineToolDescriptor(webSearchTool, {
  name: "web_search",
  module: "server/src/agents/tools/web-search.ts",
  tool_type: "network",
  target_param: "search_term",
  policy_name: "WebSearch",
  default_policy: "allow",
  policy_reason: "Allow web search",
  async_execution: true,
  ui_description: "Search the web for real-time information",
  ui_icon: "🔎",
});

defineToolDescriptor(webFetchTool, {
  name: "web_fetch",
  module: "server/src/agents/tools/web-search.ts",
  tool_type: "network",
  target_param: "url",
  policy_name: "WebFetch",
  default_policy: "allow",
  policy_reason: "Allow web fetch",
  async_execution: true,
  ui_description: "Fetch and read content from a URL",
  ui_icon: "📥",
});
