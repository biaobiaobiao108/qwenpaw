// Port of agents/command_handler.py (ConversationCommandHandlerMixin
// + CommandHandler) minus the ReMe/proactive/auto-memory surface,
// which lives in reme-command.ts behind the memory-manager seam
// (Batch 2 item 5). Python's dual agent-backed/standalone modes
// collapse into one: TS slash dispatch always runs standalone
// against the persisted transcript snapshot state.
import { PLAN_KEY } from "../agentscope/continuity.ts";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentLoop } from "../agentscope/agent-loop.ts";
import type { Msg } from "../agentscope/message.ts";
import type {
  ConversationDeps,
  ScrollCompactionBuild,
} from "./conversation-deps.ts";
import { redactSecrets } from "./context/scroll/continuation-summary.ts";
import {
  EstimatedTokenCounter,
  formatHistoryStr,
  msgContentToString,
} from "./utils/context-stats.ts";
import {
  discardAutoMemoryTurns,
  handleAutoMemoryStatus,
  handleProactive,
  handleReme,
  resetAutoMemoryTurnState,
  type MutableSessionState,
} from "./reme-command.ts";
import { dumpBlock } from "./context/scroll/serialize.ts";
import { pythonJsonDumps } from "../runtime/schemas.ts";

export const SYSTEM_COMMAND_DESCRIPTIONS: Record<string, string> = {
  plan: "Show the unfinished session plan",
  clear: "Clear the conversation context",
  compact: "Compact the conversation context; optional instruction supported",
  reme: "Run and inspect ReMe memory actions",
};

export const CONVERSATION_COMMANDS: ReadonlySet<string> = new Set([
  "compact",
  "new",
  "clear",
  "history",
  "compact_str",
  "auto_memory_status",
  "message",
  "dump_history",
  "load_history",
  "proactive",
  "plan",
  "system_prompt",
  "reme",
]);

const MAX_COMPACT_HINT_CHARS = 2000;
const MAX_LOAD_HISTORY_COUNT = 10000;
const DEBUG_HISTORY_FILE =
  process.env.QWENPAW_DEBUG_HISTORY_FILE ?? "debug_history.jsonl";

export function isConversationCommand(query: string | null): boolean {
  if (typeof query !== "string" || !query.startsWith("/")) return false;
  const stripped = query.trim().replace(/^\/+/, "");
  const parts = stripped.split(" ", 2);
  const cmd = parts[0] ?? "";
  // /plan with arguments falls through to the model (plan mode);
  // only bare /plan reports the session checklist.
  if (cmd === "plan" && parts.length > 1 && (parts[1] ?? "").trim() !== "") {
    return false;
  }
  return CONVERSATION_COMMANDS.has(cmd);
}

export interface ConversationCommandResult {
  msg: Msg;
  resetContext: boolean;
}

export class ConversationCommandHandler {
  private readonly deps: ConversationDeps;
  private readonly state: MutableSessionState;
  private readonly agentName: string;
  updatedScrollState: Record<string, unknown> | null = null;

  constructor(args: {
    deps: ConversationDeps;
    state: MutableSessionState;
    agentName: string;
  }) {
    this.deps = args.deps;
    this.state = args.state;
    this.agentName = args.agentName;
  }

  private makeMsg(text: string, metadata: Record<string, unknown> = {}): Msg {
    return {
      id: `msg-${Date.now()}-${Math.random()}`,
      role: "assistant",
      name: this.agentName,
      content: [{ type: "text", text }],
      metadata,
      timestamp: new Date().toISOString(),
    };
  }

  private getSummary(): string {
    return this.state.summary ?? "";
  }

  private setSummary(value: string): void {
    this.state.summary = value || null;
  }

  private resetScrollState(): void {
    delete this.state.middleContext[PLAN_KEY];
    this.state.scrollState = null;
    this.updatedScrollState = null;
  }

  private async resetModes(): Promise<void> {
    for (const mode of this.deps.modesForReset()) {
      try {
        await mode.onConversationReset(this.deps.hookContext);
      } catch (err) {
        console.warn(
          `mode '${mode.name}' reset raised: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    this.deps.clearPendingGateState();
  }

  private currentSessionId(): string {
    return this.deps.sessionId || this.state.sessionId || "";
  }

  private hasMemoryManager(): boolean {
    return this.deps.memoryManager?.enabled ?? false;
  }

  private async persistAndClear(): Promise<void> {
    if (this.state.context.length > 0 && this.deps.offloader) {
      try {
        this.deps.offloader.offloadContext([...this.state.context]);
      } catch (err) {
        console.warn(
          `offloader.offloadContext failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    this.state.context = [];
    this.resetScrollState();
  }

  async handle(query: string): Promise<ConversationCommandResult> {
    const messages = [...this.state.context];
    const trimmed = query.trim().replace(/^\/+/, "");
    const splitAt = trimmed.indexOf(" ");
    const command = splitAt === -1 ? trimmed : trimmed.slice(0, splitAt);
    const args = splitAt === -1 ? "" : trimmed.slice(splitAt + 1);
    console.info(`Processing command: ${command}`);
    const msg = await this.dispatch(command, messages, args);
    return {
      msg,
      resetContext: msg.metadata?.["context_reset"] === true,
    };
  }

  private async dispatch(
    command: string,
    messages: Msg[],
    args: string,
  ): Promise<Msg> {
    switch (command) {
      case "compact":
        return this.processCompact(messages, args);
      case "new":
        return this.processNew(messages);
      case "clear":
        return this.processClear();
      case "compact_str":
        return this.processCompactStr();
      case "history":
        return this.processHistory();
      case "system_prompt":
        return this.processSystemPrompt();
      case "auto_memory_status":
        return handleAutoMemoryStatus(this.ctx());
      case "reme":
        return handleReme(this.ctx(), messages, args);
      case "proactive":
        return handleProactive(this.ctx(), args);
      case "message":
        return this.processMessage(messages, args);
      case "dump_history":
        return this.processDumpHistory(messages);
      case "load_history":
        return this.processLoadHistory();
      case "plan": {
        const plan = this.state.middleContext[PLAN_KEY];
        if (!Array.isArray(plan) || !plan.length)
          return this.makeMsg("暂无未完成计划 / No pending plan");
        const rows = plan.slice(0, 12).map((step, i) => {
          const title = redactSecrets(String(step?.title ?? ""))
            .slice(0, 160)
            .replace(/[\r\n`]/g, " ");
          const status = [
            "completed",
            "in_progress",
            "blocked",
            "pending",
          ].includes(step?.status)
            ? step.status
            : "unknown";
          return i + 1 + ". [" + status + "] " + title;
        });
        return this.makeMsg(
          "会话计划 / Session plan\n\n```text\n" + rows.join("\n") + "\n```",
        );
      }
      default:
        throw new Error(`Unknown command: /${command}`);
    }
  }

  private ctx() {
    return {
      deps: this.deps,
      state: this.state,
      makeMsg: (text: string, metadata?: Record<string, unknown>) =>
        this.makeMsg(text, metadata ?? {}),
      hasMemoryManager: () => this.hasMemoryManager(),
      currentSessionId: () => this.currentSessionId(),
      agentName: this.agentName,
    };
  }

  private async processCompact(messages: Msg[], args: string): Promise<Msg> {
    if (messages.length === 0) {
      return this.makeMsg(
        "📭 **No messages to compact.**\n\n" +
          "- Current memory is empty\n" +
          "- No action taken",
      );
    }
    const light = this.deps.light;
    if (!light.compact.enabled) {
      return this.makeMsg(
        "🚫 **Compact skipped.**\n\n" +
          "- Context compaction is disabled in config\n" +
          "- Enable `light_context_config.context_compact_config.enabled` " +
          "to use `/compact`",
      );
    }
    const instructions = redactSecrets(args.trim()).slice(
      0,
      MAX_COMPACT_HINT_CHARS,
    );
    const before = this.state.context.length;
    const previous = structuredClone({
      context: this.state.context,
      summary: this.state.summary,
      middleContext: this.state.middleContext,
    });
    let indexText = "";
    let continuationText = "";
    let stats: Record<string, number> = {};
    try {
      if (light.strategy === "scroll" && this.deps.workspaceDir) {
        let built: ScrollCompactionBuild | null = null;
        try {
          built = await this.deps.buildScrollCompactor({
            hookContext: this.deps.hookContext,
            profile: this.deps.profile,
            state: this.state,
            scrollState: this.state.scrollState,
            ...(instructions ? { instructions } : {}),
          });
        } catch (err) {
          console.warn(
            `scroll standalone compact unavailable, falling back to native: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        if (built === null) {
          await this.runNativeCompact(instructions || undefined);
        } else {
          try {
            await built.run();
          } finally {
            built.close();
          }
          this.updatedScrollState = built.updatedScrollState;
          indexText = built.indexText;
          continuationText = built.summaryText;
          stats = built.stats;
        }
      } else {
        await this.runNativeCompact(instructions || undefined);
        const scrollProbe = this.deps.scrollTextsForAgent?.();
        if (scrollProbe) {
          indexText = scrollProbe.indexText;
          continuationText = scrollProbe.summaryText;
        }
      }
    } catch (err) {
      this.state.context = previous.context;
      this.state.summary = previous.summary;
      this.state.middleContext = previous.middleContext;
      this.updatedScrollState = null;
      console.error(
        `compress_context failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return this.makeMsg(
        `❌ **Compact Failed!**\n\n- Reason: ${err instanceof Error ? err.message : String(err)}\n` +
          "- Try again with `/compact` after addressing the error.",
      );
    }
    const after = this.state.context.length;
    const inferredEvicted = Math.max(0, before - after);
    const evicted = Math.trunc(stats["evicted"] ?? inferredEvicted) || 0;
    const folded = Math.trunc(stats["folded"] ?? 0) || 0;
    if (this.hasMemoryManager() && this.deps.memoryManager) {
      this.deps.memoryManager.submitAutoMemory({
        messages,
        trigger: "compact",
        sessionId: this.currentSessionId(),
      });
      discardAutoMemoryTurns(
        this.state,
        new Set(messages.map((m) => m.id).filter(Boolean)),
      );
    }
    const summary = this.getSummary();
    if (evicted === 0 && folded === 0 && (indexText || !summary)) {
      return this.makeMsg(
        "ℹ️ **Nothing to compact.**\n\n" +
          `- Context is already minimal (${before} message(s))\n` +
          "- No turns were evicted",
      );
    }
    let detail = "";
    if (indexText) {
      const summaryLine = continuationText
        ? "- Continuation summary: available via `/compact_str`\n"
        : "- Continuation summary: unavailable; archived turns remain recoverable\n";
      detail =
        summaryLine +
        "- Older turns remain recoverable through Scroll history\n";
    } else if (summary) {
      detail = `**Compressed Summary:**\n${summary}\n`;
    }
    const foldedLine =
      folded > 0 ? `- Tool results folded to recall stubs: ${folded}\n` : "";
    const actionLabel =
      Object.keys(stats).length > 0 || indexText
        ? "Messages archived"
        : "Messages compacted";
    return this.makeMsg(
      `✅ **Compact Complete!**\n\n` +
        `- ${actionLabel}: ${evicted}\n` +
        `${foldedLine}` +
        `${detail}`,
    );
  }

  private async runNativeCompact(
    instructions: string | undefined,
  ): Promise<void> {
    const agent: AgentLoop | null = await this.deps.buildStandaloneCompactor({
      hookContext: this.deps.hookContext,
      profile: this.deps.profile,
      state: this.state,
    });
    if (agent === null) {
      throw new Error("could not initialise model");
    }
    await agent.compressContext({
      ...(instructions !== undefined ? { instructions } : {}),
    });
    this.state.context = [...agent.state.context];
    this.state.summary = agent.state.summary;
    this.state.middleContext = { ...agent.state.middle_context };
  }

  private async processNew(messages: Msg[]): Promise<Msg> {
    await this.resetModes();
    if (messages.length === 0) {
      this.setSummary("");
      this.resetScrollState();
      resetAutoMemoryTurnState(this.state);
      return this.makeMsg(
        "**No messages for auto-memory.**\n\n" +
          "- Current memory is empty\n" +
          "- Compressed summary is clear\n" +
          "- Plan state cleared\n" +
          "- No action taken",
        { context_reset: true, clear_plan: true },
      );
    }
    if (!this.hasMemoryManager() || !this.deps.memoryManager) {
      return this.makeMsg(
        "**Memory Manager Disabled**\n\n" +
          "- Cannot start new conversation with summary\n" +
          "- Enable memory manager to use this feature",
      );
    }
    this.deps.memoryManager.submitAutoMemory({
      messages,
      trigger: "new",
      sessionId: this.currentSessionId(),
    });
    this.setSummary("");
    await this.persistAndClear();
    resetAutoMemoryTurnState(this.state);
    return this.makeMsg(
      "**New Conversation Started!**\n\n" +
        "- Auto-memory task started in background\n" +
        "- Plan state cleared\n" +
        "- Ready for new conversation",
      { context_reset: true, clear_plan: true },
    );
  }

  private async processClear(): Promise<Msg> {
    await this.persistAndClear();
    this.setSummary("");
    resetAutoMemoryTurnState(this.state);
    await this.resetModes();
    return this.makeMsg(
      "**Context Reset!**\n\n" +
        "- Compressed summary reset\n" +
        "- Active model context is now empty\n" +
        "- Plan state cleared",
      { context_reset: true, clear_plan: true },
    );
  }

  private storedScrollSummaryText(): string {
    const stored = this.state.scrollState?.["continuation_summary"];
    if (typeof stored === "object" && stored !== null) {
      const summary = this.deps.parseContinuationSummary(
        stored as Record<string, unknown>,
      );
      return summary;
    }
    for (const message of this.state.context) {
      if (message.metadata?.["has_compressed_summary"]) {
        return textOfMsg(message);
      }
    }
    return "";
  }

  private async processCompactStr(): Promise<Msg> {
    if (this.deps.light.strategy === "scroll") {
      const summary = this.storedScrollSummaryText();
      if (!summary) {
        return this.makeMsg(
          "**No Continuation Summary**\n\n" +
            "- Scroll has not generated a continuation summary yet\n" +
            "- Use `/compact` or wait for auto-compaction\n" +
            "- Archived turns remain recoverable through Scroll history",
        );
      }
      return this.makeMsg(`**Continuation Summary**\n\n${summary}`);
    }
    const summary = this.getSummary();
    if (!summary) {
      return this.makeMsg(
        "**No Compressed Summary**\n\n" +
          "- No summary has been generated yet\n" +
          "- Use /compact or wait for auto-compaction",
      );
    }
    return this.makeMsg(`**Compressed Summary**\n\n${summary}`);
  }

  private historyMaxLength(): number {
    const running = asRecord(this.deps.profile["running"]);
    const value = running["history_max_length"];
    return typeof value === "number" && Number.isFinite(value)
      ? Math.trunc(value)
      : 10000;
  }

  private async processHistory(): Promise<Msg> {
    const counter = new EstimatedTokenCounter(
      this.deps.light.tokenCountEstimateDivisor,
    );
    let historyStr = await formatHistoryStr({
      context: this.state.context,
      summary: this.getSummary(),
      counter,
      maxInputLength: this.deps.modelMaxInputLength(this.deps.profile),
    });
    const maxLength = this.historyMaxLength();
    if (historyStr.length > maxLength) {
      const half = Math.trunc(maxLength / 2);
      historyStr = `${historyStr.slice(0, half)}\n...\n${historyStr.slice(
        historyStr.length - half,
      )}`;
    }
    historyStr +=
      "\n\n---\n\n- Use /message <index> to view full message content";
    if (this.getSummary()) {
      historyStr += "\n- Use /compact_str to view full compact summary";
    }
    return this.makeMsg(historyStr);
  }

  private async processSystemPrompt(): Promise<Msg> {
    const prompt = await this.deps.currentSystemPrompt({
      hookContext: this.deps.hookContext,
      profile: this.deps.profile,
      state: this.state,
    });
    if (!prompt) {
      return this.makeMsg(
        "**No System Prompt**\n\n" +
          "- Current system prompt is empty or unavailable",
      );
    }
    return this.makeMsg(`**System Prompt**\n\n\`\`\`text\n${prompt}\n\`\`\``);
  }

  private async processMessage(messages: Msg[], args: string): Promise<Msg> {
    const historyMaxLength = this.historyMaxLength();
    if (!args.trim()) {
      return this.makeMsg(
        "**Usage: /message <index>**\n\n" +
          "- Example: /message 1 (show first message)\n" +
          `- Available messages: 1 to ${messages.length}`,
      );
    }
    const index = Number(args.trim());
    if (!Number.isInteger(index)) {
      return this.makeMsg(
        `**Invalid Index: '${args}'**\n\n` +
          "- Index must be a number\n" +
          "- Example: /message 1",
      );
    }
    if (messages.length === 0) {
      return this.makeMsg(
        "**No Messages Available**\n\n- Current memory is empty",
      );
    }
    if (index < 1 || index > messages.length) {
      return this.makeMsg(
        `**Index Out of Range: ${index}**\n\n` +
          `- Available range: 1 to ${messages.length}\n` +
          "- Example: /message 1",
      );
    }
    const msg = messages[index - 1]!;
    let contentStr = msgContentToString(msg);
    let truncated = false;
    if (contentStr.length > historyMaxLength) {
      const half = Math.trunc(historyMaxLength / 2);
      contentStr = `${contentStr.slice(0, half)}\n...\n${contentStr.slice(
        contentStr.length - half,
      )}`;
      truncated = true;
    }
    const truncationHint = truncated
      ? "\n\n- Content truncated, use /dump_history to view full content"
      : "";
    return this.makeMsg(
      `**Message ${index}/${messages.length}**\n\n` +
        `- **Timestamp:** ${msg.timestamp ?? ""}\n` +
        `- **Name:** ${msg.name ?? ""}\n` +
        `- **Role:** ${msg.role}\n` +
        `- **Content:**\n${contentStr}${truncationHint}`,
    );
  }

  private historyFilePath(): string {
    return join(this.deps.workspaceDir, DEBUG_HISTORY_FILE);
  }

  private async processDumpHistory(messages: Msg[]): Promise<Msg> {
    const historyFile = this.historyFilePath();
    try {
      const compressedSummary =
        this.deps.light.strategy === "scroll"
          ? this.storedScrollSummaryText()
          : this.getSummary();
      const hasSummary = compressedSummary !== "";
      const dumpMessages: Msg[] = [];
      if (hasSummary) {
        dumpMessages.push({
          id: "",
          name: "user",
          role: "user",
          content: [{ type: "text", text: compressedSummary }],
          metadata: { has_compressed_summary: "true" },
        });
      }
      let rest = messages;
      if (
        hasSummary &&
        messages.length > 0 &&
        messages[0]!.metadata?.["has_compressed_summary"]
      ) {
        rest = messages.slice(1);
      }
      dumpMessages.push(...rest);
      const lines = dumpMessages.map((msg) =>
        pythonJsonDumps(msgToDumpDict(msg)),
      );
      writeFileSync(historyFile, `${lines.join("\n")}\n`, "utf8");
      console.info(`Dumped ${lines.length} messages to ${historyFile}`);
      return this.makeMsg(
        `**History Dumped!**\n\n` +
          `- Messages saved: ${dumpMessages.length}\n` +
          `- Has summary: ${hasSummary}\n` +
          `- File: \`${historyFile}\``,
      );
    } catch (err) {
      console.error(
        `Failed to dump history: ${err instanceof Error ? err.message : String(err)}`,
      );
      return this.makeMsg(
        `**Dump Failed**\n\n- Error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async processLoadHistory(): Promise<Msg> {
    const historyFile = this.historyFilePath();
    if (!existsSync(historyFile)) {
      return this.makeMsg(
        `**Load Failed**\n\n` +
          `- File not found: \`${historyFile}\`\n` +
          `- Use /dump_history first to create the file`,
      );
    }
    try {
      const { messages: loaded, hasSummaryMarker } =
        readHistoryFile(historyFile);
      const usesScroll = this.deps.light.strategy === "scroll";
      let summaryContent = "";
      const rest = [...loaded];
      if (hasSummaryMarker && rest.length > 0 && !usesScroll) {
        const first = rest.shift()!;
        summaryContent = textOfMsg(first);
      }
      this.state.context = rest;
      this.setSummary(summaryContent);
      this.resetScrollState();
      resetAutoMemoryTurnState(this.state);
      console.info(`Loaded ${rest.length} messages from ${historyFile}`);
      return this.makeMsg(
        `**History Loaded!**\n\n` +
          `- Messages loaded: ${rest.length}\n` +
          `- Has summary: ${hasSummaryMarker}\n` +
          `- File: \`${historyFile}\`\n` +
          "- Memory cleared before loading",
        { context_reset: true },
      );
    } catch (err) {
      console.error(
        `Failed to load history: ${err instanceof Error ? err.message : String(err)}`,
      );
      return this.makeMsg(
        `**Load Failed**\n\n- Error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

export function textOfMsg(msg: Msg): string {
  return msg.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text)
    .join("");
}

export function msgToDumpDict(msg: Msg): Record<string, unknown> {
  return {
    id: msg.id,
    name: msg.name ?? "",
    role: msg.role,
    content: msg.content.map((block) => dumpBlock(block)),
    timestamp: msg.timestamp ?? "",
    metadata: msg.metadata ?? {},
  };
}

export function msgFromDumpDict(raw: unknown): Msg {
  const rec = asRecord(raw);
  const blocks = Array.isArray(rec["content"]) ? rec["content"] : [];
  return {
    id: typeof rec["id"] === "string" ? rec["id"] : "",
    name: typeof rec["name"] === "string" ? rec["name"] : "",
    role: (["system", "user", "assistant"].includes(String(rec["role"]))
      ? String(rec["role"])
      : "user") as Msg["role"],
    content: blocks.map(blockFromDump),
    ...(typeof rec["timestamp"] === "string"
      ? { timestamp: rec["timestamp"] }
      : {}),
    metadata: asRecord(rec["metadata"]),
  };
}

function blockFromDump(raw: unknown): Msg["content"][number] {
  const rec = asRecord(raw);
  const type = String(rec["type"] ?? "");
  if (type === "text") {
    return { type: "text", text: String(rec["text"] ?? "") };
  }
  if (type === "thinking") {
    return { type: "thinking", thinking: String(rec["thinking"] ?? "") };
  }
  if (type === "hint") {
    return { type: "hint", hint: String(rec["hint"] ?? "") };
  }
  if (type === "tool_call" || type === "tool_use") {
    return {
      type: "tool_use",
      id: String(rec["id"] ?? ""),
      name: String(rec["name"] ?? ""),
      input: asRecord(rec["input"]),
      ...(typeof rec["state"] === "string" ? { state: rec["state"] } : {}),
    };
  }
  if (type === "tool_result") {
    const output = rec["output"];
    return {
      type: "tool_result",
      id: String(rec["id"] ?? ""),
      ...(typeof rec["name"] === "string" ? { name: rec["name"] } : {}),
      output:
        typeof output === "string"
          ? output
          : Array.isArray(output)
            ? output.map(blockFromDump)
            : String(output ?? ""),
      ...(typeof rec["state"] === "string" ? { state: rec["state"] } : {}),
      ...(typeof rec["metadata"] === "object" && rec["metadata"] !== null
        ? { metadata: asRecord(rec["metadata"]) }
        : {}),
    } as Msg["content"][number];
  }
  if (type === "data") {
    const source = asRecord(rec["source"]);
    const mediaType = String(source["media_type"] ?? "");
    const kind = ["image", "audio", "video"].includes(
      mediaType.split("/")[0] ?? "",
    )
      ? mediaType.split("/")[0]!
      : "file";
    const tsSource =
      source["type"] === "base64"
        ? {
            type: "base64" as const,
            data: String(source["data"] ?? ""),
            ...(mediaType ? { media_type: mediaType } : {}),
          }
        : {
            type: "url" as const,
            url: String(source["url"] ?? ""),
            ...(mediaType ? { media_type: mediaType } : {}),
          };
    return {
      type: kind as "image" | "audio" | "video" | "file",
      source: tsSource,
      ...(typeof rec["name"] === "string" ? { filename: rec["name"] } : {}),
    };
  }
  // Unknown dump blocks become text so loaded history stays readable.
  return { type: "text", text: JSON.stringify(rec) };
}

function readHistoryFile(path: string): {
  messages: Msg[];
  hasSummaryMarker: boolean;
} {
  const lines = readFileSync(path, "utf8").split("\n");
  const messages: Msg[] = [];
  let hasSummaryMarker = false;
  for (let index = 0; index < lines.length; index++) {
    const line = (lines[index] ?? "").trim();
    if (!line) continue;
    const msg = msgFromDumpDict(JSON.parse(line) as unknown);
    messages.push(msg);
    if (index === 0 && msg.metadata?.["has_compressed_summary"] === "true") {
      hasSummaryMarker = true;
    }
    if (messages.length >= MAX_LOAD_HISTORY_COUNT) break;
  }
  return { messages, hasSummaryMarker };
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
