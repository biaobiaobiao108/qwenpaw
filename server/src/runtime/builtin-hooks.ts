// Ports of the concrete lifecycle hooks under hooks/ plus
// checkpoints/hooks.py: cron context isolation, bootstrap guidance,
// checkpoint query gate + auto snapshot, agent context capture,
// skill-env and Langfuse scope pairs (seam-gated until the skills /
// observability slices land), and the ON_ERROR pair.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Phase } from "./phases.ts";
import {
  HookBase,
  continueResult,
  type HookContext,
  type HookResult,
} from "./hooks.ts";
import {
  SESSION_SAVE_SUCCEEDED_KEY,
  TURN_COMMIT_KEY,
} from "./session-signals.ts";
import { convertModelException } from "./model-errors.ts";
import { writeQueryErrorDump } from "../app/chats/query-error-dump.ts";
import {
  CHECKPOINT_RUNTIME,
  type CheckpointRuntime,
  type WorkspaceLike,
} from "../checkpoints/runtime.ts";
import { contextChannel } from "../checkpoints/policy.ts";

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

interface AgentStateLike {
  context: unknown[];
  summary?: unknown;
}

function agentState(ctx: HookContext): AgentStateLike | null {
  const agent = asRecord(ctx.agent);
  const state = agent ? asRecord(agent["state"]) : null;
  if (!state || !Array.isArray(state["context"])) return null;
  return state as unknown as AgentStateLike;
}

// --- cron hooks (hooks/cron/cron_hook.py) ---

export const IS_CRON_KEY = "is_cron";
export const CRON_CONTEXT_SNAPSHOT_KEY = "_cron_context_snapshot";
export const CRON_SUMMARY_SNAPSHOT_KEY = "_cron_summary_snapshot";

export class CronContextHook extends HookBase {
  constructor() {
    super({ phase: Phase.PreDispatch, name: "cron_context", priority: 5 });
  }
  async run(ctx: HookContext): Promise<HookResult> {
    const source = (ctx.request as JsonRecord)["session_source"];
    if (source === "cron") ctx.extras[IS_CRON_KEY] = true;
    return continueResult();
  }
}

export class CronMemoryIsolateHook extends HookBase {
  constructor() {
    super({
      phase: Phase.PreExecute,
      name: "cron_memory_isolate",
      priority: 10,
    });
  }
  async run(ctx: HookContext): Promise<HookResult> {
    if (!ctx.extras[IS_CRON_KEY]) return continueResult();
    const state = agentState(ctx);
    if (!state) return continueResult();
    ctx.extras[CRON_CONTEXT_SNAPSHOT_KEY] = [...state.context];
    ctx.extras[CRON_SUMMARY_SNAPSHOT_KEY] = state.summary ?? "";
    state.context = [];
    if ("summary" in state) state.summary = "";
    console.debug(
      `cron_memory_isolate: snapshotted ${(ctx.extras[CRON_CONTEXT_SNAPSHOT_KEY] as unknown[]).length} msgs and cleared context for session_id=${ctx.session_id}`,
    );
    return continueResult();
  }
}

export function archivedCronMessages(ctx: HookContext): unknown[] {
  const snapshot = ctx.extras[CRON_CONTEXT_SNAPSHOT_KEY];
  return Array.isArray(snapshot) ? snapshot : [];
}

export function restoreCronContext(ctx: HookContext): void {
  const snapshot = ctx.extras[CRON_CONTEXT_SNAPSHOT_KEY];
  if (snapshot === undefined) return;
  const state = agentState(ctx);
  if (!state) {
    throw new Error("Cannot restore isolated cron session history");
  }
  const snapshotList = snapshot as unknown[];
  const newMessages = [...state.context];
  const restored = [...snapshotList, ...newMessages];
  const oldSummary = ctx.extras[CRON_SUMMARY_SNAPSHOT_KEY] ?? "";
  if ("summary" in state && oldSummary) state.summary = oldSummary;
  state.context = restored;
  delete ctx.extras[CRON_CONTEXT_SNAPSHOT_KEY];
  delete ctx.extras[CRON_SUMMARY_SNAPSHOT_KEY];
  console.debug(
    `cron_memory_restore: restored ${snapshotList.length} historical + ${newMessages.length} new messages for session_id=${ctx.session_id}`,
  );
}

export class CronMemoryRestoreHook extends HookBase {
  private readonly hasIsolatedTurnUsage: () => boolean;
  constructor(opts: { hasIsolatedTurnUsage?: () => boolean } = {}) {
    super({
      phase: Phase.PostResponse,
      name: "cron_memory_restore",
      priority: 80,
    });
    this.hasIsolatedTurnUsage = opts.hasIsolatedTurnUsage ?? (() => false);
  }
  async run(ctx: HookContext): Promise<HookResult> {
    if (!this.hasIsolatedTurnUsage()) restoreCronContext(ctx);
    return continueResult();
  }
}

// --- bootstrap hook (hooks/bootstrap/bootstrap_hook.py) ---

export function buildBootstrapGuidance(language: string): string {
  if (language === "zh") {
    return (
      "# 引导模式\n" +
      "\n" +
      "工作目录中存在 `BOOTSTRAP.md` — 首次设置。\n" +
      "\n" +
      "1. 阅读 BOOTSTRAP.md，友好地表示初次见面，引导用户完成设置。\n" +
      "2. 按照 BOOTSTRAP.md 的指示，帮助用户定义你的身份和偏好。\n" +
      "3. 按指南创建/更新必要文件（PROFILE.md、MEMORY.md 等）。\n" +
      "4. 完成后删除 BOOTSTRAP.md。\n" +
      "\n" +
      "如果用户希望跳过，直接回答下面的问题即可。\n" +
      "\n" +
      "---\n" +
      "\n"
    );
  }
  return (
    "# BOOTSTRAP MODE\n" +
    "\n" +
    "`BOOTSTRAP.md` exists — first-time setup.\n" +
    "\n" +
    "1. Read BOOTSTRAP.md, greet the user, and guide them through setup.\n" +
    "2. Follow BOOTSTRAP.md instructions to define identity and preferences.\n" +
    "3. Create/update files (PROFILE.md, MEMORY.md, etc.) as described.\n" +
    "4. Delete BOOTSTRAP.md when done.\n" +
    "\n" +
    "If the user wants to skip, answer their question directly instead.\n" +
    "\n" +
    "---\n" +
    "\n"
  );
}

export function prependToMessageContent(msg: unknown, guidance: string): void {
  const rec = asRecord(msg);
  if (!rec) return;
  const content = rec["content"];
  if (typeof content === "string") {
    rec["content"] = `${guidance}\n\n${content}`;
    return;
  }
  if (!Array.isArray(content)) return;
  for (const block of content) {
    const blockRec = asRecord(block);
    if (blockRec && blockRec["type"] === "text") {
      blockRec["text"] = `${guidance}\n\n${String(blockRec["text"] ?? "")}`;
      return;
    }
  }
  content.unshift({ type: "text", text: guidance });
}

export class BootstrapHook extends HookBase {
  constructor() {
    super({ phase: Phase.PreExecute, name: "bootstrap", priority: 20 });
  }
  async run(ctx: HookContext): Promise<HookResult> {
    if (ctx.extras[IS_CRON_KEY]) return continueResult();
    const wd = ctx.workspace_dir;
    if (!wd) return continueResult();
    const bootstrapPath = join(wd, "BOOTSTRAP.md");
    const completedFlag = join(wd, ".bootstrap_completed");
    if (existsSync(completedFlag)) return continueResult();
    if (!existsSync(bootstrapPath)) return continueResult();
    if (ctx.input_msgs.length === 0) return continueResult();
    try {
      const agentConfig = asRecord(ctx.agent_config);
      const language =
        (typeof agentConfig?.["language"] === "string" &&
          (agentConfig["language"] as string)) ||
        "zh";
      const guidance = buildBootstrapGuidance(language);
      for (const msg of ctx.input_msgs) {
        const rec = asRecord(msg);
        if (rec && rec["role"] === "user") {
          prependToMessageContent(msg, guidance);
          break;
        }
      }
      writeFileSync(completedFlag, "", "utf8");
      console.debug("Bootstrap guidance injected into input_msgs");
    } catch (exc) {
      console.debug(
        `bootstrap: injection failed: ${exc instanceof Error ? exc.message : String(exc)}`,
      );
    }
    return continueResult();
  }
}

// --- checkpoint hooks (checkpoints/hooks.py) ---

function workspaceLike(ctx: HookContext): WorkspaceLike | null {
  const ws = asRecord(ctx.workspace);
  if (ws && typeof ws["workspaceDir"] === "string") {
    return ws as unknown as WorkspaceLike;
  }
  if (ctx.workspace_dir) return { workspaceDir: ctx.workspace_dir };
  return null;
}

export class CheckpointQueryGateHook extends HookBase {
  private readonly runtime: CheckpointRuntime;
  constructor(opts: { runtime?: CheckpointRuntime } = {}) {
    super({
      phase: Phase.PreDispatch,
      name: "checkpoint_query_gate",
      priority: 20,
    });
    this.runtime = opts.runtime ?? CHECKPOINT_RUNTIME;
  }
  async run(ctx: HookContext): Promise<HookResult> {
    try {
      const ws = workspaceLike(ctx);
      if (ws) {
        const engine = this.runtime.getForWorkspace(ws);
        await engine.queryGate.wait();
      }
    } catch (exc) {
      console.error(
        `Checkpoint query gate failed: ${exc instanceof Error ? exc.message : String(exc)}`,
        exc,
      );
    }
    return continueResult();
  }
}

export function isSlashLikeInput(text: string): boolean {
  return text.trimStart().startsWith("/");
}

function lastUserText(ctx: HookContext): string {
  for (let i = ctx.input_msgs.length - 1; i >= 0; i--) {
    const rec = asRecord(ctx.input_msgs[i]);
    if (!rec || rec["role"] !== "user") continue;
    const content = rec["content"];
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .map((b) => {
          const block = asRecord(b);
          return block && block["type"] === "text"
            ? String(block["text"] ?? "")
            : "";
        })
        .join("");
    }
    return "";
  }
  return "";
}

function requestUserId(ctx: HookContext): string {
  const userId = (ctx.request as JsonRecord)["user_id"];
  if (typeof userId === "string" && userId) return userId;
  return ctx.session_id || "";
}

export class CheckpointAutoSnapshotHook extends HookBase {
  private readonly runtime: CheckpointRuntime;
  constructor(opts: { runtime?: CheckpointRuntime } = {}) {
    super({
      phase: Phase.PostResponse,
      name: "checkpoint_auto_snapshot",
      priority: 95,
      after: ["session_save"],
    });
    this.runtime = opts.runtime ?? CHECKPOINT_RUNTIME;
  }
  async run(ctx: HookContext): Promise<HookResult> {
    try {
      const ws = workspaceLike(ctx);
      if (!ws) return continueResult();
      const requestContext =
        asRecord((ctx.request as JsonRecord)["request_context"]) ?? {};
      const pending = asRecord(requestContext[TURN_COMMIT_KEY]);
      const saveSucceeded = ctx.extras[SESSION_SAVE_SUCCEEDED_KEY] === true;
      const hasPendingRuntime = pending !== null && "runtime" in pending;
      if (!saveSucceeded && !hasPendingRuntime) return continueResult();
      const text = lastUserText(ctx);
      if (isSlashLikeInput(text)) return continueResult();
      const identity = {
        sessionId: ctx.session_id,
        userId: requestUserId(ctx),
        channel: contextChannel(ctx),
        queryText: text || null,
      };
      if (pending !== null) {
        pending["checkpoint"] = {
          session_id: identity.sessionId,
          user_id: identity.userId,
          channel: identity.channel,
          query_text: identity.queryText,
        };
        return continueResult();
      }
      await this.runtime.scheduleAutoSnapshot(ws, identity);
    } catch (exc) {
      console.error(
        `Checkpoint POST_RESPONSE auto snapshot failed: ${exc instanceof Error ? exc.message : String(exc)}`,
        exc,
      );
    }
    return continueResult();
  }
}

// --- agent context capture (hooks/request_setup/agent_context_hook.py) ---
// Python seeds ContextVars read ambiently by nested tool calls. In
// TS the toolkit reaches tools through the explicit ToolContext the
// loop builds, so this hook records the built agent's toolkit/state
// into extras for consumers that need the ambient view.

export class AgentContextVarsSetupHook extends HookBase {
  constructor() {
    super({
      phase: Phase.PostAgentBuild,
      name: "agent_contextvars_setup",
      priority: 10,
    });
  }
  async run(ctx: HookContext): Promise<HookResult> {
    const agent = asRecord(ctx.agent);
    if (agent) {
      ctx.extras["agent_toolkit"] = agent["toolkit"] ?? null;
      ctx.extras["agent_state"] = agent["state"] ?? null;
    }
    return continueResult();
  }
}

// --- skill env pair (hooks/skill_env/skill_env_hook.py) ---
// The apply seam is wired in app/start.ts to the registry env
// override session; without it both hooks are no-ops.

export interface SkillEnvScope {
  exit: () => void;
}

export type ApplySkillEnvOverrides = (
  workspaceDir: string,
  channel: string,
) => SkillEnvScope | null;

const SKILL_ENV_CM_KEY = "_qp_skill_env_cm";

export class SkillEnvHook extends HookBase {
  private readonly apply: ApplySkillEnvOverrides | null;
  constructor(
    opts: { applySkillEnvOverrides?: ApplySkillEnvOverrides | null } = {},
  ) {
    super({
      phase: Phase.PreExecute,
      name: "skill_env_override",
      priority: 40,
    });
    this.apply = opts.applySkillEnvOverrides ?? null;
  }
  async run(ctx: HookContext): Promise<HookResult> {
    if (!this.apply) return continueResult();
    const wd = ctx.workspace_dir ?? "";
    const channel =
      (typeof (ctx.request as JsonRecord)["channel"] === "string" &&
        ((ctx.request as JsonRecord)["channel"] as string)) ||
      "console";
    try {
      const cm = this.apply(wd, channel);
      if (cm) ctx.extras[SKILL_ENV_CM_KEY] = cm;
    } catch (exc) {
      console.debug(
        `skill_env: override failed: ${exc instanceof Error ? exc.message : String(exc)}`,
      );
    }
    return continueResult();
  }
}

export class SkillEnvCleanupHook extends HookBase {
  constructor() {
    super({ phase: Phase.Finally, name: "skill_env_cleanup", priority: 40 });
  }
  async run(ctx: HookContext): Promise<HookResult> {
    const cm = ctx.extras[SKILL_ENV_CM_KEY] as SkillEnvScope | undefined;
    delete ctx.extras[SKILL_ENV_CM_KEY];
    if (cm) {
      try {
        cm.exit();
      } catch (exc) {
        console.debug(
          `skill_env_cleanup: exit failed: ${exc instanceof Error ? exc.message : String(exc)}`,
        );
      }
    }
    return continueResult();
  }
}

// --- langfuse pair (hooks/observability/langfuse_hook.py) ---
// The observability module ships in observability/langfuse.ts and
// start.ts injects the seam; without injection the hooks stay
// disabled. The pair mirrors Python's trace open/close shape.

export interface LangfuseScope {
  close: (err: Error | null) => Promise<void>;
}

export interface LangfuseSeam {
  enabled: () => boolean;
  openScope: (args: {
    traceId: string;
    name: string;
    metadata: Record<string, string>;
    input: { query: string; messagesCount: number };
  }) => Promise<LangfuseScope | null>;
}

const LANGFUSE_SCOPE_KEY = "_qp_langfuse_trace_scope";

export class LangfuseTraceHook extends HookBase {
  private readonly seam: LangfuseSeam | null;
  constructor(opts: { seam?: LangfuseSeam | null } = {}) {
    super({ phase: Phase.PreExecute, name: "langfuse_trace", priority: 12 });
    this.seam = opts.seam ?? null;
  }
  async run(ctx: HookContext): Promise<HookResult> {
    if (!this.seam || !this.seam.enabled()) return continueResult();
    try {
      const scope = await this.seam.openScope({
        traceId: crypto.randomUUID().replace(/-/g, ""),
        name: "qwenpaw.agent.react_loop",
        metadata: {
          session_id: ctx.session_id,
          root_session_id: ctx.root_session_id,
          agent_id: ctx.agent_id,
          root_agent_id: ctx.root_agent_id,
          user_id: String((ctx.request as JsonRecord)["user_id"] ?? ""),
          channel: String((ctx.request as JsonRecord)["channel"] ?? ""),
        },
        input: {
          query: lastUserText(ctx),
          messagesCount: ctx.input_msgs.length,
        },
      });
      if (scope) ctx.extras[LANGFUSE_SCOPE_KEY] = scope;
    } catch (exc) {
      console.warn(
        `langfuse trace scope open failed: ${exc instanceof Error ? exc.message : String(exc)}`,
      );
    }
    return continueResult();
  }
}

export class LangfuseTraceCleanupHook extends HookBase {
  constructor() {
    super({
      phase: Phase.Finally,
      name: "langfuse_trace_cleanup",
      priority: 50,
    });
  }
  async run(ctx: HookContext): Promise<HookResult> {
    const scope = ctx.extras[LANGFUSE_SCOPE_KEY] as LangfuseScope | undefined;
    delete ctx.extras[LANGFUSE_SCOPE_KEY];
    if (scope) {
      try {
        await scope.close(ctx.error);
      } catch (exc) {
        console.debug(
          `langfuse trace cleanup failed: ${exc instanceof Error ? exc.message : String(exc)}`,
        );
      }
    }
    return continueResult();
  }
}

// --- media process (hooks/request_setup/media_hook.py) ---
// Seam-gated until the message-processing slice lands: when no
// processor is injected the hook logs and continues, mirroring
// Python's failure path (uploads may not be visible).

export type MediaProcessor = (msgs: unknown[]) => Promise<void>;

export class MediaProcessHook extends HookBase {
  private readonly process: MediaProcessor | null;
  constructor(opts: { process?: MediaProcessor | null } = {}) {
    super({ phase: Phase.PreExecute, name: "media_process", priority: 5 });
    this.process = opts.process ?? null;
  }
  async run(ctx: HookContext): Promise<HookResult> {
    if (ctx.input_msgs.length === 0) return continueResult();
    if (!this.process) {
      console.debug(
        "media_process: no processor injected; user uploads may not be visible",
      );
      return continueResult();
    }
    try {
      await this.process(ctx.input_msgs);
    } catch (exc) {
      console.warn(
        `media_process: failed; user uploads may not be visible: ${exc instanceof Error ? exc.message : String(exc)}`,
      );
    }
    return continueResult();
  }
}

// --- error hooks (hooks/error/error_hook.py) ---

function agentModelName(ctx: HookContext): string | null {
  const agent = asRecord(ctx.agent);
  const model = agent?.["model"];
  if (typeof model === "string" && model) return model;
  const modelRec = asRecord(model);
  if (modelRec) {
    for (const key of ["model_name", "model", "name"]) {
      const value = modelRec[key];
      if (typeof value === "string" && value) return value;
    }
  }
  return null;
}

export type QueryErrorDumpWriter = (
  request: unknown,
  err: unknown,
  modelName?: string | null,
) => string | null;

export class ErrorNormalizeHook extends HookBase {
  private readonly writeDump: QueryErrorDumpWriter;
  constructor(opts: { writeDump?: QueryErrorDumpWriter } = {}) {
    super({ phase: Phase.OnError, name: "error_normalize", priority: 10 });
    this.writeDump = opts.writeDump ?? writeQueryErrorDump;
  }
  async run(ctx: HookContext): Promise<HookResult> {
    const exc = ctx.error;
    if (!exc) return continueResult();
    let modelName!: string | null;
    try {
      modelName = agentModelName(ctx);
    } catch {
      modelName = null;
    }
    const normalized = convertModelException(exc, modelName);
    let errorText = normalized.message || exc.message || exc.constructor.name;
    try {
      const dumpPath = this.writeDump(ctx.request, exc, modelName);
      if (dumpPath) {
        errorText += ` [dump: ${dumpPath}]`;
        console.info(`error_normalize: dump written to ${dumpPath}`);
      }
    } catch (dumpExc) {
      console.debug(
        `error_normalize: write_query_error_dump failed: ${dumpExc instanceof Error ? dumpExc.message : String(dumpExc)}`,
      );
    }
    ctx.extras["_error_text"] = errorText;
    ctx.extras["_error_code"] =
      normalized.errorCode || normalized.constructor.name;
    return continueResult();
  }
}

export class CancelCleanupHook extends HookBase {
  private readonly cancelApprovals:
    ((rootSessionId: string) => Promise<unknown>) | null;
  constructor(
    opts: {
      cancelApprovals?: ((rootSessionId: string) => Promise<unknown>) | null;
    } = {},
  ) {
    super({ phase: Phase.OnError, name: "cancel_cleanup", priority: 20 });
    this.cancelApprovals = opts.cancelApprovals ?? null;
  }
  async run(ctx: HookContext): Promise<HookResult> {
    const exc = ctx.error;
    if (!exc) return continueResult();
    const isAbort = exc.name === "AbortError" || exc.name === "GeneratorExit";
    if (!isAbort) return continueResult();
    const rec = exc as Error & { reason?: unknown; cause?: unknown };
    const reason =
      rec.reason !== undefined
        ? String(rec.reason)
        : rec.cause !== undefined
          ? String(rec.cause instanceof Error ? rec.cause.message : rec.cause)
          : "";
    console.info(
      `cancel_cleanup: cancelled (session=${ctx.session_id} reason=${reason || "unknown"}): ${exc.constructor.name}`,
    );
    if (this.cancelApprovals) {
      try {
        await this.cancelApprovals(ctx.root_session_id || ctx.session_id);
      } catch (cancelExc) {
        console.debug(
          `cancel_cleanup: approval cleanup failed: ${cancelExc instanceof Error ? cancelExc.message : String(cancelExc)}`,
        );
      }
    }
    const agent = asRecord(ctx.agent);
    const interrupt = agent?.["interrupt"];
    if (typeof interrupt === "function") {
      try {
        (interrupt as () => void).call(ctx.agent);
      } catch {
        // interrupt is best effort, mirroring Python
      }
    }
    return continueResult();
  }
}
