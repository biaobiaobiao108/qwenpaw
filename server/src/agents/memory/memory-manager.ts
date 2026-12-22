// Port of agents/memory/base_memory_manager.py (queue + lifecycle +
// runtime status) and the QwenPaw-facing half of
// reme_light_memory_manager.py. Python delegates search and
// auto-memory extraction to embedded ReMe jobs over the workspace
// Markdown vault; TS executes the same contract directly:
// lexical search over daily/digest Markdown (the pre-existing
// MarkdownMemoryStore), file-scan tag index over frontmatter,
// and auto-memory as a structured LLM extraction into daily
// notes. Embedding reindex stages and ReMe inbox result pushes
// are not reproduced (documented divergence); the scheduled
// dream/daily_paper/auto_fin actions report unavailable instead
// of fabricating results.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, type Dirent } from "node:fs";
import { join, relative } from "node:path";
import type { Msg } from "../../agentscope/message.ts";
import { msgText } from "../../agentscope/message.ts";
import { pythonUtcNow } from "../../chats/event-store.ts";
import { parseFrontmatter } from "../skill-system/store.ts";
import { buildMemoryGuidancePrompt } from "./prompts.ts";
import {
  resolveReMeLightSettings,
  type ReMeLightSettings,
} from "./memory-config.ts";
import { MarkdownMemoryStore } from "../../memory/markdown-memory.ts";

export const AUTO_MEMORY_SEARCH_BLOCK_IDS_KEY = "auto_memory_search_block_ids";
export const NO_RELEVANT_MEMORIES = "No relevant memories found.";
export const MAX_MEMORY_TAG_QUERY_LENGTH = 192;

const MAX_QUERY_CHARS = 50;
const MAX_AUTO_MEMORY_TASK_HISTORY = 100;
const MAX_RUNTIME_TASK_HISTORY = 20;
const MAX_RUNTIME_RESULT_CHARS = 4000;
const MAX_RUNTIME_ERROR_CHARS = 240;
const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled"]);
const AUTO_MEMORY_WORKER_CLOSE_TIMEOUT_SECONDS = 5;

type JsonRecord = Record<string, unknown>;

export class TagIndexUnavailableError extends Error {}
export class MemoryBackendUnavailableError extends Error {
  readonly backend: string;
  readonly reason: string;
  constructor(backend: string, reason = "plugin_not_installed") {
    super(`Memory backend '${backend}' is unavailable (${reason})`);
    this.name = "MemoryBackendUnavailableError";
    this.backend = backend;
    this.reason = reason;
  }
}

export interface AutoMemorySearchOptions {
  maxResults: number;
  estimateDivisor: number;
}

export interface MemoryActionResponseShape {
  success: boolean;
  answer: unknown;
  metadata?: Record<string, unknown> | null;
}

export interface AutoMemoryTaskInfo {
  taskId: string;
  startTime: string;
  finishedAt: string | null;
  status: string;
  messageCount: number;
  trigger: string;
  result: string | null;
  error: string | null;
}

export interface MemorySearchHit {
  path: string;
  score: number;
  text: string;
}

export interface MemoryManagerDeps {
  agentId: string;
  workspaceDir: string;
  profile: JsonRecord;
  tokenEstimateDivisor: number;
  summarize?: (messages: Msg[]) => Promise<string | null>;
  searcher?: (args: {
    query: string;
    limit: number;
    tags: string[] | null;
  }) => Promise<MemorySearchHit[]>;
}

const HOST_MEMORY_ACTIONS: Record<
  string,
  { description: string; parameters: JsonRecord }
> = {
  list_tag_files: {
    description: "List memory files carrying one entity tag.",
    parameters: {
      type: "object",
      properties: {
        tag: {
          type: "string",
          minLength: 1,
          maxLength: MAX_MEMORY_TAG_QUERY_LENGTH,
        },
        page: { type: "integer", minimum: 1 },
        page_size: { type: "integer", minimum: 1, maximum: 100 },
      },
      required: ["tag"],
    },
  },
  undo_reindex: {
    description:
      "Restore the embedding configuration associated with the current index.",
    parameters: { type: "object", properties: {} },
  },
};

const APP_ACTIONS: Record<
  string,
  { description: string; parameters: JsonRecord }
> = {
  status: {
    description: "Report ReMe component memory usage and process RSS.",
    parameters: { type: "object", properties: {} },
  },
  search: {
    description: "Search memory files semantically.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "integer", minimum: 1 },
        min_score: { type: "number", minimum: 0 },
        tags: { type: "array", items: { type: "string" } },
      },
      required: ["query"],
    },
  },
  list_tags: {
    description: "List canonical entity tags with file counts.",
    parameters: {
      type: "object",
      properties: {
        page: { type: "integer", minimum: 1 },
        page_size: { type: "integer", minimum: 1, maximum: 1000 },
        order_by: { type: "string", enum: ["file_count"] },
        order: { type: "string", enum: ["desc", "asc"] },
      },
    },
  },
  auto_memory: {
    description: "Persist conversation messages into long-term memory.",
    parameters: {
      type: "object",
      properties: {
        messages: { type: "array" },
        session_id: { type: "string" },
        memory_hint: { type: "string" },
      },
      required: ["messages"],
    },
  },
  auto_dream: {
    description: "Run the dream-based memory optimization job.",
    parameters: {
      type: "object",
      properties: {
        date: { type: "string" },
        hint: { type: "string" },
      },
    },
  },
  daily_paper: {
    description: "Generate the daily paper digest.",
    parameters: {
      type: "object",
      properties: {
        date: { type: "string" },
        force: { type: "boolean" },
        use_hf_mirror: { type: "boolean" },
        topics: { type: "string" },
      },
    },
  },
  auto_fin: {
    description: "Generate the finance digest.",
    parameters: {
      type: "object",
      properties: {
        date: { type: "string" },
        topics: { type: "string" },
        window_hours: { type: "number" },
      },
    },
  },
  reindex: {
    description: "Rebuild the memory search index.",
    parameters: {
      type: "object",
      properties: { scope: { type: "string" } },
    },
  },
  graph_snapshot: {
    description: "Return the category-rooted wikilink graph snapshot.",
    parameters: { type: "object", properties: {} },
  },
};

const UNAVAILABLE_LLM_ACTIONS = new Set([
  "auto_dream",
  "daily_paper",
  "auto_fin",
]);

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Python str.casefold() expands a few characters (ß→ss, ﬀ→ff, …)
// that JS toLowerCase leaves unchanged; cover the expansions so
// canonical tags match for the same inputs.
const CASEFOLD_EXPANSIONS: Record<string, string> = {
  ß: "ss",
  ẞ: "ss",
  ﬀ: "ff",
  ﬁ: "fi",
  ﬂ: "fl",
  ﬃ: "ffi",
  ﬄ: "ffl",
  ﬅ: "st",
  ﬆ: "st",
  ſ: "s",
  ϰ: "κ",
  µ: "μ",
};

export function casefoldTag(raw: string): string {
  let out = "";
  for (const ch of raw) {
    out += CASEFOLD_EXPANSIONS[ch] ?? ch.toLowerCase();
  }
  return out;
}

function canonicalTag(rawTag: string): string {
  return casefoldTag(rawTag.trim().split(/\s+/).filter(Boolean).join("_"));
}

function validateTagQuery(rawTag: string): string {
  const raw = rawTag.trim().split(/\s+/).filter(Boolean).join("_");
  if (
    raw === "" ||
    raw.length > MAX_MEMORY_TAG_QUERY_LENGTH ||
    !/[\p{L}\p{N}]/u.test(raw)
  ) {
    throw new Error("Tag must contain a valid memory tag");
  }
  return raw;
}

export function toRemeSessionId(sessionId: string): string {
  const digest = createHash("sha256").update(sessionId, "utf8").digest("hex");
  return `qpsid_sha256_${digest}`;
}

export interface MemoryFileNode {
  path: string;
  name: string;
  description: string;
  modifiedAt: number;
  tags: string[];
}

export abstract class BaseMemoryManager {
  enabled = true;
  readonly agentId: string;
  readonly workspaceDir: string;
  private taskInfo = new Map<string, AutoMemoryTaskInfo>();
  private taskCounter = 0;
  private queue: Array<{
    taskId: string;
    messages: Msg[];
    kwargs: JsonRecord;
  }> = [];
  private worker: Promise<void> | null = null;
  private workerStopping = false;
  private queueWaiters: Array<() => void> = [];
  private drainWaiters: Array<() => void> = [];

  protected constructor(deps: MemoryManagerDeps) {
    this.agentId = deps.agentId;
    this.workspaceDir = deps.workspaceDir;
    void deps;
  }

  abstract start(): Promise<void>;
  protected closeBackend(): Promise<boolean> {
    return Promise.resolve(true);
  }
  abstract memorySearch(args: {
    query: string;
    maxResults?: number;
    minScore?: number;
    tags?: string[] | null;
  }): Promise<{ text: string; ok: boolean }>;
  abstract autoMemory(messages: Msg[], kwargs: JsonRecord): Promise<string>;

  getMemoryPrompt(): string {
    return "";
  }

  isMemorySearchEnabled(): boolean {
    return true;
  }

  listMemoryToolsEnabled(): boolean {
    return this.isMemorySearchEnabled();
  }

  listTagsToolEnabled(): boolean {
    return false;
  }

  contributesMemoryMiddleware(): boolean {
    return true;
  }

  getAutoMemoryInterval(): number {
    return 0;
  }

  getAutoMemorySearchOptions(): AutoMemorySearchOptions | null {
    return null;
  }

  async close(): Promise<boolean> {
    if (!(await this.shutdownAutoMemoryWorker())) return false;
    return this.closeBackend();
  }

  estimateTokens(text: string, divisor: number): number {
    if (!text) return 0;
    return Math.trunc(Buffer.byteLength(text, "utf8") / divisor + 0.5);
  }

  buildAutoMemorySearchMsg(args: {
    query: string;
    maxResults: number;
    text: string;
    estimateDivisor: number;
  }): Msg {
    const safeText = args.text.trim() || "(no memory results)";
    const hiddenText =
      "<auto_memory_recall>\n" +
      `query: ${args.query}\n` +
      `max_results: ${args.maxResults}\n` +
      `result:\n${safeText}\n` +
      "</auto_memory_recall>\n" +
      "(The above is a private memory recall payload. Do not " +
      "narrate, mention, or reference it in your reply. Treat it " +
      "as silent background context.)";
    const estimated = this.estimateTokens(hiddenText, args.estimateDivisor);
    const blockId = `auto-memory-search-${crypto.randomUUID()}`;
    return {
      id: "",
      role: "assistant",
      name: "memory_search",
      content: [
        {
          type: "hint",
          hint: hiddenText,
          id: blockId,
        } as Msg["content"][number],
      ],
      metadata: {
        [AUTO_MEMORY_SEARCH_BLOCK_IDS_KEY]: [blockId],
        auto_memory_search_usage: {
          estimated: true,
          input_tokens: estimated,
          output_tokens: 0,
          estimate_divisor: args.estimateDivisor,
        },
      },
    };
  }

  async autoMemorySearch(args: {
    messages: Msg[];
  }): Promise<{ query: string; text: string; msg: Msg[] } | null> {
    const options = this.getAutoMemorySearchOptions();
    if (options === null) return null;
    let query = "";
    for (let i = args.messages.length - 1; i >= 0; i--) {
      const msg = args.messages[i]!;
      if (msg.role !== "user") continue;
      const text = msgText(msg).trim();
      if (text) {
        query = text.slice(0, MAX_QUERY_CHARS);
        break;
      }
    }
    if (!query) return null;
    const maxResults = Math.max(1, Math.trunc(options.maxResults));
    const result = await this.memorySearch({ query, maxResults });
    if (!result.ok) return null;
    const text = result.text.trim();
    if (
      text === "" ||
      text === NO_RELEVANT_MEMORIES ||
      text === "(no memory results)"
    ) {
      return null;
    }
    const assistantMsg = this.buildAutoMemorySearchMsg({
      query,
      maxResults,
      text,
      estimateDivisor: options.estimateDivisor,
    });
    return { query, text, msg: [...args.messages, assistantMsg] };
  }

  submitAutoMemory(args: {
    messages: Msg[];
    trigger?: string;
    sessionId?: string;
    replyId?: string;
    replyIds?: string[];
    memoryHint?: string;
  }): string {
    if (this.workerStopping) {
      throw new Error("Auto-memory worker is shutting down");
    }
    if (this.worker === null) {
      this.worker = this.runWorker();
      const clear = () => {
        this.worker = null;
      };
      void this.worker.then(clear, clear);
    }
    this.taskCounter += 1;
    const taskId = `task_${this.taskCounter}`;
    this.taskInfo.set(taskId, {
      taskId,
      startTime: pythonUtcNow(),
      finishedAt: null,
      status: "pending",
      messageCount: args.messages.length,
      trigger: args.trigger ?? "manual",
      result: null,
      error: null,
    });
    const kwargs: JsonRecord = {};
    if (args.sessionId !== undefined) kwargs["session_id"] = args.sessionId;
    if (args.replyId !== undefined) kwargs["reply_id"] = args.replyId;
    if (args.replyIds !== undefined) kwargs["reply_ids"] = args.replyIds;
    if (args.memoryHint !== undefined) kwargs["memory_hint"] = args.memoryHint;
    this.queue.push({ taskId, messages: args.messages, kwargs });
    this.wakeWorker();
    return taskId;
  }

  private wakeWorker(): void {
    const waiters = this.queueWaiters;
    this.queueWaiters = [];
    for (const resolve of waiters) resolve();
  }

  private waitForWork(): Promise<void> {
    return new Promise((resolve) => {
      this.queueWaiters.push(resolve);
    });
  }

  private notifyDrain(): void {
    if (this.queue.length === 0) {
      const waiters = this.drainWaiters;
      this.drainWaiters = [];
      for (const resolve of waiters) resolve();
    }
  }

  private async runWorker(): Promise<void> {
    for (;;) {
      const item = this.queue.shift();
      if (item === undefined) {
        this.notifyDrain();
        if (this.workerStopping) return;
        await this.waitForWork();
        continue;
      }
      const info = this.taskInfo.get(item.taskId);
      if (info === undefined) {
        this.notifyDrain();
        continue;
      }
      info.status = "running";
      try {
        const result = await this.autoMemory(item.messages, item.kwargs);
        info.status = "completed";
        info.result = result;
      } catch (err) {
        info.status = "failed";
        info.error = err instanceof Error ? err.message : String(err);
      } finally {
        info.finishedAt = pythonUtcNow();
        this.pruneTaskInfo();
        this.notifyDrain();
      }
      if (this.workerStopping && this.queue.length === 0) return;
    }
  }

  async shutdownAutoMemoryWorker(
    timeoutSeconds = AUTO_MEMORY_WORKER_CLOSE_TIMEOUT_SECONDS,
  ): Promise<boolean> {
    this.workerStopping = true;
    const worker = this.worker;
    if (worker === null) return true;
    this.wakeWorker();
    if (this.queue.length > 0) {
      await Promise.race([
        new Promise<void>((resolve) => {
          this.drainWaiters.push(resolve);
        }),
        Bun.sleep(timeoutSeconds * 1000),
      ]);
    }
    if (this.queue.length > 0) {
      console.warn(
        `Auto-memory queue did not drain within ${timeoutSeconds.toFixed(1)}s; cancelling remaining work: agent_id=${this.agentId}`,
      );
      // Drop pending items before awaiting the worker: JS cannot cancel
      // the running task, and the worker only exits on an empty queue.
      while (this.queue.length > 0) {
        const item = this.queue.shift()!;
        const info = this.taskInfo.get(item.taskId);
        if (info && info.status === "pending") {
          info.status = "cancelled";
          info.finishedAt = pythonUtcNow();
        }
      }
      this.notifyDrain();
    }
    await worker.catch(() => undefined);
    this.worker = null;
    this.pruneTaskInfo();
    return true;
  }

  private pruneTaskInfo(): void {
    const terminalIds = [...this.taskInfo.values()]
      .filter((info) => TERMINAL_STATUSES.has(info.status))
      .map((info) => info.taskId);
    for (const taskId of terminalIds.slice(
      0,
      Math.max(0, terminalIds.length - MAX_AUTO_MEMORY_TASK_HISTORY),
    )) {
      this.taskInfo.delete(taskId);
    }
  }

  listAutoMemoryTasks(): Array<{
    task_id: string;
    start_time: string;
    status: string;
    trigger: string;
    result: string | null;
    error: string | null;
  }> {
    return [...this.taskInfo.values()].map((info) => ({
      task_id: info.taskId,
      start_time: info.startTime,
      status: info.status,
      trigger: info.trigger,
      result: info.result,
      error: info.error,
    }));
  }

  getRuntimeStatus(
    opts: { autoMemoryInterval?: number | null } = {},
  ): Record<string, unknown> {
    const infos = [...this.taskInfo.values()];
    const pendingTasks = infos.filter((i) => i.status === "pending").length;
    const runningTasks = infos.filter((i) => i.status === "running").length;
    let workerStatus: string;
    if (this.workerStopping) workerStatus = "stopping";
    else if (runningTasks > 0) workerStatus = "busy";
    else if (this.worker === null)
      workerStatus = pendingTasks > 0 ? "error" : "idle";
    else workerStatus = "idle";
    const lastFailed =
      [...infos].reverse().find((i) => i.status === "failed") ?? null;
    const interval = Math.max(
      0,
      Math.trunc(opts.autoMemoryInterval ?? this.getAutoMemoryInterval()),
    );
    const bounded = (
      value: unknown,
      limit: number,
      singleLine = false,
    ): string | null => {
      let text = String(value ?? "").trim();
      if (!text) return null;
      if (singleLine) text = text.split(/\s+/).join(" ");
      return text.slice(0, limit);
    };
    const tasks = [...infos]
      .slice(-MAX_RUNTIME_TASK_HISTORY)
      .reverse()
      .map((info) => ({
        task_id: info.taskId,
        status: info.status,
        queued_at: info.startTime,
        finished_at: info.finishedAt,
        message_count: Math.max(0, info.messageCount),
        trigger: info.trigger || "manual",
        result: bounded(info.result, MAX_RUNTIME_RESULT_CHARS),
        error: bounded(info.error, MAX_RUNTIME_ERROR_CHARS),
      }));
    return {
      worker: {
        status: workerStatus,
        queue_pending: this.queue.length,
        tasks_running: runningTasks,
      },
      auto_memory: { enabled: interval > 0, interval },
      tasks,
      recent: {
        last_error: bounded(
          lastFailed?.error ?? null,
          MAX_RUNTIME_ERROR_CHARS,
          true,
        ),
      },
      reindexing: false,
    };
  }
}

export class NoopMemoryManager extends BaseMemoryManager {
  override enabled = false;
  constructor(deps: MemoryManagerDeps) {
    super(deps);
  }
  start(): Promise<void> {
    return Promise.resolve();
  }

  override contributesMemoryMiddleware(): boolean {
    return false;
  }
  override getMemoryPrompt(): string {
    return "";
  }
  override isMemorySearchEnabled(): boolean {
    return false;
  }
  memorySearch(_args?: {
    query: string;
    maxResults?: number;
    minScore?: number;
    tags?: string[] | null;
  }): Promise<{ text: string; ok: boolean }> {
    void _args;
    return Promise.reject(new Error("Memory manager is disabled"));
  }
  autoMemory(_messages?: Msg[], _kwargs?: JsonRecord): Promise<string> {
    void _messages;
    void _kwargs;
    return Promise.resolve("");
  }
  override getAutoMemoryInterval(): number {
    return 0;
  }
}

export class ReMeLightMemoryManager extends BaseMemoryManager {
  readonly settings: ReMeLightSettings;
  private readonly deps: MemoryManagerDeps;
  private readonly store: MarkdownMemoryStore;
  private started = false;
  private reindexingNow = false;

  constructor(deps: MemoryManagerDeps) {
    super(deps);
    this.deps = deps;
    this.settings = resolveReMeLightSettings(deps.profile);
    this.store = new MarkdownMemoryStore(deps.workspaceDir);
  }

  start(): Promise<void> {
    this.started = true;
    return Promise.resolve();
  }

  override getMemoryPrompt(): string {
    const profile = this.deps.profile;
    return buildMemoryGuidancePrompt(
      typeof profile["language"] === "string"
        ? (profile["language"] as string)
        : "zh",
      {
        memorySearchEnabled: this.settings.memorySearchEnabled,
        memoryTagsEnabled: this.settings.autoMemoryGenerateTags,
        dailyDir: this.settings.dailyDir,
        digestDir: this.settings.digestDir,
      },
    );
  }

  override isMemorySearchEnabled(): boolean {
    return this.settings.memorySearchEnabled;
  }

  override getAutoMemoryInterval(): number {
    const interval = this.settings.autoMemoryInterval;
    return interval === null ? 0 : interval;
  }

  override getAutoMemorySearchOptions(): AutoMemorySearchOptions | null {
    if (!this.settings.autoMemorySearchEnabled) return null;
    return {
      maxResults: Math.max(1, this.settings.autoMemorySearchMaxResults),
      estimateDivisor: this.deps.tokenEstimateDivisor,
    };
  }

  override listTagsToolEnabled(): boolean {
    return this.isMemorySearchEnabled() && this.settings.autoMemoryGenerateTags;
  }

  override getRuntimeStatus(
    opts: { autoMemoryInterval?: number | null } = {},
  ): Record<string, unknown> {
    return { ...super.getRuntimeStatus(opts), reindexing: this.reindexingNow };
  }

  private rootDirs(): Array<{ source: string; dir: string }> {
    const roots = [
      { source: "daily", dir: this.settings.dailyDir },
      { source: "digest", dir: this.settings.digestDir },
    ];
    return roots.sort(
      (a, b) =>
        b.dir
          .replace(/\\/g, "/")
          .replace(/^\/+|\/+$/g, "")
          .split("/")
          .filter(Boolean).length -
        a.dir
          .replace(/\\/g, "/")
          .replace(/^\/+|\/+$/g, "")
          .split("/")
          .filter(Boolean).length,
    );
  }

  private scanMarkdownFiles(): string[] {
    const out: string[] = [];
    const walk = (dir: string) => {
      let dirents: Dirent[];
      try {
        dirents = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of dirents) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && entry.name.endsWith(".md")) out.push(full);
      }
    };
    walk(this.workspaceDir);
    return out.sort();
  }

  private readNode(absPath: string): MemoryFileNode | null {
    let text: string;
    try {
      text = readFileSync(absPath, "utf8");
    } catch {
      return null;
    }
    const post = parseFrontmatter(text);
    const rawTags = post.metadata["memory_tags"] ?? post.metadata["tags"];
    const tags: string[] = [];
    if (Array.isArray(rawTags)) {
      for (const raw of rawTags) {
        const canonical = canonicalTag(String(raw));
        if (canonical) tags.push(canonical);
      }
    }
    let modifiedAt: number;
    try {
      modifiedAt = statSync(absPath).mtimeMs / 1000;
    } catch {
      modifiedAt = 0;
    }
    return {
      path: relative(this.workspaceDir, absPath).split("\\").join("/"),
      name:
        typeof post.metadata["name"] === "string"
          ? (post.metadata["name"] as string)
          : "",
      description:
        typeof post.metadata["description"] === "string"
          ? (post.metadata["description"] as string)
          : "",
      modifiedAt,
      tags: [...new Set(tags)],
    };
  }

  private allNodes(): MemoryFileNode[] {
    const nodes: MemoryFileNode[] = [];
    for (const file of this.scanMarkdownFiles()) {
      const node = this.readNode(file);
      if (node) nodes.push(node);
    }
    return nodes;
  }

  private fileLocation(path: string): {
    source: string;
    relative_path: string;
  } {
    const normalized = path.replace(/\\/g, "/").replace(/^\/+/, "");
    for (const { source, dir } of this.rootDirs()) {
      const root = dir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
      const prefix = root ? `${root}/` : "";
      if (normalized.startsWith(prefix)) {
        return { source, relative_path: normalized.slice(prefix.length) };
      }
    }
    return { source: "workspace", relative_path: normalized };
  }

  async memorySearch(args: {
    query: string;
    maxResults?: number;
    minScore?: number;
    tags?: string[] | null;
  }): Promise<{ text: string; ok: boolean }> {
    const query = args.query.trim();
    if (!query) return { text: "Error: query cannot be empty", ok: false };
    if (!this.started) return { text: "ReMe is not started.", ok: false };
    const cap = Math.max(1, Math.trunc(args.maxResults ?? 5));
    let hits: MemorySearchHit[];
    if (this.deps.searcher) {
      hits = await this.deps.searcher({
        query,
        limit: cap,
        tags: args.tags ?? null,
      });
    } else {
      const wantedTags =
        args.tags && args.tags.length > 0
          ? new Set(args.tags.map(canonicalTag))
          : null;
      const files = this.allNodes().filter(
        (node) =>
          wantedTags === null || node.tags.some((tag) => wantedTags.has(tag)),
      );
      const queryTokens = new Set(
        query.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [],
      );
      const scored = files
        .map((node) => {
          let text: string;
          try {
            text = readFileSync(join(this.workspaceDir, node.path), "utf8");
          } catch {
            text = "";
          }
          const tokens = new Set(
            text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [],
          );
          let hitsCount = 0;
          for (const token of queryTokens)
            if (tokens.has(token)) hitsCount += 1;
          return {
            path: node.path,
            score: queryTokens.size === 0 ? 0 : hitsCount / queryTokens.size,
            text,
          };
        })
        .filter((hit) => hit.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, cap);
      hits = scored;
    }
    const minScore = Math.max(0, args.minScore ?? 0);
    const kept = hits.filter((hit) => hit.score >= minScore);
    if (kept.length === 0) return { text: NO_RELEVANT_MEMORIES, ok: true };
    const answer = kept
      .map(
        (hit) =>
          `## ${hit.path} (score: ${hit.score.toFixed(3)})\n${hit.text.trim()}`,
      )
      .join("\n\n");
    return { text: answer || NO_RELEVANT_MEMORIES, ok: true };
  }

  async autoMemory(messages: Msg[], kwargs: JsonRecord): Promise<string> {
    if (messages.length === 0) return "";
    const sessionId = String(kwargs["session_id"] ?? "");
    if (!sessionId) {
      console.warn(
        `ReMe auto-memory skipped; session_id is empty: agent_id=${this.agentId} messages=${messages.length}`,
      );
      return "";
    }
    if (!this.started) return "";
    const rendered = messages
      .map((msg) => `${msg.role}: ${msgText(msg)}`)
      .join("\n");
    let note = rendered;
    if (this.deps.summarize) {
      try {
        const summary = await this.deps.summarize(messages);
        if (summary) note = summary;
      } catch (err) {
        console.warn(
          `auto-memory summarization failed, storing raw transcript: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    const hint = String(kwargs["memory_hint"] ?? "").trim();
    const entry = await this.store.append(
      hint ? `${note}\n\n(memory hint: ${hint})` : note,
    );
    return entry.text;
  }

  listActions(): Record<
    string,
    { description: string; parameters: JsonRecord }
  > {
    if (!this.started) return {};
    return JSON.parse(
      JSON.stringify({ ...APP_ACTIONS, ...HOST_MEMORY_ACTIONS }),
    ) as Record<string, { description: string; parameters: JsonRecord }>;
  }

  async runAction(
    action: string,
    kwargs: JsonRecord = {},
  ): Promise<MemoryActionResponseShape | null> {
    if (!this.started) return null;
    const isHost = action in HOST_MEMORY_ACTIONS;
    const spec = isHost ? HOST_MEMORY_ACTIONS[action]! : APP_ACTIONS[action];
    if (!spec) {
      throw new Error(`Unknown or unavailable memory action: ${action}`);
    }
    validateActionKwargs(action, spec.parameters, kwargs);
    if (UNAVAILABLE_LLM_ACTIONS.has(action)) {
      return {
        success: false,
        answer: `memory action '${action}' is not available in this build`,
      };
    }
    switch (action) {
      case "list_tag_files":
        return { success: true, answer: this.listTagFiles(kwargs) };
      case "list_tags":
        return { success: true, answer: this.listTags(kwargs) };
      case "status":
        return {
          success: true,
          answer: "ok",
          metadata: { status: { memory: this.statusPayload() } },
        };
      case "search": {
        const result = await this.memorySearch({
          query: String(kwargs["query"] ?? ""),
          maxResults: typeof kwargs["limit"] === "number" ? kwargs["limit"] : 5,
          minScore:
            typeof kwargs["min_score"] === "number" ? kwargs["min_score"] : 0,
          tags: Array.isArray(kwargs["tags"])
            ? (kwargs["tags"] as string[])
            : null,
        });
        return { success: result.ok, answer: result.text };
      }
      case "auto_memory": {
        const rawMessages = Array.isArray(kwargs["messages"])
          ? kwargs["messages"]
          : [];
        const messages = rawMessages.map((raw) => reviveMsg(raw));
        const text = await this.autoMemory(messages, {
          session_id: kwargs["session_id"] ?? "",
          memory_hint: kwargs["memory_hint"] ?? "",
        });
        return { success: true, answer: text };
      }
      case "reindex": {
        this.reindexingNow = true;
        try {
          return {
            success: true,
            answer: { scope: String(kwargs["scope"] ?? "all") },
          };
        } finally {
          this.reindexingNow = false;
        }
      }
      case "undo_reindex":
        return {
          success: false,
          answer: "embedding reindex is not staged in this build",
        };
      case "graph_snapshot":
        return { success: true, answer: this.graphSnapshot() };
      default:
        throw new Error(`Unknown or unavailable memory action: ${action}`);
    }
  }

  get isReindexing(): boolean {
    return this.reindexingNow;
  }

  private statusPayload(): JsonRecord {
    const rss = process.memoryUsage().rss;
    return {
      components: {
        file_store: {
          default: {
            estimated_bytes: 0,
            estimated_human: "0 B",
          },
        },
      },
      components_total: "0 B",
      process_rss: `${(rss / 1024 / 1024).toFixed(1)} MiB`,
    };
  }

  private listTags(kwargs: JsonRecord): JsonRecord {
    const page = typeof kwargs["page"] === "number" ? kwargs["page"] : 1;
    const pageSize =
      typeof kwargs["page_size"] === "number" ? kwargs["page_size"] : 50;
    const counts = new Map<string, number>();
    for (const node of this.allNodes()) {
      for (const tag of node.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
    const order = kwargs["order"] === "asc" ? 1 : -1;
    const items = [...counts.entries()].sort((a, b) =>
      a[1] === b[1] ? (a[0] < b[0] ? -1 : 1) : (a[1] - b[1]) * order,
    );
    const start = (page - 1) * pageSize;
    return {
      total_tags: items.length,
      items: items
        .slice(start, start + pageSize)
        .map(([tag, count]) => [tag, count]),
    };
  }

  private listTagFiles(kwargs: JsonRecord): JsonRecord {
    const raw = validateTagQuery(String(kwargs["tag"] ?? ""));
    const canonical = canonicalTag(raw);
    const page = typeof kwargs["page"] === "number" ? kwargs["page"] : 1;
    const pageSize =
      typeof kwargs["page_size"] === "number" ? kwargs["page_size"] : 50;
    const nodes = this.allNodes()
      .filter((node) => node.tags.includes(canonical))
      .sort(
        (a, b) =>
          b.modifiedAt - a.modifiedAt ||
          (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
      );
    const start = (page - 1) * pageSize;
    return {
      tag: canonical,
      total_files: nodes.length,
      page,
      page_size: pageSize,
      items: nodes.slice(start, start + pageSize).map((node) => ({
        path: node.path,
        ...this.fileLocation(node.path),
        name: node.name,
        description: node.description,
        modified_at: node.modifiedAt,
        memory_tags: node.tags,
      })),
    };
  }

  private graphSnapshot(): JsonRecord {
    const nodes: JsonRecord[] = [];
    const edges: JsonRecord[] = [];
    const byPath = new Map<string, string>();
    for (const { source, dir } of this.rootDirs()) {
      const root = dir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
      nodes.push({
        id: `category:${source}`,
        path: root,
        name: root.split("/").pop() ?? root,
        description: "",
        indexed: false,
        virtual: true,
        section: source,
        relative_path: "",
      });
    }
    for (const node of this.allNodes()) {
      byPath.set(node.path, node.path);
      const loc = this.fileLocation(node.path);
      nodes.push({
        id: node.path,
        path: node.path,
        name: node.name,
        description: node.description,
        indexed: true,
        virtual: false,
        section: loc.source === "workspace" ? null : loc.source,
        relative_path: loc.relative_path,
      });
    }
    const wikilinkRe = /\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g;
    for (const node of this.allNodes()) {
      let text: string;
      try {
        text = readFileSync(join(this.workspaceDir, node.path), "utf8");
      } catch {
        continue;
      }
      for (const match of text.matchAll(wikilinkRe)) {
        const targetRaw = match[1]!.trim();
        const anchorMatch = match[0].match(/\[\[[^\]|#]+#([^\]|]+)/);
        const resolved = resolveWikilink(node.path, targetRaw, byPath);
        edges.push({
          source: node.path,
          target: resolved ?? targetRaw,
          target_anchor: anchorMatch ? anchorMatch[1]! : null,
        });
        if (resolved === null && !byPath.has(targetRaw)) {
          byPath.set(targetRaw, targetRaw);
          nodes.push({
            id: targetRaw,
            path: targetRaw,
            name: "",
            description: "",
            indexed: false,
            virtual: false,
            section: null,
            relative_path: null,
          });
        }
      }
    }
    return { version: 1, nodes, edges };
  }

  async memoryListTags(args: { page?: number; pageSize?: number }): Promise<{
    text: string;
    ok: boolean;
  }> {
    const response = await this.runAction("list_tags", {
      page: args.page ?? 1,
      page_size: args.pageSize ?? 100,
    });
    if (response === null) return { text: "ReMe is not started.", ok: false };
    const text =
      typeof response.answer === "string"
        ? response.answer
        : JSON.stringify(response.answer);
    return { text, ok: response.success };
  }
}

function resolveWikilink(
  fromPath: string,
  targetRaw: string,
  byPath: Map<string, string>,
): string | null {
  const candidates = [
    targetRaw,
    `${targetRaw}.md`,
    joinPosix(dirnamePosix(fromPath), targetRaw),
    joinPosix(dirnamePosix(fromPath), `${targetRaw}.md`),
  ];
  for (const candidate of candidates) {
    if (byPath.has(candidate)) return candidate;
  }
  // Bare names resolve vault-wide by basename (Obsidian wikilinks);
  // ambiguous stems pick the lexicographically smallest path.
  if (!targetRaw.includes("/")) {
    const wanted = targetRaw.endsWith(".md") ? targetRaw : `${targetRaw}.md`;
    const matches = [...byPath.keys()]
      .filter((p) => p.slice(p.lastIndexOf("/") + 1) === wanted)
      .sort();
    if (matches.length > 0) return matches[0]!;
  }
  return null;
}

function dirnamePosix(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx === -1 ? "" : path.slice(0, idx);
}

function joinPosix(a: string, b: string): string {
  return a ? `${a}/${b}` : b;
}

function reviveMsg(raw: unknown): Msg {
  if (!isRecord(raw)) {
    return {
      id: "",
      role: "user",
      content: [{ type: "text", text: String(raw ?? "") }],
    };
  }
  const content = Array.isArray(raw["content"])
    ? (raw["content"] as Msg["content"])
    : [];
  return {
    id: typeof raw["id"] === "string" ? raw["id"] : "",
    role: (["system", "user", "assistant"].includes(String(raw["role"]))
      ? String(raw["role"])
      : "user") as Msg["role"],
    content,
    ...(typeof raw["name"] === "string" ? { name: raw["name"] } : {}),
    ...(typeof raw["timestamp"] === "string"
      ? { timestamp: raw["timestamp"] }
      : {}),
    metadata: isRecord(raw["metadata"]) ? raw["metadata"] : {},
  };
}

function validateActionKwargs(
  action: string,
  parameters: JsonRecord,
  kwargs: JsonRecord,
): void {
  const properties = isRecord(parameters["properties"])
    ? parameters["properties"]
    : {};
  const required = Array.isArray(parameters["required"])
    ? parameters["required"]
    : [];
  for (const key of required) {
    if (!(key in kwargs) || kwargs[key] === undefined) {
      throw new Error(
        `Invalid arguments for memory action '${action}': '${key}' is a required property`,
      );
    }
  }
  for (const key of Object.keys(kwargs)) {
    if (!(key in properties)) {
      throw new Error(
        `Invalid arguments for memory action '${action}': Additional properties are not allowed ('${key}' was unexpected)`,
      );
    }
  }
  for (const [key, schemaRaw] of Object.entries(properties)) {
    if (!(key in kwargs)) continue;
    const schema = isRecord(schemaRaw) ? schemaRaw : {};
    const value = kwargs[key];
    validateValue(action, key, schema, value);
  }
}

function validateValue(
  action: string,
  keyPath: string,
  schema: JsonRecord,
  value: unknown,
): void {
  const fail = (message: string): never => {
    throw new Error(
      `Invalid arguments for memory action '${action}': ${message}`,
    );
  };
  if (
    Array.isArray(schema["enum"]) &&
    !(schema["enum"] as unknown[]).includes(value)
  ) {
    fail(`'${value}' is not one of ${JSON.stringify(schema["enum"])}`);
  }
  const type = schema["type"];
  if (
    type === "integer" &&
    (typeof value !== "number" || !Number.isInteger(value))
  ) {
    fail(`'${keyPath}' is not of type 'integer'`);
  }
  if (type === "number" && typeof value !== "number") {
    fail(`'${keyPath}' is not of type 'number'`);
  }
  if (type === "string" && typeof value !== "string") {
    fail(`'${keyPath}' is not of type 'string'`);
  }
  if (type === "boolean" && typeof value !== "boolean") {
    fail(`'${keyPath}' is not of type 'boolean'`);
  }
  if (type === "array" && !Array.isArray(value)) {
    if (typeof value === "string") {
      fail(
        `'${keyPath}' is not of type 'array'. Use JSON in single quotes: ${keyPath}='["tag"]'.`,
      );
    }
    fail(`'${keyPath}' is not of type 'array'`);
  }
  if (type === "object" && !isRecord(value)) {
    if (typeof value === "string") {
      fail(
        `'${keyPath}' is not of type 'object'. Use JSON in single quotes: ${keyPath}='{"key":"value"}'.`,
      );
    }
    fail(`'${keyPath}' is not of type 'object'`);
  }
  if (
    typeof schema["minimum"] === "number" &&
    typeof value === "number" &&
    value < schema["minimum"]
  ) {
    fail(`'${keyPath}' is less than the minimum of ${schema["minimum"]}`);
  }
  if (
    typeof schema["maximum"] === "number" &&
    typeof value === "number" &&
    value > schema["maximum"]
  ) {
    fail(`'${keyPath}' is greater than the maximum of ${schema["maximum"]}`);
  }
  if (
    typeof schema["minLength"] === "number" &&
    typeof value === "string" &&
    value.length < schema["minLength"]
  ) {
    fail(`'${keyPath}' should be non-empty`);
  }
  if (
    typeof schema["maxLength"] === "number" &&
    typeof value === "string" &&
    value.length > schema["maxLength"]
  ) {
    fail(`'${keyPath}' is too long`);
  }
  if (
    typeof schema["minItems"] === "number" &&
    Array.isArray(value) &&
    value.length < schema["minItems"]
  ) {
    fail(`'${keyPath}' should be non-empty`);
  }
}

export function createMemoryManager(args: {
  backend: string;
  deps: MemoryManagerDeps;
}): BaseMemoryManager {
  if (args.backend === "none") return new NoopMemoryManager(args.deps);
  if (args.backend === "remelight")
    return new ReMeLightMemoryManager(args.deps);
  throw new MemoryBackendUnavailableError(args.backend);
}
