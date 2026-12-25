import type { ToolDef } from "../providers/client.ts";
import type { Tool, Toolkit } from "./toolkit.ts";
import { ToolResultError } from "./toolkit.ts";

export const TOOL_SEARCH_NAME = "tool_search";
export const WORKSPACE_SEARCH_NAME = "qwenpaw_tool_search";
export const DEFAULT_TOOL_SEARCH_LIMIT = 8;
export const MAX_TOOL_SEARCH_LIMIT = 8;
export const AUTO_TOOL_SEARCH_BUDGET_BYTES = 24 * 1024;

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
  WORKSPACE_SEARCH_NAME,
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

function buildSearchCorpus<T>(
  item: T,
  extract: (item: T) => SearchableTool,
): string {
  const searchable = extract(item);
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
  private readonly extract: (item: T) => SearchableTool;

  constructor(items: readonly T[], opts: ToolSearchIndexOptions<T>) {
    this.extract = opts.extract;
    this.documents = items.map((item) => {
      const searchable = this.extract(item);
      const tokens = tokenizeSearchText(buildSearchCorpus(item, this.extract));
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
  name?: typeof TOOL_SEARCH_NAME | typeof WORKSPACE_SEARCH_NAME;
  mode?: "auto" | "on" | "off";
  budgetBytes?: number;
  wrap?: (tool: Tool) => Tool;
}

export function toolCatalogBytes(tools: readonly Tool[]): number {
  return Buffer.byteLength(JSON.stringify(toolDefinitions(tools)), "utf8");
}

export function configureToolDiscovery(
  kit: Toolkit,
  opts: ToolDiscoveryOptions = {},
): boolean {
  const mode = opts.mode ?? "auto";
  const name = opts.name ?? TOOL_SEARCH_NAME;
  if (mode === "off" || kit.get(name)) return false;
  const tools = kit.list();
  const budget = opts.budgetBytes ?? AUTO_TOOL_SEARCH_BUDGET_BYTES;
  if (mode === "auto" && toolCatalogBytes(tools) <= budget) return false;

  const directNames = new Set<string>();
  const deferred: Tool[] = [];
  for (const tool of tools) {
    if (CORE_DIRECT_TOOLS.has(tool.name)) directNames.add(tool.name);
    else deferred.push(tool);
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
  const loaded = new Set<string>();
  const loader: Tool = {
    name,
    description:
      "Check QwenPaw names including direct tools, or search deferred tools by task description (mode=search for fuzzy matches) and load their schemas for this reply. " +
      "Call returned names directly on the next step. Preserve double underscores. Existing approval rules still apply.",
    parameters: {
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
    },
    execution: {
      sideEffect: "none",
      concurrencySafe: true,
      safeRetry: true,
    },
    execute(input) {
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
      if (mode !== "search") {
        if (directNames.has(query) || loaded.has(query))
          return result({ loaded: [], available: [query] });
        if (deferred.some((t) => t.name === query)) {
          loaded.add(query);
          return result({ loaded: [query] });
        }
        if (name === WORKSPACE_SEARCH_NAME && query.startsWith("client_")) {
          const local = query.slice(7);
          if (deferred.some((t) => t.name === local) && !loaded.has(local)) {
            loaded.add(local);
            return result({ loaded: [local] });
          }
          if (directNames.has(local) || loaded.has(local))
            return result({ loaded: [], available: [local] });
        }
        if (mode === "exact" || /^[a-zA-Z][a-zA-Z0-9]*_[\w.-]+$/.test(query))
          return result({ loaded: [], not_found: query });
      }
      const matched = index.search(query, limit).map((t) => t.name);
      const available = matched.filter((name) => loaded.has(name));
      const fresh = matched.filter((name) => !loaded.has(name));
      for (const name of fresh) loaded.add(name);
      return result({
        loaded: fresh,
        ...(available.length ? { available } : {}),
      });
    },
  };

  const wrapped = opts.wrap ? opts.wrap(loader) : loader;
  kit.register(wrapped);
  directNames.add(name);
  kit.selectForReply = () => {
    loaded.clear();
    return (name) => directNames.has(name) || loaded.has(name);
  };
  return true;
}
