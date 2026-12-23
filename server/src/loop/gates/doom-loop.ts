// Port of loop/gates/doom_loop.py. Python dict-shaped blocks with
// type "tool_call" are accepted alongside TS "tool_use" blocks.
import {
  StopAction,
  type StopGateContext,
  type StopHandlerResult,
} from "./base.ts";
import { LoopGate } from "./loop-gate.ts";

export interface DoomLoopStageConfig {
  after: number;
  action?: string;
  prompt?: string;
}

export const DEFAULT_DOOM_LOOP_STAGES: DoomLoopStageConfig[] = [
  {
    after: 3,
    action: "modify_prompt",
    prompt:
      "[WARNING] Repetitive pattern detected. You are repeating " +
      "similar actions without progress. Try a completely " +
      "different approach.",
  },
  {
    after: 4,
    action: "stop",
    prompt: "Doom loop: agent stuck after 4 consecutive repetitions",
  },
];

interface ToolCallRecord {
  toolName: string;
  argsHash: string;
}

interface DoomState {
  history: ToolCallRecord[];
  maxHistory: number;
  consecutiveHits: number;
  prompt: string;
  recordedToolCallIds: Set<string>;
  historyDirty: boolean;
}

export class DoomLoopGate extends LoopGate {
  private readonly windowSize: number;
  private readonly threshold: number;
  private readonly stages: DoomLoopStageConfig[];

  constructor(
    args: {
      windowSize?: number;
      similarityThreshold?: number;
      stages?: DoomLoopStageConfig[] | null;
    } = {},
  ) {
    super();
    this.windowSize = Math.max(2, args.windowSize ?? 3);
    this.threshold = args.similarityThreshold ?? 1.0;
    this.stages = [...(args.stages ?? [])].sort((a, b) => a.after - b.after);
  }

  get name(): string {
    return "doom-loop";
  }

  override readonly priority = 5;

  private ensureState(): DoomState {
    let state = this.state<DoomState>();
    if (state === undefined) {
      state = {
        history: [],
        maxHistory: this.windowSize * 2,
        consecutiveHits: 0,
        prompt: "",
        recordedToolCallIds: new Set(),
        historyDirty: false,
      };
      this.activate(state);
    }
    return state;
  }

  record(toolName: string, argsHash: string): void {
    const state = this.ensureState();
    state.history.push({ toolName, argsHash });
    if (state.history.length > state.maxHistory) {
      state.history.splice(0, state.history.length - state.maxHistory);
    }
    state.historyDirty = true;
  }

  override resetTurn(): void {
    const state = this.state<DoomState>();
    if (state !== undefined) {
      state.history.length = 0;
      state.consecutiveHits = 0;
      state.prompt = "";
      state.recordedToolCallIds.clear();
      state.historyDirty = false;
    }
  }

  override async check(ctx: StopGateContext): Promise<StopHandlerResult> {
    const state = this.ensureState();
    // A repeated status query can be making progress. Its preceding
    // result is only available at the next tool-call boundary.
    if (
      ctx.has_tool_calls &&
      (ctx.agent as { previousToolResultChanged?: boolean } | undefined)
        ?.previousToolResultChanged
    ) {
      state.history.length = 0;
      state.consecutiveHits = 0;
      state.prompt = "";
    }
    this.autoRecordFromCtx(ctx, state);
    if (!state.historyDirty) {
      return { action: StopAction.Bypass };
    }
    state.historyDirty = false;
    if (!this.detectRepetition(state)) {
      state.consecutiveHits = 0;
      state.prompt = "";
      return { action: StopAction.Bypass };
    }
    if (state.consecutiveHits === 0) {
      state.consecutiveHits = this.windowSize;
    } else {
      state.consecutiveHits += 1;
    }
    let activeStage: DoomLoopStageConfig | undefined;
    for (let i = this.stages.length - 1; i >= 0; i--) {
      if (state.consecutiveHits >= this.stages[i]!.after) {
        activeStage = this.stages[i];
        break;
      }
    }
    if (activeStage === undefined) {
      return { action: StopAction.Bypass };
    }
    if (activeStage.action === "stop") {
      return {
        action: StopAction.Terminate,
        reason: activeStage.prompt ?? "",
      };
    }
    state.prompt = activeStage.prompt ?? "";
    return {
      action: StopAction.InterruptAndContinue,
      reason: "doom_loop repetition warning",
      injectOnToolCall: true,
    };
  }

  override buildContinuation(): string {
    const state = this.state<DoomState>();
    return state !== undefined ? state.prompt : "";
  }

  private autoRecordFromCtx(ctx: StopGateContext, state: DoomState): void {
    if (ctx.has_tool_calls === false) return;
    const agent = ctx.agent as { state?: { context?: unknown[] } } | undefined;
    const context = agent?.state?.context;
    if (!context || context.length === 0) return;
    const lastMsg = context[context.length - 1] as
      { content?: unknown } | undefined;
    const content = lastMsg?.content;
    if (!Array.isArray(content)) return;
    // One reply may be split into several assistant messages that all
    // reuse reply_id as their id: a warning injects a user message,
    // then the next reasoning step opens a new assistant message. The
    // message id and a per-message block count therefore cannot tell
    // which calls were already recorded. Tool call blocks carry a
    // unique id, so record every id not seen yet in this turn.
    for (const block of content) {
      const b = block as Record<string, unknown>;
      if (b["type"] !== "tool_call" && b["type"] !== "tool_use") continue;
      // Blocks without an id fall back to object identity so
      // re-checking a snapshot stays a no-op.
      const rawId = b["id"];
      const callId =
        typeof rawId === "string" && rawId ? rawId : doomFallbackId(block);
      if (state.recordedToolCallIds.has(callId)) continue;
      state.recordedToolCallIds.add(callId);
      const name = typeof b["name"] === "string" ? b["name"] : "";
      const rawInput = b["input"] ?? "";
      this.record(name, DoomLoopGate.hashArgs(rawInput));
    }
  }

  static hashArgs(rawInput: unknown): string {
    // Only the first 2048 bytes are hashed, as in Python.
    const max = 2048;
    let data: string;
    if (typeof rawInput === "string") {
      data = rawInput.slice(0, max);
    } else {
      data = pythonStyleJson(rawInput).slice(0, max);
    }
    return new Bun.CryptoHasher("md5").update(data).digest("hex").slice(0, 8);
  }

  private detectRepetition(state: DoomState): boolean {
    if (state.history.length < this.windowSize) return false;
    const window = state.history.slice(-this.windowSize);
    return computeSimilarity(window) >= this.threshold;
  }
}

const fallbackIds = new WeakMap<object, number>();
let fallbackCounter = 0;
function doomFallbackId(block: unknown): string {
  if (typeof block === "object" && block !== null) {
    let id = fallbackIds.get(block);
    if (id === undefined) {
      fallbackCounter += 1;
      id = fallbackCounter;
      fallbackIds.set(block, id);
    }
    return `object:${id}`;
  }
  return `object:${String(block)}`;
}

// Python json.dumps(sort_keys=True, default=str) with default
// separators (", ", ": ").
export function pythonStyleJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(pythonStyleJson).join(", ")}]`;
  }
  if (typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec).sort();
    return `{${keys
      .map((k) => `${JSON.stringify(k)}: ${pythonStyleJson(rec[k])}`)
      .join(", ")}}`;
  }
  return JSON.stringify(String(value));
}

export function computeSimilarity(window: ToolCallRecord[]): number {
  if (!window || window.length <= 1) return 0;
  const sigs = window.map((r) => `${r.toolName}:${r.argsHash}`);
  const unique = new Set(sigs).size;
  return 1 - (unique - 1) / (sigs.length - 1);
}
