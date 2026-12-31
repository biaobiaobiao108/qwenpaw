import type { ToolDef } from "../providers/client.ts";
import type { Tool, Toolkit } from "./toolkit.ts";
import { ToolResultError } from "./toolkit.ts";

export const TOOL_SEARCH_NAME = "tool_search";
export const DEFAULT_TOOL_SEARCH_LIMIT = 8;
export const MAX_TOOL_SEARCH_LIMIT = 8;
export const AUTO_TOOL_SEARCH_BUDGET_BYTES = 24 * 1024;
export const LOADED_TOOL_BUDGET_BYTES = 48 * 1024;

// Core tools stay directly visible so ordinary work does not require a search
// step. Everything else can be deferred when the tool catalog grows large.
export const CORE_DIRECT_TOOLS: ReadonlySet<string> = new Set([
  "load_skill",
  "read_file",
  "write_file",
  "edit_file",
  "append_file",
  "grep_search",
  "glob_search",
  "execute_shell_command",
  "browser",
  "web_fetch",
  "web_map",
  "run_tool_batch",
  "update_plan",
  "recall_history",
  "recall_context",
  "memory_search",
  "memory_list_tags",
  "view_image",
  "view_audio",
  "view_video",
  "send_file_to_user",
  "get_current_time",
  "spawn_subagent",
  "wait_agent_tasks",
  "check_agent_task",
  "list_agents",
  "list_agent_tasks",
  "cancel_agent_task",
  "chat_with_agent",
  "submit_to_agent",
  TOOL_SEARCH_NAME,
]);

// Built-in tools that are intentionally deferrable. Every built-in
// tool must be in CORE_DIRECT_TOOLS or here; the tools catalog test
// fails when a new tool is added to BUILTIN_TOOL_DEFS unclassified.
export const DEFERRABLE_BUILTIN_TOOLS: ReadonlySet<string> = new Set([
  "web_crawl",
  "activate_f1_exploration_mode",
  "get_token_usage",
  "migration_compat_finalize",
  "migration_compat_inspect",
  "migration_compat_read_file",
  "migration_compat_update",
  "migration_compat_write_file",
  "set_user_timezone",
]);

export interface SearchableTool {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
  searchText?: string;
  aliases?: readonly string[];
}

export interface ToolSearchIndexOptions<T> {
  extract: (item: T) => SearchableTool;
}

interface IndexedDocument<T> {
  item: T;
  name: string;
  nameLower: string;
  aliasesLower: string[];
  length: number;
  terms: Map<string, number>;
}

const K1 = 1.2;
const B = 0.75;
const MAX_INDEXED_TEXT_CHARS = 8_000;
const CJK_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const ALNUM_RE = /[\p{L}\p{N}]/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function appendSchemaText(schema: unknown, parts: string[], depth = 0): void {
  if (depth > 6 || !isRecord(schema)) return;
  if (typeof schema.description === "string") parts.push(schema.description);
  if (Array.isArray(schema.enum)) {
    for (const value of schema.enum) {
      if (typeof value === "string") parts.push(value);
    }
  }
  if (isRecord(schema.properties)) {
    for (const [name, child] of Object.entries(schema.properties)) {
      parts.push(name);
      appendSchemaText(child, parts, depth + 1);
    }
  }
  appendSchemaText(schema.items, parts, depth + 1);
  for (const key of ["anyOf", "oneOf", "allOf"] as const) {
    const variants = schema[key];
    if (Array.isArray(variants)) {
      for (const variant of variants)
        appendSchemaText(variant, parts, depth + 1);
    }
  }
}

function normalizeSearchText(value: string): string {
  return value
    .normalize("NFKC")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .toLowerCase();
}

export function tokenizeSearchText(value: string): string[] {
  const normalized = normalizeSearchText(value);
  const tokens: string[] = [];
  let latin = "";
  let cjk = "";

  const flushLatin = () => {
    if (latin.length >= 2) tokens.push(latin);
    latin = "";
  };
  const flushCjk = () => {
    if (!cjk) return;
    const chars = [...cjk];
    for (const char of chars) tokens.push(char);
    for (let index = 0; index < chars.length - 1; index += 1) {
      tokens.push(chars[index]! + chars[index + 1]!);
    }
    cjk = "";
  };

  for (const char of normalized) {
    if (CJK_RE.test(char)) {
      flushLatin();
      cjk += char;
      continue;
    }
    if (ALNUM_RE.test(char)) {
      flushCjk();
      latin += char;
      continue;
    }
    flushLatin();
    flushCjk();
  }
  flushLatin();
  flushCjk();
  return tokens;
}

function buildSearchCorpus(searchable: SearchableTool): string {
  const parts: string[] = [
    searchable.name,
    searchable.name.replace(/[_-]+/g, " "),
    ...(searchable.aliases ?? []),
    searchable.description ?? "",
    searchable.searchText ?? "",
  ];
  appendSchemaText(searchable.parameters, parts);
  return parts.join(" ").slice(0, MAX_INDEXED_TEXT_CHARS);
}

function countTerms(tokens: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const token of tokens) {
    counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  return counts;
}

export class ToolSearchIndex<T> {
  private readonly documents: IndexedDocument<T>[];
  private readonly documentFrequency = new Map<string, number>();
  private readonly averageLength: number;

  constructor(items: readonly T[], opts: ToolSearchIndexOptions<T>) {
    this.documents = items.map((item) => {
      const searchable = opts.extract(item);
      const tokens = tokenizeSearchText(buildSearchCorpus(searchable));
      const terms = countTerms(tokens);
      for (const term of terms.keys()) {
        this.documentFrequency.set(
          term,
          (this.documentFrequency.get(term) ?? 0) + 1,
        );
      }
      const nameLower = normalizeSearchText(searchable.name);
      return {
        item,
        name: searchable.name,
        nameLower,
        aliasesLower: (searchable.aliases ?? []).map(normalizeSearchText),
        length: tokens.length,
        terms,
      };
    });
    this.averageLength =
      this.documents.length === 0
        ? 0
        : this.documents.reduce((sum, doc) => sum + doc.length, 0) /
          this.documents.length;
  }

  search(query: string, limit: number): T[] {
    const normalizedQuery = normalizeSearchText(query.trim());
    const queryTokens = [...new Set(tokenizeSearchText(query))];
    if (!normalizedQuery || queryTokens.length === 0 || limit <= 0) return [];

    const total = this.documents.length;
    const scored = this.documents
      .map((doc) => {
        let score = 0;
        for (const term of queryTokens) {
          const frequency = doc.terms.get(term) ?? 0;
          if (frequency === 0) continue;
          const df = this.documentFrequency.get(term) ?? 0;
          const idf = Math.log(1 + (total - df + 0.5) / (df + 0.5));
          const lengthNorm =
            this.averageLength > 0 ? doc.length / this.averageLength : 1;
          score +=
            idf *
            ((frequency * (K1 + 1)) /
              (frequency + K1 * (1 - B + B * lengthNorm)));
        }
        if (doc.nameLower === normalizedQuery) score += 100;
        else if (doc.nameLower.startsWith(normalizedQuery)) score += 30;
        else if (doc.nameLower.includes(normalizedQuery)) score += 10;
        if (doc.aliasesLower.includes(normalizedQuery)) score += 80;
        return { doc, score };
      })
      .filter((entry) => entry.score > 0)
      .sort((left, right) => {
        if (right.score !== left.score) return right.score - left.score;
        return left.doc.name.localeCompare(right.doc.name);
      });
    return scored.slice(0, limit).map((entry) => entry.doc.item);
  }
}

function toolDefinitions(tools: readonly Tool[]): ToolDef[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }));
}

export interface ToolDiscoveryOptions {
  mode?: "auto" | "on" | "off";
  budgetBytes?: number;
  loadedBudgetBytes?: number;
  wrap?: (tool: Tool) => Tool;
  // When set, tools loaded via tool_search stay loaded for this
  // session across replies and toolkit rebuilds.
  sessionKey?: string;
}

export interface ToolDiscoveryState {
  readonly direct: ReadonlySet<string>;
  readonly deferred: readonly string[];
}

const discoveryStates = new WeakMap<Toolkit, ToolDiscoveryState>();
const MAX_TRACKED_DISCOVERY_SESSIONS = 256;
const DISCOVERY_SESSION_TTL_MS = 24 * 60 * 60 * 1000;

interface LoadedSessionEntry {
  tools: Map<string, { bytes: number; seq: number }>;
  lastUsedMs: number;
}

const loadedBySession = new Map<string, LoadedSessionEntry>();
let loadedSeq = 0;

interface DiscoveryInternal {
  deferredBytes: Map<string, number>;
  loaded: Map<string, { bytes: number; seq: number }>;
  loadedBudgetBytes: number;
}

const discoveryInternals = new WeakMap<Toolkit, DiscoveryInternal>();

function loadedBytesTotal(
  loaded: Map<string, { bytes: number; seq: number }>,
): number {
  let total = 0;
  for (const entry of loaded.values()) total += entry.bytes;
  return total;
}

function evictLoadedTools(
  loaded: Map<string, { bytes: number; seq: number }>,
  budgetBytes: number,
  protectedNames: ReadonlySet<string>,
): void {
  while (loadedBytesTotal(loaded) > budgetBytes) {
    let oldestName: string | undefined;
    let oldestSeq = Infinity;
    for (const [name, entry] of loaded) {
      if (protectedNames.has(name)) continue;
      if (entry.seq < oldestSeq) {
        oldestSeq = entry.seq;
        oldestName = name;
      }
    }
    if (oldestName === undefined) return;
    loaded.delete(oldestName);
  }
}

function markLoaded(
  loaded: Map<string, { bytes: number; seq: number }>,
  names: readonly string[],
  bytesByName: ReadonlyMap<string, number>,
  budgetBytes: number,
): string[] {
  const newly: string[] = [];
  for (const name of names) {
    if (!loaded.has(name)) newly.push(name);
    loaded.set(name, {
      bytes: bytesByName.get(name) ?? loaded.get(name)?.bytes ?? 0,
      seq: ++loadedSeq,
    });
  }
  evictLoadedTools(loaded, budgetBytes, new Set(names));
  return newly;
}

const MENTION_STOP_CHARS = /[A-Za-z0-9_.-]/;

function mentionsToolName(text: string, name: string): boolean {
  let index = text.indexOf(name);
  while (index !== -1) {
    const before = index > 0 ? text[index - 1]! : "";
    const afterIndex = index + name.length;
    const after = afterIndex < text.length ? text[afterIndex]! : "";
    if (!MENTION_STOP_CHARS.test(before) && !MENTION_STOP_CHARS.test(after)) {
      return true;
    }
    index = text.indexOf(name, index + 1);
  }
  return false;
}

export function preloadToolsMentioned(kit: Toolkit, text: string): string[] {
  const internal = discoveryInternals.get(kit);
  const state = discoveryStates.get(kit);
  if (!internal || !state || !text) return [];
  const matched = state.deferred.filter((name) => mentionsToolName(text, name));
  if (matched.length === 0) return [];
  return markLoaded(
    internal.loaded,
    matched,
    internal.deferredBytes,
    internal.loadedBudgetBytes,
  );
}

export function toolDiscoveryState(
  kit: Toolkit,
): ToolDiscoveryState | undefined {
  return discoveryStates.get(kit);
}

export function forgetToolDiscoverySession(sessionKey: string): void {
  loadedBySession.delete(sessionKey);
}

// Chat deletion knows the session id but not the agent/user/channel
// segments of the discovery key, so forget by key suffix.
export function forgetToolDiscoverySessionBySessionId(sessionId: string): void {
  if (!sessionId) return;
  const suffix = `:${sessionId}`;
  for (const key of [...loadedBySession.keys()]) {
    if (key.endsWith(suffix)) loadedBySession.delete(key);
  }
}

function sessionLoadedMap(
  sessionKey: string,
): Map<string, { bytes: number; seq: number }> {
  const now = Date.now();
  const existing = loadedBySession.get(sessionKey);
  if (
    existing !== undefined &&
    now - existing.lastUsedMs <= DISCOVERY_SESSION_TTL_MS
  ) {
    // Refresh LRU position and expiry on every use.
    loadedBySession.delete(sessionKey);
    existing.lastUsedMs = now;
    loadedBySession.set(sessionKey, existing);
    return existing.tools;
  }
  if (existing !== undefined) loadedBySession.delete(sessionKey);
  if (loadedBySession.size >= MAX_TRACKED_DISCOVERY_SESSIONS) {
    const oldest = loadedBySession.keys().next().value;
    if (oldest !== undefined) loadedBySession.delete(oldest);
  }
  const created = new Map<string, { bytes: number; seq: number }>();
  loadedBySession.set(sessionKey, { tools: created, lastUsedMs: now });
  return created;
}

function toolDefinitionBytes(tool: Tool): number {
  return Buffer.byteLength(
    JSON.stringify({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }),
    "utf8",
  );
}

export function toolDiscoverySessionKey(parts: {
  agentId: string;
  channel?: string;
  userId?: string;
  sessionId?: string;
}): string {
  return [
    parts.agentId || "default",
    parts.channel || "",
    parts.userId || "",
    parts.sessionId || "local",
  ].join(":");
}

const LOADER_DESCRIPTION =
  "Check QwenPaw names including direct tools, or search deferred tools by task description (mode=search for fuzzy matches) and load their schemas for this session. " +
  "Call returned names directly on the next step. Preserve double underscores. Existing approval rules still apply.";

function loaderParameters(): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      mode: {
        type: "string",
        enum: ["auto", "exact", "search"],
        default: "auto",
      },
      query: {
        type: "string",
        minLength: 1,
        description: "Task keywords, tool name, or capability description.",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: MAX_TOOL_SEARCH_LIMIT,
        default: DEFAULT_TOOL_SEARCH_LIMIT,
        description: `Maximum number of tools to load (default ${DEFAULT_TOOL_SEARCH_LIMIT}).`,
      },
    },
    required: ["query"],
    additionalProperties: false,
  };
}

function loaderDefinitionBytes(): number {
  return Buffer.byteLength(
    JSON.stringify({
      name: TOOL_SEARCH_NAME,
      description: LOADER_DESCRIPTION,
      parameters: loaderParameters(),
    }),
    "utf8",
  );
}

export function toolCatalogBytes(tools: readonly Tool[]): number {
  return Buffer.byteLength(JSON.stringify(toolDefinitions(tools)), "utf8");
}

export function configureToolDiscovery(
  kit: Toolkit,
  opts: ToolDiscoveryOptions = {},
): boolean {
  const mode = opts.mode ?? "auto";
  if (mode === "off" || kit.get(TOOL_SEARCH_NAME)) return false;
  const tools = kit.list();
  const budget = opts.budgetBytes ?? AUTO_TOOL_SEARCH_BUDGET_BYTES;
  if (mode === "auto" && toolCatalogBytes(tools) <= budget) return false;

  const directNames = new Set<string>();
  for (const tool of tools) {
    if (CORE_DIRECT_TOOLS.has(tool.name)) directNames.add(tool.name);
  }
  // Gradual in auto mode: defer the largest non-core schemas first
  // until what stays direct fits the budget, instead of deferring
  // every non-core tool at once. Mode "on" defers all non-core.
  const deferred: Tool[] = [];
  const nonCore = tools
    .filter((tool) => !CORE_DIRECT_TOOLS.has(tool.name))
    .sort((a, b) => toolDefinitionBytes(b) - toolDefinitionBytes(a));
  if (mode === "on") {
    deferred.push(...nonCore);
  } else {
    const coreTools = tools.filter((tool) => directNames.has(tool.name));
    // Exact serialized-array accounting: core definitions, the loader
    // definition, commas between entries, and the brackets. Counting
    // only per-tool bytes overshoots the budget by the loader size.
    let directBytes =
      coreTools.reduce((sum, tool) => sum + toolDefinitionBytes(tool), 0) +
      loaderDefinitionBytes() +
      coreTools.length +
      2;
    for (const tool of nonCore) {
      const bytes = toolDefinitionBytes(tool) + 1;
      if (directBytes + bytes > budget) {
        deferred.push(tool);
      } else {
        directNames.add(tool.name);
        directBytes += bytes;
      }
    }
  }
  if (deferred.length === 0) return false;

  const index = new ToolSearchIndex(deferred, {
    extract: (tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      ...(tool.searchText ? { searchText: tool.searchText } : {}),
    }),
  });
  const loaded =
    opts.sessionKey !== undefined
      ? sessionLoadedMap(opts.sessionKey)
      : new Map<string, { bytes: number; seq: number }>();
  const loadedBudgetBytes = opts.loadedBudgetBytes ?? LOADED_TOOL_BUDGET_BYTES;
  const deferredBytes = new Map(
    deferred.map((tool) => [tool.name, toolDefinitionBytes(tool)]),
  );
  const loader: Tool = {
    name: TOOL_SEARCH_NAME,
    description: LOADER_DESCRIPTION,
    parameters: loaderParameters(),
    execution: {
      sideEffect: "none",
      concurrencySafe: true,
      safeRetry: true,
    },
    execute(input) {
      if (
        Object.keys(input).some((k) => !["mode", "query", "limit"].includes(k))
      )
        throw new ToolResultError(
          "invalid_argument: use query, mode and limit only. Supply one query per call.",
        );
      const query = typeof input.query === "string" ? input.query.trim() : "";
      if (!query) throw new ToolResultError("query must not be empty");
      let limit = DEFAULT_TOOL_SEARCH_LIMIT;
      if (input.limit !== undefined) {
        if (
          typeof input.limit !== "number" ||
          !Number.isInteger(input.limit) ||
          input.limit < 1 ||
          input.limit > MAX_TOOL_SEARCH_LIMIT
        ) {
          throw new ToolResultError(
            `limit must be an integer between 1 and ${MAX_TOOL_SEARCH_LIMIT}`,
          );
        }
        limit = input.limit;
      }
      const mode = input.mode ?? "auto";
      if (mode !== "auto" && mode !== "exact" && mode !== "search")
        throw new ToolResultError("Invalid search mode");
      const result = (value: {
        loaded: string[];
        available?: string[];
        not_found?: string;
      }) => {
        if (process.env.QWENPAW_HARNESS_DEBUG === "1")
          console.info("tool_search", {
            mode,
            loaded: value.loaded.length,
            available: value.available?.length ?? 0,
            missing: !!value.not_found,
          });
        return JSON.stringify(value);
      };
      let matched: string[] | undefined;
      if (mode !== "search") {
        const caseInsensitive = (name: string) =>
          name.toLowerCase() === query.toLowerCase();
        const directHit =
          [...directNames].find(caseInsensitive) ??
          [...loaded.keys()].find(caseInsensitive);
        if (directHit !== undefined)
          return result({ loaded: [], available: [directHit] });
        const deferredHit = deferred.find((t) => caseInsensitive(t.name));
        if (deferredHit !== undefined) {
          markLoaded(
            loaded,
            [deferredHit.name],
            deferredBytes,
            loadedBudgetBytes,
          );
          return result({ loaded: [deferredHit.name] });
        }
        if (mode === "exact") return result({ loaded: [], not_found: query });
        if (/^[a-zA-Z][a-zA-Z0-9]*_[\w.-]+$/.test(query)) {
          // A name-shaped query that matches nothing exactly (typo)
          // falls back to fuzzy search instead of a dead end.
          matched = index.search(query, limit).map((t) => t.name);
          if (matched.length === 0)
            return result({ loaded: [], not_found: query });
        }
      }
      matched ??= index.search(query, limit).map((t) => t.name);
      const available = matched.filter((name) => loaded.has(name));
      const fresh =
        matched.length > 0
          ? markLoaded(loaded, matched, deferredBytes, loadedBudgetBytes)
          : [];
      return result({
        loaded: fresh,
        ...(available.length ? { available } : {}),
      });
    },
  };

  const wrapped = opts.wrap ? opts.wrap(loader) : loader;
  kit.register(wrapped);
  directNames.add(TOOL_SEARCH_NAME);
  kit.selectForReply = () => {
    if (opts.sessionKey === undefined) loaded.clear();
    return (name) => directNames.has(name) || loaded.has(name);
  };
  discoveryStates.set(kit, {
    direct: directNames,
    deferred: deferred.map((tool) => tool.name),
  });
  discoveryInternals.set(kit, {
    deferredBytes,
    loaded,
    loadedBudgetBytes,
  });
  return true;
}
