import { describe, expect, test } from "bun:test";
import { parseSse, readResponseTextLimited } from "./sse.ts";

describe("provider stream limits", () => {
  test("reads at most the configured error body limit", async () => {
    const response = new Response("x".repeat(512));
    expect(await readResponseTextLimited(response, 64)).toBe("x".repeat(64));
  });

  test("rejects an unterminated SSE frame over the byte limit", async () => {
    const chunk = new Uint8Array(512).fill(100);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent > 1024) {
          controller.close();
          return;
        }
        controller.enqueue(chunk);
        sent += chunk.byteLength;
      },
    });
    const consume = async () => {
      for await (const _event of parseSse(body, () => undefined, {
        maxFrameBytes: 1024,
      })) {
        void _event;
      }
    };
    await expect(consume()).rejects.toThrow("SSE frame exceeded size limit");
  });

  test("rejects a completed SSE frame over the byte limit before dispatch", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode("data: " + "x".repeat(1025) + "\n\n"),
        );
        controller.close();
      },
    });
    let dispatched = false;
    const consume = async () => {
      for await (const event of parseSse(
        body,
        () => {
          dispatched = true;
          return undefined;
        },
        { maxFrameBytes: 1024 },
      )) {
        void event;
      }
    };
    await expect(consume()).rejects.toThrow("SSE frame exceeded size limit");
    expect(dispatched).toBe(false);
  });
});
