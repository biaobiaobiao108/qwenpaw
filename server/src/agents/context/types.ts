// Port of agents/context/types.py shared data types.
export const DECISION_COMPACTED = "qwenpaw_decision_compacted";

export interface DecisionCompactionResult {
  changed: boolean;
  tokensAfter: number;
}

export class ContextWindowUnfitError extends Error {
  readonly tokens: number;
  readonly hardLimit: number;
  constructor(args: { tokens: number; hardLimit: number }) {
    super(
      "CONTEXT_UNFIT: context compaction could not fit the active " +
        `request into the model input window (${args.tokens} > ${args.hardLimit} ` +
        "tokens). Reduce the request/tool set, start a new turn, or " +
        "switch to a model with a larger context window.",
    );
    this.name = "ContextWindowUnfitError";
    this.tokens = args.tokens;
    this.hardLimit = args.hardLimit;
  }
}

export type LogEntryKind = "model_turn" | "context_msg" | "tool_result";

export interface LogEntry {
  kind: LogEntryKind;
  role: string | null;
  name: string | null;
  content: string | null;
  metadata: Record<string, unknown>;
  toolCallId: string | null;
  toolInput: unknown;
  toolState: string | null;
  headline: string | null;
  blocks: Array<Record<string, unknown>> | null;
  createdAt: string | null;
}

export function emptyLogEntry(overrides: Partial<LogEntry> = {}): LogEntry {
  return {
    kind: "context_msg",
    role: null,
    name: null,
    content: null,
    metadata: {},
    toolCallId: null,
    toolInput: null,
    toolState: null,
    headline: null,
    blocks: null,
    createdAt: null,
    ...overrides,
  };
}

export interface ScrollExecutionResult {
  stdout: string;
  stderr: string;
  error: string | null;
}
