import { createTitleGenerator, titleChat } from "./chat-title.ts";
import { handleChatsRoute } from "./chats-routes.ts";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatsStore } from "../chats/store.ts";
import { ConsoleRunHub } from "./console-chat.ts";
import {
  handleConsoleChatRoute,
  type ConsoleChatDeps,
} from "./console-chat-routes.ts";
import type { WorkspaceStreamQuery } from "./stream-query.ts";

let dir: string;
let hub: ConsoleRunHub;
let gate: () => void;
let gated: Promise<void>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-console-"));
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      agents: {
        active_agent: "default",
        agent_order: ["default"],
        profiles: {
          default: { id: "default", workspace_dir: dir },
        },
        language: "zh",
      },
    }),
  );
  hub = new ConsoleRunHub();
  gated = new Promise<void>((resolve) => {
    gate = resolve;
  });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function fakeQuery(mode: "fast" | "gated"): WorkspaceStreamQuery {
  return {
    streamQuery: async function* () {
      yield { object: "response", id: "resp-1", status: "in_progress" };
      if (mode === "gated") await gated;
      yield {
        object: "message",
        id: "msg-1",
        status: "in_progress",
        delta: "hello",
      };
      yield {
        object: "response",
        id: "resp-1",
        status: "completed",
        output: [
          {
            id: "msg-1",
            role: "assistant",
            content: [{ type: "text", text: "hello" }],
          },
        ],
      };
    },
  } as unknown as WorkspaceStreamQuery;
}

function makeDeps(mode: "fast" | "gated"): ConsoleChatDeps {
  return {
    workingDir: dir,
    hub,
    streamQueryFor: () => fakeQuery(mode),
  };
}

function chatRequest(body: Record<string, unknown>): Request {
  return new Request("http://localhost/api/console/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const baseBody = {
  channel: "console",
  user_id: "u1",
  session_id: "sess-1",
  input: [
    {
      id: "m1",
      role: "user",
      content: [{ type: "text", text: "hi there" }],
    },
  ],
};

describe("console chat route", () => {
  test("streams SSE items with completed response last and registers chat", async () => {
    const res = await handleConsoleChatRoute(
      chatRequest(baseBody),
      makeDeps("fast"),
      "/api/console/chat",
    );
    expect(res?.status).toBe(200);
    expect(res?.headers.get("content-type")).toContain("text/event-stream");
    const text = await res!.text();
    const lines = text.trim().split("\n\n");
    expect(lines.length).toBe(3);
    expect(lines[0]).toContain('"status": "in_progress"');
    expect(lines[2]).toContain('"status": "completed"');
    const store = new ChatsStore(dir);
    const chats = store.load().chats;
    expect(chats.length).toBe(1);
    expect(chats[0]?.session_id).toBe("sess-1");
    expect(chats[0]?.name).toBe("hi there");
    expect(chats[0]?.last_finished_at).not.toBeNull();
  });

  test("second send while running returns 409; reconnect replays buffered events", async () => {
    const res1 = await handleConsoleChatRoute(
      chatRequest(baseBody),
      makeDeps("gated"),
      "/api/console/chat",
    );
    expect(res1?.status).toBe(200);
    // Let the producer emit the first item and park on the gate.
    await Bun.sleep(20);
    const res2 = await handleConsoleChatRoute(
      chatRequest(baseBody),
      makeDeps("gated"),
      "/api/console/chat",
    );
    expect(res2?.status).toBe(409);
    const res3 = await handleConsoleChatRoute(
      chatRequest({ ...baseBody, reconnect: true, input: [] }),
      makeDeps("gated"),
      "/api/console/chat",
    );
    expect(res3?.status).toBe(200);
    gate();
    const replay = await res3!.text();
    expect(replay).toContain('"status": "in_progress"');
    expect(replay).toContain('"status": "completed"');
    await res1!.text();
  });

  test("reconnect with no run returns empty stream; stop reports stopped state", async () => {
    const res = await handleConsoleChatRoute(
      chatRequest({ ...baseBody, reconnect: true, input: [] }),
      makeDeps("fast"),
      "/api/console/chat",
    );
    expect(res?.status).toBe(200);
    expect(await res!.text()).toBe("");

    const stopReq = new Request(
      "http://localhost/api/console/chat/stop?chat_id=nope",
      { method: "POST" },
    );
    const stopRes = await handleConsoleChatRoute(
      stopReq,
      makeDeps("fast"),
      "/api/console/chat/stop",
    );
    expect(stopRes?.status).toBe(200);
    expect(await stopRes!.json()).toEqual({ stopped: false });
  });

  test("stop during run aborts producer and reports stopped=true", async () => {
    const res1 = await handleConsoleChatRoute(
      chatRequest(baseBody),
      makeDeps("gated"),
      "/api/console/chat",
    );
    expect(res1?.status).toBe(200);
    await Bun.sleep(20);
    const store = new ChatsStore(dir);
    const chatId = store.load().chats[0]?.id as string;
    const stopRes = await handleConsoleChatRoute(
      new Request(`http://localhost/api/console/chat/stop?chat_id=${chatId}`, {
        method: "POST",
      }),
      makeDeps("gated"),
      "/api/console/chat/stop",
    );
    expect(await stopRes!.json()).toEqual({ stopped: true });
    gate();
    await res1!.text();
    expect(hub.isRunning(chatId)).toBe(false);
  });

  test("empty input without reconnect is 400", async () => {
    const res = await handleConsoleChatRoute(
      chatRequest({ ...baseBody, input: [] }),
      makeDeps("fast"),
      "/api/console/chat",
    );
    expect(res?.status).toBe(400);
    expect(await res!.json()).toEqual({ detail: "Chat input is empty" });
  });
});
const send = (deps: ConsoleChatDeps) =>
  handleConsoleChatRoute(chatRequest(baseBody), deps, "/api/console/chat");

test("单个订阅者不会累积已唤醒的监听器", async () => {
  const r = hub.start("c");
  const s = hub.subscribe(r);
  for (let i = 0; i < 1000; i++) {
    const n = s.next();
    hub.emit(r, "x");
    await n;
  }
  const count = r.subscribers.size;
  hub.finish(r);
  expect(count).toBeLessThanOrEqual(1);
});

test("流在进行中异常退出必须有失败终态", async () => {
  const r = await send({
    ...makeDeps("fast"),
    streamQueryFor: () =>
      ({
        async *streamQuery() {
          yield { object: "response", status: "in_progress" };
          throw Error("fixture");
        },
      }) as unknown as WorkspaceStreamQuery,
  });
  expect(await r!.text()).toMatch(/"status":\s*"failed"/);
});

test("50 simultaneous first sends reserve one chat and one producer", async () => {
  const deps = makeDeps("gated");
  const responses = await Promise.all(
    Array.from({ length: 50 }, () => send(deps)),
  );
  gate();
  await Promise.all(responses.map((r) => r!.text()));
  expect(responses.filter((r) => r?.status === 200)).toHaveLength(1);
  expect(responses.filter((r) => r?.status === 409)).toHaveLength(49);
  expect(new ChatsStore(dir).load().chats).toHaveLength(1);
});
test("concurrent sessions retain independent completion times", async () => {
  const deps = makeDeps("fast");
  await Promise.all(
    Array.from({ length: 10 }, async (_, i) => {
      const response = await handleConsoleChatRoute(
        chatRequest({ ...baseBody, session_id: "chat-" + i }),
        deps,
        "/api/console/chat",
      );
      await response!.text();
    }),
  );
  const chats = new ChatsStore(dir).load().chats;
  expect(chats).toHaveLength(10);
  expect(chats.every((c) => c.last_finished_at)).toBe(true);
});
test("stop settles the subscriber before an uncooperative upstream resumes", async () => {
  const response = await send(makeDeps("gated"));
  const id = new ChatsStore(dir).load().chats[0]!.id;
  try {
    expect(hub.stop(id)).toBe(true);
    expect(await response!.text()).toMatch(/"status":\s*"cancelled"/);
    expect(hub.isRunning(id)).toBe(false);
  } finally {
    gate();
  }
});
test("disconnect removes a pending reader without stopping the producer", async () => {
  const run = hub.start("chat");
  const reader = hub.response(run).body!.getReader();
  const read = reader.read();
  await Bun.sleep(0);
  expect(run.subscribers.size).toBe(1);
  await reader.cancel();
  await read;
  expect(run.subscribers.size).toBe(0);
  expect(hub.isRunning("chat")).toBe(true);
  hub.finish(run);
});

test("materialized reconnect delimits buffered frames before live events", async () => {
  const run = hub.start("c");
  hub.emit(run, "prefix");
  const reconnect = hub.response(run, true);
  hub.emit(run, "tail");
  hub.finish(run);
  expect(await reconnect.text()).toBe(
    'prefixdata: {"type": "replay_end"}\n\ntail',
  );
});
test("overflow requests a history refresh while an up-to-date reader continues", async () => {
  const limited = new ConsoleRunHub(6);
  const run = limited.start("c");
  const live = limited.subscribe(run);
  limited.emit(run, "first");
  expect((await live.next()).value).toBe("first");
  limited.emit(run, "second");
  expect((await live.next()).value).toBe("second");
  expect(await limited.response(run, true).text()).toBe(
    'data: {"type": "replay_end"}\n\ndata: {"type": "reconnect_required"}\n\n',
  );
  limited.finish(run);
});

describe("conversation titles", () => {
  test("disables reasoning and keeps a generous cap for title calls", async () => {
    const record = {
      id: "test",
      discovered_models: [
        {
          id: "reasoning-model",
          thinking_control: {
            kind: "effort",
            efforts: ["low", "high"],
            supports_off: true,
            wire: "compat_effort",
          },
        },
      ],
    };
    const seen: { req?: { maxTokens?: number; thinking?: unknown } } = {};
    const generateTitle = createTitleGenerator(
      {
        loadActiveModel: () => ({
          provider_id: "test",
          model: "reasoning-model",
        }),
        getById: () => record as never,
      },
      async (_preset, _key, req) => {
        seen.req = req;
        return {
          text: JSON.stringify({ title: "标题" }),
          toolCalls: [],
        };
      },
    );
    const chat = {
      meta: {},
    } as Parameters<typeof generateTitle>[1];
    expect(await generateTitle(dir, chat, "你好世界", true)).toBe("标题");
    expect(seen.req?.maxTokens).toBe(1024);
    expect((seen.req?.thinking as { level?: string } | undefined)?.level).toBe(
      "off",
    );
  });

  test("publishes the title before a slow reply, including when a provider drops system instructions", async () => {
    const store = new ChatsStore(dir);
    const input = "请排查首页打开很慢的原因。".repeat(12);
    const generateTitle = createTitleGenerator(
      {
        loadActiveModel: () => ({ provider_id: "test", model: "test" }),
        getById: (id) => ({ id }),
      },
      async (_preset, _key, req) => {
        const block = req.messages[0]?.content[0];
        expect(block?.type === "text" && block.text).toContain(
          'Output only {"title"',
        );
        expect(block?.type === "text" && block.text).toContain(input);
        return {
          text: JSON.stringify({ title: "排查首页加载缓慢" }),
          toolCalls: [],
        };
      },
    );
    const response = await handleConsoleChatRoute(
      chatRequest({
        ...baseBody,
        input: [{ role: "user", content: [{ type: "text", text: input }] }],
      }),
      { ...makeDeps("gated"), generateTitle },
      "/api/console/chat",
    );
    const reader = response!.body!.getReader();
    try {
      const decoder = new TextDecoder();
      let frames = "";
      while (!frames.includes(": chat-title-updated")) {
        const { done, value } = await reader.read();
        if (done) throw Error("No title notification");
        frames += decoder.decode(value);
      }
      const chat = store.load().chats[0]!;
      expect(chat.name).toBe("排查首页加载缓慢");
      expect(chat.last_finished_at).toBeNull();
      expect(chat.meta.console_placeholder_name).toBeUndefined();
    } finally {
      gate();
      while (!(await reader.read()).done) continue;
    }
  });
  test("rejects a provider answer and keeps a short placeholder for history", async () => {
    const input = "请帮我检查这个问题。".repeat(15);
    const generateTitle = createTitleGenerator(
      {
        loadActiveModel: () => ({ provider_id: "test", model: "test" }),
        getById: (id) => ({ id }),
      },
      async () => ({ text: "这可能是网络问题。", toolCalls: [] }),
    );
    const response = await handleConsoleChatRoute(
      chatRequest({ ...baseBody, input: [{ role: "user", content: [input] }] }),
      { ...makeDeps("fast"), generateTitle },
      "/api/console/chat",
    );
    await response!.text();
    const store = new ChatsStore(dir);
    const chat = store.load().chats[0]!;
    expect(chat.name).toBe(input.slice(0, 59) + "…");
    expect(
      await titleChat(store, chat.id, async (_ws, _chat, text) => {
        expect(text).toBe(input);
        return "分析网络异常原因";
      }),
    ).toBe(true);
  });
  async function send(deps: ConsoleChatDeps) {
    const response = await handleConsoleChatRoute(
      chatRequest(baseBody),
      deps,
      "/api/console/chat",
    );
    await response!.text();
    return new ChatsStore(dir).load().chats[0]!;
  }
  test("starts before completion and does not hold the stream open or overwrite manual edits", async () => {
    let calls = 0;
    const result = Promise.withResolvers<string>();
    const deps = {
      ...makeDeps("gated"),
      generateTitle: async () => {
        calls++;
        return result.promise;
      },
    };
    const stream = await handleConsoleChatRoute(
      chatRequest(baseBody),
      deps,
      "/api/console/chat",
    );
    expect(calls).toBe(1);
    gate();
    await stream!.text();
    const chat = new ChatsStore(dir).load().chats[0]!;
    expect(calls).toBe(1);
    const store = new ChatsStore(dir);
    expect(await titleChat(store, chat.id, deps.generateTitle)).toBe(false);
    const path = "/api/chats/" + chat.id;
    const renamed = await handleChatsRoute(
      new Request("http://localhost" + path, {
        method: "PUT",
        body: JSON.stringify({ name: "hi there edited" }),
      }),
      deps,
      path,
    );
    expect(renamed?.status).toBe(200);
    result.resolve("automatic");
    expect((await send(deps)).name).toBe("hi there edited");
    expect(calls).toBe(1);
  });
  test("backfills legacy placeholders once and skips invalid output", async () => {
    const chat = await send(makeDeps("fast"));
    const store = new ChatsStore(dir);
    await store.updateExisting(chat.id, (current) => {
      current.meta.console_placeholder_name = "hi";
    });
    await expect(
      titleChat(store, chat.id, async () => "bad\nreply"),
    ).rejects.toThrow("invalid_title");
    const path = "/api/chats/actions/auto-title";
    const request = async (post = false) => {
      const response = await handleChatsRoute(
        new Request(
          "http://localhost" + path,
          post
            ? { method: "POST", body: JSON.stringify({ chat_id: chat.id }) }
            : {},
        ),
        {
          workingDir: dir,
          generateTitle: async (_dir, _chat, text, manual) => {
            expect(manual).toBe(true);
            expect(text).toBe("hi there");
            return "“问候交流”";
          },
        },
        path,
      );
      return response!.json();
    };
    expect(await request()).toEqual([chat.id]);
    expect(await request(true)).toEqual({ updated: true });
    expect(store.getChat(chat.id)?.name).toBe("问候交流");
    expect(await request()).toEqual([]);
    expect(await request(true)).toEqual({ updated: false });
  });
  test("uses session model, respects disabled config and retains original title on timeout", async () => {
    const chat = await send(makeDeps("fast"));
    const store = new ChatsStore(dir);
    await store.updateExisting(chat.id, (c) => {
      c.meta.runtime_context = {
        model: { provider_id: "custom", model: "selected" },
      };
    });
    let calls = 0;
    const generate = createTitleGenerator(
      { loadActiveModel: () => null, getById: (id) => ({ id }) },
      async (_preset, _key, req, _fetch, signal) => {
        calls++;
        expect(req.model).toBe("selected");
        if (calls === 1)
          await new Promise((_, reject) =>
            signal!.addEventListener("abort", () => reject(signal!.reason)),
          );
        return { text: JSON.stringify({ title: "日常问候" }), toolCalls: [] };
      },
    );
    const configure = (enabled: boolean) =>
      writeFileSync(
        join(dir, "agent.json"),
        JSON.stringify({
          running: { auto_title_config: { enabled, timeout_seconds: 0.01 } },
        }),
      );
    configure(false);
    expect(await titleChat(store, chat.id, generate, "hi there")).toBe(false);
    expect(calls).toBe(0);
    configure(true);
    expect(await titleChat(store, chat.id, generate, "hi there")).toBe(false);
    expect(store.getChat(chat.id)?.name).toBe("hi there");
    expect(await titleChat(store, chat.id, generate, "hi there")).toBe(true);
    expect(store.getChat(chat.id)?.name).toBe("日常问候");
  });
});
