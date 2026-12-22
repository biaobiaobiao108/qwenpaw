// Port of observability/langfuse.py: Langfuse trace context for
// agent turns. Python uses the optional langfuse SDK (OTel); TS
// posts to the Langfuse ingestion API directly (no SDK dependency),
// which the server accepts equivalently. Every helper is a no-op
// when LANGFUSE_SECRET_KEY is unset, and observability failures
// never alter execution results.
import { AsyncLocalStorage } from "node:async_hooks";
import type { Tool, ToolOutput } from "../agentscope/toolkit.ts";

export interface LangfuseTraceContext {
  traceId: string;
  parentObservationId: string | null;
  name: string;
  metadata: Record<string, unknown>;
}

const traceStorage = new AsyncLocalStorage<LangfuseTraceContext>();

export function getCurrentTrace(): LangfuseTraceContext | null {
  return traceStorage.getStore() ?? null;
}

export function setCurrentTrace(ctx: LangfuseTraceContext | null): void {
  if (ctx === null) traceStorage.enterWith(undefined as never);
  else traceStorage.enterWith(ctx);
}

export function clearCurrentTrace(): void {
  traceStorage.enterWith(undefined as never);
}

/** Test/restore helper: run fn with ctx as current trace. */
export function withCurrentTrace<T>(
  ctx: LangfuseTraceContext | null,
  fn: () => T,
): T {
  return traceStorage.run(ctx ?? (undefined as never), fn);
}

export function isLangfuseEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return Boolean(env["LANGFUSE_SECRET_KEY"]);
}

export function currentGenerationKwargs(
  modelName?: string | null,
): Record<string, unknown> {
  const ctx = getCurrentTrace();
  if (ctx === null) return {};
  const kwargs: Record<string, unknown> = {
    trace_id: ctx.traceId,
    name: modelName ? `llm.${modelName}` : "llm",
    metadata: {
      ...ctx.metadata,
      langfuse_observation_kind: "llm",
    },
  };
  if (ctx.parentObservationId) {
    kwargs["parent_observation_id"] = ctx.parentObservationId;
  }
  return kwargs;
}

interface IngestionEvent {
  id: string;
  type: string;
  timestamp: string;
  body: Record<string, unknown>;
}

export interface LangfuseClientOptions {
  publicKey: string;
  secretKey: string;
  host?: string | undefined;
  version?: string | undefined;
  fetchFn?: typeof fetch;
}

export class LangfuseClient {
  private readonly publicKey: string;
  private readonly secretKey: string;
  private readonly host: string;
  private readonly version: string | undefined;
  private readonly fetchFn: typeof fetch;
  private queue: IngestionEvent[] = [];

  constructor(opts: LangfuseClientOptions) {
    this.publicKey = opts.publicKey;
    this.secretKey = opts.secretKey;
    this.host = (opts.host ?? "https://cloud.langfuse.com").replace(/\/$/, "");
    this.version = opts.version;
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  ingest(type: string, body: Record<string, unknown>): void {
    this.queue.push({
      id: crypto.randomUUID(),
      type,
      timestamp: new Date().toISOString(),
      body,
    });
  }

  async flush(): Promise<void> {
    if (this.queue.length === 0) return;
    const batch = this.queue;
    this.queue = [];
    try {
      const auth = btoa(`${this.publicKey}:${this.secretKey}`);
      const res = await this.fetchFn(`${this.host}/api/public/ingestion`, {
        method: "POST",
        headers: {
          authorization: `Basic ${auth}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ batch }),
      });
      if (!res.ok) {
        console.warn(
          `langfuse ingestion failed: status=${res.status} events=${batch.length}`,
        );
      }
    } catch (exc) {
      console.warn(
        `langfuse ingestion failed: ${exc instanceof Error ? exc.message : String(exc)}`,
      );
    }
  }

  getVersion(): string | undefined {
    return this.version;
  }
}

let singletonClient: LangfuseClient | null = null;
let singletonVersion: string | undefined;

export function configureLangfuseVersion(version: string): void {
  singletonVersion = version;
}

export function getLangfuseClient(
  env: NodeJS.ProcessEnv = process.env,
): LangfuseClient | null {
  if (!isLangfuseEnabled(env)) return null;
  const publicKey = env["LANGFUSE_PUBLIC_KEY"] ?? "";
  const secretKey = env["LANGFUSE_SECRET_KEY"] ?? "";
  if (!publicKey || !secretKey) return null;
  if (singletonClient === null) {
    singletonClient = new LangfuseClient({
      publicKey,
      secretKey,
      host: env["LANGFUSE_HOST"] ?? env["LANGFUSE_BASE_URL"],
      version: singletonVersion,
    });
  }
  return singletonClient;
}

export function createLangfuseClientFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  version?: string,
): LangfuseClient | null {
  if (!isLangfuseEnabled(env)) return null;
  const publicKey = env["LANGFUSE_PUBLIC_KEY"] ?? "";
  const secretKey = env["LANGFUSE_SECRET_KEY"] ?? "";
  if (!publicKey || !secretKey) return null;
  return new LangfuseClient({
    publicKey,
    secretKey,
    host: env["LANGFUSE_HOST"] ?? env["LANGFUSE_BASE_URL"],
    version,
  });
}

export interface AgentTraceScopeHandle {
  close: (err: Error | null) => Promise<void>;
}

const noopHandle: AgentTraceScopeHandle = {
  close: async () => undefined,
};

/**
 * Open the root trace span for one agent turn (Python
 * agent_trace_scope). The returned handle's close mirrors the
 * context-manager exit: success output, or ERROR level with the
 * error message, then restore the previous trace.
 */
export async function openAgentTraceScope(args: {
  traceId: string;
  name: string;
  metadata: Record<string, unknown>;
  input?: unknown;
  clientFactory?: (() => LangfuseClient | null) | undefined;
  version?: string | undefined;
}): Promise<AgentTraceScopeHandle> {
  const previous = getCurrentTrace();
  const factory = args.clientFactory;
  if (factory === undefined && !isLangfuseEnabled()) {
    return noopHandle;
  }
  const client = (factory ?? getLangfuseClient)();
  const metadata = args.metadata;
  if (client === null) {
    setCurrentTrace({
      traceId: args.traceId,
      parentObservationId: null,
      name: args.name,
      metadata,
    });
    return {
      close: async () => {
        restoreTrace(previous);
      },
    };
  }
  const spanId = crypto.randomUUID();
  const version = args.version ?? client.getVersion();
  const traceBody: Record<string, unknown> = {
    id: args.traceId,
    name: args.name,
    input: args.input ?? null,
    metadata,
    timestamp: new Date().toISOString(),
  };
  if (version) traceBody["version"] = version;
  const userId = metadata["user_id"];
  if (typeof userId === "string" && userId) traceBody["userId"] = userId;
  const sessionId = metadata["session_id"];
  if (typeof sessionId === "string" && sessionId) {
    traceBody["sessionId"] = sessionId;
  }
  client.ingest("trace-create", traceBody);
  client.ingest("span-create", {
    id: spanId,
    traceId: args.traceId,
    name: args.name,
    input: args.input ?? null,
    metadata,
    startTime: new Date().toISOString(),
  });
  setCurrentTrace({
    traceId: args.traceId,
    parentObservationId: spanId,
    name: args.name,
    metadata,
  });
  return {
    close: async (err: Error | null) => {
      const body: Record<string, unknown> = {
        id: spanId,
        traceId: args.traceId,
        endTime: new Date().toISOString(),
      };
      if (err) {
        body["level"] = "ERROR";
        body["statusMessage"] = err.message;
        body["output"] = { status: "error" };
      } else {
        body["output"] = { status: "success" };
      }
      client.ingest("span-update", body);
      restoreTrace(previous);
      await client.flush();
    },
  };
}

function restoreTrace(previous: LangfuseTraceContext | null): void {
  if (previous === null) clearCurrentTrace();
  else setCurrentTrace(previous);
}

const MAX_RECORDED_TEXT_CHARS = 8 * 1024;

export function truncateForLangfuse(text: string): string {
  if (text.length <= MAX_RECORDED_TEXT_CHARS) return text;
  const dropped = text.length - MAX_RECORDED_TEXT_CHARS;
  return `${text.slice(0, MAX_RECORDED_TEXT_CHARS)}\n... [truncated ${dropped} chars]`;
}

function toolOutputTexts(output: ToolOutput): string[] {
  if (typeof output === "string") return [truncateForLangfuse(output)];
  return output.map((block) => {
    const rec = block as unknown as Record<string, unknown>;
    const text =
      typeof rec["text"] === "string"
        ? (rec["text"] as string)
        : JSON.stringify(block);
    return truncateForLangfuse(text);
  });
}

/**
 * Run fn inside a Langfuse tool observation (Python tool_span).
 * No-op pass-through when no trace is current or no client.
 * Observability failures never change fn's result or exception.
 */
export async function runWithToolSpan<T>(
  name: string,
  input: unknown,
  metadata: Record<string, unknown> | null,
  fn: () => Promise<T> | T,
  clientFactory?: () => LangfuseClient | null,
): Promise<T> {
  const ctx = getCurrentTrace();
  if (ctx === null) return fn();
  const client = (clientFactory ?? getLangfuseClient)();
  if (client === null) return fn();
  const observationId = crypto.randomUUID();
  const traceContext: Record<string, unknown> = {
    traceId: ctx.traceId,
  };
  if (ctx.parentObservationId) {
    traceContext["parentObservationId"] = ctx.parentObservationId;
  }
  try {
    client.ingest("tool-create", {
      id: observationId,
      name: `tool.${name}`,
      input: input ?? null,
      metadata: {
        ...ctx.metadata,
        ...(metadata ?? {}),
        langfuse_observation_kind: "tool",
        tool_name: name,
      },
      startTime: new Date().toISOString(),
      ...traceContext,
    });
  } catch {
    return fn();
  }
  try {
    const output = await fn();
    try {
      client.ingest("tool-update", {
        id: observationId,
        traceId: ctx.traceId,
        endTime: new Date().toISOString(),
        output: { content: toolOutputTexts(output as ToolOutput) },
      });
    } catch {
      // Recording must never alter execution (Python guard).
    }
    return output;
  } catch (exc) {
    try {
      client.ingest("tool-update", {
        id: observationId,
        traceId: ctx.traceId,
        endTime: new Date().toISOString(),
        level: "ERROR",
        statusMessage: exc instanceof Error ? exc.message : String(exc),
        output: { status: "error" },
      });
    } catch {
      // Recording must never mask the tool exception.
    }
    throw exc;
  }
}

/** Wrap a tool so each execution records a tool observation. */
export function wrapToolWithLangfuseSpan(tool: Tool): Tool {
  return {
    ...tool,
    execute: async (input, ctx) =>
      runWithToolSpan(tool.name, input, { tool_call_id: null }, () =>
        tool.execute(input, ctx),
      ),
  };
}

/**
 * Emit one generation observation for a completed LLM call
 * (Python langfuse.openai auto-instrumentation equivalent).
 * No-op without a current trace/client; never throws.
 */
export function recordGeneration(args: {
  model: string;
  input: unknown;
  output: unknown;
  usage?:
    | {
        inputTokens?: number | undefined;
        outputTokens?: number | undefined;
      }
    | undefined;
  startTime: Date;
  error?: Error | undefined;
  clientFactory?: (() => LangfuseClient | null) | undefined;
}): void {
  try {
    const ctx = getCurrentTrace();
    if (ctx === null) return;
    const client = (args.clientFactory ?? getLangfuseClient)();
    if (client === null) return;
    const body: Record<string, unknown> = {
      id: crypto.randomUUID(),
      name: `llm.${args.model}`,
      model: args.model,
      input: args.input,
      output: args.output,
      metadata: {
        ...ctx.metadata,
        langfuse_observation_kind: "llm",
      },
      traceId: ctx.traceId,
      startTime: args.startTime.toISOString(),
      endTime: new Date().toISOString(),
    };
    if (ctx.parentObservationId) {
      body["parentObservationId"] = ctx.parentObservationId;
    }
    if (args.usage) {
      const usageDetails: Record<string, number> = {};
      if (args.usage.inputTokens !== undefined) {
        usageDetails["input"] = args.usage.inputTokens;
      }
      if (args.usage.outputTokens !== undefined) {
        usageDetails["output"] = args.usage.outputTokens;
      }
      if (Object.keys(usageDetails).length > 0) {
        body["usageDetails"] = usageDetails;
      }
    }
    if (args.error) {
      body["level"] = "ERROR";
      body["statusMessage"] = args.error.message;
    }
    client.ingest("generation-create", body);
  } catch {
    // Observability must never break the call.
  }
}
