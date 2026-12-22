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
    error: { code: "sdk_error", message, http_status: response.status },
  };
  return new Response(`data: ${JSON.stringify(envelope)}\n\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}
