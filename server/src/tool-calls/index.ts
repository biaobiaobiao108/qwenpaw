// Port of tool_calls/__init__.py public API. as_cancel_tool is not
// ported (no Python callers outside tests).
export {
  CancelReason,
  OffloadReason,
  ToolCallContext,
  formatCancelMessage,
  getCallContext,
  runWithCallContext,
  type CancelSignal,
  type DeadlineSignal,
} from "./context.ts";
export {
  ToolCoordinator,
  type BackgroundResultProcessor,
  type CompletionHandler,
  type OffloadedHandler,
  type ToolRunRequest,
} from "./coordinator.ts";
export {
  ToolCallEntry,
  ToolCallStatus,
  type ToolFinalResponse,
} from "./entry.ts";
export { makeOffloadHintMsg } from "./hint.ts";
export {
  ToolHookRegistry,
  type AfterHook,
  type BeforeHook,
  type ToolHookPair,
} from "./hooks.ts";
export { ToolStream, type ToolStreamChunk } from "./stream.ts";
export {
  COORDINATOR_OWNED_EXEC_TIMEOUT_SECS,
  MIN_BACKGROUND_WINDOW_SECS,
  OFFLOAD_TIMEOUT_RATIO,
  ToolCancelledError,
  armKillDeadline,
  cancellableWait,
  effectiveTimeout,
} from "./timeout-helper.ts";
