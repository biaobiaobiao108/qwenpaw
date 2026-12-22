// Port of agents/context/overflow_recovery.py: one recovery boundary
// across model invocation and pre-output stream consumption. A
// recovery is bounded and shared (default budget 2); once meaningful
// output has been emitted the stream is never replayed.
import type { StreamEvent } from "../../providers/client.ts";

export const RECOVERY_TERMINAL_ATTRIBUTE = "recovery_terminal";

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

export function markRecoveryTerminal<T>(err: T): T {
  if ((typeof err === "object" && err !== null) || typeof err === "function") {
    Object.defineProperty(err, RECOVERY_TERMINAL_ATTRIBUTE, {
      value: true,
      configurable: true,
      writable: true,
    });
  }
  return err;
}

export function recoveryGaveUp(err: unknown): boolean {
  const rec = asRecord(err);
  return Boolean(rec?.[RECOVERY_TERMINAL_ATTRIBUTE]);
}

function blockHasMeaningful(block: unknown): boolean {
  const rec = asRecord(block);
  if (!rec) return Boolean(block);
  const type = rec["type"];
  if (type === "text") return Boolean(rec["text"]);
  if (type === "thinking") return Boolean(rec["thinking"]);
  if (type === "tool_call" || type === "tool_use") {
    // Python bool({}) is False; mirror that for the input mapping.
    const input = rec["input"];
    const inputMeaningful =
      typeof input === "string"
        ? input.length > 0
        : typeof input === "object" &&
          input !== null &&
          Object.keys(input as JsonRecord).length > 0;
    return Boolean(rec["name"]) || inputMeaningful;
  }
  if (type === "data") {
    const source = asRecord(rec["source"]);
    if (source) return Boolean(source["data"]) || Boolean(source["url"]);
    return Boolean(rec["data"]) || Boolean(rec["url"]);
  }
  return Object.keys(rec).length > 0;
}

export function hasMeaningfulStreamContent(content: unknown): boolean {
  if (Array.isArray(content)) return content.some(blockHasMeaningful);
  return blockHasMeaningful(content);
}

// StreamEvent shapes from providers/client.ts: a delta carrying text or
// a tool call with a name/input counts as visible progress, mirroring
// the block-level rule above.
export function chatEventHasMeaningfulContent(ev: StreamEvent): boolean {
  switch (ev.type) {
    case "text_delta":
    case "thinking_delta":
      return Boolean(ev.text);
    case "tool_call":
      return (
        Boolean(ev.toolCall?.name) ||
        (ev.toolCall !== undefined && Object.keys(ev.toolCall.input).length > 0)
      );
    case "tool_call_start":
      return Boolean(ev.toolCallStart?.name);
    case "tool_call_delta":
      return Boolean(ev.toolCallDelta?.argumentsDelta);
    default:
      return false;
  }
}

export interface OverflowStreamOptions<T> {
  maxRecoveries?: number;
  meaningful?: (chunk: T) => boolean;
}

// TS analogue of _stream_with_overflow_recovery + the shared budget
// in call_with_overflow_recovery: events are buffered until the
// first meaningful chunk; an error before that discards the buffer,
// runs recover(), and restarts from factory() while budget remains.
// recover() must return true when it changed the model input; false
// (or a thrown same/terminal error) propagates the original error.
export async function* streamWithOverflowRecovery<T>(
  factory: () => AsyncIterable<T>,
  recover: (err: unknown) => Promise<boolean>,
  opts: OverflowStreamOptions<T> = {},
): AsyncGenerator<T> {
  let budget = opts.maxRecoveries ?? 2;
  const meaningful = opts.meaningful ?? (() => true);
  for (;;) {
    const buffer: T[] = [];
    let emitted = false;
    try {
      for await (const chunk of factory()) {
        if (!emitted && meaningful(chunk)) {
          emitted = true;
          for (const buffered of buffer) yield buffered;
          buffer.length = 0;
        }
        if (emitted) yield chunk;
        else buffer.push(chunk);
      }
      return;
    } catch (err) {
      if (emitted || recoveryGaveUp(err)) throw err;
      // Mirror Python _recover: a recovery that raises a fresh,
      // non-terminal error is itself refused for a (possibly
      // different) part of the request; spend the same shared
      // budget on recovering from that error before giving up.
      let current: unknown = err;
      for (;;) {
        if (budget <= 0) throw current;
        budget -= 1;
        let changed: boolean;
        try {
          changed = await recover(current);
        } catch (retryErr) {
          if (retryErr === current || recoveryGaveUp(retryErr)) throw retryErr;
          current = retryErr;
          continue;
        }
        if (!changed) throw current;
        break;
      }
      // loop: restart factory with refreshed input
    }
  }
}
