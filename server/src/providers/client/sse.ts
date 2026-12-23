import { ModelStreamError, type StreamEvent } from "./types.ts";

export function parseFrame(data: string): Record<string, unknown> {
  let frame;
  try {
    frame = JSON.parse(data);
  } catch {
    throw new ModelStreamError("invalid", "malformed SSE data");
  }
  if (!frame || typeof frame !== "object" || Array.isArray(frame))
    throw new ModelStreamError("invalid", "expected a JSON object");
  const type = frame.type;
  if (type === "response.cancelled" || type === "response.canceled")
    throw new ModelStreamError("cancelled", "provider cancelled request");
  if (type === "response.incomplete")
    throw new ModelStreamError(
      "incomplete",
      String(
        frame.response?.incomplete_details?.reason ?? "truncated response",
      ),
    );
  if (type === "error" || type === "response.failed" || frame.error) {
    const error = frame.error ?? frame.response?.error ?? frame;
    throw new ModelStreamError(
      "failed",
      String(
        error.code ?? error.type ?? error.message ?? "provider error",
      ).slice(0, 200),
    );
  }
  return frame;
}

export type PendingCall = { id: string; name: string; args: string };
// Validate the entire group before exposing even its first executable call.
export function completedCalls(calls: Iterable<PendingCall>): StreamEvent[] {
  const seen = new Set<string>();
  return Array.from(calls, ({ id, name, args }) => {
    if (!id.trim() || !name.trim() || seen.has(id))
      throw new ModelStreamError(
        "invalid",
        "missing or duplicate tool identity",
      );
    seen.add(id);
    let input;
    try {
      input = JSON.parse(args);
    } catch {
      throw new ModelStreamError(
        "invalid",
        "missing or incomplete tool arguments",
      );
    }
    if (!input || typeof input !== "object" || Array.isArray(input))
      throw new ModelStreamError("invalid", "tool arguments must be an object");
    return {
      type: "tool_call",
      toolCall: { type: "tool_use", id, name, input },
    };
  });
}
export function checkEnd(complete: boolean, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!complete)
    throw new ModelStreamError(
      "incomplete",
      "connection closed before completion",
    );
}
export async function* parseSse(
  body: ReadableStream<Uint8Array>,
  onData: (data: string) => StreamEvent | StreamEvent[] | undefined,
): AsyncGenerator<StreamEvent, boolean> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  // SSE frames are separated by a blank line, which may be CRLF.
  // One frame may carry several data: lines, joined with "\n"
  // before parsing (per the SSE spec). The final frame may have
  // no trailing blank line when the stream ends.
  const frameEnd = /\r?\n\r?\n/;
  const dispatch = (chunk: string): StreamEvent[] | "done" => {
    const dataLines: string[] = [];
    for (const line of chunk.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      dataLines.push(trimmed.slice(5).trim());
    }
    if (dataLines.length === 0) return [];
    const data = dataLines.join("\n");
    if (data === "[DONE]") return "done";
    const ev = onData(data);
    if (Array.isArray(ev)) return ev;
    return ev ? [ev] : [];
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let match: RegExpExecArray | null;
      while ((match = frameEnd.exec(buffer)) !== null) {
        const chunk = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        const events = dispatch(chunk);
        if (events === "done") return true;
        yield* events;
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      const events = dispatch(buffer);
      if (events === "done") return true;
      yield* events;
    }
    return false;
  } finally {
    // The consumer may stop early (overflow recovery, abort);
    // release the connection instead of waiting for server close.
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

// HTTP failures carry the structured status the Python SDK exposed
// (status_code), so overflow/body-size classifiers can read it
// without parsing the rendered message.
