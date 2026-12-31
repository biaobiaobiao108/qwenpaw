// Single-page fetch via the vendored firecrawl-blood binary (`fcb`):
// one argv-spawned scrape per call, cloud fallback forced off. The
// binary itself refuses metadata/link-local targets (directly and
// after redirects) and non-http(s) schemes; URL prechecks here keep
// credentialed URLs out of the argv entirely.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import {
  ToolResultError,
  type Tool,
  type ToolContext,
} from "../../agentscope/toolkit.ts";
import { defineToolDescriptor } from "../../runtime/tool-registry.ts";
import { filterEnvForChild } from "../../utils/child-env.ts";
import {
  HeaderRefError,
  resolveHeaderRefs,
} from "../../browser/header-refs.ts";
import { DEFAULT_MAX_BYTES } from "./utils.ts";

const FCB_TIMEOUT_MS = 30_000;
const MAX_HEADERS = 8;
const MAX_HEADER_VALUE_BYTES = 1024;
const MAX_TAG_SELECTOR_CHARS = 512;
const MAX_CAPTURE_BYTES = 8 * 1024 * 1024;
const DEFAULT_FCB_PATH = "/usr/local/bin/fcb";
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const SCHEME_WITH_SLASHES_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const WEB_FETCH_FORMATS = ["markdown", "html", "links"] as const;
// `headers` values are supplied by the model itself, so the model
// already knows them; only their syntax is validated. Secrets the
// operator holds on the server side go through `header_refs`, whose
// values resolve host-side from QWENPAW_BROWSER_HEADER_<REF> and
// never enter model code or the transcript.

export type WebFetchFormat = (typeof WEB_FETCH_FORMATS)[number];

export interface WebFetchRequest {
  url: string;
  format: WebFetchFormat;
  includeTags?: string;
  excludeTags?: string;
  headers: Record<string, string>;
}

export function normalizeFetchUrl(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new ToolResultError("No `url` provided.");
  }
  let text = raw.trim();
  if (text.startsWith("//")) text = `https:${text}`;
  else if (!SCHEME_WITH_SLASHES_RE.test(text)) text = `https://${text}`;
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    throw new ToolResultError(`Invalid URL "${raw}".`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ToolResultError(
      `Only http and https URLs can be fetched, not "${parsed.protocol}//".`,
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new ToolResultError(
      "URL must not contain credentials. Send them with the `headers` parameter instead.",
    );
  }
  return parsed.href;
}

function optionalTagSelector(
  value: unknown,
  field: string,
): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new ToolResultError(`\`${field}\` must be a string.`);
  }
  const text = value.trim();
  if (text === "") return undefined;
  if (
    text.length > MAX_TAG_SELECTOR_CHARS ||
    text.includes("\0") ||
    text.includes("\n") ||
    text.includes("\r")
  ) {
    throw new ToolResultError(
      `\`${field}\` must be at most ${MAX_TAG_SELECTOR_CHARS} characters with no line breaks.`,
    );
  }
  return text;
}

function validateHeaders(value: unknown): Record<string, string> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new ToolResultError(
      "`headers` must be an object of name/value strings.",
    );
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > MAX_HEADERS) {
    throw new ToolResultError(
      `\`headers\` accepts at most ${MAX_HEADERS} entries.`,
    );
  }
  const headers: Record<string, string> = {};
  for (const [name, rawValue] of entries) {
    if (!HEADER_NAME_RE.test(name)) {
      throw new ToolResultError(`Invalid header name "${name}".`);
    }
    if (typeof rawValue !== "string") {
      throw new ToolResultError(`Header "${name}" value must be a string.`);
    }
    if (rawValue.length > MAX_HEADER_VALUE_BYTES || /[\0\r\n]/.test(rawValue)) {
      throw new ToolResultError(
        `Header "${name}" value must be at most ${MAX_HEADER_VALUE_BYTES} characters with no line breaks.`,
      );
    }
    headers[name] = rawValue;
  }
  return headers;
}

function validateHeaderRefs(
  value: unknown,
  env: NodeJS.ProcessEnv,
): Record<string, string> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new ToolResultError(
      "`header_refs` must be an object mapping header names to reference names.",
    );
  }
  const refs: Record<string, string> = {};
  for (const [name, ref] of Object.entries(value as Record<string, unknown>)) {
    if (typeof ref !== "string") {
      throw new ToolResultError(
        `Header reference for "${name}" must be a string.`,
      );
    }
    refs[name] = ref;
  }
  try {
    return resolveHeaderRefs(refs, env);
  } catch (err) {
    if (err instanceof HeaderRefError) {
      const hint =
        err.code === "not_configured"
          ? ` Set ${err.envKey} in the server environment first.`
          : "";
      throw new ToolResultError(`\`header_refs\`: ${err.message}.${hint}`);
    }
    throw err;
  }
}

function validateFormat(value: unknown): WebFetchFormat {
  if (value === undefined || value === null || value === "") return "markdown";
  if (
    typeof value !== "string" ||
    !(WEB_FETCH_FORMATS as readonly string[]).includes(value)
  ) {
    throw new ToolResultError(
      `\`format\` must be one of ${WEB_FETCH_FORMATS.join(", ")}.`,
    );
  }
  return value as WebFetchFormat;
}

export function parseWebFetchRequest(
  input: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): WebFetchRequest {
  return {
    url: normalizeFetchUrl(input["url"]),
    format: validateFormat(input["format"]),
    includeTags: optionalTagSelector(input["include_tags"], "include_tags"),
    excludeTags: optionalTagSelector(input["exclude_tags"], "exclude_tags"),
    // header_refs win over a same-named literal header.
    headers: {
      ...validateHeaders(input["headers"]),
      ...validateHeaderRefs(input["header_refs"], env),
    },
  };
}

export function buildFcbArgv(
  request: WebFetchRequest,
  fcbPath: string,
): string[] {
  // fcb accepts headers only via --header argv, so header values are
  // visible in /proc/<pid>/cmdline to same-uid processes for the
  // (<=30s) duration of the fetch. Literal headers are model-known
  // values; header_refs values are operator secrets, so this is the
  // one place a server-held secret rides argv — fcb offers no other
  // channel. User-Agent uses fcb's dedicated flag instead.
  const argv = [fcbPath, "scrape", request.url, "--format", request.format];
  if (request.includeTags !== undefined) {
    argv.push("--include-tags", request.includeTags);
  }
  if (request.excludeTags !== undefined) {
    argv.push("--exclude-tags", request.excludeTags);
  }
  for (const [name, value] of Object.entries(request.headers)) {
    if (name.toLowerCase() === "user-agent") {
      argv.push("--user-agent", value);
    } else {
      argv.push("--header", `${name}: ${value}`);
    }
  }
  return argv;
}

function findOnPath(name: string, env: NodeJS.ProcessEnv): string | null {
  if (name.includes("/")) return existsSync(name) ? name : null;
  for (const dir of (env["PATH"] ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function resolveFcbPath(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env["QWENPAW_FCB_PATH"]?.trim();
  const candidates = [
    configured !== undefined && configured !== "" ? configured : undefined,
    DEFAULT_FCB_PATH,
    "fcb",
  ];
  for (const candidate of candidates) {
    if (candidate === undefined) continue;
    const found = candidate.includes("/")
      ? existsSync(candidate)
        ? candidate
        : null
      : findOnPath(candidate, env);
    if (found !== null) return found;
  }
  throw new ToolResultError(
    "web fetch is unavailable: the `fcb` binary (firecrawl-blood) was not found. " +
      "Set QWENPAW_FCB_PATH to its path or install it at /usr/local/bin/fcb.",
  );
}

interface FcbEnvelope {
  success?: unknown;
  code?: unknown;
  error?: unknown;
  data?: Record<string, unknown>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function envelopeError(envelope: FcbEnvelope, fallback: string): string {
  const code = typeof envelope.code === "string" ? envelope.code : "";
  const error =
    typeof envelope.error === "string" && envelope.error !== ""
      ? envelope.error
      : fallback;
  return code === "" ? error : `${code}: ${error}`;
}

function metadataText(value: unknown): string | null {
  if (typeof value === "string" && value !== "") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

function extractBody(
  data: Record<string, unknown>,
  format: WebFetchFormat,
): string {
  if (format === "links") {
    const links = data["links"];
    if (!Array.isArray(links)) return "";
    return links
      .map((link) => (typeof link === "string" ? link : ""))
      .filter((link) => link !== "")
      .map((link) => `- ${link}`)
      .join("\n");
  }
  const field = format === "html" ? "html" : "markdown";
  const body = data[field];
  return typeof body === "string" ? body : "";
}

const EMPTY_BODY_NOTICE =
  "[web_fetch returned no readable content. This page may require JavaScript rendering; use the browser tool instead.]";

export function formatWebFetchResult(
  envelope: FcbEnvelope,
  request: WebFetchRequest,
): string {
  if (envelope.success !== true || asRecord(envelope.data) === null) {
    throw new ToolResultError(
      `web_fetch failed (${envelopeError(envelope, "unknown error")}). ` +
        "If this page needs JavaScript, use the browser tool instead.",
    );
  }
  const data = envelope.data as Record<string, unknown>;
  const metadata = asRecord(data["metadata"]) ?? {};
  const lines = [
    `URL: ${metadataText(metadata["url"]) ?? metadataText(metadata["sourceURL"]) ?? request.url}`,
  ];
  const title = metadataText(metadata["title"]);
  if (title !== null) lines.push(`Title: ${title}`);
  const status = metadataText(metadata["statusCode"]);
  if (status !== null) lines.push(`Status: ${status}`);
  const body = extractBody(data, request.format).trim();
  const emptyNotice =
    request.format === "links"
      ? "[No links found on this page.]"
      : EMPTY_BODY_NOTICE;
  lines.push("", body === "" ? emptyNotice : body);
  return capTextOutput(lines.join("\n"));
}

// Deliberately not truncateTextOutput: that helper's notice points at a
// saved file to continue reading, and web_fetch keeps no artifact.
function capTextOutput(text: string): string {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= DEFAULT_MAX_BYTES) return text;
  const notice =
    "\n\n[Output truncated. Fetch again with include_tags to narrow the page.]";
  const room = DEFAULT_MAX_BYTES - new TextEncoder().encode(notice).length;
  const head = new TextDecoder("utf-8", { fatal: false }).decode(
    bytes.slice(0, Math.max(0, room)),
  );
  return head + notice;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

interface FcbRunOutcome {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

async function runFcbDirect(
  argv: string[],
  ctx: ToolContext,
): Promise<FcbRunOutcome> {
  const env = filterEnvForChild(process.env);
  delete env["FIRECRAWL_API_KEY"];
  delete env["FIRECRAWL_API_URL"];
  delete env["FIRECRAWL_WEB_URL"];
  env["FIRECRAWL_CLOUD"] = "off";
  return await new Promise<FcbRunOutcome>((resolvePromise, reject) => {
    const child = spawn(argv[0] as string, argv.slice(1), {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    let settled = false;
    let timedOut = false;
    const stdoutParts: Buffer[] = [];
    let stdoutBytes = 0;
    const finish = (outcome: FcbRunOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", onAbort);
      resolvePromise(outcome);
    };
    const kill = () => {
      // Kill the whole process group: a wrapper script (or a helper
      // fcb spawns) would otherwise keep the stdout pipe open and
      // delay `close` long past the timeout/abort.
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // already gone
        }
      }
      child.stdout?.destroy();
    };
    const onAbort = () => kill();
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, FCB_TIMEOUT_MS);
    timer.unref?.();
    ctx.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= MAX_CAPTURE_BYTES) return;
      const room = MAX_CAPTURE_BYTES - stdoutBytes;
      const kept = chunk.length <= room ? chunk : chunk.subarray(0, room);
      stdoutParts.push(kept);
      stdoutBytes += kept.length;
    });
    child.stderr?.on("data", () => {
      // fcb reports failures as a JSON envelope on stdout; stderr is
      // only diagnostics and is not surfaced to the model.
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", onAbort);
      reject(err);
    });
    child.on("close", (code) => {
      finish({
        exitCode: code ?? -1,
        stdout: Buffer.concat(stdoutParts).toString("utf8"),
        stderr: "",
        timedOut,
      });
    });
  });
}

async function runFcb(
  argv: string[],
  ctx: ToolContext,
): Promise<FcbRunOutcome> {
  if (ctx.sandboxConfig === undefined || ctx.sandboxConfig === null) {
    return await runFcbDirect(argv, ctx);
  }
  if (!ctx.sandboxExecutor) {
    throw new ToolResultError(
      "Sandbox execution requested but no sandbox executor is configured",
    );
  }
  const cwd =
    ctx.workspaceDir ?? ctx.projectDirs?.[0] ?? ctx.workingDir ?? process.cwd();
  // createSandboxExecutor only forwards PATH from req.env into the
  // sandbox env, so the cloud-off pin rides in the command itself.
  const command = `FIRECRAWL_CLOUD=off FIRECRAWL_API_URL= FIRECRAWL_WEB_URL= ${argv.map(shellQuote).join(" ")}`;
  const result = await ctx.sandboxExecutor({
    command,
    cwd,
    timeoutSeconds: Math.ceil(FCB_TIMEOUT_MS / 1000),
    env: { PATH: process.env["PATH"] ?? "" },
  });
  if (result.sandboxViolation) {
    throw new ToolResultError(
      `Sandbox violation: ${result.sandboxViolation}\nCommand was blocked by sandbox security policy.`,
    );
  }
  return {
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    timedOut: result.timedOut ?? false,
  };
}

function parseEnvelope(stdout: string): FcbEnvelope | null {
  try {
    const parsed = JSON.parse(stdout) as unknown;
    const record = asRecord(parsed);
    return record === null ? null : (record as FcbEnvelope);
  } catch {
    return null;
  }
}

export async function webFetchTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<string> {
  ctx.signal?.throwIfAborted();
  const request = parseWebFetchRequest(input);
  const fcbPath = resolveFcbPath();
  const argv = buildFcbArgv(request, fcbPath);
  let outcome: FcbRunOutcome;
  try {
    outcome = await runFcb(argv, ctx);
  } catch (err) {
    if (err instanceof ToolResultError) throw err;
    throw new ToolResultError(
      `web_fetch failed to run fcb: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (outcome.timedOut) {
    throw new ToolResultError(
      `web_fetch timed out after ${FCB_TIMEOUT_MS} ms fetching ${request.url}. ` +
        "If this page needs JavaScript, use the browser tool instead.",
    );
  }
  const envelope = parseEnvelope(outcome.stdout);
  if (envelope === null) {
    const detail = outcome.stderr.trim().slice(0, 500);
    throw new ToolResultError(
      `web_fetch failed (exit ${outcome.exitCode})${detail === "" ? "" : `: ${detail}`}. ` +
        "If this page needs JavaScript, use the browser tool instead.",
    );
  }
  if (outcome.exitCode !== 0 && envelope.success !== true) {
    throw new ToolResultError(
      `web_fetch failed (${envelopeError(envelope, `exit ${outcome.exitCode}`)}). ` +
        "If this page needs JavaScript, use the browser tool instead.",
    );
  }
  return formatWebFetchResult(envelope, request);
}

export const webFetchToolDef: Tool = {
  name: "web_fetch",
  description:
    "Fetch one web page and return its main content as Markdown (or html/links). Fast, static fetch without JavaScript execution: pages that require scripts, login, or interaction will come back empty or failed, in which case use the browser tool. `headers` sends literal header values. `header_refs` maps header names to operator-configured secrets (resolved server-side from QWENPAW_BROWSER_HEADER_<REF>); use it for Authorization/Cookie values you were not given. Private and loopback addresses on your own network are allowed; cloud metadata addresses are always blocked.",
  parameters: {
    type: "object",
    properties: {
      url: { type: "string" },
      format: { type: "string", enum: [...WEB_FETCH_FORMATS] },
      include_tags: { type: "string" },
      exclude_tags: { type: "string" },
      headers: {
        type: "object",
        additionalProperties: { type: "string" },
      },
      header_refs: {
        type: "object",
        additionalProperties: { type: "string" },
      },
    },
    required: ["url"],
  },
  execute: webFetchTool,
};

defineToolDescriptor(webFetchTool, {
  name: "web_fetch",
  side_effect: "external",
  module: "server/src/agents/tools/web-fetch.ts",
  tool_type: "network",
  target_param: "url",
  policy_name: "Web Fetch",
  requires_sandbox: ["shell_exec"],
  async_execution: true,
  ui_description: "Fetch a web page as Markdown",
  ui_icon: "🌐",
});
