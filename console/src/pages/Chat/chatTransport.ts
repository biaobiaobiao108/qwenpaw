const stopKeys = new Map<string, string>([
  ["max_iterations", "stepLimitReached"],
  ["tool_budget", "toolLimitReached"],
  ["token_budget", "tokenLimitReached"],
  ["time_budget", "timeLimitReached"],
  ["no_progress", "noProgressStop"],
  ["verification_failed", "verificationFailed"],
]);

// Keep arbitrary proxy/server bodies out of the SDK's message renderer.
export function rejectionKey(status: number): string {
  switch (status) {
    case 409:
      return "chat.queue.taskAlreadyRunning";
    case 401:
      return "chat.queue.signInAgain";
    case 403:
      return "chat.queue.accessDenied";
    case 413:
      return "chat.queue.inputTooLarge";
    case 429:
      return "chat.queue.retryLater";
    default:
      return status >= 500
        ? "chat.queue.serviceUnavailable"
        : "chat.queue.sendFailed";
  }
}

export function rejectedChatResponse(
  response: Response,
  sessionId: string | undefined,
  message: string,
): Response {
  void response.body?.cancel().catch(() => undefined);
  const envelope = {
    object: "response",
    session_id: sessionId,
    status: "failed",
    error: {
      code: "sdk_error",
      message:
        response.status >= 500
          ? `${message} (HTTP ${response.status})`
          : message,
      http_status: response.status,
    },
  };
  return new Response(`data: ${JSON.stringify(envelope)}\n\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

type Frame = Record<string, unknown>;
function record(value: unknown): value is Frame {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function cancelPending(value: unknown) {
  if (
    record(value) &&
    ["created", "in_progress", "cancelled"].includes(String(value.status))
  )
    value.status = "canceled";
}

// Normalize the wire vocabulary in a fresh parsed object. Already completed
// content stays completed, even when its enclosing turn was interrupted.
export function parseChatFrame(
  chunk: string,
  translate: (key: string) => string,
): Frame {
  const frame = JSON.parse(chunk) as Frame;
  if (frame.object !== "response") return frame;
  if (record(frame.error) && frame.error.code === "submission_recorded")
    frame.error.message = translate("chat.submissionRecorded");
  if (record(frame.error) && frame.error.code === "submission_conflict")
    frame.error.message = translate("chat.submissionConflict");
  if (frame.status === "cancelled") {
    frame.status = "canceled";
    if (Array.isArray(frame.output))
      for (const message of frame.output) {
        cancelPending(message);
        if (record(message) && Array.isArray(message.content))
          message.content.forEach(cancelPending);
      }
  }
  const reason = record(frame.metadata)
    ? frame.metadata.stop_reason
    : undefined;
  const key = typeof reason === "string" && stopKeys.get(reason);
  if (key && Array.isArray(frame.output)) {
    for (const message of frame.output) {
      if (
        !record(message) ||
        !record(message.metadata) ||
        message.metadata.stop_reason !== reason
      )
        continue;
      if (Array.isArray(message.content) && record(message.content[0]))
        message.content[0].text = translate("chat." + key);
    }
  }
  return frame;
}
