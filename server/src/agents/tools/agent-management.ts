// Port of agents/tools/agent_management.py tools. All returns are
// SUCCESS text in Python and stay plain strings here, except the
// cooperative cancellation path which throws ToolResultError (the
// TS loop renders it as the error tool result, matching Python's
// ERROR ToolChunk). Fork spawning goes through the fork agent API
// plus the fork_project registry; task finalization on
// check_agent_task runs through the ctx.forkTaskFinalizer seam.
// Background-task server routes (/console/chat/task*) are a
// separate slice; the client calls follow Python exactly.
import { loadAgentProfile } from "../../config/agent-config.ts";
import type { Tool, ToolContext } from "../../agentscope/toolkit.ts";
import { ToolResultError } from "../../agentscope/toolkit.ts";
import { defineToolDescriptor } from "../../runtime/tool-registry.ts";
import {
  DEFAULT_AGENT_API_TIMEOUT,
  DEFAULT_SPAWN_FOREGROUND_TIMEOUT_SECONDS,
  HttpStatusError,
  MAX_SPAWN_BATCH_CONCURRENCY,
  MAX_SPAWN_BATCH_SIZE,
  agentExists,
  asRecord,
  buildAgentChatRequest,
  cancelAgentChatTask,
  coerceBool,
  collectFinalAgentChatResponse,
  formatAgentChatText,
  formatBackgroundStatusText,
  formatBackgroundSubmissionText,
  formatCancelText,
  formatCancelMessage,
  formatTaskListText,
  formatWaitText,
  getAgentChatTaskArtifact,
  getAgentChatTaskStatus,
  jsonText,
  listAgentChatTasks,
  listAgentsData,
  normalizeId,
  callForkAgent,
  foregroundWaitSeconds,
  normalizeStrList,
  parsePositiveTimeoutSeconds,
  stopAgentChat,
  submitAgentChatTask,
  taskOwnershipFields,
  waitAgentChatTasks,
  watchdogTimeoutFromSubmitResult,
  type CancelReason,
} from "./agent-api.ts";
import {
  FORK_WORKER_COMMIT_PROTOCOL,
  bindForkTask,
  finalizeForkWorktreeOrFail,
  getActiveForkScope,
  markForkFailed,
  registerFork,
} from "../fork-project.ts";
import { resolveWorkingDir } from "../../config/root-config.ts";

type JsonRecord = Record<string, unknown>;

function callerSessionId(ctx: ToolContext): string {
  return (
    ctx.agentContext?.rootSessionId ??
    ctx.agentContext?.sessionId ??
    ctx.sessionId ??
    ""
  );
}

function cancelReasonFromSignal(ctx: ToolContext): CancelReason | null {
  const reason = ctx.signal?.reason;
  if (typeof reason === "string") {
    if (
      reason === "user" ||
      reason === "timeout" ||
      reason === "task_timeout" ||
      reason === "agent" ||
      reason === "shutdown"
    ) {
      return reason;
    }
  }
  return null;
}

async function stopBestEffort(
  ctx: ToolContext,
  sessionId: string,
  toAgent: string,
  toolName: string,
  cancelReason: CancelReason | null,
): Promise<void> {
  try {
    const stopped = await stopAgentChat(ctx, sessionId, toAgent, {
      ...(cancelReason ? { cancelReason } : {}),
      ...(ctx.sessionId ? { initiator: ctx.sessionId } : {}),
    });
    if (!stopped) {
      console.warn(
        `${toolName} cancellation did not confirm target chat stop: ${sessionId}`,
      );
    }
  } catch (exc) {
    console.warn(
      `Failed to stop target agent chat after cancellation: ${exc instanceof Error ? exc.message : String(exc)}`,
    );
  }
}

async function collectForeground(
  ctx: ToolContext,
  payload: JsonRecord,
  toAgent: string,
  sessionId: string,
  waitSeconds: number,
  toolName: string,
): Promise<JsonRecord | null> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, waitSeconds * 1000);
  const onAbort = () => controller.abort();
  ctx.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    return await collectFinalAgentChatResponse(
      ctx,
      payload,
      toAgent,
      waitSeconds,
      controller.signal,
    );
  } catch (exc) {
    if (controller.signal.aborted) {
      const reason = timedOut ? "timeout" : cancelReasonFromSignal(ctx);
      await stopBestEffort(ctx, sessionId, toAgent, toolName, reason);
      throw new ToolResultError(formatCancelMessage(toolName, reason));
    }
    throw exc;
  } finally {
    clearTimeout(timer);
    ctx.signal?.removeEventListener("abort", onAbort);
  }
}

export async function listAgentsTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<string> {
  const baseUrl = typeof input.base_url === "string" ? input.base_url : null;
  const result = await listAgentsData(ctx, baseUrl);
  return jsonText(result);
}

export async function chatWithAgentTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<string> {
  const toAgent = normalizeId(input.to_agent);
  const sessionId = normalizeId(input.session_id);
  const text = typeof input.text === "string" ? input.text : "";
  if (!toAgent) return "ERROR: 'to_agent' is required for chat";
  if (!text) return "ERROR: 'text' is required for chat";
  if (!(await agentExists(ctx, toAgent))) {
    return `Agent [${toAgent}] not exists`;
  }
  const callerAgentId = ctx.agentContext?.agentId ?? ctx.agentId ?? "";
  const callerSession = ctx.agentContext?.sessionId ?? ctx.sessionId ?? "";
  const finalRoot = ctx.agentContext?.rootSessionId ?? (callerSession || null);
  const built = buildAgentChatRequest({
    toAgent,
    text,
    callerAgentId,
    sessionId,
    rootSessionId: finalRoot,
  });
  const rawTimeout = input.timeout;
  const waitSeconds =
    typeof rawTimeout === "number" && Number.isFinite(rawTimeout)
      ? Math.trunc(rawTimeout)
      : 300;
  const responseData = await collectForeground(
    ctx,
    built.payload,
    toAgent,
    built.sessionId,
    waitSeconds,
    "chat_with_agent",
  );
  if (!responseData) return "(No response received)";
  return formatAgentChatText(responseData, built.sessionId);
}

export async function submitToAgentTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<string> {
  const toAgent = normalizeId(input.to_agent);
  const sessionId = normalizeId(input.session_id);
  const text = typeof input.text === "string" ? input.text : "";
  if (!toAgent) return "ERROR: 'to_agent' is required for submission";
  if (!text) return "ERROR: 'text' is required for submission";
  let parsedTimeout: number | null = null;
  if (input.task_timeout !== null && input.task_timeout !== undefined) {
    try {
      parsedTimeout = parsePositiveTimeoutSeconds(input.task_timeout, {
        fieldName: "task_timeout",
      });
    } catch (exc) {
      return `ERROR: ${exc instanceof Error ? exc.message : String(exc)}`;
    }
  }
  if (
    input.metadata !== null &&
    input.metadata !== undefined &&
    (typeof input.metadata !== "object" ||
      input.metadata === null ||
      Array.isArray(input.metadata))
  ) {
    return "ERROR: 'metadata' must be a JSON object";
  }
  if (!(await agentExists(ctx, toAgent))) {
    return `Agent [${toAgent}] not exists`;
  }
  const callerAgentId = ctx.agentContext?.agentId ?? ctx.agentId ?? "";
  const callerSession = ctx.agentContext?.sessionId ?? ctx.sessionId ?? "";
  const finalRoot = ctx.agentContext?.rootSessionId ?? (callerSession || null);
  const built = buildAgentChatRequest({
    toAgent,
    text,
    callerAgentId,
    sessionId,
    rootSessionId: finalRoot,
  });
  const payload: JsonRecord = {
    ...built.payload,
    ...taskOwnershipFields(ctx),
  };
  if (input.metadata !== null && input.metadata !== undefined) {
    payload["metadata"] = input.metadata;
  }
  const clientRequestId = normalizeId(input.client_request_id);
  if (clientRequestId) payload["client_request_id"] = clientRequestId;
  const result = await submitAgentChatTask(
    ctx,
    payload,
    toAgent,
    DEFAULT_AGENT_API_TIMEOUT,
    parsedTimeout,
  );
  return formatBackgroundSubmissionText(result, built.sessionId);
}

async function loadSpilledArtifactResult(
  ctx: ToolContext,
  taskId: string,
  statusResult: JsonRecord,
): Promise<JsonRecord | null> {
  const artifacts = Array.isArray(statusResult["artifacts"])
    ? statusResult["artifacts"]
    : [];
  for (const item of artifacts) {
    if (typeof item !== "object" || item === null) continue;
    const name = (item as JsonRecord)["name"];
    if (!name) continue;
    try {
      const payload = JSON.parse(
        await getAgentChatTaskArtifact(ctx, taskId, String(name)),
      ) as unknown;
      if (typeof payload === "object" && payload !== null) {
        return payload as JsonRecord;
      }
    } catch (exc) {
      console.warn(
        `Failed to load task artifact ${String(name)} for ${taskId}: ${exc instanceof Error ? exc.message : String(exc)}`,
      );
      continue;
    }
  }
  return null;
}

export async function checkAgentTaskTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<string> {
  const taskId = normalizeId(input.task_id);
  if (!taskId) return "ERROR: 'task_id' is required to check task status";
  let result = await getAgentChatTaskStatus(ctx, taskId);
  if (result["status"] === "finished") {
    const spilled = await loadSpilledArtifactResult(ctx, taskId, result);
    if (spilled !== null) result = { ...result, result: spilled };
  }
  if (result["status"] === "finished" && ctx.forkTaskFinalizer) {
    const taskResult = asRecord(result["result"]);
    try {
      if (taskResult["status"] === "completed") {
        await ctx.forkTaskFinalizer(taskId, { completed: true });
      } else {
        const err = asRecord(taskResult["error"]);
        const reason =
          typeof err["message"] === "string" && err["message"]
            ? err["message"]
            : "background task failed";
        await ctx.forkTaskFinalizer(taskId, {
          completed: false,
          reason,
        });
      }
    } catch (exc) {
      console.warn(
        `Fork finalize/fail on check_agent_task failed for ${taskId}: ${exc instanceof Error ? exc.message : String(exc)}`,
      );
    }
  }
  return formatBackgroundStatusText(taskId, result);
}

export async function listAgentTasksTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<string> {
  const caller = callerSessionId(ctx);
  if (!caller) return "ERROR: unable to resolve the caller session";
  const rawLimit = input.limit ?? 20;
  let parsedLimit: number;
  if (typeof rawLimit === "number" && Number.isFinite(rawLimit)) {
    parsedLimit = Math.trunc(rawLimit);
  } else if (
    typeof rawLimit === "string" &&
    rawLimit.trim() !== "" &&
    !Number.isNaN(Number(rawLimit))
  ) {
    parsedLimit = Math.trunc(Number(rawLimit));
  } else {
    return "ERROR: 'limit' must be a number between 1 and 200";
  }
  if (parsedLimit < 1 || parsedLimit > 200) {
    return "ERROR: 'limit' must be between 1 and 200";
  }
  try {
    const result = await listAgentChatTasks(ctx, {
      callerSessionId: caller,
      state: normalizeId(input.state) || null,
      parentTaskId: normalizeId(input.parent_task_id) || null,
      limit: parsedLimit,
      cursor: normalizeId(input.cursor) || null,
    });
    return formatTaskListText(result);
  } catch (exc) {
    if (exc instanceof HttpStatusError) {
      return `ERROR: list failed with HTTP ${exc.status}`;
    }
    return `ERROR: list failed: ${exc instanceof Error ? exc.message : String(exc)}`;
  }
}

export async function waitAgentTasksTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<string> {
  const caller = callerSessionId(ctx);
  if (!caller) return "ERROR: unable to resolve the caller session";
  let normalizedIds: string[];
  try {
    normalizedIds = normalizeStrList(input.task_ids, "task_ids") ?? [];
  } catch (exc) {
    return `ERROR: ${exc instanceof Error ? exc.message : String(exc)}`;
  }
  normalizedIds = normalizedIds.filter((item) => item.trim());
  if (normalizedIds.length === 0) {
    return "ERROR: 'task_ids' must contain at least one task ID";
  }
  const mode = normalizeId(input.mode) || "all";
  if (mode !== "all" && mode !== "any") {
    return "ERROR: 'mode' must be 'all' or 'any'";
  }
  let parsedTimeout: number;
  try {
    parsedTimeout = parsePositiveTimeoutSeconds(input.timeout ?? 30, {
      fieldName: "timeout",
    });
  } catch (exc) {
    return `ERROR: ${exc instanceof Error ? exc.message : String(exc)}`;
  }
  if (parsedTimeout > 60) return "ERROR: 'timeout' must be at most 60s";
  try {
    const result = await waitAgentChatTasks(ctx, {
      callerSessionId: caller,
      taskIds: normalizedIds,
      mode,
      timeout: parsedTimeout,
    });
    return formatWaitText(result);
  } catch (exc) {
    if (exc instanceof HttpStatusError) {
      return `ERROR: wait failed with HTTP ${exc.status}`;
    }
    return `ERROR: wait failed: ${exc instanceof Error ? exc.message : String(exc)}`;
  }
}

export async function cancelAgentTaskTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<string> {
  const taskId = normalizeId(input.task_id);
  if (!taskId) return "ERROR: 'task_id' is required to cancel";
  const caller = callerSessionId(ctx);
  if (!caller) return "ERROR: unable to resolve the caller session";
  const cascade = normalizeId(input.cascade) || "request_cancel";
  if (
    cascade !== "abandon" &&
    cascade !== "request_cancel" &&
    cascade !== "terminate"
  ) {
    return "ERROR: 'cascade' must be abandon, request_cancel or terminate";
  }
  try {
    const result = await cancelAgentChatTask(ctx, {
      taskId,
      callerSessionId: caller,
      cascade,
    });
    return formatCancelText(result);
  } catch (exc) {
    if (exc instanceof HttpStatusError) {
      return `ERROR: cancel failed with HTTP ${exc.status}`;
    }
    return `ERROR: cancel failed: ${exc instanceof Error ? exc.message : String(exc)}`;
  }
}

function jsonSafeChannelMeta(value: unknown): unknown {
  if (
    value === null ||
    value === undefined ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value ?? null;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const safe = jsonSafeChannelMeta(item);
      if (safe !== null) out.push(safe);
    }
    return out;
  }
  if (typeof value === "object") {
    const out: JsonRecord = {};
    for (const [key, raw] of Object.entries(value as JsonRecord)) {
      const safe = jsonSafeChannelMeta(raw);
      if (safe !== null) out[String(key)] = safe;
    }
    return out;
  }
  return null;
}

async function buildSubagentRequestContext(
  ctx: ToolContext,
  currentAgentId: string,
  allowedTools: string[] | null,
  skills: string[] | null,
  extra: JsonRecord | null = null,
): Promise<JsonRecord> {
  const ac = ctx.agentContext;
  const inherited = ac?.approvalRoute ?? {};
  const rc: JsonRecord = {
    root_session_id:
      (typeof inherited["root_session_id"] === "string" &&
        inherited["root_session_id"]) ||
      ac?.rootSessionId ||
      ac?.sessionId ||
      ctx.sessionId ||
      "",
    root_agent_id: currentAgentId,
    parent_session_id: ac?.sessionId ?? ctx.sessionId ?? "",
    user_id:
      (typeof inherited["user_id"] === "string" && inherited["user_id"]) ||
      ac?.userId ||
      "",
    channel:
      (typeof inherited["channel"] === "string" && inherited["channel"]) ||
      ac?.channel ||
      "",
    _spawn_subagent: true,
  };
  const safeMeta = jsonSafeChannelMeta(inherited["channel_meta"] ?? {});
  if (
    typeof safeMeta === "object" &&
    safeMeta !== null &&
    !Array.isArray(safeMeta) &&
    Object.keys(safeMeta as JsonRecord).length > 0
  ) {
    rc["channel_meta"] = safeMeta;
  }
  if (inherited["approval_level"]) {
    rc["approval_level"] = inherited["approval_level"];
  }
  if (ac?.projectDirs && ac.projectDirs.length > 0) {
    rc["inherited_project_dirs"] = ac.projectDirs.map((entry) => ({
      path: entry.path,
      ...(entry.label !== undefined ? { label: entry.label } : {}),
    }));
  }
  try {
    const workingDir = ctx.workingDir ?? resolveWorkingDir();
    const loaded = await loadAgentProfile(workingDir, currentAgentId);
    const subagentModel = loaded?.profile["subagent_model"];
    if (
      typeof subagentModel === "object" &&
      subagentModel !== null &&
      !Array.isArray(subagentModel)
    ) {
      const rec = subagentModel as JsonRecord;
      if (
        typeof rec["provider_id"] === "string" &&
        typeof rec["model"] === "string"
      ) {
        rc["model_slot_override"] = {
          provider_id: rec["provider_id"],
          model: rec["model"],
        };
      }
    }
  } catch {
    // Optional per-agent model override must not break spawning.
  }
  if (allowedTools !== null) rc["subagent_allowed_tools"] = [...allowedTools];
  if (skills !== null) rc["subagent_skills"] = [...skills];
  if (extra !== null) Object.assign(rc, extra);
  return rc;
}

function generateSubagentSessionId(): string {
  return `sub-${crypto.randomUUID().slice(0, 8)}`;
}

async function watchBackgroundForkFinalize(
  ctx: ToolContext,
  taskId: string,
  worktreePath: string,
  worktreeBranch: string,
  opts: { timeout: number; expectedScope: string | null },
): Promise<void> {
  const deadline = Date.now() + Math.max(30, opts.timeout + 30) * 1000;
  let delayMs = 2000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, delayMs));
    delayMs = Math.min(delayMs * 1.5, 30000);
    let status: JsonRecord;
    try {
      status = await getAgentChatTaskStatus(ctx, taskId);
    } catch {
      continue;
    }
    if (status["status"] !== "finished") continue;
    const result = asRecord(status["result"]);
    if (result["status"] === "completed") {
      finalizeForkWorktreeOrFail(worktreePath, worktreeBranch, {
        message: `fork worker ${worktreeBranch}`,
        expectedScope: opts.expectedScope,
      });
    } else {
      const err = result["error"];
      const reason =
        err !== null &&
        typeof err === "object" &&
        !Array.isArray(err) &&
        typeof (err as JsonRecord)["message"] === "string"
          ? ((err as JsonRecord)["message"] as string)
          : "background task failed";
      markForkFailed(worktreePath, worktreeBranch, {
        reason: String(reason),
        expectedScope: opts.expectedScope,
      });
    }
    return;
  }
  markForkFailed(worktreePath, worktreeBranch, {
    reason: "finalize watchdog timeout",
    expectedScope: opts.expectedScope,
  });
}

async function spawnForked(
  ctx: ToolContext,
  args: {
    task: string;
    currentAgentId: string;
    subagentSessionId: string;
    background: boolean;
    timeout: number | null;
    allowedTools: string[] | null;
    skills: string[] | null;
  },
): Promise<string> {
  const ac = ctx.agentContext;
  const parentSessionId = ac?.sessionId ?? ctx.sessionId ?? "";
  const userId = ac?.userId ?? "";
  const channel = ac?.channel ?? "";
  const forkResult = await callForkAgent(ctx, {
    agentId: args.currentAgentId,
    parentSessionId,
    userId,
    channel,
  });
  if (forkResult === null || forkResult["error"] !== undefined) {
    const err =
      forkResult !== null && typeof forkResult["error"] === "string"
        ? forkResult["error"]
        : "unknown error";
    return `ERROR: fork API failed: ${err}`;
  }
  const forkSessionId =
    typeof forkResult["fork_session_id"] === "string" &&
    forkResult["fork_session_id"]
      ? forkResult["fork_session_id"]
      : args.subagentSessionId;
  const worktreePath =
    typeof forkResult["worktree_path"] === "string"
      ? forkResult["worktree_path"]
      : "";
  const worktreeBranch =
    typeof forkResult["worktree_branch"] === "string"
      ? forkResult["worktree_branch"]
      : "";
  let workerTask = args.task;
  if (worktreePath && !workerTask.includes(FORK_WORKER_COMMIT_PROTOCOL)) {
    workerTask = `${FORK_WORKER_COMMIT_PROTOCOL}\n\n${args.task}`;
  }
  let forkExtra: JsonRecord | null = null;
  let forkScopeId = "";
  if (worktreePath) {
    const workspaceDir = ctx.workspaceDir ?? null;
    const registered = registerFork(worktreePath, worktreeBranch, {
      sessionId: forkSessionId,
      workspaceDir,
      workingDir: ctx.workingDir,
      currentAgentId: args.currentAgentId,
    });
    if (!registered) {
      return (
        "ERROR: failed to register fork for merge verification " +
        `(branch=${worktreeBranch || "?"}). Aborting spawn so ` +
        "the merge gate cannot be bypassed."
      );
    }
    forkScopeId = getActiveForkScope(workspaceDir);
    forkExtra = {
      fork_project_dir: worktreePath,
      "qwenpaw.project_dir": worktreePath,
      fork_worktree_branch: worktreeBranch,
      fork_scope_id: forkScopeId,
    };
  }
  const requestContext = await buildSubagentRequestContext(
    ctx,
    args.currentAgentId,
    args.allowedTools,
    args.skills,
    forkExtra,
  );
  const requestPayload: JsonRecord = {
    session_id: forkSessionId,
    user_id: userId,
    channel,
    input: [
      {
        role: "user",
        content: [{ type: "text", text: workerTask }],
      },
    ],
    request_context: requestContext,
  };
  if (args.background) {
    const result = await submitAgentChatTask(
      ctx,
      { ...requestPayload, ...taskOwnershipFields(ctx) },
      args.currentAgentId,
      DEFAULT_AGENT_API_TIMEOUT,
      args.timeout,
    );
    const taskId =
      typeof result["task_id"] === "string" ? result["task_id"] : null;
    if (worktreePath && taskId) {
      bindForkTask(worktreePath, worktreeBranch, taskId, {
        expectedScope: forkScopeId || null,
      });
      void watchBackgroundForkFinalize(
        ctx,
        taskId,
        worktreePath,
        worktreeBranch,
        {
          timeout: watchdogTimeoutFromSubmitResult(result),
          expectedScope: forkScopeId || null,
        },
      );
    }
    let submissionText = formatBackgroundSubmissionText(result, forkSessionId);
    if (worktreePath) {
      submissionText +=
        `\n\n[FORK_BRANCH: ${worktreeBranch}]` +
        "\nWorktree cleanup is not automatic in background mode.";
    }
    return submissionText;
  }
  const waitSeconds = foregroundWaitSeconds(args.timeout);
  let responseData: JsonRecord | null;
  try {
    responseData = await collectForeground(
      ctx,
      requestPayload,
      args.currentAgentId,
      forkSessionId,
      waitSeconds,
      "spawn_subagent",
    );
  } catch (exc) {
    if (ctx.signal?.aborted && worktreePath) {
      try {
        markForkFailed(worktreePath, worktreeBranch, {
          reason: "Forked subagent cancelled",
          expectedScope: forkScopeId || null,
        });
      } catch (markExc) {
        console.warn(
          `Failed to mark cancelled fork as failed: ${worktreePath}: ${markExc instanceof Error ? markExc.message : String(markExc)}`,
        );
      }
    }
    throw exc;
  }
  let finalizeOk = false;
  if (worktreePath && responseData) {
    finalizeOk = finalizeForkWorktreeOrFail(worktreePath, worktreeBranch, {
      message: `fork worker ${worktreeBranch || forkSessionId}`,
      expectedScope: forkScopeId || null,
    });
  } else if (worktreePath) {
    markForkFailed(worktreePath, worktreeBranch, {
      reason: "No response from forked subagent",
      expectedScope: forkScopeId || null,
    });
  }
  if (!responseData) {
    return "(No response received from forked subagent)";
  }
  let resultText = formatAgentChatText(responseData, forkSessionId);
  if (worktreePath && finalizeOk) {
    resultText +=
      `\n\n[FORK_BRANCH: ${worktreeBranch}]` +
      "\nForked worktree retained for merge; clean up after `git merge` succeeds.";
  } else if (worktreePath) {
    resultText +=
      `\n\n[FORK_FINALIZE_FAILED: ${worktreeBranch}]` +
      "\nFork was marked failed; do not merge until re-run succeeds.";
  }
  return resultText;
}

async function spawnSingle(
  ctx: ToolContext,
  args: {
    task: string;
    currentAgentId: string;
    background: boolean;
    timeout: number | null;
    allowedTools: string[] | null;
    skills: string[] | null;
  },
): Promise<string> {
  const sessionId = generateSubagentSessionId();
  const rc = await buildSubagentRequestContext(
    ctx,
    args.currentAgentId,
    args.allowedTools,
    args.skills,
  );
  const payload: JsonRecord = {
    session_id: sessionId,
    input: [
      {
        role: "user",
        content: [{ type: "text", text: args.task }],
      },
    ],
    request_context: rc,
  };
  if (args.background) {
    const result = await submitAgentChatTask(
      ctx,
      { ...payload, ...taskOwnershipFields(ctx) },
      args.currentAgentId,
      DEFAULT_AGENT_API_TIMEOUT,
      args.timeout,
    );
    return formatBackgroundSubmissionText(result, sessionId);
  }
  const waitSeconds = args.timeout ?? DEFAULT_SPAWN_FOREGROUND_TIMEOUT_SECONDS;
  const responseData = await collectForeground(
    ctx,
    payload,
    args.currentAgentId,
    sessionId,
    waitSeconds,
    "spawn_subagent",
  );
  if (!responseData) return "(No response received from subagent)";
  return formatAgentChatText(responseData, sessionId);
}

function normalizeBatch(value: unknown): JsonRecord[] | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" && !value.trim()) return null;
  if (typeof value === "string") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value.trim());
    } catch {
      throw new Error("'batch' must be a list or a JSON array string");
    }
    if (!Array.isArray(parsed)) {
      throw new Error("'batch' must be a list or a JSON array string");
    }
    value = parsed;
  }
  if (!Array.isArray(value)) {
    throw new Error("'batch' must be a list or a JSON array string");
  }
  if (value.length === 0) return null;
  return value as JsonRecord[];
}

export async function spawnSubagentTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<string> {
  let batch: JsonRecord[] | null;
  try {
    batch = normalizeBatch(input.batch);
  } catch (exc) {
    return `ERROR: ${exc instanceof Error ? exc.message : String(exc)}`;
  }
  const task = typeof input.task === "string" ? input.task : "";
  const currentAgentId = ctx.agentContext?.agentId ?? ctx.agentId ?? "";
  if (batch !== null) {
    if (task.trim()) {
      return (
        "ERROR: 'task' and 'batch' are mutually exclusive. " +
        "Pass task='' with 'batch' for multiple subagents."
      );
    }
    return spawnBatch(ctx, batch, currentAgentId);
  }
  if (!task.trim()) {
    return (
      "ERROR: 'task' is required for spawn_subagent " +
      "(use task='' only with batch=...)"
    );
  }
  let allowedTools: string[] | null;
  let skills: string[] | null;
  let fork: boolean;
  let background: boolean;
  let parsedTimeout: number | null = null;
  try {
    allowedTools = normalizeStrList(input.allowed_tools, "allowed_tools");
    skills = normalizeStrList(input.skills, "skills");
    fork = coerceBool(input.fork, false, "fork");
    background = coerceBool(input.background, false, "background");
    if (input.timeout !== null && input.timeout !== undefined) {
      parsedTimeout = parsePositiveTimeoutSeconds(input.timeout, {
        fieldName: "timeout",
      });
    }
  } catch (exc) {
    return `ERROR: ${exc instanceof Error ? exc.message : String(exc)}`;
  }
  if (!currentAgentId) {
    return "ERROR: unable to resolve current agent ID";
  }
  if (fork) {
    return spawnForked(ctx, {
      task,
      currentAgentId,
      subagentSessionId: generateSubagentSessionId(),
      background,
      timeout: parsedTimeout,
      allowedTools,
      skills,
    });
  }
  return spawnSingle(ctx, {
    task,
    currentAgentId,
    background,
    timeout: parsedTimeout,
    allowedTools,
    skills,
  });
}

async function spawnBatch(
  ctx: ToolContext,
  specs: JsonRecord[],
  currentAgentId: string,
): Promise<string> {
  if (specs.length > MAX_SPAWN_BATCH_SIZE) {
    return (
      `ERROR: batch size ${specs.length} exceeds ` +
      `maximum of ${MAX_SPAWN_BATCH_SIZE}`
    );
  }
  const normalized: Array<{
    task: string;
    fork: boolean;
    timeout: number | null;
    allowedTools: string[] | null;
    skills: string[] | null;
  }> = [];
  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i] as JsonRecord;
    const specTask =
      typeof spec["task"] === "string"
        ? spec["task"]
        : String(spec["task"] ?? "");
    if (!specTask.trim()) {
      return `ERROR: batch[${i}] must be a dict with a non-empty 'task' field`;
    }
    try {
      normalized.push({
        task: specTask,
        allowedTools: normalizeStrList(
          spec["allowed_tools"],
          `batch[${i}].allowed_tools`,
        ),
        skills: normalizeStrList(spec["skills"], `batch[${i}].skills`),
        fork: coerceBool(spec["fork"], false, `batch[${i}].fork`),
        timeout:
          spec["timeout"] === null || spec["timeout"] === undefined
            ? null
            : parsePositiveTimeoutSeconds(spec["timeout"], {
                fieldName: `batch[${i}].timeout`,
              }),
      });
    } catch (exc) {
      return `ERROR: ${exc instanceof Error ? exc.message : String(exc)}`;
    }
  }
  if (!currentAgentId) {
    return "ERROR: unable to resolve current agent ID";
  }
  let active = 0;
  const waiters: Array<() => void> = [];
  const acquire = async () => {
    if (active < MAX_SPAWN_BATCH_CONCURRENCY) {
      active += 1;
      return;
    }
    await new Promise<void>((resolve) => waiters.push(resolve));
    active += 1;
  };
  const release = () => {
    active -= 1;
    const next = waiters.shift();
    if (next) next();
  };
  const results = await Promise.allSettled(
    normalized.map(async (spec) => {
      await acquire();
      try {
        if (spec.fork) {
          return await spawnForked(ctx, {
            task: spec.task,
            currentAgentId,
            subagentSessionId: generateSubagentSessionId(),
            background: true,
            timeout: spec.timeout,
            allowedTools: spec.allowedTools,
            skills: spec.skills,
          });
        }
        return await spawnSingle(ctx, {
          task: spec.task,
          currentAgentId,
          background: true,
          timeout: spec.timeout,
          allowedTools: spec.allowedTools,
          skills: spec.skills,
        });
      } finally {
        release();
      }
    }),
  );
  const lines: string[] = [];
  for (let i = 0; i < results.length; i++) {
    const prefix = `[${i + 1}/${specs.length}]`;
    const result = results[i] as PromiseSettledResult<string>;
    if (result.status === "rejected") {
      const reason = result.reason;
      lines.push(
        `${prefix} ERROR: ${reason instanceof Error ? reason.message : String(reason)}`,
      );
    } else {
      lines.push(`${prefix} ${result.value}`);
    }
  }
  return lines.join("\n\n");
}

function toolDef(
  name: string,
  description: string,
  parameters: Record<string, unknown>,
  execute: Tool["execute"],
): Tool {
  return { name, description, parameters, execute };
}

export const listAgentsToolDef = toolDef(
  "list_agents",
  "List all configured agents from the QwenPaw service.",
  {
    type: "object",
    properties: { base_url: { type: "string" } },
    required: [],
  },
  listAgentsTool,
);
export const chatWithAgentToolDef = toolDef(
  "chat_with_agent",
  "Send a foreground message to another configured agent and wait for the response.",
  {
    type: "object",
    properties: {
      to_agent: { type: "string" },
      text: { type: "string" },
      session_id: { type: "string" },
      timeout: { type: "integer" },
    },
    required: ["to_agent", "text"],
  },
  chatWithAgentTool,
);
export const submitToAgentToolDef = toolDef(
  "submit_to_agent",
  "Submit a background message to another configured agent.",
  {
    type: "object",
    properties: {
      to_agent: { type: "string" },
      text: { type: "string" },
      session_id: { type: "string" },
      task_timeout: { type: "number" },
      metadata: { type: "object" },
      client_request_id: { type: "string" },
    },
    required: ["to_agent", "text"],
  },
  submitToAgentTool,
);
export const checkAgentTaskToolDef = toolDef(
  "check_agent_task",
  "Check the status of a background inter-agent task.",
  {
    type: "object",
    properties: { task_id: { type: "string" } },
    required: ["task_id"],
  },
  checkAgentTaskTool,
);
export const listAgentTasksToolDef = toolDef(
  "list_agent_tasks",
  "List the background tasks owned by the current conversation.",
  {
    type: "object",
    properties: {
      state: { type: "string" },
      parent_task_id: { type: "string" },
      limit: { type: "integer" },
      cursor: { type: "string" },
    },
    required: [],
  },
  listAgentTasksTool,
);
export const waitAgentTasksToolDef = toolDef(
  "wait_agent_tasks",
  "Wait until the given background tasks finish, then report them.",
  {
    type: "object",
    properties: {
      task_ids: { type: "string" },
      mode: { type: "string" },
      timeout: { type: "number" },
    },
    required: ["task_ids"],
  },
  waitAgentTasksTool,
);
export const cancelAgentTaskToolDef = toolDef(
  "cancel_agent_task",
  "Cancel a background task and, by default, every task it spawned.",
  {
    type: "object",
    properties: {
      task_id: { type: "string" },
      cascade: { type: "string" },
    },
    required: ["task_id"],
  },
  cancelAgentTaskTool,
);
export const spawnSubagentToolDef = toolDef(
  "spawn_subagent",
  "Spawn an ephemeral sub-task within the current workspace.",
  {
    type: "object",
    properties: {
      task: { type: "string" },
      fork: { type: "boolean" },
      background: { type: "boolean" },
      timeout: { type: "number" },
      allowed_tools: { type: "array", items: { type: "string" } },
      skills: { type: "array", items: { type: "string" } },
      batch: { type: "array", items: { type: "object" } },
    },
    required: ["task"],
  },
  spawnSubagentTool,
);

export const agentManagementTools: Tool[] = [
  listAgentsToolDef,
  chatWithAgentToolDef,
  submitToAgentToolDef,
  checkAgentTaskToolDef,
  listAgentTasksToolDef,
  waitAgentTasksToolDef,
  cancelAgentTaskToolDef,
  spawnSubagentToolDef,
];

defineToolDescriptor(listAgentsTool, {
  name: "list_agents",
  module: "server/src/agents/tools/agent-management.ts",
  tool_type: "internal",
  policy_name: "ListAgents",
  async_execution: true,
  ui_description: "List configured agents from the local API",
  ui_icon: "\u{1F916}",
});
defineToolDescriptor(chatWithAgentTool, {
  name: "chat_with_agent",
  module: "server/src/agents/tools/agent-management.ts",
  tool_type: "internal",
  target_param: "to_agent",
  policy_name: "ChatWithAgent",
  async_execution: true,
  ui_description:
    "Send a message to another configured agent and wait for the response",
  ui_icon: "\u{1F4AC}",
});
defineToolDescriptor(submitToAgentTool, {
  name: "submit_to_agent",
  module: "server/src/agents/tools/agent-management.ts",
  tool_type: "internal",
  target_param: "to_agent",
  policy_name: "SubmitToAgent",
  async_execution: true,
  ui_description: "Submit a background task to another configured agent",
  ui_icon: "\u{1F4E8}",
});
defineToolDescriptor(checkAgentTaskTool, {
  name: "check_agent_task",
  module: "server/src/agents/tools/agent-management.ts",
  tool_type: "internal",
  target_param: "task_id",
  policy_name: "CheckAgentTask",
  async_execution: true,
  ui_description: "Check the status of a background agent task",
  ui_icon: "\u23F3",
});
defineToolDescriptor(listAgentTasksTool, {
  name: "list_agent_tasks",
  module: "server/src/agents/tools/agent-management.ts",
  tool_type: "internal",
  policy_name: "ListAgentTasks",
  async_execution: true,
  ui_description: "List background agent tasks for this conversation",
  ui_icon: "\u{1F4CB}",
});
defineToolDescriptor(waitAgentTasksTool, {
  name: "wait_agent_tasks",
  module: "server/src/agents/tools/agent-management.ts",
  tool_type: "internal",
  policy_name: "WaitAgentTasks",
  async_execution: true,
  ui_description: "Wait for background agent tasks to finish",
  ui_icon: "\u23F1\uFE0F",
});
defineToolDescriptor(cancelAgentTaskTool, {
  name: "cancel_agent_task",
  module: "server/src/agents/tools/agent-management.ts",
  tool_type: "internal",
  target_param: "task_id",
  policy_name: "CancelAgentTask",
  async_execution: true,
  ui_description: "Cancel a background agent task",
  ui_icon: "\u{1F6D1}",
});
defineToolDescriptor(spawnSubagentTool, {
  name: "spawn_subagent",
  module: "server/src/agents/tools/agent-management.ts",
  tool_type: "internal",
  policy_name: "SpawnSubagent",
  async_execution: true,
  ui_description: "Spawn an ephemeral sub-task within the current workspace",
  ui_icon: "\u{1F500}",
});
