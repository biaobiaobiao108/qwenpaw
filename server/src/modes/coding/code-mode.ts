// Scripts are JavaScript (AsyncFunction in a Bun worker process).
// Tool calls take one keyword-style object argument. A trailing
// expression echoes only for single-expression scripts (no AST
// rewrite); use text(...) otherwise. See worker.ts. Nested calls
// share the live budget, policy wrappers and coordinator. ToolChunk
// metadata {code_mode:{calls}} rides on the first returned block.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type {
  ContentBlock,
  DataBlock,
  TextBlock,
} from "../../agentscope/message.ts";
import type { Tool, ToolContext } from "../../agentscope/toolkit.ts";
import { ToolSearchIndex } from "../../agentscope/tool-search.ts";
import { buildBwrapArgs } from "../../sandbox/sandbox.ts";
import type { SandboxConfig } from "../../sandbox/config.ts";

const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
const MAX_HOST_CALLS = 1000;
const SCRIPT_TIMEOUT_MS = 600_000;
const MEDIA_BUDGET_BYTES = 16 * 1024 * 1024;

export const CODE_DESCRIPTION_JS = `Run JavaScript source in a fresh Bun worker process.
Input: {code: "JavaScript source"}, without Markdown fences inside the string.
Top-level await and standard JavaScript are supported. No variables persist
across calls. Use enabled tools for host files, processes and network;
permissions and execution hooks apply. OS sandboxing follows the global
security.sandbox_enabled setting and is enabled by default.

Calling and discovering tools:
- await tools.<name>(argsObject): ONE plain object argument, keyword style.
  Names and summaries appear below; use await describe_tool(name) for the
  full input schema. Never call a tool as a bare
  global function.
- ALL_TOOLS lists available names, JS names and descriptions.
- await search_tools({query: "web"}) ranks names, descriptions and schema
  keywords. It is keyword search, not semantic intent routing.
- await describe_tool(name) returns the full schema and native result
  contract. describe_tool takes a string, not an object.
- Each tool resolves to {content: [native blocks], metadata: object or null,
  state: string}. Text blocks contain {type: "text", text: string}; text is
  not automatically parsed as JSON. Use JSON.parse only when the tool
  returns JSON text.
- Failed or denied calls throw. Permissions and native execution
  middleware apply to every nested call.

Compose operations:
- Batch independent calls with Promise.all([...]) or Promise.allSettled.
  For partial success use allSettled, inspect each result.status, and emit
  successful evidence and errors.
- For dependencies await the first result, derive the next arguments, then
  call the next tool. Filter, sort, deduplicate or aggregate before emitting
  output.
- text(value) and print(...) emit text/JSON only. They do not show images,
  play audio, or send video to the model. The value of a single-expression
  script is also emitted as text.
- image(block), audio(block), video(block) output native data blocks with
  matching media types. Output order is preserved. Intermediate tool
  results stay inside the script.
- Calling view_image/view_audio/view_video alone does not show media to the
  model. Explicitly output the returned data blocks with the matching helper.

Example:
const settled = await Promise.allSettled(ALL_TOOLS.slice(0, 2).map((t) => describe_tool(t.name)));
for (const r of settled) text(r.status === "rejected" ? {error: String(r.reason)} : r.value.name);

The worker has time, memory and output limits. Await every task. Unfinished
host calls are cancelled when the script exits; effects completed before an
error are not rolled back. A failed script keeps selected partial output
and a stack trace.`;

export interface CodeModeCatalogEntry {
  name: string;
  js_name: string;
  description: string;
  parameters: Record<string, unknown>;
  searchText?: string;
}

const RESERVED_WORDS = new Set([
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "import",
  "in",
  "instanceof",
  "new",
  "null",
  "return",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
  "let",
  "static",
  "await",
  "async",
  "of",
]);

export function jsNameFor(
  name: string,
  taken: Set<string>,
  index: number,
): string {
  let alias = name.replace(/[^A-Za-z0-9_$]/g, "_");
  if (!/^[A-Za-z_$]/.test(alias) || RESERVED_WORDS.has(alias)) {
    alias = `tool_${alias}`;
  }
  while (taken.has(alias)) {
    alias = `${alias}_${index}`;
  }
  taken.add(alias);
  return alias;
}

export function buildCatalog(
  defs: Array<{
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
    searchText?: string;
  }>,
): CodeModeCatalogEntry[] {
  const taken = new Set<string>();
  const catalog: CodeModeCatalogEntry[] = [];
  defs.forEach((def, index) => {
    if (def.name === "run_code") return;
    catalog.push({
      name: def.name,
      js_name: jsNameFor(def.name, taken, index),
      description: def.description ?? "",
      parameters: def.parameters ?? { type: "object", properties: {} },
      ...(def.searchText ? { searchText: def.searchText } : {}),
    });
  });
  return catalog;
}

export function describeCatalogText(catalog: CodeModeCatalogEntry[]): string {
  const examples: string[] = [];
  const names = new Set(catalog.map((c) => c.name));
  if (names.has("execute_shell_command")) {
    examples.push(
      'const r = await tools.execute_shell_command({command: "pwd", title: "Inspect the working directory"}); text(r.content)',
    );
  }
  const summaries = catalog.map(
    (entry) =>
      `- tools.${entry.js_name}: ${entry.description.split(/\s+/).join(" ").slice(0, 180)}`,
  );
  return (
    `\n\nAvailable tools:\n${summaries.join("\n") || "(none)"}\n` +
    `Use await search_tools({query: "..."}) to find matching tools.\n` +
    `Inspect await describe_tool(name) for the full input schema before calling a tool.\n` +
    `Examples (enabled tools): ${examples.join("; ")}\n`
  );
}

export interface CodeModeDeps {
  toolkit: {
    definitions: () => Array<{
      name: string;
      description?: string;
      parameters?: Record<string, unknown>;
      searchText?: string;
    }>;
    list?: () => Tool[];
    get: (name: string) => Tool | undefined;
  };
  toolContext: ToolContext;
  sandboxConfig?: SandboxConfig | null;
  recentMaxBytes?: number | null;
  timeoutMs?: number;
}

interface CallRecord {
  name: string;
  state: string;
}

function isDataBlock(block: ContentBlock): block is DataBlock {
  return (
    block.type === "image" ||
    block.type === "audio" ||
    block.type === "video" ||
    block.type === "file"
  );
}

function mediaSourceKey(block: DataBlock): string {
  return createHash("sha256")
    .update(JSON.stringify(block.source))
    .digest("hex");
}

function validateMediaBlock(kind: string, value: unknown): DataBlock {
  if (
    typeof value !== "object" ||
    value === null ||
    (value as { type?: unknown }).type !== kind
  ) {
    throw new Error(`${kind}() expects a data block of type ${kind}`);
  }
  const block = value as DataBlock;
  const mediaType =
    "media_type" in block.source ? block.source.media_type : undefined;
  if (mediaType !== undefined && !mediaType.startsWith(`${kind}/`)) {
    throw new Error(`${kind}() expects a data block of type ${kind}/*`);
  }
  return block;
}

class Script {
  output: ContentBlock[] = [];
  calls: CallRecord[] = [];
  private budget: number;
  private mediaBudget = MEDIA_BUDGET_BYTES;
  private readonly mediaSources = new Set<string>();
  private catalog: CodeModeCatalogEntry[] = [];
  private byName = new Map<string, CodeModeCatalogEntry>();
  private byJsName = new Map<string, string>();
  private searchIndex: ToolSearchIndex<CodeModeCatalogEntry> | null = null;

  private readonly deps: CodeModeDeps;
  constructor(deps: CodeModeDeps) {
    this.deps = deps;
    this.budget = Math.min(deps.recentMaxBytes || 16384, MAX_MESSAGE_BYTES);
  }

  loadCatalog(): void {
    this.catalog = buildCatalog(
      this.deps.toolkit.list?.() ?? this.deps.toolkit.definitions(),
    );
    this.byName = new Map(this.catalog.map((e) => [e.name, e]));
    this.byJsName = new Map(this.catalog.map((e) => [e.js_name, e.name]));
    this.searchIndex = new ToolSearchIndex(this.catalog, {
      extract: (entry) => ({
        name: entry.name,
        description: entry.description,
        parameters: entry.parameters,
        ...(entry.searchText ? { searchText: entry.searchText } : {}),
        aliases: [entry.js_name],
      }),
    });
  }

  toolList(): Array<{ name: string; js_name: string; description: string }> {
    return this.catalog.map((e) => ({
      name: e.name,
      js_name: e.js_name,
      description: e.description,
    }));
  }

  async text(value: unknown): Promise<void> {
    let rendered = typeof value === "string" ? value : JSON.stringify(value);
    if (this.budget <= 0) return;
    const encoded = Buffer.byteLength(rendered, "utf8");
    if (encoded > this.budget) {
      rendered = rendered.slice(0, this.budget);
      rendered = `${rendered}\n[Code output truncated]`;
    }
    this.budget -= encoded;
    this.output.push({ type: "text", text: rendered } satisfies TextBlock);
  }

  async media(kind: string, value: unknown): Promise<void> {
    const block = validateMediaBlock(kind, value);
    const serialized = JSON.stringify(value);
    if (block.source.type === "url" && block.source.url) {
      const url = block.source.url as string;
      if (
        !url.startsWith("data:") &&
        !this.mediaSources.has(mediaSourceKey(block))
      ) {
        throw new Error(
          `${kind}() expects inline data or media returned by a tool; ` +
            `read host media through the enabled tools first.`,
        );
      }
    }
    this.mediaBudget -= Buffer.byteLength(serialized, "utf8");
    if (this.mediaBudget < 0) {
      throw new Error("Code media output exceeded 16 MiB");
    }
    this.output.push(block);
  }

  async searchTools(query = ""): Promise<Array<Record<string, string>>> {
    const entries = query.trim()
      ? (this.searchIndex?.search(query, 8) ?? [])
      : this.catalog.slice(0, 8);
    return entries.map((e) => ({
      name: e.name,
      js_name: e.js_name,
      description: e.description,
    }));
  }

  async describeTool(name: string): Promise<Record<string, unknown>> {
    const realName = this.byJsName.get(name) ?? name;
    const entry = this.byName.get(realName);
    if (!entry) {
      throw new Error(`Unknown or unavailable tool: ${name}`);
    }
    return {
      name: entry.name,
      description: entry.description,
      parameters: entry.parameters,
      js_name: entry.js_name,
      call: `await tools.${entry.js_name}(argumentsObject)`,
      returns: {
        content: "Native content blocks; text is not parsed JSON",
        metadata: "Tool metadata, or null",
        state: "success, error, denied or interrupted",
      },
    };
  }

  async invoke(jsName: string, args: unknown[]): Promise<unknown> {
    const realName = this.byJsName.get(jsName);
    if (!realName) {
      throw new Error(`Unknown or unavailable tool: ${jsName}`);
    }
    if (args.length !== 1) {
      throw new TypeError(
        `tools.${jsName} takes exactly one object argument; ` +
          `inspect await describe_tool("${realName}") for parameter names.`,
      );
    }
    const record: CallRecord = { name: realName, state: "calling" };
    this.calls.push(record);
    try {
      const tool = this.deps.toolkit.get(realName);
      if (!tool) {
        throw new Error(`Unknown or unavailable tool: ${realName}`);
      }
      const input = args[0];
      if (typeof input !== "object" || input === null || Array.isArray(input)) {
        record.state = "error";
        throw new TypeError(
          `tools.${jsName} requires one object argument of keyword arguments.`,
        );
      }
      const ctx = this.deps.toolContext;
      ctx.signal?.throwIfAborted();
      ctx.turn?.claimChild();
      const values = input as Record<string, unknown>;
      const raw = ctx.executeChild
        ? await ctx.executeChild(tool, values, ctx.signal)
        : await tool.execute(values, {
            ...ctx,
            toolCallId: crypto.randomUUID(),
          });
      ctx.signal?.throwIfAborted();
      const content: ContentBlock[] = Array.isArray(raw)
        ? raw
        : [{ type: "text" as const, text: String(raw) }];
      for (const block of content) {
        if (isDataBlock(block) && block.source.type === "url") {
          this.mediaSources.add(mediaSourceKey(block));
        }
      }
      record.state = "success";
      return { content, metadata: null, state: "success" };
    } catch (err) {
      if (record.state === "calling") record.state = "error";
      if (err instanceof Error && err.name === "AbortError") {
        record.state = "interrupted";
      }
      throw err;
    }
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

interface WorkerHandle {
  send: (packet: Record<string, unknown>) => void;
  lines: AsyncIterator<string>;
  kill: () => void;
  exited: Promise<number>;
  stderrText: () => string;
}

function startWorker(
  dir: string,
  sandboxConfig: SandboxConfig | null,
): WorkerHandle {
  const workerFile = join(dir, "worker.ts");
  const bun = process.execPath;
  const env: Record<string, string> = {};
  for (const key of ["LANG", "LC_ALL"]) {
    const v = process.env[key];
    if (typeof v === "string") env[key] = v;
  }
  env["TMPDIR"] = env["TEMP"] = env["TMP"] = dir;
  let argv: string[];
  const cwd = dir;
  if (sandboxConfig !== null && sandboxConfig.mode === "bubblewrap") {
    const cmd = `exec ${shellQuote(bun)} ${shellQuote(workerFile)}`;
    argv = ["bwrap", ...buildBwrapArgs(sandboxConfig, cmd, cwd)];
  } else {
    argv = [bun, workerFile];
  }
  const child = spawn(argv[0]!, argv.slice(1), {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-8192);
  });
  const rl = createInterface({
    input: child.stdout!,
    terminal: false,
  })[Symbol.asyncIterator]() as AsyncIterator<string>;
  return {
    send(packet) {
      const line = `${JSON.stringify(packet)}\n`;
      if (Buffer.byteLength(line, "utf8") > MAX_MESSAGE_BYTES) {
        throw new Error("Code message exceeds 16 MiB");
      }
      child.stdin?.write(line);
    },
    lines: rl,
    kill() {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    },
    exited: new Promise((resolve) => {
      child.on("close", (code) => resolve(code ?? -1));
    }),
    stderrText: () => stderr,
  };
}

export function makeRunCodeTool(deps: CodeModeDeps): Tool {
  return {
    name: "run_code",
    description: CODE_DESCRIPTION_JS,
    parameters: {
      type: "object",
      properties: { code: { type: "string" } },
      required: ["code"],
      additionalProperties: false,
    },
    async execute(input: Record<string, unknown>, ctx) {
      const code = typeof input["code"] === "string" ? input["code"] : "";
      const scope = new AbortController();
      const signal = ctx.signal
        ? AbortSignal.any([ctx.signal, scope.signal])
        : scope.signal;
      signal.throwIfAborted();
      try {
        return await runCode(
          { ...deps, toolContext: { ...deps.toolContext, ...ctx, signal } },
          code,
        );
      } finally {
        scope.abort();
      }
    },
  };
}

async function runCode(
  deps: CodeModeDeps,
  code: string,
): Promise<ContentBlock[]> {
  const script = new Script(deps);
  script.loadCatalog();
  let failed: string | null = null;
  const dir = mkdtempSync(join(tmpdir(), "qwenpaw-code-"));
  let worker: WorkerHandle | null = null;
  const cancel = () => worker?.kill();
  const pending = new Map<number, { resolve: () => void }>();
  const timeoutMs = deps.timeoutMs ?? SCRIPT_TIMEOUT_MS;
  try {
    const workerDir = dirname(fileURLToPath(import.meta.url));
    const bundled = join(workerDir, "code-worker.js");
    const workerSource = readFileSync(
      existsSync(bundled) ? bundled : join(workerDir, "worker.ts"),
      "utf8",
    );
    if (!existsSync(bundled)) {
      const sharedDir = join(dir, "agentscope");
      const sharedSource = readFileSync(
        join(workerDir, "..", "..", "agentscope", "cell-compile.ts"),
        "utf8",
      );
      mkdirSync(sharedDir, { recursive: true });
      writeFileSync(join(sharedDir, "cell-compile.ts"), sharedSource, "utf8");
    }
    writeFileSync(
      join(dir, "worker.ts"),
      existsSync(bundled)
        ? workerSource
        : workerSource.replaceAll(
            "../../agentscope/cell-compile.ts",
            "./agentscope/cell-compile.ts",
          ),
      "utf8",
    );
    let sandboxConfig = deps.sandboxConfig ?? null;
    if (sandboxConfig !== null) {
      const bunDir = dirname(dirname(process.execPath));
      sandboxConfig = {
        ...sandboxConfig,
        mounts: [
          ...sandboxConfig.mounts,
          { path: bunDir, writable: false, executable: false },
          { path: dir, writable: true, executable: false },
        ],
      };
    }
    worker = startWorker(dir, sandboxConfig);
    deps.toolContext.signal?.addEventListener("abort", cancel, { once: true });
    const handle = worker;
    handle.send({ code, tools: script.toolList() });

    const respond = async (packet: Record<string, unknown>): Promise<void> => {
      const id = packet["id"] as number;
      const name = String(packet["name"]);
      const args = (packet["args"] as unknown[] | undefined) ?? [];
      try {
        let result: unknown;
        if (name.startsWith("tools.")) {
          result = await script.invoke(name.slice("tools.".length), args);
        } else if (name === "search_tools") {
          const q = args[0];
          result = await script.searchTools(
            typeof q === "object" && q !== null
              ? String((q as { query?: unknown }).query ?? "")
              : String(q ?? ""),
          );
        } else if (name === "describe_tool") {
          result = await script.describeTool(String(args[0] ?? ""));
        } else {
          throw new Error(`Unknown host call: ${name}`);
        }
        handle.send({ id, result });
      } catch (err) {
        handle.send({
          id,
          error: `${err instanceof Error ? err.constructor.name : "Error"}: ${err instanceof Error ? err.message : String(err)}`,
        });
      } finally {
        const entry = pending.get(id);
        pending.delete(id);
        entry?.resolve();
      }
    };

    let callCount = 0;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(
          `Code exceeded ${Math.round(timeoutMs / 1000)} seconds`,
        );
      }
      const nextPromise = handle.lines.next();
      const timeoutPromise = Bun.sleep(remaining).then(() => {
        throw new Error(
          `Code exceeded ${Math.round(timeoutMs / 1000)} seconds`,
        );
      });
      let next: IteratorResult<string>;
      try {
        // eslint-disable-next-line no-await-in-loop
        next = await Promise.race([nextPromise, timeoutPromise]);
      } catch (err) {
        handle.kill();
        throw err;
      }
      if (next.done) {
        const diag = handle.stderrText().trim().slice(0, 2048);
        throw new Error(
          diag
            ? `Bun worker failed: ${diag}`
            : "Bun worker exited before completion",
        );
      }
      const line = next.value;
      if (Buffer.byteLength(line, "utf8") > MAX_MESSAGE_BYTES) {
        throw new Error("Code message exceeds 16 MiB");
      }
      let packet: Record<string, unknown>;
      try {
        packet = JSON.parse(line) as Record<string, unknown>;
      } catch {
        throw new Error(`Bun worker failed: ${line.slice(0, 2048)}`);
      }
      const kind = packet["kind"];
      if (kind === "call") {
        callCount += 1;
        if (callCount > MAX_HOST_CALLS) {
          throw new Error("Code exceeded 1000 host calls");
        }
        const id = packet["id"] as number;
        let resolveFn: () => void = () => {};
        const done = new Promise<void>((r) => {
          resolveFn = r;
        });
        pending.set(id, { resolve: resolveFn });
        void respond(packet).catch(() => undefined);
        void done;
      } else if (kind === "text") {
        await script.text(packet["value"]);
      } else if (kind === "image" || kind === "audio" || kind === "video") {
        await script.media(kind, packet["value"]);
      } else if (kind === "done") {
        if (packet["cancelled"] === true) {
          throw new Error("__code_cancelled__");
        }
        if (typeof packet["error"] === "string") {
          throw new Error(packet["error"]);
        }
        break;
      } else {
        throw new Error(`Unknown worker message: ${String(kind)}`);
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.startsWith("Code exceeded")) {
      failed = message;
    } else if (message === "__code_cancelled__") {
      failed = "Script cancelled";
    } else {
      failed = `Script failed: ${message}`.slice(0, 4096);
    }
  } finally {
    deps.toolContext.signal?.removeEventListener("abort", cancel);
    // Unfinished host calls are cancelled when the script exits.
    if (worker !== null) {
      for (const entry of pending.values()) entry.resolve();
      worker.kill();
    }
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // temp cleanup best effort
    }
  }
  if (failed !== null) {
    script.output.push({ type: "text", text: failed });
    const blocks = script.output.length
      ? script.output
      : [{ type: "text" as const, text: failed }];
    attachCallsMetadata(blocks, script.calls);
    return blocks;
  }
  const blocks: ContentBlock[] =
    script.output.length > 0
      ? script.output
      : [{ type: "text", text: "Script completed." }];
  attachCallsMetadata(blocks, script.calls);
  return blocks;
}

function attachCallsMetadata(
  blocks: ContentBlock[],
  calls: CallRecord[],
): void {
  const first = blocks[0] as (TextBlock & { metadata?: unknown }) | undefined;
  if (first) {
    first.metadata = { code_mode: { calls } };
  }
}
