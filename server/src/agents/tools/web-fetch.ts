// Single-page fetch via the vendored firecrawl-blood binary (`fcb`):
// one argv-spawned scrape per call, cloud fallback forced off. The
// binary itself refuses metadata/link-local targets (directly and
// after redirects) and non-http(s) schemes; URL prechecks here keep
// credentialed URLs out of the argv entirely.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { isIP } from "node:net";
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
import { DEFAULT_MAX_BYTES, unknownParameterError } from "./utils.ts";
import {
  egressFirewallActive,
  resolveChildIdentity,
} from "../../runtime/child-identity.ts";

const FCB_TIMEOUT_MS = 30_000;
const FCB_CRAWL_TIMEOUT_MS = 300_000;
const MAX_HEADERS = 8;
const MAX_HEADER_VALUE_BYTES = 1024;
const MAX_TAG_SELECTOR_CHARS = 512;
const MAX_CAPTURE_BYTES = 8 * 1024 * 1024;
const MAX_MAP_LINKS = 1000;
const DEFAULT_MAP_LIMIT = 100;
const MAX_CRAWL_PAGES = 200;
const DEFAULT_CRAWL_LIMIT = 20;
const MAX_CRAWL_DEPTH = 5;
const MAX_CRAWL_BYTES = 16 * 1024 * 1024;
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
  const schemeLess =
    !text.startsWith("//") && !SCHEME_WITH_SLASHES_RE.test(text);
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
  if (schemeLess) {
    const host = parsed.hostname.toLowerCase();
    const hostOk =
      host.includes(".") ||
      isIP(host) !== 0 ||
      host === "localhost" ||
      host.endsWith(".localhost");
    if (!hostOk) {
      throw new ToolResultError(
        `Invalid URL "${raw}": a scheme-less URL must contain a dot, be localhost, or be an IP address.`,
      );
    }
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new ToolResultError(
      "URL must not contain credentials. Send them with the `headers` parameter instead.",
    );
  }
  return parsed.href;
}

// Parse an IPv6 literal into eight 16-bit groups. Handles "::"
// compression, an embedded dotted quad in the last group, and zone
// ids. URL normalization rewrites IPv4-mapped forms such as
// ::ffff:127.0.0.1 to ::ffff:7f00:1, so string-prefix checks are not
// enough: mapped and IPv4-compatible addresses must be classified by
// their embedded IPv4 bytes.
function parseIpv6Groups(rawIp: string): number[] | null {
  let text = rawIp.trim().toLowerCase();
  const zoneIndex = text.indexOf("%");
  if (zoneIndex !== -1) text = text.slice(0, zoneIndex);
  if (isIP(text) !== 6) return null;
  const dotted = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (dotted) {
    const [a, b, c, d] = dotted[1]!.split(".").map((part) => Number(part));
    const hi = ((a! << 8) | b!).toString(16);
    const lo = ((c! << 8) | d!).toString(16);
    text = `${text.slice(0, dotted.index)}${hi}:${lo}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parseHalf = (half: string): number[] | null => {
    if (half === "") return [];
    const groups: number[] = [];
    for (const part of half.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      groups.push(Number.parseInt(part, 16));
    }
    return groups;
  };
  const head = parseHalf(halves[0] as string);
  if (head === null) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const tail = parseHalf(halves[1] as string);
  if (tail === null || head.length + tail.length > 8) return null;
  return [
    ...head,
    ...Array<number>(8 - head.length - tail.length).fill(0),
    ...tail,
  ];
}

function ipv4FromGroups(
  groups: number[],
): [number, number, number, number] | null {
  const hi = groups[6] as number;
  const lo = groups[7] as number;
  const v4: [number, number, number, number] = [
    hi >> 8,
    hi & 0xff,
    lo >> 8,
    lo & 0xff,
  ];
  const mapped =
    groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
  // :: and ::1 stay IPv6 forms; other ::a.b.c.d compat forms embed IPv4.
  const compatible =
    groups.slice(0, 6).every((g) => g === 0) &&
    !(hi === 0 && (lo === 0 || lo === 1));
  // ::ffff:0:a.b.c.d (IPv4-translated) and 64:ff9b::a.b.c.d (NAT64
  // well-known prefix) also embed the IPv4 address in the last 32 bits.
  const translated =
    groups.slice(0, 4).every((g) => g === 0) &&
    groups[4] === 0xffff &&
    groups[5] === 0;
  const nat64 =
    groups[0] === 0x64 &&
    groups[1] === 0xff9b &&
    groups.slice(2, 6).every((g) => g === 0);
  return mapped || compatible || translated || nat64 ? v4 : null;
}

function parseIpBytes(
  rawIp: string,
): [number, number, number, number] | number[] | null {
  const text = rawIp.trim().toLowerCase().split("%")[0] as string;
  if (isIP(text) === 4)
    return text.split(".").map((part) => Number(part)) as [
      number,
      number,
      number,
      number,
    ];
  return parseIpv6Groups(text);
}

function isLoopbackIp(rawIp: string): boolean {
  const parsed = parseIpBytes(rawIp);
  if (parsed === null) return false;
  if (parsed.length === 4) return parsed[0] === 0 || parsed[0] === 127;
  const groups = parsed as number[];
  if (groups.every((g, i) => g === (i === 7 ? 1 : 0))) return true; // ::1
  if (groups.every((g) => g === 0)) return true; // :: unspecified, like 0.0.0.0
  const v4 = ipv4FromGroups(groups);
  return v4 !== null && (v4[0] === 0 || v4[0] === 127);
}

function isPrivateIp(rawIp: string): boolean {
  const parsed = parseIpBytes(rawIp);
  if (parsed === null) return false;
  if (parsed.length === 4) {
    const [a, b] = parsed as [number, number, number, number];
    return (
      a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    );
  }
  const groups = parsed as number[];
  if (((groups[0] as number) & 0xfe00) === 0xfc00) return true;
  const v4 = ipv4FromGroups(groups);
  if (v4 === null) return false;
  const [a, b] = v4;
  return (
    a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
  );
}

// Loopback targets are blocked by default: in the container
// deployment 127.0.0.1 is QwenPaw itself, not a dev server the user
// pointed at. LAN addresses stay allowed (documented policy);
// QWENPAW_WEB_BLOCK_PRIVATE=1 blocks them too, and
// QWENPAW_WEB_ALLOW_LOOPBACK=1 opts back in. fcb itself refuses
// metadata/link-local targets, including after redirects.
export async function assertFetchTargetAllowed(
  url: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const blockLoopback = env["QWENPAW_WEB_ALLOW_LOOPBACK"] !== "1";
  const blockPrivate = env["QWENPAW_WEB_BLOCK_PRIVATE"] === "1";
  if (!blockLoopback && !blockPrivate) return;
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  } catch {
    return;
  }
  const blocked = (kind: string): ToolResultError =>
    new ToolResultError(
      `Blocked ${kind} fetch target ${url}. ` +
        (kind === "loopback"
          ? "Set QWENPAW_WEB_ALLOW_LOOPBACK=1 to allow loopback targets."
          : "Private-network targets are blocked by QWENPAW_WEB_BLOCK_PRIVATE=1."),
    );
  if (host === "localhost" || host.endsWith(".localhost")) {
    if (blockLoopback) throw blocked("loopback");
    return;
  }
  const ipHost = host.split("%")[0] as string;
  if (isIP(ipHost) !== 0) {
    if (blockLoopback && isLoopbackIp(ipHost)) throw blocked("loopback");
    if (blockPrivate && isPrivateIp(ipHost)) throw blocked("private");
    return;
  }
  try {
    const answers = await lookup(host, { all: true, verbatim: true });
    for (const answer of answers) {
      if (blockLoopback && isLoopbackIp(answer.address))
        throw blocked("loopback");
      if (blockPrivate && isPrivateIp(answer.address)) throw blocked("private");
    }
  } catch (err) {
    if (err instanceof ToolResultError) throw err;
    // DNS failures surface from fcb itself.
  }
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
  const unknown = unknownParameterError(
    input,
    ["url", "format", "include_tags", "exclude_tags", "headers", "header_refs"],
    "web_fetch",
  );
  if (unknown) throw new ToolResultError(unknown);
  return {
    url: normalizeFetchUrl(input["url"]),
    format: validateFormat(input["format"]),
    includeTags: optionalTagSelector(input["include_tags"], "include_tags"),
    excludeTags: optionalTagSelector(input["exclude_tags"], "exclude_tags"),
    // header_refs win over a same-named literal header.
    headers: headersWithRefs(input, env),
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

function fetchFailureHint(code: string, error: string): string {
  const text = `${code} ${error}`.toUpperCase();
  if (text.includes("TIMEOUT") || text.includes("TIMED OUT"))
    return "The fetch timed out; check the server or retry.";
  if (text.includes("UNSUPPORTED") && text.includes("CONTENT"))
    return "This content type cannot be converted to readable text.";
  if (text.includes("ECONNREFUSED") || text.includes("CONNECTION REFUSED"))
    return "The server refused the connection; check the URL, port and host.";
  if (
    text.includes("ENOTFOUND") ||
    text.includes("GETADDRINFO") ||
    text.includes("DNS")
  )
    return "The host could not be resolved; check the URL spelling.";
  if (text.includes("CERT")) return "TLS verification failed for this host.";
  return "If this page needs JavaScript, use the browser tool instead.";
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
    const code = typeof envelope.code === "string" ? envelope.code : "";
    const error =
      typeof envelope.error === "string" && envelope.error !== ""
        ? envelope.error
        : "unknown error";
    throw new ToolResultError(
      `web_fetch failed (${envelopeError(envelope, error)}). ` +
        fetchFailureHint(code, error),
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
  const statusCode = Number(metadata["statusCode"]);
  const emptyNotice =
    request.format === "links"
      ? "[No links found on this page.]"
      : request.includeTags !== undefined || request.excludeTags !== undefined
        ? "[web_fetch returned no readable content after applying the tag selectors; try different include_tags/exclude_tags, or none.]"
        : Number.isFinite(statusCode) && statusCode >= 400
          ? `[The server returned status ${statusCode} with no readable body.]`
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
  timeoutMs: number = FCB_TIMEOUT_MS,
): Promise<FcbRunOutcome> {
  const env = filterEnvForChild(process.env);
  delete env["FIRECRAWL_API_KEY"];
  delete env["FIRECRAWL_API_URL"];
  delete env["FIRECRAWL_WEB_URL"];
  env["FIRECRAWL_CLOUD"] = "off";
  return await new Promise<FcbRunOutcome>((resolvePromise, reject) => {
    const identity = resolveChildIdentity("fetch");
    const child = spawn(argv[0] as string, argv.slice(1), {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
      ...(identity ? { uid: identity.uid, gid: identity.gid } : {}),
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
    }, timeoutMs);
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
  timeoutMs: number = FCB_TIMEOUT_MS,
): Promise<FcbRunOutcome> {
  if (ctx.sandboxConfig === undefined || ctx.sandboxConfig === null) {
    return await runFcbDirect(argv, ctx, timeoutMs);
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
    timeoutSeconds: Math.ceil(timeoutMs / 1000),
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

function intParam(
  value: unknown,
  field: string,
  fallback: number,
  max: number,
): number {
  if (value === undefined || value === null) return fallback;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > max
  ) {
    throw new ToolResultError(
      `\`${field}\` must be an integer between 1 and ${max}.`,
    );
  }
  return value;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function headersWithRefs(
  input: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  return {
    ...validateHeaders(input["headers"]),
    ...validateHeaderRefs(input["header_refs"], env),
  };
}

export interface WebMapRequest {
  url: string;
  search?: string;
  limit: number;
  entireDomain: boolean;
  headers: Record<string, string>;
}

export function parseWebMapRequest(
  input: Record<string, unknown>,
): WebMapRequest {
  const unknown = unknownParameterError(
    input,
    ["url", "search", "limit", "entire_domain", "headers", "header_refs"],
    "web_map",
  );
  if (unknown) throw new ToolResultError(unknown);
  const searchRaw = input["search"];
  if (
    searchRaw !== undefined &&
    searchRaw !== null &&
    (typeof searchRaw !== "string" || searchRaw.trim() === "")
  ) {
    throw new ToolResultError("`search` must be a non-empty string.");
  }
  return {
    url: normalizeFetchUrl(input["url"]),
    search: typeof searchRaw === "string" ? searchRaw.trim() : undefined,
    limit: intParam(input["limit"], "limit", DEFAULT_MAP_LIMIT, MAX_MAP_LINKS),
    entireDomain: input["entire_domain"] === true,
    headers: headersWithRefs(input),
  };
}

export function buildFcbMapArgv(
  request: WebMapRequest,
  fcbPath: string,
): string[] {
  const argv = [fcbPath, "map", request.url, "--limit", String(request.limit)];
  if (request.search !== undefined) argv.push("--search", request.search);
  if (request.entireDomain) argv.push("--entire-domain");
  for (const [name, value] of Object.entries(request.headers)) {
    if (name.toLowerCase() === "user-agent") argv.push("--user-agent", value);
    else argv.push("--header", `${name}: ${value}`);
  }
  return argv;
}

export function formatWebMapResult(
  envelope: FcbEnvelope & { links?: unknown },
  request: WebMapRequest,
): string {
  if (envelope.success !== true) {
    throw new ToolResultError(
      `web_map failed (${envelopeError(envelope, "unknown error")}).`,
    );
  }
  const links = envelope["links"];
  if (!Array.isArray(links)) {
    throw new ToolResultError("web_map failed: unexpected fcb output.");
  }
  const urls = links.filter(
    (link): link is string => typeof link === "string" && link !== "",
  );
  const lines = [`${urls.length} URL(s) under ${request.url}:`, "", ...urls];
  if (urls.length >= request.limit) {
    lines.push(
      "",
      `[Hit the limit of ${request.limit}. Pass \`search\` to narrow, or raise \`limit\` (max ${MAX_MAP_LINKS}).]`,
    );
  }
  return capTextOutput(lines.join("\n"));
}

// With the kernel egress firewall active for the fetch uid, every
// connection fcb opens is judged by destination IP at connect
// time, including redirects and rebinding resolutions, so the
// app-layer DNS pre-check is redundant on the direct path.
// Sandboxed runs execute outside the fetch uid and keep it.
async function assertFetchAllowedForRun(
  url: string,
  ctx: ToolContext,
): Promise<void> {
  const sandboxRequested =
    ctx.sandboxConfig !== undefined && ctx.sandboxConfig !== null;
  if (!sandboxRequested && egressFirewallActive()) return;
  await assertFetchTargetAllowed(url);
}

export async function webMapTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<string> {
  ctx.signal?.throwIfAborted();
  const request = parseWebMapRequest(input);
  await assertFetchAllowedForRun(request.url, ctx);
  const fcbPath = resolveFcbPath();
  const argv = buildFcbMapArgv(request, fcbPath);
  let outcome: FcbRunOutcome;
  try {
    outcome = await runFcb(argv, ctx);
  } catch (err) {
    if (err instanceof ToolResultError) throw err;
    throw new ToolResultError(
      `web_map failed to run fcb: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (outcome.timedOut) {
    throw new ToolResultError(
      `web_map timed out after ${FCB_TIMEOUT_MS} ms mapping ${request.url}.`,
    );
  }
  const envelope = parseEnvelope(outcome.stdout) as
    (FcbEnvelope & { links?: unknown }) | null;
  if (envelope === null) {
    const detail = outcome.stderr.trim().slice(0, 500);
    throw new ToolResultError(
      `web_map failed (exit ${outcome.exitCode})${detail === "" ? "" : `: ${detail}`}.`,
    );
  }
  if (outcome.exitCode !== 0 && envelope.success !== true) {
    throw new ToolResultError(
      `web_map failed (${envelopeError(envelope, `exit ${outcome.exitCode}`)}).`,
    );
  }
  return formatWebMapResult(envelope, request);
}

export interface WebCrawlRequest {
  url: string;
  limit: number;
  maxDepth: number;
  search?: string;
  entireDomain: boolean;
  headers: Record<string, string>;
}

export function parseWebCrawlRequest(
  input: Record<string, unknown>,
): WebCrawlRequest {
  const unknown = unknownParameterError(
    input,
    [
      "url",
      "limit",
      "max_depth",
      "search",
      "entire_domain",
      "headers",
      "header_refs",
    ],
    "web_crawl",
  );
  if (unknown) throw new ToolResultError(unknown);
  const searchRaw = input["search"];
  if (
    searchRaw !== undefined &&
    searchRaw !== null &&
    (typeof searchRaw !== "string" || searchRaw.trim() === "")
  ) {
    throw new ToolResultError("`search` must be a non-empty string.");
  }
  return {
    url: normalizeFetchUrl(input["url"]),
    limit: intParam(
      input["limit"],
      "limit",
      DEFAULT_CRAWL_LIMIT,
      MAX_CRAWL_PAGES,
    ),
    maxDepth: intParam(input["max_depth"], "max_depth", 2, MAX_CRAWL_DEPTH),
    search: typeof searchRaw === "string" ? searchRaw.trim() : undefined,
    entireDomain: input["entire_domain"] === true,
    headers: headersWithRefs(input),
  };
}

export function buildFcbCrawlArgv(
  request: WebCrawlRequest,
  fcbPath: string,
  outDir: string,
): string[] {
  const argv = [
    fcbPath,
    "crawl",
    request.url,
    "--limit",
    String(request.limit),
    "--max-depth",
    String(request.maxDepth),
    "--out",
    outDir,
  ];
  if (request.search !== undefined) {
    // fcb has no --search for crawl; --include is a regex over the
    // full URL and the root page is always fetched.
    argv.push("--include", `(?i).*${escapeRegExp(request.search)}.*`);
  }
  if (request.entireDomain) argv.push("--entire-domain");
  for (const [name, value] of Object.entries(request.headers)) {
    if (name.toLowerCase() === "user-agent") argv.push("--user-agent", value);
    else argv.push("--header", `${name}: ${value}`);
  }
  return argv;
}

interface CrawledFile {
  path: string;
  url: string;
  bytes: number;
}

function readCrawledFiles(outDir: string): CrawledFile[] {
  let names: string[];
  try {
    names = readdirSync(outDir).sort();
  } catch {
    return [];
  }
  const files: CrawledFile[] = [];
  for (const name of names) {
    if (!name.endsWith(".md")) continue;
    const path = join(outDir, name);
    let bytes: number;
    let url = "";
    try {
      bytes = statSync(path).size;
      const head = readFileSync(path, "utf8").slice(0, 1024);
      const match = /^url:\s*"?([^"\n]+)"?/m.exec(head);
      if (match !== null) url = match[1].trim();
    } catch {
      continue;
    }
    files.push({ path, url, bytes });
  }
  return files;
}

export async function webCrawlTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<string> {
  ctx.signal?.throwIfAborted();
  const request = parseWebCrawlRequest(input);
  await assertFetchAllowedForRun(request.url, ctx);
  const fcbPath = resolveFcbPath();
  const workspace =
    ctx.workspaceDir ?? ctx.projectDirs?.[0] ?? ctx.workingDir ?? process.cwd();
  const stamp = `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
  const relDir = join(".qwenpaw-crawl", stamp);
  const outDir = join(workspace, relDir);
  mkdirSync(outDir, { recursive: true });
  const argv = buildFcbCrawlArgv(request, fcbPath, outDir);
  let outcome: FcbRunOutcome;
  try {
    outcome = await runFcb(argv, ctx, FCB_CRAWL_TIMEOUT_MS);
  } catch (err) {
    if (err instanceof ToolResultError) throw err;
    throw new ToolResultError(
      `web_crawl failed to run fcb: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const files = readCrawledFiles(outDir);
  const totalBytes = files.reduce((sum, f) => sum + f.bytes, 0);
  const overLimit =
    files.length > request.limit || totalBytes > MAX_CRAWL_BYTES;
  if (outcome.timedOut) {
    throw new ToolResultError(
      `web_crawl timed out after ${FCB_CRAWL_TIMEOUT_MS} ms crawling ${request.url}. ` +
        `${files.length} page(s) were saved under ${relDir}/ before the timeout; read them there, or re-run with a smaller limit/depth.`,
    );
  }
  if (outcome.exitCode !== 0 && files.length === 0) {
    const detail = outcome.stderr.trim().slice(0, 500);
    throw new ToolResultError(
      `web_crawl failed (exit ${outcome.exitCode})${detail === "" ? "" : `: ${detail}`}.`,
    );
  }
  if (files.length === 0) {
    throw new ToolResultError(
      `web_crawl found no readable pages under ${request.url}.`,
    );
  }
  const lines = [
    `Crawled ${files.length} page(s) from ${request.url} into ${relDir}/ (${totalBytes} bytes):`,
    "",
    ...files.map((f) => `- ${f.path} (${f.bytes} bytes) ${f.url}`),
  ];
  if (overLimit) {
    lines.push(
      "",
      `[Output exceeds the crawl budget (max ${MAX_CRAWL_PAGES} pages / ${MAX_CRAWL_BYTES} bytes). Delete ${relDir}/ or re-run with a smaller limit, depth or search.]`,
    );
  }
  if (files.length >= request.limit) {
    lines.push(
      "",
      `[Hit the page limit of ${request.limit}. Raise \`limit\` (max ${MAX_CRAWL_PAGES}) or add \`search\` to narrow.]`,
    );
  }
  return lines.join("\n");
}

export async function webFetchTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<string> {
  ctx.signal?.throwIfAborted();
  const request = parseWebFetchRequest(input);
  await assertFetchAllowedForRun(request.url, ctx);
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
        fetchFailureHint("timeout", ""),
    );
  }
  const envelope = parseEnvelope(outcome.stdout);
  if (envelope === null) {
    const detail = outcome.stderr.trim().slice(0, 500);
    throw new ToolResultError(
      `web_fetch failed (exit ${outcome.exitCode})${detail === "" ? "" : `: ${detail}`}. ` +
        fetchFailureHint("", detail),
    );
  }
  if (outcome.exitCode !== 0 && envelope.success !== true) {
    const code = typeof envelope.code === "string" ? envelope.code : "";
    const error =
      typeof envelope.error === "string" && envelope.error !== ""
        ? envelope.error
        : `exit ${outcome.exitCode}`;
    throw new ToolResultError(
      `web_fetch failed (${envelopeError(envelope, error)}). ` +
        fetchFailureHint(code, error),
    );
  }
  return formatWebFetchResult(envelope, request);
}

export const webFetchToolDef: Tool = {
  name: "web_fetch",
  description:
    "Fetch one web page or PDF and return its main content as Markdown (or html/links). Fast, static fetch without JavaScript execution: pages that require scripts, login, or interaction will come back empty or failed, in which case use the browser tool. `headers` sends literal header values. `header_refs` maps header names to operator-configured secrets (resolved server-side from QWENPAW_BROWSER_HEADER_<REF>); use it for Authorization/Cookie values you were not given. Loopback addresses are blocked by default (set QWENPAW_WEB_ALLOW_LOOPBACK=1 to allow); other private addresses on your own network are allowed unless QWENPAW_WEB_BLOCK_PRIVATE=1; cloud metadata addresses are always blocked.",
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

export const webMapToolDef: Tool = {
  name: "web_map",
  description:
    "List the URLs of a site (optionally filtered by a `search` substring) without fetching page bodies. Use it to discover documentation or API pages before fetching or crawling them. Returns up to `limit` URLs (default 100, max 1000). Loopback addresses are blocked by default (set QWENPAW_WEB_ALLOW_LOOPBACK=1 to allow); other private addresses on your own network are allowed unless QWENPAW_WEB_BLOCK_PRIVATE=1.",
  parameters: {
    type: "object",
    properties: {
      url: { type: "string" },
      search: { type: "string" },
      limit: { type: "integer" },
      entire_domain: { type: "boolean" },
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
  execute: webMapTool,
};

export const webCrawlToolDef: Tool = {
  name: "web_crawl",
  description:
    "Crawl a site (same host/path by default) and save each page as a Markdown file under `.qwenpaw-crawl/<timestamp>/` in the workspace; returns the saved file list. Bounded by `limit` pages (default 20, max 200), `max_depth` (default 2, max 5) and a 16 MiB total budget. `search` keeps only URLs containing the substring (the root page is always fetched). Use web_fetch for one page; use the browser tool for pages needing JavaScript. Loopback addresses are blocked by default (set QWENPAW_WEB_ALLOW_LOOPBACK=1 to allow); other private addresses on your own network are allowed unless QWENPAW_WEB_BLOCK_PRIVATE=1.",
  parameters: {
    type: "object",
    properties: {
      url: { type: "string" },
      limit: { type: "integer" },
      max_depth: { type: "integer" },
      search: { type: "string" },
      entire_domain: { type: "boolean" },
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
  execute: webCrawlTool,
};

defineToolDescriptor(webFetchTool, {
  name: "web_fetch",
  side_effect: "external",
  concurrency_safe: true,
  module: "server/src/agents/tools/web-fetch.ts",
  tool_type: "network",
  target_param: "url",
  policy_name: "Web Fetch",
  requires_sandbox: ["shell_exec"],
  async_execution: true,
  ui_description: "Fetch a web page as Markdown",
  ui_icon: "🌐",
});

defineToolDescriptor(webMapTool, {
  name: "web_map",
  side_effect: "external",
  concurrency_safe: true,
  module: "server/src/agents/tools/web-fetch.ts",
  tool_type: "network",
  target_param: "url",
  policy_name: "Web Map",
  requires_sandbox: ["shell_exec"],
  async_execution: true,
  ui_description: "List a site's URLs",
  ui_icon: "🗺️",
});

defineToolDescriptor(webCrawlTool, {
  name: "web_crawl",
  side_effect: "write",
  module: "server/src/agents/tools/web-fetch.ts",
  tool_type: "network",
  target_param: "url",
  policy_name: "Web Crawl",
  requires_sandbox: ["shell_exec"],
  async_execution: true,
  ui_description: "Crawl a site into workspace Markdown files",
  ui_icon: "🕷️",
});
