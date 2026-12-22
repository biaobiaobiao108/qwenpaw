// Port of agents/skill_system/hub.py: skills hub client and install helpers.
// Python pools one httpx AsyncClient with transport retries; TS uses the
// global fetch (injectable for tests) with the same retry/backoff policy.
// The shared client drain-wait in aclose_hub_client is preserved as an
// in-flight counter.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SkillsError,
  SkillConflictError,
  SkillImportCancelled,
} from "./models.ts";
import { originFromPlatformUrl } from "./installation-origin.ts";
import {
  ensureNotCancelled,
  extractVersion,
  getCancelChecker,
  parseFrontmatter,
  setCancelChecker,
  suggestConflictName,
} from "./store.ts";
import type { JsonRecord } from "./store.ts";
import { SkillPoolService } from "./pool-service.ts";
import { SkillService } from "./workspace-service.ts";
import { readCentralDirectory, readEntryBytes } from "../../backup/zip.ts";

export { SkillImportCancelled };

export class ConfigurationException extends Error {
  readonly configKey: string | null;
  constructor(message: string, configKey: string | null = null) {
    super(message);
    this.name = "ConfigurationException";
    this.configKey = configKey;
  }
}

export class HttpStatusError extends Error {
  readonly status: number;
  readonly body: Uint8Array;
  readonly url: string;
  constructor(status: number, body: Uint8Array, url: string) {
    super(`HTTP ${status}`);
    this.name = "HttpStatusError";
    this.status = status;
    this.body = body;
    this.url = url;
  }
  get text(): string {
    return decodeUtf8Replace(this.body);
  }
}

interface RemoteProtocolError extends Error {
  remoteProtocol: true;
}

function isRemoteProtocolError(e: unknown): e is RemoteProtocolError {
  return (
    e instanceof Error &&
    (e as { remoteProtocol?: unknown }).remoteProtocol === true
  );
}

function decodeUtf8Replace(bytes: Uint8Array): string {
  return new TextDecoder("utf-8").decode(bytes);
}

export interface HubSkillResult {
  slug: string;
  name: string;
  description: string;
  version: string;
  sourceUrl: string;
  author: string;
  iconUrl: string;
}

export interface HubInstallResult {
  name: string;
  enabled: boolean;
  sourceUrl: string;
  installedFrom: string;
  installationOrigin: JsonRecord | null;
}

export function buildHubConflict(name: string): JsonRecord {
  const conflict: JsonRecord = {
    reason: "conflict",
    skill_name: name,
    suggested_name: suggestConflictName(name),
  };
  return {
    ...conflict,
    conflicts: [conflict],
    message: `Failed to create skill '${name}'. This skill already exists.`,
  };
}

export const RETRYABLE_HTTP_STATUS = new Set([
  408, 409, 425, 429, 500, 502, 503, 504,
]);

export const SKILL_PACKAGE_MAX_ENTRIES = 4096;
export const SKILL_PACKAGE_MAX_BYTES = 200 * 1024 * 1024;
export const HTTP_READ_CHUNK_BYTES = 256 * 1024;

// --- Env-driven config ---

function envStr(name: string, fallback: string): string {
  const raw = process.env[name];
  return raw === undefined || raw === "" ? fallback : raw;
}

const GITHUB_CACHE_DEFAULT_TTL = 300;
const GITHUB_CACHE_MAX_ENTRIES = 500;

function githubCacheTtl(): number {
  const raw = envStr("QWENPAW_GITHUB_CACHE_TTL", "");
  if (raw) {
    const value = Number(raw);
    if (!Number.isNaN(value)) return Math.max(0, value);
  }
  return GITHUB_CACHE_DEFAULT_TTL;
}

function hubHttpTimeout(): number {
  const raw = envStr("QWENPAW_SKILLS_HUB_HTTP_TIMEOUT", "30");
  const value = Number(raw);
  return Number.isNaN(value) ? 30 : Math.max(3, value);
}

function hubHttpRetries(): number {
  const raw = envStr("QWENPAW_SKILLS_HUB_HTTP_RETRIES", "3");
  const value = Number(raw);
  return Number.isNaN(value) ? 3 : Math.max(0, Math.trunc(value));
}

function hubHttpBackoffBase(): number {
  const raw = envStr("QWENPAW_SKILLS_HUB_HTTP_BACKOFF_BASE", "0.8");
  const value = Number(raw);
  return Number.isNaN(value) ? 0.8 : Math.max(0.1, value);
}

function hubHttpBackoffCap(): number {
  const raw = envStr("QWENPAW_SKILLS_HUB_HTTP_BACKOFF_CAP", "6");
  const value = Number(raw);
  return Number.isNaN(value) ? 6 : Math.max(0.5, value);
}

export function computeBackoffSeconds(attempt: number): number {
  return Math.min(
    hubHttpBackoffCap(),
    hubHttpBackoffBase() * 2 ** Math.max(0, attempt - 1),
  );
}

export function hubBaseUrl(): string {
  return envStr("QWENPAW_SKILLS_HUB_BASE_URL", "https://clawhub.ai");
}

export function hubSearchPath(): string {
  return envStr("QWENPAW_SKILLS_HUB_SEARCH_PATH", "/api/v1/search");
}

export function hubVersionPath(): string {
  return envStr(
    "QWENPAW_SKILLS_HUB_VERSION_PATH",
    "/api/v1/skills/{slug}/versions/{version}",
  );
}

export function hubDetailPath(): string {
  return envStr("QWENPAW_SKILLS_HUB_DETAIL_PATH", "/api/v1/skills/{slug}");
}

export function hubFilePath(): string {
  return envStr("QWENPAW_SKILLS_HUB_FILE_PATH", "/api/v1/skills/{slug}/file");
}

export function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

// --- GitHub response cache ---

const githubCache = new Map<string, { ts: number; value: unknown }>();
const githubInFlight = new Map<string, Promise<unknown>>();

function githubCachePrune(now = Date.now() / 1000): void {
  const ttl = githubCacheTtl();
  for (const [key, entry] of githubCache) {
    if (now - entry.ts > ttl) githubCache.delete(key);
  }
  while (githubCache.size > GITHUB_CACHE_MAX_ENTRIES) {
    const first = githubCache.keys().next();
    if (first.done) break;
    githubCache.delete(first.value);
  }
}

function githubCacheGet(key: string): unknown {
  const entry = githubCache.get(key);
  if (!entry) return undefined;
  if (Date.now() / 1000 - entry.ts > githubCacheTtl()) {
    githubCache.delete(key);
    return undefined;
  }
  githubCache.delete(key);
  githubCache.set(key, entry);
  return entry.value;
}

function githubCacheSet(key: string, value: unknown): void {
  githubCache.delete(key);
  githubCache.set(key, { ts: Date.now() / 1000, value });
  if (githubCache.size > GITHUB_CACHE_MAX_ENTRIES) githubCachePrune();
}

async function githubCachedCall<T>(
  key: string,
  factory: () => Promise<T>,
): Promise<T> {
  const cached = githubCacheGet(key);
  if (cached !== undefined) return cached as T;
  const pending = githubInFlight.get(key);
  if (pending) return pending as Promise<T>;
  const promise = factory().then((result) => {
    githubCacheSet(key, result);
    return result;
  });
  githubInFlight.set(key, promise);
  try {
    return await promise;
  } finally {
    githubInFlight.delete(key);
  }
}

export function clearGithubCacheForTests(): void {
  githubCache.clear();
  githubInFlight.clear();
}

// --- Shared client state (fetch injection + in-flight drain) ---

export type HubFetchFn = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

let fetchImpl: HubFetchFn = globalThis.fetch;
const inFlightControllers = new Set<AbortController>();
let inFlightCount = 0;
let drainWaiters: Array<() => void> = [];

export function setHubFetch(fn: HubFetchFn): void {
  fetchImpl = fn;
}

export function resetHubFetch(): void {
  fetchImpl = globalThis.fetch;
}

async function trackRequest<T>(fn: () => Promise<T>): Promise<T> {
  inFlightCount += 1;
  try {
    return await fn();
  } finally {
    inFlightCount -= 1;
    if (inFlightCount <= 0) {
      inFlightCount = 0;
      const waiters = drainWaiters;
      drainWaiters = [];
      for (const resolve of waiters) resolve();
    }
  }
}

export async function acloseHubClient(): Promise<void> {
  if (inFlightCount > 0) {
    await Promise.race([
      new Promise<void>((resolve) => drainWaiters.push(resolve)),
      new Promise<void>((resolve) => setTimeout(resolve, 10_000).unref?.()),
    ]);
    if (inFlightCount > 0) {
      console.warn(
        `aclose_hub_client: ${inFlightCount} request(s) still in flight after 10s; closing anyway`,
      );
    }
  }
}

// --- HTTP primitives ---

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function maybeRetry(
  attempt: number,
  attempts: number,
  url: string,
  exc: unknown,
  reason: string,
): Promise<boolean> {
  if (attempt >= attempts) return false;
  const delay = computeBackoffSeconds(attempt);
  console.warn(
    `Hub ${reason} on ${url} (attempt ${attempt}/${attempts}), retrying in ${delay.toFixed(2)}s: ${exc instanceof Error ? exc.message : String(exc)}`,
  );
  ensureNotCancelled();
  await sleep(delay * 1000);
  return true;
}

export function requestHeaders(fullUrl: string, accept: string): JsonRecord {
  const headers: JsonRecord = { Accept: accept };
  let host: string;
  try {
    host = new URL(fullUrl).host.toLowerCase();
  } catch {
    host = "";
  }
  const token = process.env["GITHUB_TOKEN"] || process.env["GH_TOKEN"];
  if (token && host.includes("api.github.com")) {
    headers["Authorization"] = `Bearer ${token}`;
  }
  return headers;
}

function checkMaxBytes(
  fullUrl: string,
  contentLength: number | null,
  maxBytes: number | null,
): void {
  if (maxBytes !== null && contentLength !== null && contentLength > maxBytes) {
    throw new SkillsError(
      `Response body too large from ${fullUrl}: ${contentLength} bytes exceeds limit ${maxBytes}`,
    );
  }
}

export interface HttpFetchOpts {
  params?: JsonRecord | null;
  accept?: string;
  maxBytes?: number | null;
  timeout?: number | null;
}

function buildUrl(url: string, params?: JsonRecord | null): string {
  if (!params || Object.keys(params).length === 0) return url;
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === null || value === undefined) continue;
    search.append(key, String(value));
  }
  const qs = search.toString();
  if (!qs) return url;
  return `${url}${url.includes("?") ? "&" : "?"}${qs}`;
}

export async function httpFetch(
  url: string,
  opts: HttpFetchOpts = {},
): Promise<Uint8Array> {
  const params = opts.params ?? null;
  const accept = opts.accept ?? "application/json";
  const maxBytes = opts.maxBytes ?? null;
  const timeout = opts.timeout ?? null;
  ensureNotCancelled();
  if (maxBytes !== null && maxBytes <= 0) {
    throw new ConfigurationException(
      "max_bytes must be greater than 0",
      "skills_hub.max_bytes",
    );
  }
  let host: string;
  try {
    host = new URL(url).host.toLowerCase();
  } catch {
    host = "";
  }
  const headers = requestHeaders(url, accept);
  const attempts = hubHttpRetries() + 1;
  let lastError: unknown = null;
  const fullUrl = buildUrl(url, params);
  for (let attempt = 1; attempt <= attempts; attempt++) {
    ensureNotCancelled();
    const controller = new AbortController();
    inFlightControllers.add(controller);
    try {
      const body = await trackRequest(async () => {
        const timeoutMs =
          timeout !== null ? timeout * 1000 : hubHttpTimeout() * 1000;
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        let response: Response;
        try {
          response = await fetchImpl(fullUrl, {
            method: "GET",
            headers: headers as Record<string, string>,
            redirect: "follow",
            signal: controller.signal,
          });
        } finally {
          clearTimeout(timer);
        }
        if (response.status >= 400) {
          const errBody = new Uint8Array(
            await response.arrayBuffer().catch(() => new ArrayBuffer(0)),
          );
          throw new HttpStatusError(response.status, errBody, url);
        }
        const rawLen = response.headers.get("content-length");
        let contentLength: number | null = null;
        if (rawLen) {
          const parsed = Number(rawLen);
          contentLength = Number.isNaN(parsed) ? null : parsed;
        }
        checkMaxBytes(url, contentLength, maxBytes);
        const chunks: Uint8Array[] = [];
        let total = 0;
        const reader = response.body?.getReader();
        if (reader) {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            ensureNotCancelled();
            if (!value || value.length === 0) continue;
            chunks.push(value);
            total += value.length;
            if (maxBytes !== null && total > maxBytes) {
              throw new SkillsError(
                `Response body too large from ${url}: download exceeded limit ${maxBytes}`,
              );
            }
          }
        } else {
          const buf = new Uint8Array(await response.arrayBuffer());
          if (maxBytes !== null && buf.length > maxBytes) {
            throw new SkillsError(
              `Response body too large from ${url}: download exceeded limit ${maxBytes}`,
            );
          }
          chunks.push(buf);
          total = buf.length;
        }
        if (
          contentLength !== null &&
          !response.headers.get("content-encoding") &&
          !response.headers.get("transfer-encoding") &&
          total < contentLength
        ) {
          const err = new Error(
            `Truncated response from ${url}: got ${total} bytes, expected ${contentLength}`,
          ) as RemoteProtocolError;
          err.remoteProtocol = true;
          throw err;
        }
        const out = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          out.set(chunk, offset);
          offset += chunk.length;
        }
        return out;
      });
      return body;
    } catch (exc) {
      if (controller.signal.aborted) {
        ensureNotCancelled();
        throw exc;
      }
      if (exc instanceof HttpStatusError) {
        lastError = exc;
        const status = exc.status;
        if (status === 409) {
          let conflict: unknown;
          try {
            conflict = JSON.parse(exc.text) as unknown;
          } catch {
            conflict = null;
          }
          if (
            conflict !== null &&
            typeof conflict === "object" &&
            (conflict as JsonRecord)["code"] === "AMBIGUOUS_SKILL_SLUG"
          ) {
            throw new SkillsError(exc.text);
          }
        }
        if (status === 403 && host.includes("api.github.com")) {
          const bodyText = exc.text;
          if (
            bodyText.toLowerCase().includes("rate limit") ||
            exc.message.toLowerCase().includes("rate limit")
          ) {
            throw new SkillsError(
              "GitHub API rate limit exceeded. Set GITHUB_TOKEN to increase the limit, then retry.",
            );
          }
        }
        if (
          RETRYABLE_HTTP_STATUS.has(status) &&
          (await maybeRetry(attempt, attempts, url, exc, `HTTP ${status}`))
        ) {
          continue;
        }
        if (status === 429) {
          let hint = "";
          if (
            host.includes("api.github.com") ||
            url.toLowerCase().includes("github")
          ) {
            hint =
              " For GitHub sources, set GITHUB_TOKEN to avoid rate limits.";
          }
          throw new SkillsError(
            `Hub returned 429 (Too Many Requests) after ${attempts - 1} retries. Try again later.${hint}`,
          );
        }
        if (status >= 500) {
          throw new SkillsError(
            `Hub returned ${status} after ${attempts - 1} retries. Try again later.`,
          );
        }
        throw exc;
      }
      if (isRemoteProtocolError(exc)) {
        lastError = exc;
        if (
          await maybeRetry(attempt, attempts, url, exc, "stream closed early")
        ) {
          continue;
        }
        throw exc;
      }
      // Transport / timeout errors retry like httpx.
      lastError = exc;
      if (await maybeRetry(attempt, attempts, url, exc, "transport error")) {
        continue;
      }
      throw exc;
    } finally {
      inFlightControllers.delete(controller);
    }
  }
  if (lastError) throw lastError;
  throw new SkillsError(`Failed to request hub URL: ${url}`);
}

export async function httpGet(opts: {
  url: string;
  params?: JsonRecord | null;
  accept?: string;
  timeout?: number | null;
}): Promise<string> {
  const payload = await httpFetch(opts.url, {
    params: opts.params ?? null,
    accept: opts.accept ?? "application/json",
    timeout: opts.timeout ?? null,
  });
  return decodeUtf8Replace(payload);
}

export async function httpBytesGet(opts: {
  url: string;
  params?: JsonRecord | null;
  accept?: string;
  maxBytes?: number | null;
}): Promise<Uint8Array> {
  return httpFetch(opts.url, {
    params: opts.params ?? null,
    accept: opts.accept ?? "application/octet-stream, */*",
    maxBytes: opts.maxBytes ?? null,
  });
}

export async function httpJsonGet(opts: {
  url: string;
  params?: JsonRecord | null;
  timeout?: number | null;
}): Promise<unknown> {
  const body = await httpGet({
    url: opts.url,
    params: opts.params ?? null,
    accept: "application/json",
    timeout: opts.timeout ?? null,
  });
  return JSON.parse(body) as unknown;
}

export const httpJsonGetShared = httpJsonGet;

export async function httpTextGet(opts: {
  url: string;
  params?: JsonRecord | null;
}): Promise<string> {
  return httpGet({
    url: opts.url,
    params: opts.params ?? null,
    accept: "text/plain, text/markdown, */*",
  });
}

// --- Search response normalization ---

export function normSearchItems(data: unknown): JsonRecord[] {
  if (Array.isArray(data)) {
    return data.filter((x): x is JsonRecord => isRecord(x));
  }
  if (isRecord(data)) {
    for (const key of ["items", "skills", "results", "data"]) {
      const value = data[key];
      if (Array.isArray(value)) {
        return value.filter((x): x is JsonRecord => isRecord(x));
      }
    }
    if ("name" in data && "slug" in data) return [data];
  }
  return [];
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// --- Bundle tree helpers & normalization ---

export function safePathParts(path: string): string[] | null {
  if (!path || path.startsWith("/")) return null;
  const parts = path.split("/").filter((p) => p.length > 0);
  if (parts.length === 0) return null;
  for (const part of parts) {
    if (part === "." || part === "..") return null;
  }
  return parts;
}

function treeInsert(
  tree: JsonRecord,
  parts: string[],
  content: string | Uint8Array,
): void {
  let node: JsonRecord = tree;
  for (const part of parts.slice(0, -1)) {
    const child = node[part];
    if (!isRecord(child)) node[part] = {};
    node = node[part] as JsonRecord;
  }
  node[parts[parts.length - 1] as string] = content;
}

export type FileContent = string | Uint8Array;

function filesToTree(
  files: Record<string, FileContent>,
): [JsonRecord, JsonRecord] {
  const references: JsonRecord = {};
  const scripts: JsonRecord = {};
  for (const [rel, content] of Object.entries(files)) {
    if (typeof rel !== "string") continue;
    if (typeof content !== "string" && !(content instanceof Uint8Array)) {
      continue;
    }
    const parts = safePathParts(rel);
    if (!parts) continue;
    if (parts[0] === "references" && parts.length > 1) {
      treeInsert(references, parts.slice(1), content);
    } else if (parts[0] === "scripts" && parts.length > 1) {
      treeInsert(scripts, parts.slice(1), content);
    }
  }
  return [references, scripts];
}

function sanitizeTree(tree: unknown): JsonRecord {
  if (!isRecord(tree)) return {};
  const out: JsonRecord = {};
  for (const [key, value] of Object.entries(tree)) {
    if (typeof key !== "string") continue;
    if (
      key === "." ||
      key === ".." ||
      key.includes("/") ||
      key.includes("\\")
    ) {
      continue;
    }
    if (isRecord(value)) {
      out[key] = sanitizeTree(value);
    } else if (typeof value === "string" || value instanceof Uint8Array) {
      out[key] = value;
    }
  }
  return out;
}

export function bundleHasContent(payload: unknown): boolean {
  if (!isRecord(payload)) return false;
  const content =
    payload["content"] || payload["skill_md"] || payload["skillMd"];
  if (typeof content === "string" && content.trim()) return true;
  const files = payload["files"];
  if (isRecord(files)) {
    const skillMd = files["SKILL.md"];
    if (typeof skillMd === "string" || skillMd instanceof Uint8Array) {
      return true;
    }
  }
  return false;
}

export function extractVersionHint(
  detail: JsonRecord,
  requestedVersion: string,
): string {
  if (requestedVersion) return requestedVersion;
  const latest = detail["latestVersion"];
  if (isRecord(latest)) {
    const ver = latest["version"];
    if (typeof ver === "string" && ver) return ver;
  }
  const skill = detail["skill"];
  if (isRecord(skill)) {
    const tags = skill["tags"];
    if (isRecord(tags)) {
      const latestTag = tags["latest"];
      if (typeof latestTag === "string" && latestTag) return latestTag;
    }
  }
  return "";
}

export interface NormalizedBundle {
  name: string;
  content: string;
  references: JsonRecord;
  scripts: JsonRecord;
  extraFiles: JsonRecord;
}

export function normalizeBundle(data: unknown): NormalizedBundle {
  let payload: unknown = data;
  if (isRecord(data) && isRecord(data["skill"]) && !bundleHasContent(data)) {
    payload = data["skill"];
  }
  if (!isRecord(payload)) {
    throw new SkillsError("Hub bundle is not a valid JSON object");
  }
  const contentRaw: unknown =
    payload["content"] || payload["skill_md"] || payload["skillMd"] || "";
  let content = typeof contentRaw === "string" ? contentRaw : "";
  let references = sanitizeTree(payload["references"]);
  let scripts = sanitizeTree(payload["scripts"]);
  const extraFiles: JsonRecord = {};
  const files = payload["files"];
  if (isRecord(files)) {
    const fileMap: Record<string, FileContent> = {};
    for (const [rel, fileContent] of Object.entries(files)) {
      if (
        typeof fileContent === "string" ||
        fileContent instanceof Uint8Array
      ) {
        fileMap[rel] = fileContent;
      }
    }
    const [ref2, scr2] = filesToTree(fileMap);
    if (Object.keys(references).length === 0) references = ref2;
    if (Object.keys(scripts).length === 0) scripts = scr2;
    for (const [rel, fileContent] of Object.entries(files)) {
      if (
        typeof fileContent !== "string" &&
        !(fileContent instanceof Uint8Array)
      ) {
        continue;
      }
      if (rel === "SKILL.md") {
        if (fileContent instanceof Uint8Array) {
          try {
            content = new TextDecoder("utf-8", { fatal: true }).decode(
              fileContent,
            );
          } catch {
            throw new SkillsError("SKILL.md is not valid UTF-8 text");
          }
        } else if (!content) {
          content = fileContent;
        }
        continue;
      }
      const parts = safePathParts(rel);
      if (!parts) continue;
      if (parts[0] === "references" || parts[0] === "scripts") continue;
      treeInsert(extraFiles, parts, fileContent);
    }
  }
  if (!content) {
    throw new SkillsError("Hub bundle missing SKILL.md content");
  }
  const nameRaw: unknown = payload["name"] ?? "";
  let name = typeof nameRaw === "string" ? nameRaw : "";
  if (!name) {
    try {
      name = parseFrontmatter(content).metadata["name"] as string;
      if (typeof name !== "string") name = "";
    } catch {
      name = "";
    }
  }
  if (!name) {
    throw new SkillsError("Hub bundle missing skill name");
  }
  return { name, content, references, scripts, extraFiles };
}

// --- Text & name helpers ---

export function safeFallbackName(raw: string): string {
  const out = raw.replace(/[^a-zA-Z0-9_-]/g, "-").replace(/^[-_]+|[-_]+$/g, "");
  return out || "imported-skill";
}

export function normalizeSkillKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function sanitizeSkillDirName(name: string): string {
  if (!name || typeof name !== "string") return "imported-skill";
  if (name.includes("/") || name.includes("\\")) {
    return normalizeSkillKey(name) || safeFallbackName(name);
  }
  return name;
}

export function isHttpUrl(text: string): boolean {
  try {
    const parsed = new URL(text.trim());
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      Boolean(parsed.host)
    );
  } catch {
    return false;
  }
}

export function isProbablyTextBlob(payload: Uint8Array): boolean {
  if (payload.length === 0) return true;
  for (const byte of payload) {
    if (byte === 0) return false;
  }
  const sample = payload.subarray(0, 1024);
  const textOk = (b: number): boolean =>
    b === 7 ||
    b === 8 ||
    b === 9 ||
    b === 10 ||
    b === 12 ||
    b === 13 ||
    b === 27 ||
    b >= 0x20;
  let nonText = 0;
  for (const byte of sample) {
    if (!textOk(byte)) nonText += 1;
  }
  return nonText <= Math.max(1, Math.floor(sample.length / 10));
}

export function extractErrorMessageFromPayload(payload: Uint8Array): string {
  if (payload.length === 0) return "";
  if (!isProbablyTextBlob(payload)) return "";
  const text = decodeUtf8Ignore(payload).trim();
  if (!text) return "";
  try {
    const data = JSON.parse(text) as unknown;
    if (isRecord(data)) {
      for (const key of ["error", "message"]) {
        const value = data[key];
        if (typeof value === "string" && value.trim()) return value.trim();
      }
    }
  } catch {
    return text;
  }
  return text;
}

function decodeUtf8Ignore(bytes: Uint8Array): string {
  return new TextDecoder("utf-8").decode(bytes);
}

export function formatHttpErrorBody(error: HttpStatusError): string {
  const message = extractErrorMessageFromPayload(error.body);
  if (message) return message;
  return error.message;
}

// --- Provider URL parsers ---

function parseUrlParts(url: string): { host: string; parts: string[] } {
  try {
    const parsed = new URL(url);
    return {
      host: parsed.host.toLowerCase(),
      parts: parsed.pathname.split("/").filter((p) => p.length > 0),
    };
  } catch {
    return { host: "", parts: [] };
  }
}

function unquote(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

export function extractClawhubSlugFromUrl(url: string): string {
  const { host, parts } = parseUrlParts(url);
  if (!host.includes("clawhub.ai")) return "";
  if (parts.length === 0) return "";
  return (parts[parts.length - 1] as string).trim();
}

export function extractSkillsShSpec(
  url: string,
): [string, string, string] | null {
  const { host, parts } = parseUrlParts(url);
  if (host !== "skills.sh" && host !== "www.skills.sh") return null;
  if (parts.length < 3) return null;
  const owner = parts[0] as string;
  const repo = parts[1] as string;
  const skill = parts[2] as string;
  if (!owner || !repo || !skill) return null;
  return [owner, repo, skill];
}

export function extractSkillsmpSlug(url: string): string {
  const { host, parts } = parseUrlParts(url);
  if (host !== "skillsmp.com" && host !== "www.skillsmp.com") return "";
  if (parts.length === 0) return "";
  const idx = parts.indexOf("skills");
  if (idx >= 0 && idx + 1 < parts.length) {
    return (parts[idx + 1] as string).trim();
  }
  return "";
}

export function extractLobehubIdentifier(url: string): string {
  const { host, parts: rawParts } = parseUrlParts(url);
  const parts = rawParts.map(unquote);
  if (parts.length === 0) return "";
  if (host === "lobehub.com" || host === "www.lobehub.com") {
    if (!parts.includes("skills")) return "";
    const idx = parts.indexOf("skills");
    if (idx + 1 < parts.length) return (parts[idx + 1] as string).trim();
    return "";
  }
  if (host === "market.lobehub.com") {
    if (
      parts.length >= 5 &&
      parts[0] === "api" &&
      parts[1] === "v1" &&
      parts[2] === "skills" &&
      parts[4] === "download"
    ) {
      return (parts[3] as string).trim();
    }
  }
  return "";
}

export function extractModelscopeSkillSpec(
  url: string,
): [string, string, string] | null {
  const { host, parts: rawParts } = parseUrlParts(url);
  if (host !== "modelscope.cn" && host !== "www.modelscope.cn") return null;
  const parts = rawParts.map(unquote);
  if (parts.length < 3 || parts[0] !== "skills") return null;
  const owner = (parts[1] as string).trim();
  const skillName = (parts[2] as string).trim();
  if (!owner || !skillName) return null;
  let versionHint = "";
  if (parts.length >= 6 && parts[3] === "archive" && parts[4] === "zip") {
    let archiveName = (parts[5] as string).trim();
    if (archiveName.endsWith(".zip")) {
      archiveName = archiveName.slice(0, -".zip".length);
    }
    versionHint = archiveName;
  }
  return [owner, skillName, versionHint];
}

const UUID_RE =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export function extractQwenpawSkillSpec(
  url: string,
): [string, string, string] | null {
  const { host, parts: rawParts } = parseUrlParts(url);
  if (host !== "platform.agentscope.io") return null;
  const parts = rawParts.map(unquote);
  if (parts.length === 0 || parts[0] !== "skills") return null;
  if (parts.length === 2 && UUID_RE.test(parts[1] as string)) {
    return ["", parts[1] as string, ""];
  }
  if (parts.length < 3) return null;
  const owner = (parts[1] as string).trim();
  const skillName = (parts[2] as string).trim();
  if (!owner || !skillName) return null;
  let versionHint = "";
  if (parts.length >= 6 && parts[3] === "archive" && parts[4] === "zip") {
    let archiveName = (parts[5] as string).trim();
    if (archiveName.endsWith(".zip")) {
      archiveName = archiveName.slice(0, -".zip".length);
    }
    versionHint = archiveName;
  }
  return [owner, skillName, versionHint];
}

export function extractAliyunSkillSpec(url: string): string | null {
  const { host, parts: rawParts } = parseUrlParts(url);
  if (host !== "api.aliyun.com" && host !== "www.api.aliyun.com") return null;
  const parts = rawParts.map(unquote);
  if (parts.length < 3) return null;
  if (
    (parts[0] as string).toLowerCase() !== "agentexplorer" ||
    (parts[1] as string).toLowerCase() !== "skills"
  ) {
    return null;
  }
  const skillId = (parts[2] as string).trim();
  return skillId || null;
}

export interface GithubSpec {
  owner: string;
  repo: string;
  branch: string;
  pathHint: string;
}

export function extractGithubSpec(url: string): GithubSpec | null {
  const { host, parts: rawParts } = parseUrlParts(url);
  if (host !== "github.com" && host !== "www.github.com") return null;
  const parts = rawParts.map(unquote);
  if (parts.length < 2) return null;
  const owner = parts[0] as string;
  const repo = parts[1] as string;
  let branch = "";
  let pathHint = "";
  if (
    parts.length >= 4 &&
    ((parts[2] as string) === "tree" || (parts[2] as string) === "blob")
  ) {
    branch = parts[3] as string;
    if (parts.length > 4) pathHint = parts.slice(4).join("/");
  } else if (parts.length > 2) {
    pathHint = parts.slice(2).join("/");
  }
  return { owner, repo, branch, pathHint };
}

export function resolveClawhubSlug(bundleUrl: string): string {
  return extractClawhubSlugFromUrl(bundleUrl);
}

// --- Zip bundle converters ---

interface ZipProbeEntry {
  name: string;
  size: number;
  isDir: boolean;
  read: () => Promise<Uint8Array>;
}

async function zipEntries(
  payload: Uint8Array,
): Promise<{ entries: ZipProbeEntry[]; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), "qp-hub-zip-"));
  const probe = join(dir, "bundle.zip");
  const cleanup = (): void => {
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    writeFileSync(probe, payload);
    const entries = await readCentralDirectory(probe);
    return {
      entries: entries.map((entry) => ({
        name: entry.name,
        size: entry.uncompressedSize,
        isDir: entry.isDir,
        read: () => readEntryBytes(probe, entry),
      })),
      cleanup,
    };
  } catch (exc) {
    cleanup();
    throw exc;
  }
}

export function lobehubDownloadUrl(identifier: string): string {
  return `https://market.lobehub.com/api/v1/skills/${identifier}/download`;
}

function shouldKeepLobehubFile(parts: string[]): boolean {
  if (parts.length === 0) return false;
  if (parts.length === 1 && parts[0] === "SKILL.md") return true;
  if (
    (parts[0] === "references" || parts[0] === "scripts") &&
    parts.length > 1
  ) {
    return true;
  }
  return parts.length === 1;
}

export async function lobehubZipToBundle(
  identifier: string,
  payload: Uint8Array,
): Promise<JsonRecord> {
  let entries: ZipProbeEntry[];
  let cleanup: () => void;
  try {
    const probe = await zipEntries(payload);
    entries = probe.entries;
    cleanup = probe.cleanup;
  } catch {
    const message = extractErrorMessageFromPayload(payload);
    if (message) {
      throw new SkillsError(`LobeHub skill download failed: ${message}`);
    }
    throw new SkillsError("LobeHub skill download did not return a valid zip");
  }
  const files: Record<string, string> = {};
  let entryCount = 0;
  let totalBytes = 0;
  try {
    for (const entry of entries) {
      if (entry.isDir) continue;
      entryCount += 1;
      if (entryCount > SKILL_PACKAGE_MAX_ENTRIES) {
        throw new SkillsError("LobeHub skill package has too many files");
      }
      totalBytes += Math.max(0, entry.size);
      if (totalBytes > SKILL_PACKAGE_MAX_BYTES) {
        throw new SkillsError("LobeHub skill package is too large to import");
      }
      const parts = safePathParts(entry.name.replaceAll("\\", "/"));
      if (!parts) continue;
      if (!shouldKeepLobehubFile(parts)) continue;
      const relPath = parts.join("/");
      const raw = await entry.read();
      if (!isProbablyTextBlob(raw)) {
        console.warn(`Skipping non-text file from LobeHub package: ${relPath}`);
        continue;
      }
      files[relPath] = decodeUtf8Replace(raw);
    }
  } finally {
    cleanup();
  }
  if (!("SKILL.md" in files)) {
    throw new SkillsError("LobeHub skill package is missing SKILL.md");
  }
  let skillName: unknown;
  try {
    skillName = parseFrontmatter(files["SKILL.md"] as string).metadata["name"];
  } catch {
    skillName = null;
  }
  if (typeof skillName !== "string" || !skillName.trim()) {
    skillName = identifier;
  }
  return { name: (skillName as string).trim(), files };
}

async function archiveToBundle(
  payload: Uint8Array,
  fallbackName: string,
  opts: { stripFirstPart: boolean; label: string },
): Promise<JsonRecord> {
  let entries: ZipProbeEntry[];
  let cleanup: () => void;
  try {
    const probe = await zipEntries(payload);
    entries = probe.entries;
    cleanup = probe.cleanup;
  } catch {
    throw new SkillsError(`${opts.label} archive is not a valid zip`);
  }
  const files: Record<string, string> = {};
  let entryCount = 0;
  let totalBytes = 0;
  try {
    for (const entry of entries) {
      if (entry.isDir) continue;
      entryCount += 1;
      if (entryCount > SKILL_PACKAGE_MAX_ENTRIES) {
        throw new SkillsError(`${opts.label} archive has too many files`);
      }
      totalBytes += Math.max(0, entry.size);
      if (totalBytes > SKILL_PACKAGE_MAX_BYTES) {
        throw new SkillsError(`${opts.label} archive is too large to import`);
      }
      const parts = safePathParts(entry.name.replaceAll("\\", "/"));
      if (!parts) continue;
      if (opts.stripFirstPart && parts.length < 2) continue;
      const rel = (opts.stripFirstPart ? parts.slice(1) : parts).join("/");
      const raw = await entry.read();
      if (!isProbablyTextBlob(raw)) continue;
      files[rel] = decodeUtf8Replace(raw);
    }
  } finally {
    cleanup();
  }
  if (!("SKILL.md" in files)) {
    throw new SkillsError(`${opts.label} archive is missing SKILL.md`);
  }
  let name = fallbackName;
  try {
    const fmName = parseFrontmatter(files["SKILL.md"] as string).metadata[
      "name"
    ];
    if (typeof fmName === "string" && fmName.trim()) name = fmName.trim();
  } catch {
    // keep fallback
  }
  return { name, files };
}

export function modelscopeArchiveToBundle(
  payload: Uint8Array,
  fallbackName: string,
): Promise<JsonRecord> {
  return archiveToBundle(payload, fallbackName, {
    stripFirstPart: true,
    label: "ModelScope",
  });
}

export function qwenpawDetailArchiveToBundle(
  payload: Uint8Array,
  fallbackName: string,
): Promise<JsonRecord> {
  return archiveToBundle(payload, fallbackName, {
    stripFirstPart: false,
    label: "QwenPaw",
  });
}

export function aliyunResponseToBundle(
  skillName: string,
  body: unknown,
): JsonRecord {
  if (!isRecord(body)) {
    throw new SkillsError("Aliyun GetSkillContent returned a non-dict body");
  }
  const content = body["content"];
  if (typeof content !== "string" || !content.trim()) {
    throw new SkillsError("Aliyun GetSkillContent response missing `content`");
  }
  return { name: skillName, files: { "SKILL.md": content } };
}

// --- GitHub Contents API client ---

export function githubApiUrl(
  owner: string,
  repo: string,
  suffix: string,
): string {
  const base = `https://api.github.com/repos/${owner}/${repo}`;
  const cleaned = suffix.replace(/^\/+/, "");
  return cleaned ? `${base}/${cleaned}` : base;
}

export function githubEncodePath(path: string): string {
  const cleaned = path.replace(/^\/+|\/+$/g, "");
  if (!cleaned) return "";
  return cleaned
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
}

async function githubRepoExists(owner: string, repo: string): Promise<boolean> {
  if (!owner || !repo) return false;
  return githubCachedCall(`repo_exists:${owner}/${repo}`, async () => {
    try {
      const data = await httpJsonGet({ url: githubApiUrl(owner, repo, "") });
      return (
        isRecord(data) &&
        data["full_name"] !== null &&
        data["full_name"] !== undefined
      );
    } catch {
      return false;
    }
  });
}

async function githubGetDefaultBranch(
  owner: string,
  repo: string,
): Promise<string> {
  return githubCachedCall(`default_branch:${owner}/${repo}`, async () => {
    const repoMeta = await httpJsonGet({
      url: githubApiUrl(owner, repo, ""),
    });
    if (isRecord(repoMeta)) {
      const raw = repoMeta["default_branch"];
      if (typeof raw === "string" && raw.trim()) return raw.trim();
    }
    return "main";
  });
}

async function githubListSkillMdRoots(
  owner: string,
  repo: string,
  ref: string,
): Promise<string[]> {
  return githubCachedCall(
    `skill_md_roots:${owner}/${repo}/${ref}`,
    async () => {
      const treeUrl = githubApiUrl(owner, repo, `git/trees/${ref}`);
      let data: unknown;
      try {
        data = await httpJsonGet({
          url: treeUrl,
          params: { recursive: "1" },
        });
      } catch (exc) {
        if (exc instanceof HttpStatusError && exc.status === 404) return [];
        throw exc;
      }
      if (!isRecord(data)) return [];
      const tree = data["tree"];
      if (!Array.isArray(tree)) return [];
      const roots: string[] = [];
      for (const item of tree) {
        if (!isRecord(item)) continue;
        const path = item["path"];
        if (typeof path !== "string") continue;
        if (path === "SKILL.md") {
          roots.push("");
          continue;
        }
        if (path.endsWith("/SKILL.md")) {
          roots.push(path.slice(0, -"/SKILL.md".length));
        }
      }
      return [...new Set(roots)];
    },
  );
}

async function githubGetContentEntry(
  owner: string,
  repo: string,
  path: string,
  ref: string,
): Promise<JsonRecord> {
  return githubCachedCall(
    `content:${owner}/${repo}/${path}@${ref}`,
    async () => {
      const encodedPath = githubEncodePath(path);
      const contentUrl = githubApiUrl(owner, repo, `contents/${encodedPath}`);
      const data = await httpJsonGet({
        url: contentUrl,
        params: { ref },
      });
      if (!isRecord(data)) {
        throw new SkillsError(`Unexpected GitHub response for path: ${path}`);
      }
      return data;
    },
  );
}

async function githubGetDirEntries(
  owner: string,
  repo: string,
  path: string,
  ref: string,
): Promise<JsonRecord[]> {
  return githubCachedCall(`dir:${owner}/${repo}/${path}@${ref}`, async () => {
    const encodedPath = githubEncodePath(path);
    const suffix = encodedPath ? `contents/${encodedPath}` : "contents";
    const contentUrl = githubApiUrl(owner, repo, suffix);
    const data = await httpJsonGet({
      url: contentUrl,
      params: { ref },
    });
    if (Array.isArray(data)) {
      return data.filter((x): x is JsonRecord => isRecord(x));
    }
    return [];
  });
}

async function githubReadFile(entry: JsonRecord): Promise<Uint8Array> {
  const downloadUrl = entry["download_url"];
  if (typeof downloadUrl === "string" && downloadUrl) {
    return httpBytesGet({ url: downloadUrl });
  }
  const content = entry["content"];
  if (typeof content === "string" && content) {
    try {
      const normalized = content.replaceAll("\n", "");
      return Uint8Array.from(Buffer.from(normalized, "base64"));
    } catch {
      // fall through
    }
  }
  throw new SkillsError("Unable to read file content from GitHub entry");
}

function joinRepoPath(root: string, leaf: string): string {
  if (!root) return leaf;
  return `${root.replace(/\/+$/, "")}/${leaf.replace(/^\/+/, "")}`;
}

function relativeFromRoot(fullPath: string, root: string): string {
  if (!root) return fullPath.replace(/^\/+/, "");
  const prefix = `${root.replace(/\/+$/, "")}/`;
  if (fullPath.startsWith(prefix)) return fullPath.slice(prefix.length);
  return fullPath;
}

async function githubCollectTreeFiles(opts: {
  owner: string;
  repo: string;
  ref: string;
  root: string;
  maxFiles?: number;
}): Promise<Record<string, Uint8Array>> {
  const maxFiles = opts.maxFiles ?? 4096;
  const files: Record<string, Uint8Array> = {};
  const pending: string[] = [opts.root || ""];
  let visited = 0;
  while (pending.length > 0) {
    ensureNotCancelled();
    const currentDir = pending.pop() as string;
    const entries = await githubGetDirEntries(
      opts.owner,
      opts.repo,
      currentDir || "",
      opts.ref,
    );
    for (const entry of entries) {
      ensureNotCancelled();
      const entryType = String(entry["type"] ?? "");
      const entryPath = String(entry["path"] ?? "");
      if (!entryPath) continue;
      if (entryType === "dir") {
        pending.push(entryPath);
        continue;
      }
      if (entryType !== "file") continue;
      const rel = relativeFromRoot(entryPath, opts.root);
      files[rel] = await githubReadFile(entry);
      visited += 1;
      if (visited >= maxFiles) {
        console.warn(`Hub file collection capped at ${maxFiles} files`);
        return files;
      }
    }
  }
  return files;
}

async function resolveSkillsmpSpec(
  url: string,
): Promise<[string, string, string] | null> {
  let slug = extractSkillsmpSlug(url);
  if (!slug) return null;
  if (slug.endsWith("-skill-md")) slug = slug.slice(0, -"-skill-md".length);
  const tokens = slug.split("-").filter((t) => t.length > 0);
  if (tokens.length < 3) return null;
  const owner = tokens[0] as string;
  const tailTokens = tokens.slice(1);
  const maxSplit = Math.min(tailTokens.length, 6);
  for (let i = maxSplit; i >= 1; i--) {
    const repo = tailTokens.slice(0, i).join("-").trim();
    if (!repo) continue;
    if (!(await githubRepoExists(owner, repo))) continue;
    const remainder = tailTokens.slice(i);
    const skillHint = remainder.length > 0 ? remainder.join("-").trim() : "";
    return [owner, repo, skillHint];
  }
  const repo = tailTokens[0] as string;
  const skillHint = tailTokens.slice(1).join("-").trim();
  return [owner, repo, skillHint];
}

// --- Provider: skills.sh / GitHub / SkillsMP (GitHub-backed) ---

type BundleResult = [JsonRecord, string];

async function fetchBundleFromRepoAndSkillHint(opts: {
  owner: string;
  repo: string;
  skillHint: string;
  requestedVersion: string;
  defaultBranch?: string;
}): Promise<BundleResult> {
  const { owner, repo } = opts;
  const requestedVersion = opts.requestedVersion;
  const defaultBranch = opts.defaultBranch ?? "main";
  let branchCandidates: string[];
  if (requestedVersion.trim()) {
    branchCandidates = [requestedVersion.trim()];
  } else {
    branchCandidates = [];
    if (defaultBranch) branchCandidates.push(defaultBranch);
    for (const b of ["main", "master"]) {
      if (!branchCandidates.includes(b)) branchCandidates.push(b);
    }
  }
  const skill = opts.skillHint.trim();
  let selectedRoot = "";
  let skillMdEntry: JsonRecord | null = null;
  let branch = branchCandidates[0] as string;
  for (const candidateBranch of branchCandidates) {
    branch = candidateBranch;
    const roots = [skill ? joinRepoPath("skills", skill) : "", skill, ""];
    for (const root of roots) {
      const skillMdPath = joinRepoPath(root, "SKILL.md");
      let entry: JsonRecord;
      try {
        entry = await githubGetContentEntry(owner, repo, skillMdPath, branch);
      } catch (exc) {
        if (exc instanceof HttpStatusError && exc.status === 404) continue;
        throw exc;
      }
      if (String(entry["type"] ?? "") === "file") {
        selectedRoot = root;
        skillMdEntry = entry;
        break;
      }
    }
    if (skillMdEntry !== null) break;
  }
  if (skillMdEntry === null) {
    const skillNorm = normalizeSkillKey(skill);
    for (const candidateBranch of branchCandidates) {
      branch = candidateBranch;
      const roots = await githubListSkillMdRoots(owner, repo, branch);
      for (const root of roots) {
        const leaf = root ? (root.split("/").pop() as string) : root;
        const leafNorm = normalizeSkillKey(leaf);
        if (!leafNorm) continue;
        if (
          !skillNorm ||
          leafNorm === skillNorm ||
          skillNorm.includes(leafNorm) ||
          leafNorm.includes(skillNorm) ||
          skillNorm.endsWith(`-${leafNorm}`)
        ) {
          selectedRoot = root;
          const skillMdPath = joinRepoPath(root, "SKILL.md");
          let entry: JsonRecord;
          try {
            entry = await githubGetContentEntry(
              owner,
              repo,
              skillMdPath,
              branch,
            );
          } catch {
            continue;
          }
          if (String(entry["type"] ?? "") === "file") {
            skillMdEntry = entry;
            break;
          }
        }
      }
      if (skillMdEntry !== null) break;
    }
  }
  if (skillMdEntry === null) {
    throw new SkillsError(
      `Could not find SKILL.md in source repository https://github.com/${owner}/${repo}. Path hint: '${opts.skillHint}'; tried branches: ${branchCandidates.join(", ")}. Ensure the URL points to a folder containing SKILL.md, e.g. https://github.com/owner/repo/tree/master/skills/skill-name`,
    );
  }
  const files: Record<string, FileContent> = {
    "SKILL.md": await githubReadFile(skillMdEntry),
  };
  const collected = await githubCollectTreeFiles({
    owner,
    repo,
    ref: branch,
    root: selectedRoot,
  });
  Object.assign(files, collected);
  const sourceUrl = `https://github.com/${owner}/${repo}`;
  const skillName = skill ? (skill.split("/").pop() as string).trim() : repo;
  return [{ name: skillName || repo, files }, sourceUrl];
}

async function fetchBundleFromSkillsShUrl(
  bundleUrl: string,
  requestedVersion: string,
): Promise<BundleResult> {
  const spec = extractSkillsShSpec(bundleUrl);
  if (spec === null) {
    throw new ConfigurationException(
      "Invalid skills.sh URL format",
      "skills_hub.bundle_url",
    );
  }
  const [owner, repo, skill] = spec;
  const defaultBranch = (await githubGetDefaultBranch(owner, repo)) || "main";
  const [bundle, sourceUrl] = await fetchBundleFromRepoAndSkillHint({
    owner,
    repo,
    skillHint: skill,
    requestedVersion,
    defaultBranch,
  });
  bundle["name"] = skill;
  return [bundle, sourceUrl];
}

async function fetchBundleFromGithubUrl(
  bundleUrl: string,
  requestedVersion: string,
): Promise<BundleResult> {
  const spec = extractGithubSpec(bundleUrl);
  if (spec === null) {
    throw new ConfigurationException(
      "Invalid GitHub URL format. Use a repo or path URL, e.g. https://github.com/owner/repo or https://github.com/owner/repo/tree/branch/path/to/skill",
      "skills_hub.bundle_url",
    );
  }
  let pathHint = spec.pathHint.replace(/^\/+|\/+$/g, "");
  if (pathHint.endsWith("/SKILL.md")) {
    pathHint = pathHint.slice(0, -"/SKILL.md".length);
  } else if (pathHint === "SKILL.md") {
    pathHint = "";
  }
  const branch = requestedVersion.trim() || spec.branch.trim();
  let defaultBranch: string;
  try {
    defaultBranch = await githubGetDefaultBranch(spec.owner, spec.repo);
  } catch {
    defaultBranch = "";
  }
  return fetchBundleFromRepoAndSkillHint({
    owner: spec.owner,
    repo: spec.repo,
    skillHint: pathHint,
    requestedVersion: branch,
    defaultBranch: defaultBranch || "main",
  });
}

async function fetchBundleFromSkillsmpUrl(
  bundleUrl: string,
  requestedVersion: string,
): Promise<BundleResult> {
  const spec = await resolveSkillsmpSpec(bundleUrl);
  if (spec === null) {
    throw new ConfigurationException(
      "Invalid skillsmp URL format",
      "skills_hub.bundle_url",
    );
  }
  const [owner, repo, skillHint] = spec;
  return fetchBundleFromRepoAndSkillHint({
    owner,
    repo,
    skillHint,
    requestedVersion,
  });
}

// --- Provider: LobeHub (zip download) ---

async function fetchBundleFromLobehubUrl(
  bundleUrl: string,
  requestedVersion: string,
): Promise<BundleResult> {
  const identifier = extractLobehubIdentifier(bundleUrl);
  if (!identifier) {
    throw new ConfigurationException(
      "Invalid LobeHub skill URL format",
      "skills_hub.bundle_url",
    );
  }
  const params = requestedVersion.trim()
    ? { version: requestedVersion.trim() }
    : null;
  let payload: Uint8Array;
  try {
    payload = await httpBytesGet({
      url: lobehubDownloadUrl(identifier),
      params,
      accept: "application/zip, application/octet-stream, */*",
      maxBytes: SKILL_PACKAGE_MAX_BYTES,
    });
  } catch (exc) {
    if (exc instanceof HttpStatusError) {
      throw new SkillsError(
        `LobeHub skill download failed: ${formatHttpErrorBody(exc)}`,
      );
    }
    throw new SkillsError(
      `LobeHub skill download failed: ${exc instanceof Error ? exc.message : String(exc)}`,
    );
  }
  const bundle = await lobehubZipToBundle(identifier, payload);
  return [bundle, bundleUrl];
}

// --- Provider: QwenPaw / ModelScope (archive zip) ---

function quotePart(part: string, safe: string): string {
  const encoded = encodeURIComponent(part);
  if (safe === "@") return encoded.replaceAll("%40", "@");
  return encoded;
}

async function fetchBundleFromQwenpawUrl(
  bundleUrl: string,
  requestedVersion: string,
): Promise<BundleResult> {
  const spec = extractQwenpawSkillSpec(bundleUrl);
  if (spec === null) {
    throw new ConfigurationException(
      "Invalid QwenPaw URL format. Use URL like https://platform.agentscope.io/skills/@owner/skill-name",
      "skills_hub.bundle_url",
    );
  }
  const [owner, skillName, versionHint] = spec;
  let archiveUrl: string;
  if (owner) {
    const branch = requestedVersion.trim() || versionHint || "master";
    archiveUrl =
      "https://platform.agentscope.io/skills/" +
      `${quotePart(owner, "@")}/${quotePart(skillName, "")}` +
      `/archive/zip/${quotePart(branch, "")}`;
  } else {
    archiveUrl =
      "https://platform.agentscope.io/api/v1/skills/" +
      `${quotePart(skillName, "")}/download`;
  }
  let payload: Uint8Array;
  try {
    payload = await httpBytesGet({
      url: archiveUrl,
      maxBytes: SKILL_PACKAGE_MAX_BYTES,
    });
  } catch (exc) {
    if (exc instanceof HttpStatusError) {
      throw new SkillsError(
        `QwenPaw archive download failed: ${formatHttpErrorBody(exc)}.`,
      );
    }
    throw exc;
  }
  const bundle = owner
    ? await modelscopeArchiveToBundle(payload, skillName)
    : await qwenpawDetailArchiveToBundle(payload, skillName);
  return [bundle, bundleUrl];
}

async function fetchBundleFromModelscopeUrl(
  bundleUrl: string,
  requestedVersion: string,
): Promise<BundleResult> {
  const spec = extractModelscopeSkillSpec(bundleUrl);
  if (spec === null) {
    throw new ConfigurationException(
      "Invalid ModelScope URL format. Use URL like https://modelscope.cn/skills/@owner/skill-name",
      "skills_hub.bundle_url",
    );
  }
  const [owner, skillName, versionHint] = spec;
  const branch = requestedVersion.trim() || versionHint || "master";
  const archiveUrl =
    "https://www.modelscope.cn/skills/" +
    `${quotePart(owner, "@")}/${quotePart(skillName, "")}` +
    `/archive/zip/${quotePart(branch, "")}`;
  let payload: Uint8Array;
  try {
    payload = await httpBytesGet({
      url: archiveUrl,
      maxBytes: SKILL_PACKAGE_MAX_BYTES,
    });
  } catch (exc) {
    if (exc instanceof HttpStatusError) {
      throw new SkillsError(
        `ModelScope archive download failed: ${formatHttpErrorBody(exc)}. Not every ModelScope skill is published as a downloadable archive — if this one isn't, import it from its underlying source URL (GitHub / ClawHub) instead.`,
      );
    }
    throw exc;
  }
  const bundle = await modelscopeArchiveToBundle(payload, skillName);
  return [bundle, bundleUrl];
}

// --- Provider: Aliyun AgentExplorer (removed with market integration) ---

async function fetchBundleFromAliyunUrl(
  bundleUrl: string,
  _requestedVersion: string,
): Promise<BundleResult> {
  const skillId = extractAliyunSkillSpec(bundleUrl);
  if (!skillId) {
    throw new ConfigurationException(
      "Invalid Aliyun skill URL. Expected a URL like https://api.aliyun.com/agentexplorer/skills/<skill_id>",
      "skills_hub.bundle_url",
    );
  }
  throw new ConfigurationException(
    "Aliyun skill source was removed with the market integration",
    "skills_hub.aliyun.sdk",
  );
}

// --- Provider: ClawHub (slug-based detail API) ---

export async function hydrateClawhubPayload(
  data: unknown,
  opts: { slug: string; requestedVersion: string; owner?: string },
): Promise<unknown> {
  const owner = opts.owner ?? "";
  if (bundleHasContent(data)) return data;
  if (!isRecord(data)) return data;
  const skill = data["skill"];
  if (!isRecord(skill)) return data;
  const skillSlug = String(skill["slug"] ?? opts.slug ?? "").trim();
  if (!skillSlug) return data;
  let versionData: unknown;
  let versionObj: unknown = data["version"];
  if (
    !isRecord(versionObj) ||
    !Array.isArray((versionObj as JsonRecord)["files"])
  ) {
    const versionHint = extractVersionHint(data, opts.requestedVersion);
    if (!versionHint) return data;
    const base = hubBaseUrl();
    const versionUrl = joinUrl(
      base,
      hubVersionPath()
        .replace("{slug}", skillSlug)
        .replace("{version}", versionHint),
    );
    versionData = await httpJsonGet({
      url: versionUrl,
      params: owner ? { owner } : null,
    });
    versionObj = isRecord(versionData) ? versionData["version"] : null;
  }
  if (!isRecord(versionObj)) return data;
  const filesMeta = (versionObj as JsonRecord)["files"];
  if (!Array.isArray(filesMeta)) return data;
  const versionStr = String(
    (versionObj as JsonRecord)["version"] ?? opts.requestedVersion ?? "",
  ).trim();
  const base = hubBaseUrl();
  const fileUrl = joinUrl(base, hubFilePath().replace("{slug}", skillSlug));
  const files: Record<string, string> = {};
  let lastFetchError: unknown = null;
  for (const item of filesMeta) {
    if (!isRecord(item)) continue;
    const path = item["path"];
    if (typeof path !== "string" || !path) continue;
    const params: JsonRecord = { path };
    if (owner) params["owner"] = owner;
    if (versionStr) params["version"] = versionStr;
    try {
      files[path] = await httpTextGet({ url: fileUrl, params });
    } catch (exc) {
      lastFetchError = exc;
      console.warn(
        `Failed to fetch hub file ${path}: ${exc instanceof Error ? exc.message : String(exc)}`,
      );
    }
  }
  if (!files["SKILL.md"]) {
    if (lastFetchError !== null) {
      throw new SkillsError(
        `Failed to fetch SKILL.md from hub: ${lastFetchError instanceof Error ? lastFetchError.message : String(lastFetchError)}`,
      );
    }
    return data;
  }
  return {
    name: skill["displayName"] || skillSlug,
    files,
  };
}

async function fetchBundleFromClawhubSlug(
  slug: string,
  version: string,
  owner = "",
): Promise<BundleResult> {
  if (!slug) {
    throw new ConfigurationException(
      "slug is required for clawhub install",
      "skills_hub.slug",
    );
  }
  const base = hubBaseUrl();
  const errors: string[] = [];
  const candidates = [joinUrl(base, hubDetailPath().replace("{slug}", slug))];
  let data: unknown = null;
  let sourceUrl = "";
  for (let candidate of candidates) {
    if (owner) {
      const parsed = new URL(candidate);
      parsed.searchParams.set("owner", owner);
      candidate = parsed.toString();
    }
    try {
      data = await httpJsonGet({ url: candidate });
      sourceUrl = candidate;
      break;
    } catch (exc) {
      errors.push(
        `${candidate}: ${exc instanceof Error ? exc.message : String(exc)}`,
      );
    }
  }
  if (data === null) {
    throw new SkillsError(`When importing from ClawHub: ${errors.join("; ")}`);
  }
  const hydrated = await hydrateClawhubPayload(data, {
    slug,
    requestedVersion: version,
    owner,
  });
  return [hydrated as JsonRecord, sourceUrl];
}

async function fetchBundleFromClawhubUrl(
  bundleUrl: string,
  requestedVersion: string,
): Promise<BundleResult> {
  const slug = resolveClawhubSlug(bundleUrl);
  if (!slug) {
    throw new ConfigurationException(
      "Invalid ClawHub URL format",
      "skills_hub.bundle_url",
    );
  }
  const { parts } = parseUrlParts(bundleUrl);
  const decoded = parts.map(unquote);
  let owner = "";
  if (
    (decoded.length === 2 && decoded[0] !== "skills") ||
    (decoded.length === 3 && decoded[1] === "skills")
  ) {
    owner = decoded[0] as string;
  }
  return fetchBundleFromClawhubSlug(slug, requestedVersion, owner);
}

// --- Public search API ---

export async function searchHubSkills(
  query: string,
  opts: { limit?: number; timeout?: number | null } = {},
): Promise<HubSkillResult[]> {
  const limit = opts.limit ?? 20;
  const base = hubBaseUrl();
  const searchUrl = joinUrl(base, hubSearchPath());
  const data = await httpJsonGet({
    url: searchUrl,
    params: { q: query, limit },
    timeout: opts.timeout ?? null,
  });
  const items = normSearchItems(data);
  const results: HubSkillResult[] = [];
  for (const item of items) {
    const slug = String(item["slug"] ?? item["name"] ?? "").trim();
    if (!slug) continue;
    const owner = item["owner"];
    let ownerHandle = "";
    let ownerDisplay = "";
    let ownerImage = "";
    if (isRecord(owner)) {
      ownerHandle = String(owner["handle"] ?? "").trim();
      ownerDisplay = String(owner["displayName"] ?? "").trim();
      ownerImage = String(owner["image"] ?? "").trim();
    }
    if (!ownerHandle) {
      ownerHandle = String(item["ownerHandle"] ?? "").trim();
    }
    const canonical =
      String(item["canonicalUrl"] ?? item["url"] ?? "") ||
      (ownerHandle ? `/${ownerHandle}/skills/${slug}` : `/${slug}`);
    let sourceUrl: string;
    try {
      sourceUrl = new URL(canonical, base).toString();
    } catch {
      sourceUrl = canonical;
    }
    results.push({
      slug,
      name: String(item["name"] ?? item["displayName"] ?? slug),
      description: String(item["description"] ?? item["summary"] ?? ""),
      version: String(item["version"] ?? ""),
      sourceUrl,
      author: ownerDisplay || ownerHandle,
      iconUrl: ownerImage,
    });
  }
  return results;
}

// --- Provider routing ---

export type ProviderFetcher = (
  bundleUrl: string,
  requestedVersion: string,
) => Promise<BundleResult>;

export type ProviderMatcher = (bundleUrl: string) => unknown;

export const PROVIDERS: Array<[string, ProviderMatcher, ProviderFetcher]> = [
  ["skills-sh", extractSkillsShSpec, fetchBundleFromSkillsShUrl],
  [
    "github",
    (url) => extractGithubSpec(url) !== null,
    fetchBundleFromGithubUrl,
  ],
  ["lobehub", extractLobehubIdentifier, fetchBundleFromLobehubUrl],
  ["qwenpaw", extractQwenpawSkillSpec, fetchBundleFromQwenpawUrl],
  ["modelscope", extractModelscopeSkillSpec, fetchBundleFromModelscopeUrl],
  ["aliyun", extractAliyunSkillSpec, fetchBundleFromAliyunUrl],
  ["skillsmp", extractSkillsmpSlug, fetchBundleFromSkillsmpUrl],
  ["clawhub", resolveClawhubSlug, fetchBundleFromClawhubUrl],
];

export function matchProvider(
  bundleUrl: string,
): [string, ProviderFetcher | null] {
  for (const [name, matcher, fetcher] of PROVIDERS) {
    if (matcher(bundleUrl)) return [name, fetcher];
  }
  return ["url", null];
}

export function classifyInstallOrigin(bundleUrl: string): string {
  if (!bundleUrl) return "";
  const [name] = matchProvider(bundleUrl);
  return name;
}

async function resolveBundleFromUrl(
  bundleUrl: string,
  version: string,
): Promise<BundleResult> {
  const [, fetcher] = matchProvider(bundleUrl);
  if (fetcher !== null) return fetcher(bundleUrl, version);
  const data = await httpJsonGet({ url: bundleUrl });
  return [data as JsonRecord, bundleUrl];
}

// --- Install payload ---

export interface InstallPayload {
  name: string;
  content: string;
  references: JsonRecord;
  scripts: JsonRecord;
  extraFiles: JsonRecord;
  sourceUrl: string;
  installedFrom: string;
  installationOrigin: JsonRecord | null;
}

async function withCancelPendingDownload<T>(fn: () => Promise<T>): Promise<T> {
  if (getCancelChecker() === null) {
    const result = await fn();
    ensureNotCancelled();
    return result;
  }
  let cancelledHere = false;
  const watcher = setInterval(() => {
    try {
      ensureNotCancelled();
    } catch (exc) {
      if (exc instanceof SkillImportCancelled) {
        cancelledHere = true;
        for (const controller of inFlightControllers) controller.abort();
      }
    }
  }, 100);
  try {
    const result = await fn();
    ensureNotCancelled();
    return result;
  } catch (exc) {
    if (cancelledHere && exc !== undefined) {
      // Fetch aborted by the watcher: surface the cancellation itself.
      try {
        ensureNotCancelled();
      } catch {
        throw new SkillImportCancelled("Skill import cancelled by user");
      }
    }
    throw exc;
  } finally {
    clearInterval(watcher);
  }
}

export async function prepareInstallPayload(opts: {
  bundleUrl: string;
  version: string;
  targetName?: string | null;
}): Promise<InstallPayload> {
  const { bundleUrl, version } = opts;
  const targetName = opts.targetName ?? null;
  if (!bundleUrl || !isHttpUrl(bundleUrl)) {
    throw new ConfigurationException(
      "bundle_url must be a valid http(s) URL",
      "skills_hub.bundle_url",
    );
  }
  ensureNotCancelled();
  const [data, sourceUrl] = await withCancelPendingDownload(() =>
    resolveBundleFromUrl(bundleUrl, version),
  );
  const installedFrom = classifyInstallOrigin(bundleUrl);
  const normalized = normalizeBundle(data);
  let name = normalized.name;
  if (!name) {
    const parts = parseUrlParts(bundleUrl).parts;
    const fallback =
      parts.length > 0 ? (parts[parts.length - 1] as string) : "";
    name = safeFallbackName(fallback);
  }
  name = sanitizeSkillDirName(name);
  const normalizedTarget = String(targetName ?? "").trim();
  if (normalizedTarget) {
    name = sanitizeSkillDirName(normalizedTarget);
  }
  let installedVersion: string | null;
  try {
    installedVersion =
      extractVersion(parseFrontmatter(normalized.content).metadata) || null;
  } catch {
    installedVersion = null;
  }
  return {
    name,
    content: normalized.content,
    references: normalized.references,
    scripts: normalized.scripts,
    extraFiles: normalized.extraFiles,
    sourceUrl,
    installedFrom,
    installationOrigin: originFromPlatformUrl(
      bundleUrl,
      "skill",
      installedVersion,
    ),
  };
}

// --- Public install API ---

export async function installSkillFromHub(opts: {
  workspaceDir: string;
  bundleUrl: string;
  version?: string;
  enable?: boolean;
  targetName?: string | null;
  cancelChecker?: (() => boolean) | null;
  providerKey?: string | null;
  workingDir?: string;
}): Promise<HubInstallResult> {
  if (opts.providerKey !== null && opts.providerKey !== undefined) {
    throw new ConfigurationException(
      "Market providers were removed with the market integration",
      "skills_hub.provider",
    );
  }
  const previous = getCancelChecker();
  setCancelChecker(opts.cancelChecker ?? null);
  try {
    const payload = await prepareInstallPayload({
      bundleUrl: opts.bundleUrl,
      version: opts.version ?? "",
      targetName: opts.targetName ?? null,
    });
    ensureNotCancelled();
    const skillService = new SkillService(opts.workspaceDir);
    const created = skillService.createSkill(payload.name, payload.content, {
      references: payload.references,
      scripts: payload.scripts,
      extraFiles: payload.extraFiles,
      installedFrom: payload.installedFrom,
      installationOrigin: payload.installationOrigin,
    });
    if (!created) {
      throw new SkillConflictError(buildHubConflict(payload.name));
    }
    ensureNotCancelled();
    let enabled = false;
    if (opts.enable ?? false) {
      const enableResult = skillService.enableSkill(created);
      enabled = enableResult["success"] === true;
      if (!enabled) {
        console.warn(`Skill '${created}' imported but enable failed`);
      }
    }
    return {
      name: created,
      enabled,
      sourceUrl: payload.sourceUrl,
      installedFrom: payload.installedFrom,
      installationOrigin: payload.installationOrigin,
    };
  } finally {
    setCancelChecker(previous);
  }
}

export async function importPoolSkillFromHub(opts: {
  bundleUrl: string;
  version?: string;
  targetName?: string | null;
  cancelChecker?: (() => boolean) | null;
  providerKey?: string | null;
  workingDir?: string;
}): Promise<HubInstallResult> {
  if (opts.providerKey !== null && opts.providerKey !== undefined) {
    throw new ConfigurationException(
      "Market providers were removed with the market integration",
      "skills_hub.provider",
    );
  }
  const previous = getCancelChecker();
  setCancelChecker(opts.cancelChecker ?? null);
  try {
    const payload = await prepareInstallPayload({
      bundleUrl: opts.bundleUrl,
      version: opts.version ?? "",
      targetName: opts.targetName ?? null,
    });
    ensureNotCancelled();
    const poolService = new SkillPoolService(
      opts.workingDir ? { workingDir: opts.workingDir } : {},
    );
    const created = poolService.createSkill(payload.name, payload.content, {
      references: payload.references,
      scripts: payload.scripts,
      extraFiles: payload.extraFiles,
      installedFrom: payload.installedFrom,
      installationOrigin: payload.installationOrigin,
    });
    if (!created) {
      throw new SkillConflictError(buildHubConflict(payload.name));
    }
    return {
      name: created,
      enabled: false,
      sourceUrl: payload.sourceUrl,
      installedFrom: payload.installedFrom,
      installationOrigin: payload.installationOrigin,
    };
  } finally {
    setCancelChecker(previous);
  }
}
