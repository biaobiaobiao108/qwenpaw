import { describe, expect, test } from "bun:test";
import { ConsolePushStore } from "./console-push-store.ts";

function makeStore(start = 1000): {
  store: ConsolePushStore;
  advance: (s: number) => void;
} {
  let now = start;
  let seq = 0;
  const store = new ConsolePushStore({
    now: () => now,
    newId: () => `id-${++seq}`,
  });
  return {
    store,
    advance: (s: number) => {
      now += s;
    },
  };
}

describe("ConsolePushStore (console_push_store.py)", () => {
  test("append ignores empty session or text", () => {
    const { store } = makeStore();
    store.append("", "hi");
    store.append("s1", "");
    expect(store.getRecent()).toEqual([]);
  });

  test("take returns and removes only that session, strips ts/session", () => {
    const { store } = makeStore();
    store.append("s1", "a");
    store.append("s2", "b", { sticky: true });
    store.append("s1", "c");
    expect(store.take("s1")).toEqual([
      { id: "id-1", text: "a", sticky: false },
      { id: "id-3", text: "c", sticky: false },
    ]);
    expect(store.getRecent()).toEqual([
      { id: "id-2", text: "b", sticky: true },
    ]);
  });

  test("expired messages are pruned on read (60s)", () => {
    const { store, advance } = makeStore();
    store.append("s1", "old");
    advance(61);
    store.append("s1", "new");
    expect(store.getRecent()).toEqual([
      { id: "id-2", text: "new", sticky: false },
    ]);
    expect(store.take("s1")).toEqual([
      { id: "id-2", text: "new", sticky: false },
    ]);
  });

  test("getRecent rejects negative max age", () => {
    const { store } = makeStore();
    expect(() => store.getRecent(-1)).toThrow(
      "max_age_seconds must be non-negative",
    );
  });

  test("takeAll drains the store", () => {
    const { store } = makeStore();
    store.append("s1", "a");
    store.append("s2", "b");
    expect(store.takeAll()).toHaveLength(2);
    expect(store.getRecent()).toEqual([]);
  });
});
