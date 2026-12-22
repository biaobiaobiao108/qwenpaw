// Port of the ReMe/auto-memory/proactive parts of
// agents/command_handler.py, behind the MemoryManagerSeam (null
// until the ReMe manager slice lands). Action parsing mirrors
// shlex.split + reme.config parse_action/parse_kwargs as used by
// the handler: `key=value` tokens, JSON values for arrays/objects,
// true/false booleans, numbers, else strings.
import type { Msg } from "../agentscope/message.ts";
import type { ConversationDeps } from "./conversation-deps.ts";

export const AUTO_MEMORY_TURN_STATE_KEY = "qwenpaw_auto_memory_turn_state";

export interface MutableSessionState {
  context: Msg[];
  summary: string | null;
  middleContext: Record<string, unknown>;
  scrollState: Record<string, unknown> | null;
  sessionId: string;
}

export function autoMemoryTurnState(
  state: Pick<MutableSessionState, "middleContext">,
): Record<string, unknown> {
  const middle = state.middleContext;
  let inner = middle[AUTO_MEMORY_TURN_STATE_KEY] as
    Record<string, unknown> | undefined;
  if (typeof inner !== "object" || inner === null || Array.isArray(inner)) {
    inner = {};
    middle[AUTO_MEMORY_TURN_STATE_KEY] = inner;
  }
  if (!Array.isArray(inner["pending"])) inner["pending"] = [];
  if (!isRecord(inner["seen"])) inner["seen"] = {};
  if (!isRecord(inner["snapshots"])) inner["snapshots"] = {};
  return inner;
}

export function resetAutoMemoryTurnState(state: MutableSessionState): void {
  delete state.middleContext[AUTO_MEMORY_TURN_STATE_KEY];
}

export function discardAutoMemoryTurns(
  state: MutableSessionState,
  turnMarkers: ReadonlySet<string>,
): void {
  if (turnMarkers.size === 0) return;
  const inner = autoMemoryTurnState(state);
  const pending = inner["pending"] as unknown[];
  inner["pending"] = pending.filter(
    (marker) => typeof marker !== "string" || !turnMarkers.has(marker),
  );
  const snapshots = inner["snapshots"] as Record<string, unknown>;
  for (const marker of turnMarkers) delete snapshots[marker];
}

const REME_CHAT_SAFE_ACTIONS = new Set([
  "status",
  "search",
  "list_tags",
  "proactive",
  "auto_memory",
  "auto_dream",
  "daily_paper",
  "auto_fin",
]);

const REME_APPROVAL_REQUIRED_ACTIONS = new Set([
  "auto_dream",
  "daily_paper",
  "auto_fin",
]);

const MAX_REME_OUTPUT_CHARS = 20000;
const MAX_REME_METADATA_CHARS = 8000;
const REME_TRUNCATION_SUFFIX = "\n\n… ReMe output truncated by QwenPaw.";

export interface CommandHandlerContext {
  deps: ConversationDeps;
  state: MutableSessionState;
  makeMsg: (text: string, metadata?: Record<string, unknown>) => Msg;
  hasMemoryManager: () => boolean;
  currentSessionId: () => string;
  agentName: string;
}

export function shlexSplit(text: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let tokenStarted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else current += ch;
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
      } else if (
        ch === "\\" &&
        i + 1 < text.length &&
        ['"', "\\", "$", "`", "\n"].includes(text[i + 1]!)
      ) {
        const next = text[i + 1]!;
        i += 1;
        if (next !== "\n") current += next;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      tokenStarted = true;
    } else if (ch === '"') {
      inDouble = true;
      tokenStarted = true;
    } else if (ch === "\\") {
      if (i + 1 < text.length) {
        current += text[i + 1];
        i += 1;
        tokenStarted = true;
      }
    } else if (/\s/.test(ch)) {
      if (tokenStarted || current !== "") {
        tokens.push(current);
        current = "";
        tokenStarted = false;
      }
    } else {
      current += ch;
      tokenStarted = true;
    }
  }
  if (inSingle || inDouble) {
    throw new Error("No closing quotation");
  }
  if (tokenStarted || current !== "") tokens.push(current);
  return tokens;
}

export function parseKwargs(tokens: string[]): Record<string, unknown> {
  const kwargs: Record<string, unknown> = {};
  for (const token of tokens) {
    const eq = token.indexOf("=");
    if (eq === -1) {
      throw new Error(`expected key=value, got '${token}'`);
    }
    const key = token.slice(0, eq);
    kwargs[key] = parseValue(token.slice(eq + 1));
  }
  return kwargs;
}

function parseValue(raw: string): unknown {
  if (raw === "") return "";
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (raw === "null") return null;
  const first = raw[0]!;
  if (first === "[" || first === "{" || first === '"') {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return raw;
    }
  }
  if (/^-?\d+$/.test(raw)) return Number.parseInt(raw, 10);
  if (/^-?\d+\.\d+([eE][+-]?\d+)?$/.test(raw)) return Number.parseFloat(raw);
  return raw;
}

function stringifyRemeValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value.trim();
  try {
    return JSON.stringify(value, null, 2) ?? "";
  } catch {
    return String(value);
  }
}

function boundRemeOutput(value: unknown): string {
  const rendered = stringifyRemeValue(value);
  if (rendered.length <= MAX_REME_OUTPUT_CHARS) return rendered;
  const budget = MAX_REME_OUTPUT_CHARS - REME_TRUNCATION_SUFFIX.length;
  return rendered.slice(0, budget) + REME_TRUNCATION_SUFFIX;
}

function boundRemeMetadata(
  metadata: Record<string, unknown>,
): Record<string, unknown> {
  if (Object.keys(metadata).length === 0) return {};
  let rendered: string;
  let normalized: Record<string, unknown> | null = null;
  try {
    rendered = JSON.stringify(metadata);
    normalized = JSON.parse(rendered) as Record<string, unknown>;
  } catch {
    rendered = String(metadata);
  }
  if (normalized !== null && rendered.length <= MAX_REME_METADATA_CHARS) {
    return normalized;
  }
  const marker: Record<string, unknown> = {
    qwenpaw_truncated: true,
    preview: "",
  };
  const overhead = JSON.stringify(marker).length;
  marker["preview"] = rendered.slice(
    0,
    Math.max(0, MAX_REME_METADATA_CHARS - overhead),
  );
  while (
    JSON.stringify(marker).length > MAX_REME_METADATA_CHARS &&
    String(marker["preview"]).length > 0
  ) {
    marker["preview"] = String(marker["preview"]).slice(0, -256);
  }
  return marker;
}

function makeRemeMsg(
  ctx: CommandHandlerContext,
  value: unknown,
  metadata?: Record<string, unknown>,
): Msg {
  return ctx.makeMsg(boundRemeOutput(value), metadata);
}

function formatRemeHelp(
  actions: Record<
    string,
    {
      description?: string;
      parameters?: {
        properties?: Record<string, { type?: string }>;
        required?: string[];
      };
    }
  >,
): string {
  const lines = [
    "**ReMe Commands**",
    "",
    "Usage: `/reme <action> key=value`",
    "",
  ];
  for (const name of Object.keys(actions).sort()) {
    const spec = actions[name]!;
    const properties = spec.parameters?.properties ?? {};
    const required = new Set(spec.parameters?.required ?? []);
    let rendered: string[];
    if (name === "auto_memory") {
      rendered = ["count=integer", "memory_hint=string"];
    } else {
      rendered = Object.keys(properties)
        .sort()
        .map(
          (key) =>
            `${key}=${properties[key]?.type ?? "value"}${required.has(key) ? "*" : ""}`,
        );
    }
    const signature = rendered.join(" ");
    const description = String(spec.description ?? "").trim();
    let line = `- \`/reme ${name}`;
    if (signature) line += ` ${signature}`;
    line += "`";
    if (description) line += ` — ${description}`;
    lines.push(line);
  }
  lines.push(
    "",
    "Arguments marked with `*` are required. Add " +
      "`show_metadata=true` to display action metadata.",
    "For arrays and objects, use JSON inside single quotes: " +
      '`tags=\'["Alice","Project_A"]\'` or ' +
      '`filter=\'{"kind":"decision"}\'`.',
  );
  return lines.join("\n");
}

function renderRemeResponse(
  action: string,
  response: {
    success?: boolean;
    answer?: unknown;
    metadata?: Record<string, unknown>;
  },
  showMetadata: boolean,
): [string, Record<string, unknown>] {
  const answer = stringifyRemeValue(response.answer ?? "");
  const metadata = boundRemeMetadata(response.metadata ?? {});
  if (response.success !== true) {
    const body =
      `**ReMe \`${action}\` Failed**\n\n` + (answer || "Unknown ReMe error");
    return [boundRemeOutput(body), metadata];
  }
  let body = `**ReMe \`${action}\` Complete**`;
  if (answer) body += `\n\n${answer}`;
  if (showMetadata && Object.keys(metadata).length > 0) {
    body += `\n\n**Metadata**\n\n${stringifyRemeValue(metadata)}`;
  }
  if (action === "status") {
    body +=
      "\n\n⚠️ ReMe estimates storage components independently; " +
      "shared objects may be counted more than once, so their " +
      "total should not be compared directly with process RSS.";
  }
  return [boundRemeOutput(body), metadata];
}

export async function handleReme(
  ctx: CommandHandlerContext,
  messages: Msg[],
  args: string,
): Promise<Msg> {
  if (!ctx.hasMemoryManager() || !ctx.deps.memoryManager) {
    return makeRemeMsg(
      ctx,
      "**Memory Manager Disabled**\n\n" +
        "- Cannot run ReMe commands\n" +
        "- Set `memory_manager_backend` to `remelight` and restart " +
        "QwenPaw to enable this feature",
    );
  }
  const manager = ctx.deps.memoryManager;
  let tokens: string[];
  try {
    tokens = shlexSplit(args);
  } catch (err) {
    return makeRemeMsg(
      ctx,
      `**Invalid ReMe Command**\n\n- Error: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let allActions: Awaited<ReturnType<typeof manager.listActions>>;
  try {
    allActions = await manager.listActions();
  } catch (err) {
    console.error(
      `Could not list ReMe actions: ${err instanceof Error ? err.message : String(err)}`,
    );
    return makeRemeMsg(
      ctx,
      `**ReMe Unavailable**\n\n- Error: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (allActions === null) {
    return makeRemeMsg(
      ctx,
      "**ReMe Unavailable**\n\n" +
        "- This memory backend does not expose callable actions",
    );
  }
  const actions = Object.fromEntries(
    Object.entries(allActions).filter(([name]) =>
      REME_CHAT_SAFE_ACTIONS.has(name),
    ),
  );
  if (Object.keys(actions).length === 0) {
    return makeRemeMsg(
      ctx,
      "**ReMe Unavailable**\n\n" +
        "- ReMe is not started or this memory backend does not " +
        "support ReMe commands",
    );
  }
  if (tokens.length === 0 || tokens[0]!.toLowerCase() === "help") {
    return makeRemeMsg(ctx, formatRemeHelp(actions));
  }
  const action = tokens[0]!;
  let kwargs: Record<string, unknown>;
  try {
    kwargs = parseKwargs(tokens.slice(1));
  } catch (err) {
    return makeRemeMsg(
      ctx,
      "**Invalid ReMe Command**\n\n" +
        `- Error: ${err instanceof Error ? err.message : String(err)}\n` +
        "- Usage: `/reme <action> key=value`",
    );
  }
  if (!(action in actions)) {
    return makeRemeMsg(
      ctx,
      `**Unknown ReMe Action: \`${action}\`**\n\n` +
        "- Run `/reme help` to list available actions",
    );
  }
  if (action === "auto_memory") {
    return processRemeAutoMemory(ctx, messages, kwargs);
  }
  const showMetadata = kwargs["show_metadata"] ?? false;
  delete kwargs["show_metadata"];
  if (typeof showMetadata !== "boolean") {
    return makeRemeMsg(
      ctx,
      "**Invalid ReMe Command**\n\n- `show_metadata` must be a boolean value",
    );
  }
  if (REME_APPROVAL_REQUIRED_ACTIONS.has(action)) {
    const authorizer = ctx.deps.remeActionAuthorizer;
    if (authorizer === null) {
      return makeRemeMsg(
        ctx,
        `**ReMe \`${action}\` Not Approved**\n\n` +
          "- This action requires explicit user approval",
      );
    }
    let approved = false;
    try {
      approved = await authorizer(action, { ...kwargs });
    } catch (err) {
      console.error(
        `ReMe action authorization failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!approved) {
      return makeRemeMsg(
        ctx,
        `**ReMe \`${action}\` Not Approved**\n\n` +
          "- The approval was denied or timed out",
      );
    }
  }
  let response: Awaited<ReturnType<typeof manager.runAction>>;
  try {
    response = await manager.runAction(action, kwargs);
  } catch (err) {
    console.error(
      `ReMe action failed: ${action}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return makeRemeMsg(
      ctx,
      `**ReMe \`${action}\` Failed**\n\n- Error: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (response === null) {
    return makeRemeMsg(
      ctx,
      `**ReMe \`${action}\` Unavailable**\n\n` +
        "- ReMe stopped before the action could run",
    );
  }
  const [body, metadata] = renderRemeResponse(action, response, showMetadata);
  return ctx.makeMsg(body, metadata);
}

function latestReplyIds(
  messages: Msg[],
  count: number,
  agentName: string,
): string[] {
  const collect = (requireName: boolean): string[] => {
    const ids: string[] = [];
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i]!;
      if (msg.role !== "assistant") continue;
      if (requireName && msg.name !== agentName) continue;
      if (!msg.id) continue;
      ids.push(msg.id);
      if (ids.length >= count) break;
    }
    ids.reverse();
    return ids;
  };
  const named = collect(true);
  return named.length > 0 ? named : collect(false);
}

function messagesForReplyIds(messages: Msg[], replyIds: string[]): Msg[] {
  const targets = new Set(replyIds);
  if (targets.size === 0) return [];
  let firstIdx = -1;
  let lastIdx = -1;
  messages.forEach((msg, idx) => {
    if (msg.role === "assistant" && msg.id && targets.has(msg.id)) {
      if (firstIdx === -1) firstIdx = idx;
      lastIdx = idx;
    }
  });
  if (firstIdx === -1) return [];
  let startIdx = 0;
  for (let idx = firstIdx - 1; idx >= 0; idx--) {
    const msg = messages[idx]!;
    if (msg.role === "assistant" && msg.id) {
      startIdx = idx + 1;
      break;
    }
  }
  return messages.slice(startIdx, lastIdx + 1);
}

async function processRemeAutoMemory(
  ctx: CommandHandlerContext,
  messages: Msg[],
  kwargs: Record<string, unknown>,
): Promise<Msg> {
  const unknown = Object.keys(kwargs)
    .filter((key) => key !== "count" && key !== "memory_hint")
    .sort();
  if (unknown.length > 0) {
    return makeRemeMsg(
      ctx,
      "**Invalid ReMe `auto_memory` Command**\n\n" +
        `- Unknown argument(s): ${unknown.join(", ")}`,
    );
  }
  const count = kwargs["count"] ?? 1;
  if (typeof count !== "number" || !Number.isInteger(count) || count <= 0) {
    return makeRemeMsg(
      ctx,
      "**Invalid Count**\n\n" +
        "- `count` must be a positive integer\n" +
        "- Example: `/reme auto_memory count=2`",
    );
  }
  const memoryHint = kwargs["memory_hint"] ?? "";
  if (typeof memoryHint !== "string") {
    return makeRemeMsg(
      ctx,
      "**Invalid Memory Hint**\n\n- `memory_hint` must be a string",
    );
  }
  const replyIds = latestReplyIds(messages, count, ctx.agentName);
  if (replyIds.length === 0) {
    return makeRemeMsg(
      ctx,
      "**No Reply Messages Found**\n\n" +
        "- No assistant replies are available to memorize",
    );
  }
  const memoryMessages = messagesForReplyIds(messages, replyIds);
  if (memoryMessages.length === 0) {
    return makeRemeMsg(
      ctx,
      "**No Messages Found**\n\n" +
        "- Could not build a message range for the selected replies",
    );
  }
  try {
    ctx.deps.memoryManager!.submitAutoMemory({
      messages: memoryMessages,
      trigger: "manual",
      sessionId: ctx.currentSessionId(),
      replyId: replyIds[replyIds.length - 1]!,
      replyIds,
      memoryHint,
    });
  } catch (err) {
    console.error(
      `manual auto-memory failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return makeRemeMsg(
      ctx,
      `**ReMe \`auto_memory\` Failed**\n\n- Error: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return makeRemeMsg(
    ctx,
    "**ReMe `auto_memory` Started**\n\n" +
      `- Reply groups: ${replyIds.length}\n` +
      `- Messages submitted: ${memoryMessages.length}`,
  );
}

export async function handleAutoMemoryStatus(
  ctx: CommandHandlerContext,
): Promise<Msg> {
  if (!ctx.hasMemoryManager() || !ctx.deps.memoryManager) {
    return ctx.makeMsg(
      "**Memory Manager Disabled**\n\n" +
        "- Cannot list auto-memory task status\n" +
        "- Enable memory manager to use this feature",
    );
  }
  const taskList = ctx.deps.memoryManager.listAutoMemoryTasks();
  if (taskList.length === 0) {
    return ctx.makeMsg(
      "**No Auto-memory Tasks**\n\n" +
        "- No auto-memory tasks have been started",
    );
  }
  const lines = ["**Auto-memory Task Status**\n\n"];
  for (const info of taskList) {
    lines.push(
      `- **${info.task_id}**\n` +
        `  - Start: ${info.start_time}\n` +
        `  - Trigger: ${info.trigger}\n` +
        `  - Status: ${info.status}\n`,
    );
    if (info.status === "completed" && info.result) {
      lines.push(`  - Result: ${info.result.slice(0, 200)}...\n`);
    } else if (info.status === "failed" && info.error) {
      lines.push(`  - Error: ${info.error}\n`);
    }
  }
  return ctx.makeMsg(lines.join(""));
}

const PROACTIVE_TEMPLATES = {
  en: {
    enabled: (minutes: number, result: string, warning: string) =>
      "**Proactive Mode Enabled**\n\n" +
      `- Idle time: ${minutes} minutes\n` +
      `- Status: ${result}\n` +
      `- Proactive messages will be sent after ${minutes} minutes of inactivity\n\n${warning}`,
    disabled:
      "**Proactive Mode Disabled**\n\n" +
      "- Proactive monitoring has been stopped\n" +
      "- No more proactive messages will be sent",
    errorEn: (error: string) => `**Error Enabling Proactive Mode**\n-${error}`,
    errorDis: (error: string) =>
      `**Error Disabling Proactive Mode**\n- ${error}`,
    errorArgs: (error: string) =>
      "**Error Enabling Proactive Mode**\n\n" +
      `- ${error}` +
      "- Usage: /proactive [minutes|on|off]\n" +
      "- Examples:\n" +
      "  • /proactive (default 30 minutes)\n" +
      "  • /proactive 45 (45 minutes idle time)\n" +
      "  • /proactive on (default 30 minutes)\n" +
      "  • /proactive off (disable proactive mode)\n",
  },
  zh: {
    enabled: (minutes: number, result: string, warning: string) =>
      "**主动模式已启用**\n\n" +
      `- 空闲时间: ${minutes} 分钟\n` +
      `- 状态: ${result}\n` +
      `- 将在 ${minutes} 分钟不活动后发送主动消息\n\n${warning}`,
    disabled: "**主动模式已停用**\n- 不再发送主动消息",
    errorEn: (error: string) => `**启用主动模式时出错**\n\n-${error}`,
    errorDis: (error: string) => `**禁用主动模式时出错**\n\n- ${error}`,
    errorArgs: (error: string) =>
      "**启用主动模式时出错**\n\n" +
      `- ${error}` +
      "- 使用方法: /proactive [分钟数|on|off]\n" +
      "- 示例:\n" +
      "  • /proactive (默认30分钟)\n" +
      "  • /proactive 45 (45分钟空闲时间)\n" +
      "  • /proactive on (默认30分钟)\n" +
      "  • /proactive off (禁用主动模式)\n",
  },
} as const;

const PROACTIVE_WARNING_EN =
  "**NOTE**: In this mode, the agent bypasses tool " +
  "protection mechanisms. Please note that the agent will " +
  "read historical session memories and may take screenshots " +
  "to obtain runtime environment information." +
  "Proactive mode can be turned off via /proactive off.";
const PROACTIVE_WARNING_ZH =
  "**请注意**：在此模式下，代理会绕过工具保护机制。请注意，代理将会" +
  "读取历史会话内存，并可能截取屏幕截图以获取运行环境信息。" +
  "可通过 /proactive off 关闭主动模式。";

export async function handleProactive(
  ctx: CommandHandlerContext,
  rawArgs: string,
): Promise<Msg> {
  const args = rawArgs.trim().toLowerCase();
  const lang = ctx.deps.agentLanguage().toLowerCase() === "zh" ? "zh" : "en";
  const msgs = PROACTIVE_TEMPLATES[lang];
  const warning = lang === "zh" ? PROACTIVE_WARNING_ZH : PROACTIVE_WARNING_EN;
  if (args === "" || args === "on") {
    try {
      const result = ctx.deps.enableProactive(ctx.agentName, 30);
      return ctx.makeMsg(msgs.enabled(30, result, warning));
    } catch (err) {
      return ctx.makeMsg(
        msgs.errorEn(err instanceof Error ? err.message : String(err)),
      );
    }
  }
  if (args === "off") {
    try {
      await ctx.deps.disableProactive(ctx.agentName);
      return ctx.makeMsg(msgs.disabled);
    } catch (err) {
      return ctx.makeMsg(
        msgs.errorDis(err instanceof Error ? err.message : String(err)),
      );
    }
  }
  try {
    const minutes = Number(args);
    if (!Number.isInteger(minutes) || minutes <= 0) {
      throw new Error("Minutes must be a positive integer");
    }
    const result = ctx.deps.enableProactive(ctx.agentName, minutes);
    return ctx.makeMsg(msgs.enabled(minutes, result, warning));
  } catch (err) {
    return ctx.makeMsg(
      msgs.errorArgs(err instanceof Error ? err.message : String(err)),
    );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
