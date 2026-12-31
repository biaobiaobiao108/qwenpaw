// Agent-facing memory tools. Empty query and not-started backend
// throw ToolResultError, which renders as the error tool result.
import { ToolResultError, type Tool } from "../../agentscope/toolkit.ts";
import type {
  BaseMemoryManager,
  ReMeLightMemoryManager,
} from "./memory-manager.ts";

const MEMORY_SEARCH_DESCRIPTION = `Search memory snippets by keyword and optionally by meaning.

Use this tool before answering questions about prior work,
decisions, dates, people, preferences, or todos. Returns top
relevant snippets with file paths and line numbers.

Args:
    query (\`str\`):
        The semantic search query to find relevant memory snippets.
    max_results (\`int\`, optional):
        Maximum number of search results to return. Defaults to 5.
    min_score (\`float\`, optional):
        Minimum relevance score for results. Defaults to 0; keep this
        at 0 in normal use because ReMe search may mix BM25 and fused
        scores with different scales, and raising it can hide valid
        keyword matches.
    tags (\`list[str]\`, optional):
        Entity tags to filter by. Omit to search all memories;
        use memory_list_tags to discover existing tag names.`;

const MEMORY_LIST_TAGS_DESCRIPTION = `List entity tags and file counts before filtering memory_search.

Args:
    page (\`int\`): 1-based page number.
    page_size (\`int\`): Number of tags per page, between 1 and 1000.`;

export function makeMemorySearchTool(
  manager: BaseMemoryManager,
  scope = "",
  session = "",
): Tool {
  return {
    name: "memory_search",
    description: MEMORY_SEARCH_DESCRIPTION,
    execution: { sideEffect: "read", concurrencySafe: true, safeRetry: true },
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        max_results: { type: "integer", default: 5 },
        min_score: { type: "number", default: 0 },
        tags: { type: "array", items: { type: "string" } },
      },
      required: ["query"],
    },
    execute: async (input) => {
      const query = String(input["query"] ?? "").trim();
      if (!query) throw new ToolResultError("Error: query cannot be empty");
      const result = await manager.memorySearch({
        context: session ? { session, turn: "", followUp: false } : undefined,
        scope,
        query,
        maxResults:
          typeof input["max_results"] === "number"
            ? (input["max_results"] as number)
            : 5,
        minScore:
          typeof input["min_score"] === "number"
            ? (input["min_score"] as number)
            : 0,
        tags: Array.isArray(input["tags"]) ? (input["tags"] as string[]) : null,
      });
      if (!result.ok) throw new ToolResultError(result.text);
      return result.text;
    },
  };
}

export function makeMemoryListTagsTool(manager: ReMeLightMemoryManager): Tool {
  return {
    name: "memory_list_tags",
    description: MEMORY_LIST_TAGS_DESCRIPTION,
    execution: { sideEffect: "read", concurrencySafe: true, safeRetry: true },
    parameters: {
      type: "object",
      properties: {
        page: { type: "integer", default: 1 },
        page_size: { type: "integer", default: 100 },
      },
    },
    execute: async (input) => {
      const result = await manager.memoryListTags({
        page: typeof input["page"] === "number" ? (input["page"] as number) : 1,
        pageSize:
          typeof input["page_size"] === "number"
            ? (input["page_size"] as number)
            : 100,
      });
      if (!result.ok) throw new ToolResultError(result.text);
      return result.text;
    },
  };
}

export function makeMemoryTools(
  manager: BaseMemoryManager,
  scope = "",
  session = "",
): Tool[] {
  const tools: Tool[] = [];
  if (manager.isMemorySearchEnabled())
    tools.push(makeMemorySearchTool(manager, scope, session));
  if (
    !scope &&
    tools.length > 0 &&
    manager.listTagsToolEnabled() &&
    "memoryListTags" in manager
  ) {
    tools.push(makeMemoryListTagsTool(manager as ReMeLightMemoryManager));
  }
  return tools;
}
