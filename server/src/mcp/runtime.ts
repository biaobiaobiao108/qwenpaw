import { createHash, randomUUID } from "node:crypto";
import type { ContentBlock, DataBlock } from "../agentscope/message.ts";
import type { Tool, ToolContext, ToolOutput } from "../agentscope/toolkit.ts";
import { ToolResultError } from "../agentscope/toolkit.ts";
import { getApprovalService } from "../app/approvals/service.ts";
import { approvalTimeoutSeconds } from "../runtime/tool-guard.ts";
import { BUILTIN_TOOL_DEF_MAP } from "../agents/tools/index.ts";
import {
  GuardFinding,
  ToolGuardResult,
} from "../security/tool-guard/models.ts";
import { callMcpTool, listMcpTools, type McpToolInfo } from "./client.ts";
import type { McpConfigService } from "./config-service.ts";
import type {
  DriverCard,
  PolicyCondition,
  PolicyEffect,
  PolicyRule,
} from "./types.ts";

export interface McpPolicyPrincipal {
  channel: string;
  userId: string;
  sessionId?: string;
}

const STRICTNESS: Record<PolicyEffect, number> = {
  deny: 3,
  ask: 2,
  allow: 1,
};

function selectorValue(value: unknown): string {
  return String(value ?? "").trim();
}

function normalizedSelector(value: unknown): string {
  return selectorValue(value).toLowerCase() || "*";
}

function targetPartMatches(pattern: string, value: string): boolean {
  const left = pattern.trim();
  const right = value.trim();
  return Boolean(left && right && (left === "*" || left === right));
}

function subjectMatches(pattern: string, subject: string): boolean {
  if (!pattern || !subject) return false;
  if (pattern === "*") return true;
  if (pattern.endsWith(":*")) return subject.startsWith(pattern.slice(0, -1));
  return pattern === subject;
}

function subjectSpecificity(pattern: string): number {
  if (pattern === "*") return 0;
  return pattern.endsWith(":*") ? 1 : 2;
}

function principalMatches(
  selector: PolicyRule["principal"],
  principal: McpPolicyPrincipal,
): boolean {
  const sourceType = normalizedSelector(selector.source_type);
  const sourceValue = selectorValue(selector.source_value);
  if (sourceType !== "*") {
    if (sourceType !== "channel") return false;
    const channel = selectorValue(principal.channel);
    if (!channel) return false;
    if (
      sourceValue !== "" &&
      sourceValue !== "*" &&
      channel.toLowerCase() !== sourceValue.toLowerCase()
    ) {
      return false;
    }
  }

  const subjectType = normalizedSelector(selector.subject_type);
  const subjectValue = selectorValue(selector.subject_value);
  if (subjectType === "*" || subjectType === "all") return true;
  if (!subjectValue) return false;
  if (subjectValue === "*") return true;
  if (subjectType === "user") {
    return selectorValue(principal.userId) === subjectValue;
  }
  if (subjectType === "session") {
    return selectorValue(principal.sessionId) === subjectValue;
  }
  return false;
}

function principalSpecificity(selector: PolicyRule["principal"]): number {
  let score = 0;
  const sourceType = normalizedSelector(selector.source_type);
  const sourceValue = selectorValue(selector.source_value);
  const subjectType = normalizedSelector(selector.subject_type);
  const subjectValue = selectorValue(selector.subject_value);
  if (sourceType !== "*") {
    score += 1;
    if (sourceValue !== "" && sourceValue !== "*") score += 1;
  }
  if (subjectType !== "*") {
    score += 1;
    if (subjectType !== "all" && subjectValue !== "" && subjectValue !== "*") {
      score += 1;
    }
  }
  return score;
}

function parseClock(value: string | null): number | null {
  if (value === null) return null;
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3] ?? "0");
  if (hours > 23 || minutes > 59 || seconds > 59) return null;
  return hours * 3600 + minutes * 60 + seconds;
}

function clockRangeSatisfied(
  after: number | null,
  before: number | null,
  current: number,
): boolean {
  if (after !== null && before !== null) {
    return after <= before
      ? current >= after && current <= before
      : current >= after || current <= before;
  }
  if (after !== null) return current >= after;
  if (before !== null) return current <= before;
  return true;
}

function conditionSatisfied(
  condition: PolicyCondition | null,
  now: Date,
): boolean {
  if (condition === null) return true;
  const range = condition.time_range;
  if (range === null) return true;
  if (range.weekdays !== null) {
    const weekdays = new Set<number>();
    for (const raw of range.weekdays) {
      const day = Number(raw);
      if (!Number.isFinite(day)) return false;
      weekdays.add(day);
    }
    const weekday = (now.getUTCDay() + 6) % 7;
    if (!weekdays.has(weekday)) return false;
  }
  const current =
    now.getUTCHours() * 3600 + now.getUTCMinutes() * 60 + now.getUTCSeconds();
  return clockRangeSatisfied(
    parseClock(range.after),
    parseClock(range.before),
    current,
  );
}

function comparePriority(left: number[], right: number[]): number {
  for (let index = 0; index < left.length; index += 1) {
    const delta = (left[index] ?? 0) - (right[index] ?? 0);
    if (delta !== 0) return delta;
  }
  return 0;
}

export function mcpToolPolicyEffect(
  card: DriverCard,
  toolName: string,
  principal: McpPolicyPrincipal,
): PolicyEffect {
  const subjects: string[] = [];
  for (const [prefix, value] of [
    ["channel", principal.channel],
    ["user", principal.userId],
    ["session", principal.sessionId ?? ""],
  ] as const) {
    const normalized = value.trim();
    if (normalized) {
      subjects.push(
        normalized.startsWith(`${prefix}:`)
          ? normalized
          : `${prefix}:${normalized}`,
      );
    }
  }
  if (subjects.length === 0) subjects.push("user:unknown");

  const defaultEffect = Object.hasOwn(STRICTNESS, card.policy.default_effect)
    ? card.policy.default_effect
    : "deny";
  let result: PolicyEffect = defaultEffect;
  let best: number[] | null = null;
  const now = new Date();
  for (const rule of card.policy.rules) {
    if (!Object.hasOwn(STRICTNESS, rule.effect)) continue;
    if (!targetPartMatches(rule.target.kind, "tool")) continue;
    if (!targetPartMatches(rule.target.name, toolName)) continue;
    if (!conditionSatisfied(rule.condition, now)) continue;
    if (!principalMatches(rule.principal, principal)) continue;
    let matchedSubjectScore = -1;
    for (const subject of subjects) {
      if (subjectMatches(rule.subject, subject)) {
        matchedSubjectScore = Math.max(
          matchedSubjectScore,
          subjectSpecificity(rule.subject),
        );
      }
    }
    if (matchedSubjectScore < 0) continue;

    const priority = [
      rule.target.name === "*" ? 0 : 1,
      rule.target.kind === "*" ? 0 : 1,
      principalSpecificity(rule.principal),
      matchedSubjectScore,
      STRICTNESS[rule.effect],
    ];
    if (best === null || comparePriority(priority, best) > 0) {
      best = priority;
      result = rule.effect;
    }
  }
  return result;
}

function toolSlug(value: string): string {
  return (
    value.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") || "tool"
  );
}

export function mcpRuntimeToolName(
  clientKey: string,
  toolName: string,
  conflict = false,
): string {
  if (!conflict && /^[A-Za-z0-9_-]{1,64}$/.test(toolName)) {
    return toolName;
  }
  const digest = createHash("sha256")
    .update(`${clientKey}\0${toolName}`)
    .digest("hex")
    .slice(0, 8);
  const suffix = `_${digest}`;
  const base = `mcp_${toolSlug(clientKey)}_${toolSlug(toolName)}`;
  return `${base.slice(0, 64 - suffix.length)}${suffix}`;
}

function approvalResult(
  toolName: string,
  input: Record<string, unknown>,
): ToolGuardResult {
  const finding = new GuardFinding({
    id: randomUUID().replace(/-/g, "").slice(0, 8),
    rule_id: "mcp_access_ask",
    category: "privilege_escalation",
    severity: "MEDIUM",
    title: "MCP access policy requires approval",
    description: `MCP tool '${toolName}' requires user approval for this origin.`,
    tool_name: toolName,
    remediation: "Approve or deny this MCP tool call",
    guardian: "mcp_policy",
  });
  const result = new ToolGuardResult({
    tool_name: toolName,
    params: input,
    findings: [finding],
  });
  result.guardians_used.push("mcp_policy");
  return result;
}

async function approveMcpCall(args: {
  toolName: string;
  clientKey: string;
  originalName: string;
  input: Record<string, unknown>;
  ctx: ToolContext;
  agentId: string;
  principal: McpPolicyPrincipal;
}): Promise<void> {
  const { ctx } = args;
  ctx.signal?.throwIfAborted();
  const service = getApprovalService();
  const sessionId =
    args.principal.sessionId ??
    ctx.agentContext?.sessionId ??
    ctx.sessionId ??
    "";
  const toolCallId = ctx.toolCallId ?? randomUUID();
  if (sessionId) {
    await service.cancelStalePendingForToolCall(sessionId, toolCallId);
  }
  const timeout = approvalTimeoutSeconds();
  const result = approvalResult(args.toolName, args.input);
  const approvalRoute = ctx.agentContext?.approvalRoute;
  const pending = await service.createPending({
    session_id: sessionId,
    root_session_id: ctx.agentContext?.rootSessionId ?? sessionId,
    owner_agent_id: ctx.agentContext?.rootAgentId ?? args.agentId,
    user_id: args.principal.userId,
    channel: args.principal.channel,
    agent_id: args.agentId,
    tool_name: args.toolName,
    result,
    timeout_seconds: timeout,
    extra: {
      mcp_client: args.clientKey,
      mcp_tool: args.originalName,
      channel_meta: approvalRoute?.["channel_meta"] ?? null,
      _channel_instance: approvalRoute?.["_channel_instance"] ?? null,
      tool_call: {
        id: toolCallId,
        name: args.toolName,
        input: { ...args.input },
        execution_id: ctx.executionId ?? randomUUID(),
        args_digest: createHash("sha256")
          .update(JSON.stringify(args.input))
          .digest("hex"),
      },
    },
  });
  const onAbort = () => {
    void service.resolveRequest(pending.request_id, "denied");
  };
  ctx.signal?.addEventListener("abort", onAbort, { once: true });
  if (ctx.signal?.aborted) onAbort();
  let decision: Awaited<ReturnType<typeof service.waitForApproval>>;
  try {
    decision = await service.waitForApproval(pending, timeout);
  } finally {
    ctx.signal?.removeEventListener("abort", onAbort);
  }
  if (decision === "timeout") {
    throw new ToolResultError(
      `MCP tool '${args.clientKey}/${args.originalName}' approval timed out.`,
    );
  }
  if (decision !== "approved") {
    throw new ToolResultError(
      `MCP tool '${args.clientKey}/${args.originalName}' was denied by the user.`,
    );
  }
}

function policyPrincipalFor(ctx: ToolContext): McpPolicyPrincipal {
  const approval = ctx.agentContext?.approvalRoute;
  const routeChannel = selectorValue(approval?.["channel"]);
  const routeUser = selectorValue(approval?.["user_id"]);
  const routeSession = selectorValue(approval?.["session_id"]);
  return {
    channel:
      routeChannel || selectorValue(ctx.agentContext?.channel) || "console",
    userId: routeUser || selectorValue(ctx.agentContext?.userId),
    sessionId:
      routeSession ||
      selectorValue(ctx.agentContext?.sessionId) ||
      selectorValue(ctx.sessionId),
  };
}

function textFromBlocks(blocks: ContentBlock[]): string {
  return blocks
    .filter(
      (block): block is Extract<ContentBlock, { type: "text" }> =>
        block.type === "text",
    )
    .map((block) => block.text)
    .join("\n");
}

function mapMcpResult(result: Record<string, unknown>): ToolOutput {
  const blocks: ContentBlock[] = [];
  const rawContent = Array.isArray(result.content) ? result.content : [];
  for (const raw of rawContent) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    const type = String(item.type ?? "");
    if (type === "text" && typeof item.text === "string") {
      blocks.push({ type: "text", text: item.text });
    } else if (
      (type === "image" || type === "audio") &&
      typeof item.data === "string"
    ) {
      const media: DataBlock = {
        type,
        source: {
          type: "base64",
          data: item.data,
          ...(typeof item.mimeType === "string"
            ? { media_type: item.mimeType }
            : {}),
        },
      };
      blocks.push(media);
    } else if (
      type === "resource" &&
      typeof item.resource === "object" &&
      item.resource !== null
    ) {
      const resource = item.resource as Record<string, unknown>;
      if (typeof resource.text === "string") {
        blocks.push({ type: "text", text: resource.text });
      } else if (typeof resource.blob === "string") {
        if (typeof resource.uri === "string" && resource.uri) {
          blocks.push({ type: "text", text: `Resource: ${resource.uri}` });
        }
        blocks.push({
          type: "file",
          source: {
            type: "base64",
            data: resource.blob,
            ...(typeof resource.mimeType === "string"
              ? { media_type: resource.mimeType }
              : {}),
          },
          ...(typeof resource.uri === "string" && resource.uri
            ? { filename: resource.uri }
            : {}),
        });
      } else if (typeof resource.uri === "string") {
        blocks.push({ type: "text", text: `Resource: ${resource.uri}` });
      }
    } else if (type === "resource_link" && typeof item.uri === "string") {
      const lines = [`Resource: ${item.uri}`];
      if (typeof item.name === "string" && item.name)
        lines.push(`Name: ${item.name}`);
      if (typeof item.description === "string" && item.description)
        lines.push(item.description);
      blocks.push({ type: "text", text: lines.join("\n") });
    }
  }
  if (result.structuredContent !== undefined) {
    const structured = JSON.stringify(result.structuredContent);
    const alreadyPresent =
      structured !== undefined &&
      blocks.some((block) => {
        if (block.type !== "text") return false;
        const trimmed = block.text.trim();
        if (trimmed === structured) return true;
        if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return false;
        try {
          return JSON.stringify(JSON.parse(trimmed)) === structured;
        } catch {
          return false;
        }
      });
    if (structured !== undefined && !alreadyPresent) {
      blocks.push({ type: "text", text: structured });
    }
  }
  const text = textFromBlocks(blocks);
  if (result.isError === true) {
    throw new ToolResultError(text || "MCP tool returned an error");
  }
  if (blocks.length === 0) return "MCP tool completed without output.";
  return blocks.every((block) => block.type === "text") ? text : blocks;
}

function createMcpTool(args: {
  card: DriverCard;
  info: McpToolInfo;
  service: McpConfigService;
  agentId: string;
  runtimeName: string;
}): Tool {
  const { card, info, service, runtimeName } = args;
  const clientDeps = service.runtimeClientDeps();
  return {
    name: runtimeName,
    description:
      `${info.description || info.name}\n\n` +
      `MCP client: ${card.name}; original tool: ${info.name}`,
    searchText: [
      card.config.display_name,
      card.config.description,
      card.name,
      info.name,
    ]
      .filter(
        (value): value is string =>
          typeof value === "string" && value.trim() !== "",
      )
      .join(" "),
    parameters: {
      ...structuredClone(info.input_schema),
      type: "object",
    },
    execution: {
      sideEffect: "external",
      concurrencySafe: false,
      safeRetry: false,
    },
    async execute(input, ctx) {
      const principal = policyPrincipalFor(ctx);
      const effect = mcpToolPolicyEffect(card, info.name, principal);
      if (effect === "deny") {
        throw new ToolResultError(
          `MCP tool '${card.name}/${info.name}' is denied by its access policy for channel '${principal.channel}'.`,
        );
      }
      if (effect === "ask") {
        await approveMcpCall({
          toolName: runtimeName,
          clientKey: card.name,
          originalName: info.name,
          input,
          ctx,
          agentId: args.agentId,
          principal,
        });
      }
      ctx.signal?.throwIfAborted();
      try {
        const result = await callMcpTool(card, info.name, input, {
          ...clientDeps,
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        });
        return mapMcpResult(result);
      } catch (exc) {
        if (exc instanceof ToolResultError) throw exc;
        throw new ToolResultError(
          `MCP tool '${card.name}/${info.name}' failed: ${exc instanceof Error ? exc.message : String(exc)}`,
        );
      }
    },
  };
}

export async function buildMcpRuntimeTools(
  service: McpConfigService,
  agentId: string,
): Promise<Tool[]> {
  const tools: Tool[] = [];
  const usedNames = new Set([
    ...BUILTIN_TOOL_DEF_MAP.keys(),
    "update_plan",
    "recall_history",
    "recall_context",
    "memory_search",
    "memory_get",
    "tool_search",
    "qwenpaw_tool_search",
    "load_skill",
    "memory_list_tags",
    // Keep MCP tool names distinct from historical run_code transcript cards.
    "run_code",
  ]);
  const cards = service.runtimeCards();
  const clientDeps = service.runtimeClientDeps();
  const catalogs = await Promise.all(
    cards.map(async (card) => {
      try {
        return await listMcpTools(card, clientDeps);
      } catch (exc) {
        console.warn(
          `Failed to discover MCP tools for '${card.name}': ${exc instanceof Error ? exc.message : String(exc)}`,
        );
        return [] as McpToolInfo[];
      }
    }),
  );
  cards.forEach((card, index) => {
    const discovered = catalogs[index] ?? [];
    for (const info of discovered) {
      if (!info.enabled) continue;
      let runtimeName = mcpRuntimeToolName(card.name, info.name);
      if (usedNames.has(runtimeName)) {
        runtimeName = mcpRuntimeToolName(card.name, info.name, true);
      }
      usedNames.add(runtimeName);
      tools.push(createMcpTool({ card, info, service, agentId, runtimeName }));
    }
  });
  return tools;
}
