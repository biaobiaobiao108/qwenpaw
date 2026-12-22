// Port of tool_calls/_entry.py.
import type { ContentBlock } from "../agentscope/message.ts";
import type { ToolCallContext } from "./context.ts";
import type { ToolStream } from "./stream.ts";

export const ToolCallStatus = {
  Running: "running",
  Offloaded: "offloaded",
  Completed: "completed",
} as const;
export type ToolCallStatus =
  (typeof ToolCallStatus)[keyof typeof ToolCallStatus];

export type ToolResultStateLike = "success" | "error" | "interrupted" | string;

export interface ToolFinalResponse {
  content: ContentBlock[];
  state: ToolResultStateLike;
  metadata?: Record<string, unknown> | null;
  id?: string;
}

export class ToolCallEntry {
  readonly ctx: ToolCallContext;
  readonly stream: ToolStream;
  finalResponse: ToolFinalResponse;
  status: ToolCallStatus = ToolCallStatus.Running;
  backgroundRun: Promise<void> | null = null;
  endState: string | null = null;
  forceCancelled = false;
  // Set when the grace period expired and the coordinator finalized
  // a cancel response; a late tool completion must not overwrite it
  // (JS promises cannot be cancelled like asyncio tasks).
  forceFinalized = false;

  constructor(args: {
    ctx: ToolCallContext;
    stream: ToolStream;
    finalResponse: ToolFinalResponse;
  }) {
    this.ctx = args.ctx;
    this.stream = args.stream;
    this.finalResponse = args.finalResponse;
  }
}
