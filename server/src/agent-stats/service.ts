import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  listCatalogSessions,
  sessionMessagePayloads,
  sessionRuntimeState,
} from "../chats/store.ts";
import { ChatsStore } from "../chats/store.ts";
import type { TokenUsageStore } from "../token-usage/store.ts";
// Port of src/qwenpaw/agent_stats/service.py. Message counting mirrors
// _process_session_file: role counts, tool calls from plugin_call
// messages and tool_use/tool_call blocks, per-turn token metadata from
// assistant messages. The Python legacy-session migration trigger is
// not reproduced (transcript migration lands with the session port).
const TURN_USAGE_META_KEY = "qwenpaw_turn_usage";
export interface DailyStats {
  date: string;
  chats: number;
  active_sessions: number;
  user_messages: number;
  assistant_messages: number;
  total_messages: number;
  prompt_tokens: number;
  completion_tokens: number;
  llm_calls: number;
  tool_calls: number;
  agent_prompt_tokens: number;
  agent_completion_tokens: number;
  agent_llm_calls: number;
  agent_cache_read_tokens: number;
}
interface DailyInternal extends DailyStats {
  agent_cache_eligible_input_tokens: number;
}
export interface AgentStatsSummary {
  total_active_sessions: number;
  total_messages: number;
  total_user_messages: number;
  total_assistant_messages: number;
  total_prompt_tokens: number;
  total_completion_tokens: number;
  total_llm_calls: number;
  total_tool_calls: number;
  by_date: DailyStats[];
  channel_stats: Array<{
    channel: string;
    session_count: number;
    user_messages: number;
    assistant_messages: number;
    total_messages: number;
  }>;
  start_date: string;
  end_date: string;
  agent_prompt_tokens: number;
  agent_completion_tokens: number;
  agent_llm_calls: number;
  agent_cache_read_tokens: number;
  agent_cache_eligible_input_tokens: number;
  agent_cache_hit_rate: number | null;
}
function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function intOr0(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.trunc(value)
    : 0;
}
export function workspaceBackend(workspaceDir: string): string {
  try {
    const data = asRecord(
      JSON.parse(
        readFileSync(join(workspaceDir, "agent.json"), "utf8"),
      ) as unknown,
    );
    return typeof data.backend === "string" && data.backend
      ? data.backend
      : "qwenpaw";
  } catch {
    return "qwenpaw";
  }
}
function messageMetadata(
  msg: Record<string, unknown>,
): Record<string, unknown> {
  const metadata = asRecord(msg.metadata);
  if (TURN_USAGE_META_KEY in metadata) return metadata;
  const nested = metadata.metadata;
  return typeof nested === "object" && nested !== null && !Array.isArray(nested)
    ? (nested as Record<string, unknown>)
    : metadata;
}
function extractSessionMessages(
  sessionData: Record<string, unknown>,
): unknown[] {
  const agentRaw = asRecord(sessionData.agent);
  const stateRaw = agentRaw.state;
  if (typeof stateRaw === "object" && stateRaw !== null) {
    const ctx = asRecord(stateRaw).context;
    if (Array.isArray(ctx) && ctx.length > 0) return ctx;
  }
  const memoryRaw = asRecord(agentRaw.memory);
  if (Array.isArray(memoryRaw.memories)) return memoryRaw.memories;
  if (Array.isArray(memoryRaw.content)) return memoryRaw.content;
  return [];
}
function extractTurnUsageTokens(
  msg: Record<string, unknown>,
): [number, number] | null {
  const meta = messageMetadata(msg);
  const turnMeta = asRecord(meta[TURN_USAGE_META_KEY]);
  const usage = asRecord(turnMeta.usage);
  const pt = intOr0(usage.prompt_tokens);
  const ct = intOr0(usage.completion_tokens);
  if (pt <= 0 && ct <= 0) return null;
  return [pt, ct];
}
function extractTurnCacheTokens(
  msg: Record<string, unknown>,
): [number, number] | null {
  const meta = messageMetadata(msg);
  const turnMeta = asRecord(meta[TURN_USAGE_META_KEY]);
  const usage = asRecord(turnMeta.usage);
  if (usage.cache_observed !== true) return null;
  const cacheRead = intOr0(usage.cache_read_tokens);
  const cacheEligible = intOr0(usage.cache_eligible_input_tokens);
  if (cacheRead < 0 || cacheEligible <= 0) return null;
  return [cacheRead, cacheEligible];
}
interface ChannelCounts {
  session_count: number;
  user_messages: number;
  assistant_messages: number;
  total_messages: number;
}
function processSessionMessages(
  messages: unknown[],
  startDate: string,
  endDate: string,
  daily: Map<string, DailyInternal>,
  channelStats: Map<string, ChannelCounts>,
  channel: string,
  sessionStem: string,
  activeSessions: Map<string, Set<string>>,
): {
  toolCalls: number;
  hasMessages: boolean;
  promptTokens: number;
  completionTokens: number;
  llmCalls: number;
} {
  let toolCallCount = 0;
  let hasMessagesInRange = false;
  let agentPrompt = 0;
  let agentCompletion = 0;
  let agentLlmCalls = 0;
  const stats: ChannelCounts = channelStats.get(channel) ?? {
    session_count: 0,
    user_messages: 0,
    assistant_messages: 0,
    total_messages: 0,
  };
  channelStats.set(channel, stats);
  for (const item of messages) {
    const msgData: Record<string, unknown> | null = Array.isArray(item)
      ? item.length > 0 && typeof item[0] === "object" && item[0] !== null
        ? (item[0] as Record<string, unknown>)
        : null
      : typeof item === "object" && item !== null
        ? (item as Record<string, unknown>)
        : null;
    if (!msgData) continue;
    const timestamp = msgData.created_at ?? msgData.timestamp;
    if (typeof timestamp !== "string" && typeof timestamp !== "number")
      continue;
    const dateStr = String(timestamp).slice(0, 10);
    if (dateStr < startDate || dateStr > endDate) continue;
    const ds = daily.get(dateStr);
    if (!ds) continue;
    hasMessagesInRange = true;
    const set = activeSessions.get(dateStr) ?? new Set<string>();
    set.add(sessionStem);
    activeSessions.set(dateStr, set);
    const role = msgData.role;
    if (role === "user") {
      ds.user_messages += 1;
      ds.total_messages += 1;
      stats.user_messages += 1;
      stats.total_messages += 1;
    } else if (role === "assistant") {
      ds.assistant_messages += 1;
      ds.total_messages += 1;
      stats.assistant_messages += 1;
      stats.total_messages += 1;
      const tokens = extractTurnUsageTokens(msgData);
      if (tokens) {
        const [pt, ct] = tokens;
        agentPrompt += pt;
        agentCompletion += ct;
        agentLlmCalls += 1;
        ds.agent_prompt_tokens += pt;
        ds.agent_completion_tokens += ct;
        ds.agent_llm_calls += 1;
      }
      const cacheTokens = extractTurnCacheTokens(msgData);
      if (cacheTokens) {
        const [cacheRead, cacheEligible] = cacheTokens;
        ds.agent_cache_read_tokens += cacheRead;
        ds.agent_cache_eligible_input_tokens += cacheEligible;
      }
    }
    if (msgData.type === "plugin_call") {
      ds.tool_calls += 1;
      toolCallCount += 1;
    } else if (Array.isArray(msgData.content)) {
      for (const block of msgData.content) {
        const btype =
          typeof block === "object" && block !== null
            ? (block as Record<string, unknown>).type
            : undefined;
        if (btype === "tool_use" || btype === "tool_call") {
          ds.tool_calls += 1;
          toolCallCount += 1;
        }
      }
    }
  }
  if (hasMessagesInRange) stats.session_count += 1;
  return {
    toolCalls: toolCallCount,
    hasMessages: hasMessagesInRange,
    promptTokens: agentPrompt,
    completionTokens: agentCompletion,
    llmCalls: agentLlmCalls,
  };
}
export function emptyDaily(dateStr: string): DailyInternal {
  return {
    date: dateStr,
    chats: 0,
    active_sessions: 0,
    user_messages: 0,
    assistant_messages: 0,
    total_messages: 0,
    prompt_tokens: 0,
    completion_tokens: 0,
    llm_calls: 0,
    tool_calls: 0,
    agent_prompt_tokens: 0,
    agent_completion_tokens: 0,
    agent_llm_calls: 0,
    agent_cache_read_tokens: 0,
    agent_cache_eligible_input_tokens: 0,
  };
}
export function shiftDate(iso: string, days: number): string {
  const ms = Date.parse(iso + "T00:00:00Z") + days * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}
export function dateRangeDays(start: string, end: string): string[] {
  const out: string[] = [];
  for (let d = start; d <= end; d = shiftDate(d, 1)) out.push(d);
  return out;
}
export function getAgentStatsSummary(
  workspaceDir: string,
  startDate: string,
  endDate: string,
  opts: {
    includeTokenOverlay?: boolean;
    backend?: string;
    tokenUsageStore?: TokenUsageStore;
  } = {},
): AgentStatsSummary {
  const includeOverlay = opts.includeTokenOverlay ?? true;
  const backend = opts.backend ?? workspaceBackend(workspaceDir);
  const daily = new Map<string, DailyInternal>();
  for (const dateStr of dateRangeDays(startDate, endDate))
    daily.set(dateStr, emptyDaily(dateStr));
  const channelStats = new Map<string, ChannelCounts>();
  const activeSessions = new Map<string, Set<string>>();
  let totalToolCalls = 0;
  let totalActiveSessions = 0;
  let agentPromptTokens = 0;
  let agentCompletionTokens = 0;
  let agentLlmCalls = 0;
  try {
    const store = new ChatsStore(workspaceDir);
    for (const chat of store.load().chats) {
      const dateStr = String(chat.created_at ?? "").slice(0, 10);
      const ds = daily.get(dateStr);
      if (ds) ds.chats += 1;
    }
  } catch (exc) {
    console.warn("Failed to load chat statistics: " + String(exc));
  }
  try {
    const sessions = listCatalogSessions(workspaceDir);
    for (const row of sessions) {
      const dbPath = join(workspaceDir, "transcripts", row.storageId + ".db");
      if (!existsSync(dbPath)) continue;
      let messages: unknown[] = [];
      try {
        if (backend === "qwenpaw") {
          messages = sessionMessagePayloads(
            dbPath,
            {
              sessionId: row.sessionId,
              userId: row.userId,
              channel: row.channel,
            },
            startDate,
            endDate,
          );
        } else {
          const state =
            sessionRuntimeState(dbPath, {
              sessionId: row.sessionId,
              userId: row.userId,
              channel: row.channel,
            }) ?? {};
          messages = extractSessionMessages(state);
        }
      } catch (exc) {
        console.warn("Failed to read session statistics: " + String(exc));
        continue;
      }
      if (backend === "qwenpaw" && messages.length === 0) continue;
      const result = processSessionMessages(
        messages,
        startDate,
        endDate,
        daily,
        channelStats,
        row.channel,
        row.sessionId,
        activeSessions,
      );
      totalToolCalls += result.toolCalls;
      if (result.hasMessages) totalActiveSessions += 1;
      agentPromptTokens += result.promptTokens;
      agentCompletionTokens += result.completionTokens;
      agentLlmCalls += result.llmCalls;
    }
  } catch (exc) {
    console.warn("Failed to load message statistics: " + String(exc));
  }
  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;
  let totalLlmCalls = 0;
  if (includeOverlay && opts.tokenUsageStore) {
    const summary = opts.tokenUsageStore.getSummary({
      start_date: startDate,
      end_date: endDate,
    });
    totalPromptTokens = summary.total_prompt_tokens;
    totalCompletionTokens = summary.total_completion_tokens;
    totalLlmCalls = summary.total_calls;
    for (const [dateStr, ts] of Object.entries(summary.by_date)) {
      const ds = daily.get(dateStr);
      if (!ds) continue;
      ds.prompt_tokens = ts.prompt_tokens;
      ds.completion_tokens = ts.completion_tokens;
      ds.llm_calls = ts.call_count;
    }
  }
  for (const [dateStr, set] of activeSessions) {
    const ds = daily.get(dateStr);
    if (ds) ds.active_sessions = set.size;
  }
  const byDateInternal = [...daily.values()].sort((a, b) =>
    a.date < b.date ? -1 : 1,
  );
  const totalUser = byDateInternal.reduce((s, d) => s + d.user_messages, 0);
  const totalAssistant = byDateInternal.reduce(
    (s, d) => s + d.assistant_messages,
    0,
  );
  const cacheRead = byDateInternal.reduce(
    (s, d) => s + d.agent_cache_read_tokens,
    0,
  );
  const cacheEligible = byDateInternal.reduce(
    (s, d) => s + d.agent_cache_eligible_input_tokens,
    0,
  );
  return {
    total_active_sessions: totalActiveSessions,
    total_messages: totalUser + totalAssistant,
    total_user_messages: totalUser,
    total_assistant_messages: totalAssistant,
    total_prompt_tokens: totalPromptTokens,
    total_completion_tokens: totalCompletionTokens,
    total_llm_calls: totalLlmCalls,
    total_tool_calls: totalToolCalls,
    by_date: byDateInternal.map((d) => ({
      date: d.date,
      chats: d.chats,
      active_sessions: d.active_sessions,
      user_messages: d.user_messages,
      assistant_messages: d.assistant_messages,
      total_messages: d.total_messages,
      prompt_tokens: d.prompt_tokens,
      completion_tokens: d.completion_tokens,
      llm_calls: d.llm_calls,
      tool_calls: d.tool_calls,
      agent_prompt_tokens: d.agent_prompt_tokens,
      agent_completion_tokens: d.agent_completion_tokens,
      agent_llm_calls: d.agent_llm_calls,
      agent_cache_read_tokens: d.agent_cache_read_tokens,
    })),
    channel_stats: [...channelStats.entries()]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([channel, counts]) => ({ channel, ...counts })),
    start_date: startDate,
    end_date: endDate,
    agent_prompt_tokens: agentPromptTokens,
    agent_completion_tokens: agentCompletionTokens,
    agent_llm_calls: agentLlmCalls,
    agent_cache_read_tokens: cacheRead,
    agent_cache_eligible_input_tokens: cacheEligible,
    agent_cache_hit_rate:
      cacheEligible > 0 ? (cacheRead / cacheEligible) * 100 : null,
  };
}
export function getGlobalLlmToolByDate(
  workspaceDirs: string[],
  startDateIn: string,
  endDate: string,
): Array<{ date: string; agent_llm_calls: number; tool_calls: number }> {
  let startDate = startDateIn;
  const span = dateRangeDays(startDate, endDate).length;
  if (span > 365) startDate = shiftDate(endDate, -364);
  const totals = new Map<
    string,
    { agent_llm_calls: number; tool_calls: number }
  >();
  for (const dateStr of dateRangeDays(startDate, endDate))
    totals.set(dateStr, { agent_llm_calls: 0, tool_calls: 0 });
  const seen = new Set<string>();
  for (const dir of workspaceDirs) {
    const key = dir;
    if (seen.has(key)) continue;
    seen.add(key);
    const summary = getAgentStatsSummary(dir, startDate, endDate, {
      includeTokenOverlay: false,
    });
    for (const ds of summary.by_date) {
      const t = totals.get(ds.date);
      if (!t) continue;
      t.agent_llm_calls += ds.agent_llm_calls;
      t.tool_calls += ds.tool_calls;
    }
  }
  return [...totals.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([date, t]) => ({ date, ...t }));
}
