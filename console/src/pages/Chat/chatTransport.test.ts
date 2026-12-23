import { expect, it } from "vitest";
import {
  parseChatFrame,
  rejectionKey,
  rejectedChatResponse,
  turnProgressFromFrame,
} from "./chatTransport";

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

it("normalizes cancelled output without rewriting completed content", () => {
  const frame = parseChatFrame(
    JSON.stringify({
      object: "response",
      status: "cancelled",
      output: [
        {
          status: "in_progress",
          content: [{ status: "completed" }, { status: "created" }],
        },
      ],
    }),
    (key) => key,
  );
  expect(frame).toMatchObject({
    status: "canceled",
    output: [
      {
        status: "canceled",
        content: [{ status: "completed" }, { status: "canceled" }],
      },
    ],
  });
});
it.each([
  ["max_iterations", "stepLimitReached"],
  ["tool_budget", "toolLimitReached"],
  ["token_budget", "tokenLimitReached"],
  ["time_budget", "timeLimitReached"],
  ["no_progress", "noProgressStop"],
])("only translates the marked %s notice", (reason, key) => {
  const metadata = { stop_reason: reason };
  const frame = parseChatFrame(
    JSON.stringify({
      object: "response",
      status: "completed",
      metadata,
      output: [
        { content: [{ text: "result" }] },
        { metadata, content: [{ text: "warning" }] },
      ],
    }),
    (key) => key,
  );
  expect(frame.output).toMatchObject([
    { content: [{ text: "result" }] },
    { content: [{ text: "chat." + key }] },
  ]);
});

it("extracts sequenced turn progress frames", () => {
  expect(
    turnProgressFromFrame({
      metadata: { turn_progress: { seq: 3, phase: "tools_done" } },
    }),
  ).toMatchObject({ seq: 3, phase: "tools_done" });
  expect(turnProgressFromFrame({ metadata: {} })).toBeNull();
  expect(
    turnProgressFromFrame({ metadata: { turn_progress: { phase: "x" } } }),
  ).toBeNull();
});
