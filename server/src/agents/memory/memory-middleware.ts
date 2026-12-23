// Auto-memory search injection before model calls, periodic flush
// after replies, and snapshot preservation around compression.
// Turn state lives in state.middleContext[AUTO_MEMORY_TURN_STATE_KEY].
import { msgText, type Msg } from "../../agentscope/message.ts";
import {
  EXTERNAL_USER_QUERY_MESSAGE_TAG,
  MESSAGE_TAG_KEY,
} from "../../runtime/message-convert.ts";
import {
  AUTO_MEMORY_SEARCH_BLOCK_IDS_KEY,
  type BaseMemoryManager,
} from "./memory-manager.ts";
import { autoMemoryTurnState } from "../reme-command.ts";
import { msgFromDumpDict, msgToDumpDict } from "../command-handler.ts";

const MAX_AUTO_MEMORY_TURN_MARKERS = 1000;
export const MEMORY_SKIP_SOURCES = new Set([
  "cron",
  "heartbeat",
  "portability_adaptation",
]);

export interface MemoryLoopState {
  context: Msg[];
  summary: string | null;
  middleContext: Record<string, unknown>;
}

type TurnState = ReturnType<typeof autoMemoryTurnState> & {
  search: Record<string, unknown>;
};

function turnState(state: MemoryLoopState): TurnState {
  const inner = autoMemoryTurnState(state) as TurnState;
  if (
    typeof inner.search !== "object" ||
    inner.search === null ||
    Array.isArray(inner.search)
  ) {
    inner.search = {};
  }
  delete inner["searched_turn"];
  delete inner["retry"];
  return inner;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function messageTag(msg: Msg): string {
  return String(msg.metadata?.[MESSAGE_TAG_KEY] ?? "");
}

function isExternalUserQuery(msg: Msg): boolean {
  return (
    msg.role === "user" && messageTag(msg) === EXTERNAL_USER_QUERY_MESSAGE_TAG
  );
}

function latestExternalUserQuery(messages: Msg[]): Msg | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isExternalUserQuery(messages[i]!)) return messages[i]!;
  }
  return null;
}

function latestUserTurnMarker(messages: Msg[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isExternalUserQuery(messages[i]!)) return messages[i]!.id;
  }
  return "";
}

function messagesForUserTurns(messages: Msg[], turnMarkers: string[]): Msg[] {
  const targets = new Set(turnMarkers);
  if (targets.size === 0) return [];
  let firstIdx = -1;
  let lastIdx = -1;
  messages.forEach((msg, idx) => {
    if (isExternalUserQuery(msg) && targets.has(msg.id)) {
      if (firstIdx === -1) firstIdx = idx;
      lastIdx = idx;
    }
  });
  if (firstIdx === -1) return [];
  let endIdx = messages.length;
  for (let idx = lastIdx + 1; idx < messages.length; idx++) {
    if (isExternalUserQuery(messages[idx]!)) {
      endIdx = idx;
      break;
    }
  }
  return messages
    .slice(firstIdx, endIdx)
    .filter((msg) => msg.role !== "user" || isExternalUserQuery(msg));
}

function messagesForUserTurn(messages: Msg[], turnMarker: string): Msg[] {
  return messagesForUserTurns(messages, [turnMarker]);
}

function isAutoMemoryRecallMsg(msg: Msg): boolean {
  const ids = msg.metadata?.[AUTO_MEMORY_SEARCH_BLOCK_IDS_KEY];
  return Array.isArray(ids) && ids.length > 0;
}

function hasToolBlocks(msg: Msg): boolean {
  return msg.content.some(
    (block) => block.type === "tool_use" || block.type === "tool_result",
  );
}

function loadTurnSnapshot(state: TurnState, turnMarker: string): Msg[] {
  const snapshots = state["snapshots"] as Record<string, unknown>;
  const raw = snapshots[turnMarker];
  if (!Array.isArray(raw) || raw.length === 0) return [];
  try {
    return raw.map((entry) =>
      isRecord(entry) && "content" in entry && Array.isArray(entry["content"])
        ? msgFromDumpDict(entry)
        : (entry as Msg),
    );
  } catch {
    delete snapshots[turnMarker];
    return [];
  }
}

function saveTurnSnapshots(
  state: TurnState,
  sourceContext: Msg[],
  turnMarkers: string[],
): void {
  const snapshots = state["snapshots"] as Record<string, unknown>;
  for (const marker of turnMarkers) {
    if (marker in snapshots) continue;
    const messages = messagesForUserTurn(sourceContext, marker);
    if (messages.length === 0) continue;
    snapshots[marker] = messages.map((msg) => msgToDumpDict(msg));
  }
}

function discardUnresolvedPendingMarkers(
  state: MemoryLoopState,
  inner: TurnState,
): void {
  const pending = inner["pending"] as string[];
  if (pending.length === 0) return;
  const unresolved: string[] = [];
  for (const marker of pending) {
    if (loadTurnSnapshot(inner, marker).length > 0) continue;
    if (messagesForUserTurn(state.context, marker).length > 0) continue;
    unresolved.push(marker);
  }
  if (unresolved.length === 0) return;
  const stale = new Set(unresolved);
  inner["pending"] = pending.filter((marker) => !stale.has(marker));
  console.warn(
    `MemoryMiddleware discarded unresolved pending markers: ${unresolved.join(",")}`,
  );
}

export class MemoryMiddlewareLogic {
  readonly manager: BaseMemoryManager;
  readonly requestSource: string;
  readonly sessionIdHint: string;

  constructor(
    manager: BaseMemoryManager,
    requestSource = "",
    sessionIdHint = "",
    private readonly scope = "",
  ) {
    this.manager = manager;
    this.requestSource = requestSource.trim().toLowerCase();
    this.sessionIdHint = sessionIdHint;
  }

  get isAutomation(): boolean {
    return MEMORY_SKIP_SOURCES.has(this.requestSource);
  }

  async prepareSearchInjection(args: {
    state: MemoryLoopState;
    requestMessages: Msg[];
  }): Promise<Msg[]> {
    if (this.isAutomation) return args.requestMessages;
    const queryMsg = latestExternalUserQuery(args.state.context);
    const turnMarker = queryMsg?.id ?? "";
    const inner = turnState(args.state);
    if (turnMarker && inner.search["turn_marker"] !== turnMarker) {
      inner.search = {};
      try {
        const result = await this.manager.autoMemorySearch({
          scope: this.scope,
          session: this.sessionIdHint,
          messages: args.state.context.filter(isExternalUserQuery).slice(-3),
        });
        const memoryMsgs = this.extractMemoryMessages(
          result,
          args.state.context.length,
        );
        this.saveSearchCache(inner, turnMarker, memoryMsgs);
      } catch (err) {
        console.error(
          `MemoryMiddleware auto_memory_search failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    const memoryMsgs = this.loadSearchCache(inner, turnMarker);
    if (memoryMsgs.length === 0) return args.requestMessages;
    return this.injectSearchMessages(
      args.requestMessages,
      memoryMsgs,
      turnMarker,
    );
  }

  private extractMemoryMessages(
    result: { msg: Msg[] } | null,
    contextLen: number,
  ): Msg[] {
    if (result === null) return [];
    const msgs = result.msg;
    const injected = msgs.length > contextLen ? msgs.slice(contextLen) : msgs;
    return injected.filter(
      (msg) => hasToolBlocks(msg) || isAutoMemoryRecallMsg(msg),
    );
  }

  private saveSearchCache(
    inner: TurnState,
    turnMarker: string,
    messages: Msg[],
  ): void {
    try {
      inner.search = {
        turn_marker: turnMarker,
        messages: messages.map((msg) => msgToDumpDict(msg)),
      };
    } catch {
      inner.search = {};
    }
  }

  private loadSearchCache(inner: TurnState, turnMarker: string): Msg[] {
    const search = inner.search;
    if (search["turn_marker"] !== turnMarker) return [];
    const raw = search["messages"];
    if (!Array.isArray(raw)) return [];
    try {
      return raw.map((entry) => msgFromDumpDict(entry));
    } catch {
      inner.search = {};
      return [];
    }
  }

  private injectSearchMessages(
    messages: Msg[],
    memoryMsgs: Msg[],
    turnMarker: string,
  ): Msg[] {
    const existingIds = new Set(messages.map((msg) => msg.id));
    const injected = memoryMsgs.filter((msg) => !existingIds.has(msg.id));
    if (injected.length === 0) return messages;
    let insertAt = messages.length;
    messages.forEach((msg, idx) => {
      if (msg.id === turnMarker) insertAt = idx + 1;
    });
    const out = [...messages];
    out.splice(insertAt, 0, ...injected);
    return out;
  }

  async afterReply(args: { state: MemoryLoopState }): Promise<void> {
    if (this.isAutomation) return;
    const inner = turnState(args.state);
    const pending = inner["pending"] as string[];
    const seen = inner["seen"] as Record<string, unknown>;
    const turnMarker = latestUserTurnMarker(args.state.context);
    if (!turnMarker || turnMarker in seen) return;
    seen[turnMarker] = null;
    const seenKeys = Object.keys(seen);
    if (seenKeys.length > MAX_AUTO_MEMORY_TURN_MARKERS) {
      delete seen[seenKeys[0]!];
    }
    pending.push(turnMarker);
    const interval = this.manager.getAutoMemoryInterval();
    if (interval <= 0) {
      pending.length = 0;
      (inner["snapshots"] as Record<string, unknown>) &&
        Object.keys(inner["snapshots"] as Record<string, unknown>).forEach(
          (key) => delete (inner["snapshots"] as Record<string, unknown>)[key],
        );
      delete inner["retry"];
      return;
    }
    discardUnresolvedPendingMarkers(args.state, inner);
    const query = latestExternalUserQuery(args.state.context);
    const explicit =
      query &&
      /^(?:请)?(?:帮我)?(?:记住|记下|记一下|牢记)|^(?:please )?remember\b/i.test(
        msgText(query).trim(),
      );
    if (!explicit && pending.length < interval) return;
    await this.flushAutoMemory(args.state, {
      count: interval,
      sessionIdHint: this.sessionIdHint,
    });
  }

  async flushAutoMemory(
    state: MemoryLoopState,
    args: { count?: number; trigger?: string; sessionIdHint: string },
  ): Promise<void> {
    if (this.isAutomation) return;
    const inner = turnState(state);
    const pending = inner["pending"] as string[];
    if (pending.length === 0) return;
    discardUnresolvedPendingMarkers(state, inner);
    if (pending.length === 0) return;
    const messages: Msg[] = [];
    const resolvedMarkers: string[] = [];
    for (const marker of [...pending]) {
      if (args.count !== undefined && resolvedMarkers.length >= args.count)
        break;
      let turnMessages = loadTurnSnapshot(inner, marker);
      if (turnMessages.length === 0) {
        turnMessages = messagesForUserTurn(state.context, marker);
      }
      if (turnMessages.length === 0) continue;
      resolvedMarkers.push(marker);
      messages.push(...turnMessages);
    }
    if (messages.length === 0) return;
    const sessionId = args.sessionIdHint || this.sessionIdHint;
    try {
      this.manager.submitAutoMemory({
        scope: this.scope,
        messages,
        trigger: args.trigger ?? "periodic",
        sessionId,
      });
    } catch (err) {
      console.error(
        `MemoryMiddleware auto_memory failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      saveTurnSnapshots(inner, messages, resolvedMarkers);
      return;
    }
    const submitted = new Set(resolvedMarkers);
    inner["pending"] = pending.filter((marker) => !submitted.has(marker));
    const snapshots = inner["snapshots"] as Record<string, unknown>;
    for (const marker of submitted) delete snapshots[marker];
  }

  snapshotPendingTurns(state: MemoryLoopState): {
    markers: string[];
    sourceContext: Msg[];
    summary: string | null;
    ids: string[];
  } | null {
    try {
      const inner = turnState(state);
      const markers = [...(inner["pending"] as string[])];
      if (markers.length === 0) return null;
      return {
        markers,
        sourceContext: structuredClone(state.context),
        summary: state.summary,
        ids: state.context.map((msg) => msg.id),
      };
    } catch (err) {
      console.error(
        `MemoryMiddleware could not snapshot pending turns: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  async afterCompress(args: {
    state: MemoryLoopState;
    before: ReturnType<MemoryMiddlewareLogic["snapshotPendingTurns"]>;
    sessionIdHint: string;
    scrollStats?: Record<string, number>;
    manualByHandler?: boolean;
  }): Promise<void> {
    if (args.manualByHandler) return;
    if (!args.before) return;
    try {
      const changed = this.didCompress(
        args.state,
        args.before,
        args.scrollStats,
      );
      if (!changed) return;
      const inner = turnState(args.state);
      saveTurnSnapshots(inner, args.before.sourceContext, args.before.markers);
      if (!this.isAutomation) {
        await this.flushAutoMemory(args.state, {
          trigger: "compact",
          sessionIdHint: args.sessionIdHint,
        });
      }
    } catch (err) {
      console.error(
        `MemoryMiddleware post-compression auto-memory flush failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  afterCompressFailure(args: {
    state: MemoryLoopState;
    before: ReturnType<MemoryMiddlewareLogic["snapshotPendingTurns"]>;
    scrollStats?: Record<string, number>;
  }): void {
    if (!args.before) return;
    try {
      if (!this.didCompress(args.state, args.before, args.scrollStats)) return;
      const inner = turnState(args.state);
      saveTurnSnapshots(inner, args.before.sourceContext, args.before.markers);
    } catch (err) {
      console.error(
        `MemoryMiddleware could not preserve snapshots after compression failure: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private didCompress(
    state: MemoryLoopState,
    before: NonNullable<
      ReturnType<MemoryMiddlewareLogic["snapshotPendingTurns"]>
    >,
    scrollStats?: Record<string, number>,
  ): boolean {
    if (scrollStats) {
      return (
        (scrollStats["evicted"] ?? 0) > 0 || (scrollStats["folded"] ?? 0) > 0
      );
    }
    const afterIds = state.context.map((msg) => msg.id);
    return (
      state.summary !== before.summary ||
      afterIds.length !== before.ids.length ||
      afterIds.some((id, idx) => id !== before.ids[idx])
    );
  }
}
