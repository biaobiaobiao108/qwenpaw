import { expect, test } from "bun:test";
import { ConsoleRunHub } from "./console-chat.ts";

test("100k frames keep at most one waiter per subscriber and stay bounded", async () => {
  const hub = new ConsoleRunHub();
  const run = hub.start("perf-chat");
  const controller = new AbortController();
  const received: string[] = [];
  const consuming = (async () => {
    for await (const frame of hub.subscribe(run, controller.signal)) {
      received.push(frame);
      if (received.length >= 1000) break;
    }
  })();
  const started = performance.now();
  for (let i = 0; i < 100_000; i += 1) hub.emit(run, `data: {"seq":${i}}\n\n`);
  const elapsed = performance.now() - started;
  await consuming;
  expect(elapsed).toBeLessThan(5000);
  expect(run.buffer.length).toBeLessThanOrEqual(32768);
  expect(run.subscribers.size).toBeLessThanOrEqual(1);
  controller.abort();
  expect(run.subscribers.size).toBe(0);
  hub.finish(run);
});

test("a single oversized frame is kept whole for live consumers", async () => {
  const hub = new ConsoleRunHub(1024);
  const run = hub.start("big-frame");
  const big = "data: " + "x".repeat(8192) + "\n\n";
  hub.emit(run, big);
  const controller = new AbortController();
  const frames: string[] = [];
  for await (const frame of hub.subscribe(run, controller.signal)) {
    frames.push(frame);
    break;
  }
  controller.abort();
  expect(frames[0]).toBe(big);
  hub.finish(run);
});
