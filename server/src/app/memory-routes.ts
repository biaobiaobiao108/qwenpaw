// Resolves the cached per-agent manager from start.ts (started
// lazily on first use), not a live workspace manager.
import { loadRootConfig, configPath } from "../config/root-config.ts";
import { loadAgentProfile } from "../config/agent-config.ts";
import {
  resolveMemoryBackend,
  resolveReMeLightSettings,
} from "../agents/memory/memory-config.ts";
import {
  ReMeLightMemoryManager,
  TagIndexUnavailableError,
  type BaseMemoryManager,
} from "../agents/memory/memory-manager.ts";
import { FactError, hash } from "../agents/memory/facts.ts";
import { ChatsStore } from "../chats/store.ts";
import { jsonResponse as json, readJsonBody } from "./feature-routes.ts";

export interface MemoryRouteDeps {
  workingDir?: string | undefined;
  memoryManagerFor?:
    | ((
        agentId: string,
        workspaceDir: string,
        profile: Record<string, unknown>,
      ) => Promise<BaseMemoryManager> | BaseMemoryManager)
    | undefined;
}

type JsonRecord = Record<string, unknown>;

function detail(message: string, status: number): Response {
  return json({ detail: message }, status);
}

function parseRoute(pathname: string): {
  agentId: string;
  kind:
    | "storage"
    | "facts"
    | "runtime-status"
    | "status"
    | "tags"
    | "tag-files"
    | "graph"
    | "reindex"
    | "reindex-undo";
} | null {
  const undoMatch = pathname.match(
    /^\/api\/agents\/([^/]+)\/memory\/reindex\/undo$/,
  );
  if (undoMatch)
    return { agentId: decodeURIComponent(undoMatch[1]!), kind: "reindex-undo" };
  const reindexMatch = pathname.match(
    /^\/api\/agents\/([^/]+)\/memory\/reindex$/,
  );
  if (reindexMatch)
    return { agentId: decodeURIComponent(reindexMatch[1]!), kind: "reindex" };
  const match = pathname.match(
    /^\/api\/agents\/([^/]+)\/memory\/(storage|facts|runtime-status|status|tags|tag-files|graph)$/,
  );
  if (!match) return null;
  return {
    agentId: decodeURIComponent(match[1]!),
    kind: match[2] as
      | "storage"
      | "facts"
      | "runtime-status"
      | "status"
      | "tags"
      | "tag-files"
      | "graph",
  };
}

async function loadProfileFor(
  workingDir: string,
  agentId: string,
): Promise<{ profile: JsonRecord; workspaceDir: string } | null> {
  const root = await loadRootConfig(configPath(workingDir));
  const profiles = root.agents.profiles as Record<
    string,
    { workspace_dir?: string }
  >;
  if (!(agentId in profiles)) return null;
  const loaded = await loadAgentProfile(workingDir, agentId);
  const profile = (loaded?.profile ?? { id: agentId }) as unknown as JsonRecord;
  const workspaceDir =
    (typeof profile["workspace_dir"] === "string" &&
      (profile["workspace_dir"] as string)) ||
    profiles[agentId]?.workspace_dir ||
    "";
  return { profile, workspaceDir };
}

async function resolveManager(
  deps: MemoryRouteDeps,
  agentId: string,
  workspaceDir: string,
  profile: JsonRecord,
): Promise<BaseMemoryManager | null> {
  if (!deps.memoryManagerFor) return null;
  return deps.memoryManagerFor(agentId, workspaceDir, profile);
}

function runtimeStatusPayload(
  manager: BaseMemoryManager,
  profile: JsonRecord,
): JsonRecord {
  const settings = resolveReMeLightSettings(profile);
  const status = manager.getRuntimeStatus({
    autoMemoryInterval: settings.autoMemoryInterval,
  });
  return {
    ...status,
    embedding_reindex_required: settings.needsReindex,
    embedding_reindex_undo_available:
      settings.needsReindex && settings.pendingReindexEmbeddingConfig !== null,
  };
}

function isDependencyNotStarted(message: string): boolean {
  return (
    message.startsWith("Dependency ") &&
    message.includes(" accessed before start()")
  );
}

export async function handleMemoryRoute(
  req: Request,
  deps: MemoryRouteDeps,
  pathname: string,
): Promise<Response | null> {
  const route = parseRoute(pathname);
  if (route === null) return null;
  const isReindex = route.kind === "reindex" || route.kind === "reindex-undo";
  if (route.kind === "facts" || route.kind === "storage") {
    if (!["GET", "POST"].includes(req.method)) return null;
  } else if (isReindex ? req.method !== "POST" : req.method !== "GET")
    return null;
  const workingDir = deps.workingDir;
  if (!workingDir) return detail("Memory manager is not available", 503);
  const loaded = await loadProfileFor(workingDir, route.agentId);
  if (loaded === null) {
    if (route.kind === "tags" || route.kind === "tag-files") {
      return detail("Agent not found", 404);
    }
    return detail(`Agent '${route.agentId}' not found`, 404);
  }
  const { profile, workspaceDir } = loaded;
  const backend = resolveMemoryBackend(profile);
  if (route.kind === "reindex") {
    if (backend !== "remelight") {
      return detail(
        "Memory index rebuild is only supported by ReMe Light",
        400,
      );
    }
  } else if (route.kind === "reindex-undo") {
    if (backend !== "remelight") {
      return detail(
        "Embedding index undo is only supported by ReMe Light",
        400,
      );
    }
  } else if (route.kind === "runtime-status" || route.kind === "status") {
    if (backend !== "remelight") {
      return detail("Memory status is only supported by ReMe Light", 400);
    }
  } else if (route.kind === "graph") {
    if (backend !== "remelight") {
      return detail("Memory graph is only supported by ReMe Light", 400);
    }
  } else if (backend !== "remelight") {
    return detail("Memory tags are only supported by ReMe Light", 400);
  }
  let manager: BaseMemoryManager | null;
  try {
    manager = await resolveManager(deps, route.agentId, workspaceDir, profile);
  } catch (err) {
    return detail(err instanceof Error ? err.message : String(err), 503);
  }
  if (route.kind === "runtime-status") {
    if (manager === null) return detail("Agent is not running", 503);
    return json(runtimeStatusPayload(manager, profile));
  }
  if (manager === null) {
    return detail("Memory manager is not available", 503);
  }
  if (!(manager instanceof ReMeLightMemoryManager)) {
    return detail("Memory backend does not support actions", 501);
  }
  if (route.kind === "facts" || route.kind === "storage") {
    try {
      let data: JsonRecord = {};
      if (req.method === "POST") {
        if (!req.headers.get("content-type")?.startsWith("application/json"))
          return detail("Expected JSON", 415);
        data = await readJsonBody(req);
        if (route.kind === "storage") {
          if (data.action !== "save" && data.action !== "clean")
            return detail("Invalid storage action", 422);
        } else await manager.changeFact(data);
      }
      if (route.kind === "storage") {
        const response = json(await manager.manageStorage(data));
        response.headers.set("cache-control", "no-store");
        return response;
      }
      const chats = new ChatsStore(workspaceDir, {
        agentId: route.agentId,
      }).load().chats;
      const sources = new Map(
        chats.map((c) => [hash(c.session_id), { id: c.id, name: c.name }]),
      );
      const facts = await manager.listFacts();
      const response = json(
        facts.map((f) => ({
          ...f,
          source: sources.get(f.source) ?? null,
          pendingSource: sources.get(f.pendingSource) ?? null,
          recalls: f.recalls.map((t) => ({
            ...t,
            source: sources.get(t.source) ?? null,
          })),
        })),
      );
      response.headers.set("cache-control", "no-store");
      return response;
    } catch (e) {
      if (e instanceof FactError) return detail(e.message, e.status);
      console.error(
        "Memory center operation failed",
        e instanceof Error ? e.name : "error",
      );
      return detail("Cannot access memory records", 500);
    }
  }
  if (route.kind === "reindex") {
    const scope = new URL(req.url).searchParams.get("scope") ?? "all";
    if (!["all", "bm25", "embedding", "tag"].includes(scope)) {
      return detail("Invalid reindex scope", 422);
    }
    let response;
    try {
      response = await manager.runAction("reindex", { scope });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message === "Memory index rebuild is already running") {
        return detail(message, 409);
      }
      if (scope === "tag") {
        return detail("Memory tag index rebuild failed", 500);
      }
      throw err;
    }
    if (response === null) {
      return detail("ReMe is not started or the reindex job failed", 503);
    }
    if (!response.success) return detail(String(response.answer), 500);
    return json({ status: "completed", scope });
  }
  if (route.kind === "reindex-undo") {
    let response;
    try {
      response = await manager.runAction("undo_reindex");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message === "Memory index rebuild is already running") {
        return detail(message, 409);
      }
      return detail(message, 503);
    }
    if (response === null) {
      return detail("Memory action 'undo_reindex' is unavailable", 503);
    }
    if (!response.success) return detail(String(response.answer), 500);
    return json(response.answer);
  }
  if (route.kind === "status") {
    let response;
    try {
      response = await manager.runAction("status");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!isDependencyNotStarted(message)) throw err;
      return detail(
        "ReMe is not started or status reporting is unavailable",
        503,
      );
    }
    if (response === null) {
      return detail(
        "ReMe is not started or status reporting is unavailable",
        503,
      );
    }
    if (!response.success) {
      return detail(String(response.answer), 500);
    }
    const metadata = response.metadata ?? {};
    const memory = (metadata["status"] as JsonRecord | undefined)?.["memory"];
    if (typeof memory !== "object" || memory === null) {
      return detail("ReMe returned an invalid memory status payload", 500);
    }
    return json({
      ...(memory as JsonRecord),
      runtime: runtimeStatusPayload(manager, profile),
    });
  }
  if (route.kind === "graph") {
    const response = await manager.runAction("graph_snapshot");
    if (response === null) {
      return detail(
        "ReMe is not started or the graph snapshot job failed",
        503,
      );
    }
    if (!response.success) return detail(String(response.answer), 500);
    return json(shapeGraphSnapshot(response.answer, profile));
  }
  // tags / tag-files
  const url = new URL(req.url);
  const page = parsePaging(url.searchParams.get("page"), 1);
  const pageSize = parsePaging(url.searchParams.get("page_size"), 50);
  if (page === null || page < 1) {
    return detail("page must be >= 1", 422);
  }
  if (pageSize === null || pageSize < 1 || pageSize > 100) {
    return detail("page_size must be between 1 and 100", 422);
  }
  let answer: unknown;
  try {
    if (route.kind === "tags") {
      const response = await manager.runAction("list_tags", {
        page,
        page_size: pageSize,
        order_by: "file_count",
        order: "desc",
      });
      if (response === null || !response.success) {
        return detail("Memory tag index is unavailable", 503);
      }
      answer = response.answer;
    } else {
      const tag = url.searchParams.get("tag");
      if (tag === null || tag.length < 1 || tag.length > 192) {
        return detail("tag length must be between 1 and 192", 422);
      }
      const response = await manager.runAction("list_tag_files", {
        tag,
        page,
        page_size: pageSize,
      });
      if (response === null || !response.success) {
        return detail("Memory tag index is unavailable", 503);
      }
      answer = response.answer;
    }
  } catch (err) {
    if (err instanceof TagIndexUnavailableError) {
      return json(
        {
          detail: {
            code: "tag_index_unavailable",
            message: "Memory tag index is unavailable",
            rebuild: { scopes: ["tag"] },
          },
        },
        503,
      );
    }
    return detail(err instanceof Error ? err.message : String(err), 400);
  }
  if (route.kind === "tags") {
    const rec = answer as JsonRecord;
    const items = (Array.isArray(rec["items"]) ? rec["items"] : []).map(
      (pair) => {
        const p = pair as unknown[];
        return { tag: String(p[0]), file_count: Number(p[1]) };
      },
    );
    return json({
      items,
      total_tags: Number(rec["total_tags"] ?? items.length),
      page,
      page_size: pageSize,
    });
  }
  return json(answer);
}

function parsePaging(raw: string | null, fallback: number): number | null {
  if (raw === null) return fallback;
  const value = Number(raw);
  return Number.isInteger(value) ? value : null;
}

function shapeGraphSnapshot(answer: unknown, profile: JsonRecord): JsonRecord {
  const settings = resolveReMeLightSettings(profile);
  const rec = (answer ?? {}) as JsonRecord;
  const rawNodes = Array.isArray(rec["nodes"]) ? rec["nodes"] : [];
  const roots = [
    { section: "daily", root: settings.dailyDir },
    { section: "digest", root: settings.digestDir },
  ]
    .map((r) => ({
      section: r.section,
      root: r.root.replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""),
    }))
    .sort(
      (a, b) =>
        b.root.split("/").filter(Boolean).length -
        a.root.split("/").filter(Boolean).length,
    );
  const nodes = rawNodes.map((node) => {
    const n = { ...(node as JsonRecord) };
    if (n["indexed"] && !n["virtual"]) {
      const path = String(n["path"] ?? "")
        .replace(/\\/g, "/")
        .replace(/^\/+/, "");
      for (const { section, root } of roots) {
        if (!root) continue;
        const prefix = `${root}/`;
        if (path.startsWith(prefix)) {
          n["section"] = section;
          n["relative_path"] = path.slice(prefix.length);
          break;
        }
      }
    }
    return n;
  });
  return {
    version: 1,
    nodes,
    edges: Array.isArray(rec["edges"]) ? rec["edges"] : [],
  };
}
