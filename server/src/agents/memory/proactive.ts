// Port of agents/memory/proactive/*: idle-trigger loop, task
// extraction/execution responder, and HTTP delivery through
// /api/console/chat. Divergences from Python (documented in
// docs/bun-migration.*.md): the screen-capture step is dropped
// (desktop_screenshot is deleted in the Docker-only cleanup).
import type { Msg } from "../../agentscope/message.ts";
import { msgText, textMsg } from "../../agentscope/message.ts";
import { Toolkit, type Tool } from "../../agentscope/toolkit.ts";
import {
  resolveAgentApiEndpoint,
  runtimeApiTarget,
} from "../tools/agent-api.ts";
import {
  PROACTIVE_TASK_EXTRACTION_PROMPT,
  PROACTIVE_USER_FACING_MESSAGE_PROMPT,
} from "./proactive-prompts.ts";

export interface ProactiveConfig {
  enabled: boolean;
  idleMinutes: number;
  lastUserInteractionMs: number | null;
  runningTaskId: string | null;
  modeEnabledTimeMs: number | null;
}

export interface ProactiveTask {
  task: string;
  query: string;
  priority: number;
  reason: string;
}

export interface ProactiveQueryResult {
  query: string;
  success: boolean;
  data: string | null;
}

export interface ProactiveSessionDeps {
  isBusy(): Promise<boolean>;
  lastActivityMs(): Promise<number | null>;
  isLastMessageProactive(): Promise<boolean>;
  buildMemoryContext(): Promise<string>;
  runAgentTurn(prompt: string): Promise<string>;
  agentLanguage: string;
  deliverViaHttp(content: string): Promise<void>;
  nowMs?: () => number;
  pollMs?: number;
}

const configs = new Map<string, ProactiveConfig>();
const loops = new Map<string, { epoch: number; promise: Promise<void> }>();
let nextEpoch = 1;

export function shouldTriggerProactive(
  config: ProactiveConfig,
  lastInteractionMs: number,
  nowMs: number,
): boolean {
  const elapsedMinutes = (nowMs - lastInteractionMs) / 60000;
  if (elapsedMinutes < config.idleMinutes) return false;
  if (config.modeEnabledTimeMs === null) return true;
  return (nowMs - config.modeEnabledTimeMs) / 60000 >= config.idleMinutes;
}

export function createProactiveSession(
  sessionId: string,
  idleMinutes: number,
  deps: ProactiveSessionDeps,
): string {
  const now = deps.nowMs?.() ?? Date.now();
  configs.set(sessionId, {
    enabled: true,
    idleMinutes,
    lastUserInteractionMs: now,
    runningTaskId: null,
    modeEnabledTimeMs: now,
  });
  const existing = loops.get(sessionId);
  if (existing === undefined) {
    const epoch = nextEpoch;
    nextEpoch += 1;
    const loop = runTriggerLoop(sessionId, deps, epoch);
    loops.set(sessionId, { epoch, promise: loop });
    const clear = () => {
      if (loops.get(sessionId)?.epoch === epoch) loops.delete(sessionId);
    };
    void loop.then(clear, clear);
  }
  return `Proactive mode enabled with ${idleMinutes} minute idle threshold.`;
}

export async function disableProactiveSession(
  sessionId: string,
): Promise<string> {
  configs.delete(sessionId);
  loops.delete(sessionId);
  return "Proactive mode disabled.";
}

async function runTriggerLoop(
  sessionId: string,
  deps: ProactiveSessionDeps,
  epoch: number,
): Promise<void> {
  const nowMs = deps.nowMs ?? (() => Date.now());
  const pollMs = deps.pollMs ?? 30000;
  let lastAttemptMs: number | null = null;
  for (;;) {
    await Bun.sleep(pollMs);
    if (loops.get(sessionId)?.epoch !== epoch) return;
    const config = configs.get(sessionId);
    if (config === undefined || !config.enabled) {
      if (config === undefined) return;
      continue;
    }
    try {
      if (await deps.isBusy()) continue;
      const actual = await deps.lastActivityMs();
      const lastInteraction = actual ?? config.lastUserInteractionMs;
      if (lastInteraction === null) continue;
      const now = nowMs();
      if (!shouldTriggerProactive(config, lastInteraction, now)) continue;
      config.lastUserInteractionMs = lastInteraction;
      lastAttemptMs = await handleTrigger(
        sessionId,
        config,
        lastAttemptMs,
        deps,
      );
    } catch (err) {
      console.error(
        `Error in proactive trigger loop: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

async function handleTrigger(
  sessionId: string,
  config: ProactiveConfig,
  lastAttemptMs: number | null,
  deps: ProactiveSessionDeps,
): Promise<number | null> {
  const nowMs = deps.nowMs ?? (() => Date.now());
  if (config.runningTaskId !== null) return lastAttemptMs;
  const now = nowMs();
  if (lastAttemptMs !== null && now - lastAttemptMs <= 60000) {
    return lastAttemptMs;
  }
  if (config.lastUserInteractionMs === null) return lastAttemptMs;
  if (config.modeEnabledTimeMs === null) return lastAttemptMs;
  const lastWasBeforeMode =
    config.lastUserInteractionMs <= config.modeEnabledTimeMs;
  if (!lastWasBeforeMode && (await deps.isLastMessageProactive())) {
    console.info("Last Proactive Message Unresponded, skipping");
    return now;
  }
  console.info("Triggering proactive response now");
  config.runningTaskId = `proactive_${now / 1000}`;
  try {
    await generateProactiveResponse(deps);
  } catch (err) {
    console.error(
      `Error in proactive responder: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    const current = configs.get(sessionId);
    if (current !== undefined) current.runningTaskId = null;
  }
  return now;
}

export async function generateProactiveResponse(
  deps: ProactiveSessionDeps,
): Promise<string | null> {
  const nowMs = deps.nowMs ?? (() => Date.now());
  const baselineMs = nowMs();
  const memoryContext = await deps.buildMemoryContext();
  if (await wasInterrupted(deps, baselineMs)) {
    console.info("Proactive response generation interrupted");
    return null;
  }
  const tasks = await extractTasks(deps, memoryContext);
  const results: ProactiveQueryResult[] = [];
  for (const task of tasks.slice(0, 3)) {
    if (await wasInterrupted(deps, baselineMs)) {
      console.info("Proactive response generation interrupted");
      return null;
    }
    const result = await executeQuery(deps, task.query);
    results.push(result);
    if (result.success && result.data) break;
  }
  if (await wasInterrupted(deps, baselineMs)) {
    console.info("Proactive response generation interrupted");
    return null;
  }
  const last = results[results.length - 1];
  if (last === undefined) return null;
  return generateFinalMessage(deps, last);
}

async function wasInterrupted(
  deps: ProactiveSessionDeps,
  baselineMs: number,
): Promise<boolean> {
  try {
    if (await deps.isBusy()) return true;
  } catch (err) {
    console.warn(
      `Error checking if agent is busy: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  try {
    const latest = await deps.lastActivityMs();
    if (latest !== null && latest > baselineMs) return true;
  } catch (err) {
    console.warn(
      `Error checking chat updates: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return false;
}

async function extractTasks(
  deps: ProactiveSessionDeps,
  memoryContext: string,
): Promise<ProactiveTask[]> {
  const prompt = `${PROACTIVE_TASK_EXTRACTION_PROMPT}\n#Contexts: ${memoryContext}`;
  const text = await deps.runAgentTurn(prompt);
  if (!text) return [];
  const parsed = loadJsonSafely(text);
  const list = parsed?.["tasks"];
  if (Array.isArray(list)) return createTasks(list);
  const match = text.match(/\{[\s\S]*\}/);
  if (match) {
    const reparsed = loadJsonSafely(match[0]);
    const relist = reparsed?.["tasks"];
    if (Array.isArray(relist)) return createTasks(relist);
  }
  return [];
}

function createTasks(list: unknown[]): ProactiveTask[] {
  const tasks: ProactiveTask[] = [];
  list.forEach((entry, i) => {
    if (typeof entry !== "object" || entry === null) return;
    const rec = entry as Record<string, unknown>;
    if (typeof rec["task"] === "string" && typeof rec["query"] === "string") {
      tasks.push({
        task: rec["task"],
        query: rec["query"],
        priority: i + 1,
        reason: typeof rec["why"] === "string" ? rec["why"] : "",
      });
    }
  });
  return tasks;
}

async function executeQuery(
  deps: ProactiveSessionDeps,
  query: string,
): Promise<ProactiveQueryResult> {
  const prompt =
    `Task: Answer: ${query} using tools --\n` +
    "Use `web_search` to find information, then `web_fetch` to read " +
    "specific URLs. Use `browser` ONLY for interactive tasks (login, " +
    "clicking, JS-heavy sites).\n" +
    "`execute_shell_command`/`read_file` only if essential.\n" +
    "Self-check: Did you retrieve new, query-relevant data or " +
    "complete given task?\n" +
    "Output: Query answer and end strictly with `[SUCCESS]` " +
    "(yes) or `[FAILURE]` (no).\n" +
    "⚠️ CRITICAL: The flag MUST be the absolute last token. " +
    "No trailing text.";
  const text = await deps.runAgentTurn(prompt);
  const success = /\[SUCCESS\]\s*$/.test(text.trim());
  return { query, success, data: text || null };
}

async function generateFinalMessage(
  deps: ProactiveSessionDeps,
  result: ProactiveQueryResult,
): Promise<string | null> {
  if (!result.data) return null;
  const gatheredInfo = `Query: ${result.query}\nResult: ${result.data}\n\n`;
  const content = PROACTIVE_USER_FACING_MESSAGE_PROMPT.replace(
    "{gathered_info}",
    gatheredInfo,
  ).replace("{language}", deps.agentLanguage);
  await deps.deliverViaHttp(content);
  return null;
}

export function loadJsonSafely(input: unknown): Record<string, unknown> | null {
  if (typeof input !== "string") return null;
  let cleaned = input.trim();
  if (cleaned.startsWith("```json")) {
    cleaned = cleaned.slice(7).split("```")[0]!.trim();
  } else if (cleaned.startsWith("```")) {
    cleaned = cleaned.slice(3).split("```")[0]!.trim();
  }
  try {
    const parsed = JSON.parse(cleaned) as unknown;
    if (typeof parsed === "object" && parsed !== null) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    // fall through to brace extraction
  }
  let depth = 0;
  let start = -1;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        try {
          const parsed = JSON.parse(input.slice(start, i + 1)) as unknown;
          if (typeof parsed === "object" && parsed !== null) {
            return parsed as Record<string, unknown>;
          }
        } catch {
          // keep scanning
        }
        start = -1;
      }
    }
  }
  return null;
}

export async function buildProactiveMemoryContext(args: {
  chats: Array<{
    session_id: string;
    user_id: string;
    channel: string;
    updated_at: string;
  }>;
  readContext: (args: {
    session_id: string;
    user_id: string;
    channel: string;
  }) => Msg[];
  nowMs?: () => number;
}): Promise<string> {
  let combined = "[SESSION CONTEXT]\n";
  const now = args.nowMs?.() ?? Date.now();
  const weekAgo = now - 7 * 24 * 60 * 60 * 1000;
  const parsed = args.chats
    .map((chat) => ({
      ...chat,
      modMs: Date.parse(chat.updated_at),
    }))
    .filter((chat) => Number.isFinite(chat.modMs));
  let sessions = parsed.filter((chat) => chat.modMs >= weekAgo);
  sessions.sort((a, b) => b.modMs - a.modMs);
  if (sessions.length < 5) sessions = parsed.slice(0, 5);
  const collected: Array<{ msg: Msg; tsMs: number }> = [];
  for (const session of sessions) {
    let messages: Msg[];
    try {
      messages = args.readContext({
        session_id: session.session_id,
        user_id: session.user_id,
        channel: session.channel,
      });
    } catch (err) {
      console.warn(
        `Could not read session memory for ${session.session_id}/${session.user_id}: ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }
    for (const msg of messages) {
      if (msg.role === "system") continue;
      const texts = msg.content.filter((b) => b.type === "text");
      if (texts.length === 0) continue;
      const cleaned: Msg = {
        ...msg,
        content: texts,
      };
      let tsMs = now;
      if (typeof msg.timestamp === "string" && msg.timestamp) {
        const parsedTs = Date.parse(msg.timestamp);
        if (Number.isFinite(parsedTs)) tsMs = parsedTs;
        else {
          console.warn(`Failed to parse'${msg.timestamp}'`);
        }
      }
      collected.push({ msg: cleaned, tsMs });
    }
  }
  collected.sort((a, b) => b.tsMs - a.tsMs);
  let contextText = "\n";
  for (const { msg } of collected.slice(0, 100)) {
    const content = msgText(msg);
    if (content.includes("[Agent proactive_helper requesting]")) continue;
    const cleanText = content.replace(/\n/g, " ");
    const concatText = `[${msg.role}]: ${cleanText}\n` + contextText;
    if (concatText.length > 50000) return combined + contextText;
    contextText = concatText;
  }
  if (contextText.trim()) combined += contextText + "\n\n";
  return combined;
}

export const PROACTIVE_SYSTEM_PROMPT =
  "You are a helpful assistant. Tool priority:\n" +
  "1. `web_search` for finding information online.\n" +
  "2. `web_fetch` for reading a known URL's content.\n" +
  "3. `browser` ONLY for interactive tasks (login, clicking, " +
  "filling forms, or JS-heavy sites that web_fetch cannot handle).\n" +
  "Prefer lightweight tools over browser whenever possible.";

export function buildProactiveToolkit(defs: Tool[]): Toolkit {
  const names = new Set([
    "web_search",
    "web_fetch",
    "browser",
    "read_file",
    "execute_shell_command",
  ]);
  const toolkit = new Toolkit();
  for (const def of defs) {
    if (names.has(def.name)) toolkit.register(def);
  }
  return toolkit;
}

export async function deliverProactiveViaHttp(args: {
  workingDir: string;
  agentId: string;
  content: string;
  timeoutSeconds?: number;
  fetchFn?: typeof fetch;
}): Promise<void> {
  const timeoutSeconds = args.timeoutSeconds ?? 300;
  const fetchFn = args.fetchFn ?? fetch;
  const endpoint = await resolveAgentApiEndpoint(args.workingDir);
  const url = `${endpoint}/console/chat`;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "X-Agent-Id": args.agentId,
  };
  const runtime = runtimeApiTarget();
  if (runtime && url.startsWith(runtime.origin)) {
    headers["X-QwenPaw-Runtime-Token"] = runtime.token;
  }
  const sessionId = `proactive_mode:${args.agentId}`;
  const payload = {
    session_id: sessionId,
    input: [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: `[Agent proactive_helper requesting] ${args.content}`,
          },
        ],
      },
    ],
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutSeconds * 1000);
  try {
    const res = await fetchFn(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    let lastData: string | null = null;
    const reader = res.body?.getReader();
    if (reader) {
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed.startsWith("data: ")) lastData = trimmed.slice(6);
        }
      }
      buffer += decoder.decode();
      const trimmed = buffer.trim();
      if (trimmed.startsWith("data: ")) lastData = trimmed.slice(6);
    }
    if (lastData) {
      console.info("Proactive message sent successfully via HTTP");
    } else {
      console.warn("No valid SSE data received from agent");
    }
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      console.error(
        `Timeout (${timeoutSeconds}s) calling QwenPaw API for proactive message`,
      );
    } else {
      console.error(
        `Error calling QwenPaw API for proactive message: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  } finally {
    clearTimeout(timer);
  }
}

export function userMsg(text: string): Msg {
  return textMsg("user", text, "User");
}
