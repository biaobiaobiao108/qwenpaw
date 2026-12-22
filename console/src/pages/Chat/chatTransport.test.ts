import { expect, it } from "vitest";
import { rejectionKey, rejectedChatResponse } from "./chatTransport";

it("distinguishes busy sessions, authentication, permissions, size, limits, and service errors", () => {
  expect([409, 401, 403, 413, 429, 503, 400].map(rejectionKey)).toEqual(
    [
      "taskAlreadyRunning",
      "signInAgain",
      "accessDenied",
      "inputTooLarge",
      "retryLater",
      "serviceUnavailable",
      "sendFailed",
    ].map((key) => "chat.queue." + key),
  );
});
it("delivers one safe SDK error without exposing the server body", async () => {
  const response = rejectedChatResponse(
    new Response("private proxy details", { status: 429 }),
    "chat-1",
    "retry later",
  );
  expect(response.headers.get("content-type")).toBe("text/event-stream");
  const raw = await response.text();
  expect(raw).not.toContain("private proxy details");
  expect(JSON.parse(raw.slice(6))).toMatchObject({
    session_id: "chat-1",
    status: "failed",
    error: { http_status: 429, message: "retry later" },
  });
});
