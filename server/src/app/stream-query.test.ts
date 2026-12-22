import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TranscriptCatalog } from "../chats/transcript-catalog.ts";
import type { StoredProvider } from "../providers/store.ts";
import { AgentBuilder, type BuilderModelSource } from "../runtime/builder.ts";
import { HookRegistry } from "../runtime/hooks.ts";
import {
  SessionLoadHook,
  SessionSaveHook,
  transcriptSessionStateLoader,
} from "../runtime/session-hooks.ts";
import {
  SteerRegistry,
  WorkspaceStreamQuery,
  createSteerHolder,
  steerScopeKey,
} from "./stream-query.ts";
import { SlashCommandRegistry } from "../runtime/slash-command-registry.ts";
import { ControlCommandRegistry } from "../runtime/commands/control/registry.ts";
import { StopCommandHandler } from "../runtime/commands/control/stop-handler.ts";
import { collectControlCommandSpecs } from "../runtime/builtin-commands.ts";

const textSse = [
  'data: {"choices":[{"delta":{"content":"hello from model"}}]}',
  "data: [DONE]",
  "",
].join("\n\n");

let dir: string;
let catalog: TranscriptCatalog;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-streamq-"));
  catalog = new TranscriptCatalog(dir);
});

afterEach(() => {
  catalog.close();
  rmSync(dir, { recursive: true, force: true });
});

function fakeSource(): BuilderModelSource {
  const rec: StoredProvider = {
    id: "openai",
    name: "OpenAI",
    base_url: "https://api.openai.com/v1",
    api_key: "sk-test",
    chat_model: "OpenAIChatModel",
    generate_kwargs: {},
  };
  return {
    loadAll: () => [rec],
    loadActiveModel: () => ({ provider_id: "openai", model: "gpt-4o-mini" }),
  };
}

function makeQuery(
  captured: Array<Record<string, unknown>>,
  registry: SteerRegistry,
  duringTurn: Array<boolean>,
  extras: {
    slashCommands?: ConstructorParameters<
      typeof WorkspaceStreamQuery
    >[0]["slashCommands"];
    workspaceFor?: ConstructorParameters<
      typeof WorkspaceStreamQuery
    >[0]["workspaceFor"];
  } = {},
): WorkspaceStreamQuery {
  const holder = createSteerHolder();
  const hooks = new HookRegistry();
  hooks.register(
    new SessionLoadHook({ loader: transcriptSessionStateLoader(catalog) }),
  );
  hooks.register(new SessionSaveHook({}));
  const fetchFn = (async (_url: unknown, init?: { body?: string }) => {
    const body = JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
    captured.push(body);
    duringTurn.push(
      registry.forIdentity({
        agentId: "default",
        sessionId: "sess-1",
        userId: "u1",
        channel: "console",
      }) !== null,
    );
    return new Response(textSse, {
      headers: { "content-type": "text/event-stream" },
    });
  }) as unknown as typeof fetch;
  const builder = new AgentBuilder({
    modelSource: fakeSource(),
    workingDir: dir,
    fetchFn,
    steerControl: () => holder.current,
  });
  return new WorkspaceStreamQuery({
    agentId: "default",
    workspaceDir: dir,
    catalog,
    hooks,
    builder,
    steerHolder: holder,
    steerRegistry: registry,
    ...extras,
  });
}

function userRequest(text: string, msgId: string) {
  return {
    session_id: "sess-1",
    user_id: "u1",
    channel: "console",
    input: [
      {
        id: msgId,
        role: "user",
        content: [{ type: "text", text }],
      },
    ],
    request_context: {},
  };
}

describe("WorkspaceStreamQuery", () => {
  test("scope key matches chats-routes python-repr tuple format", () => {
    expect(steerScopeKey("default", "s1", "u1", "console")).toBe(
      "default:('s1', 'u1', 'console')",
    );
    expect(steerScopeKey("default", "s'1", "u1", "console")).toBe(
      "default:(\"s'1\", 'u1', 'console')",
    );
  });

  test("console turn streams, records transcript, registers steer during turn, restores context next turn", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const duringTurn: boolean[] = [];
    const registry = new SteerRegistry();
    const query = makeQuery(captured, registry, duringTurn);

    const items: unknown[] = [];
    for await (const item of query.streamQuery(
      userRequest("first question", "msg-1"),
    )) {
      items.push(item);
    }
    const terminal = items.at(-1) as Record<string, unknown>;
    expect(terminal["object"]).toBe("response");
    expect(terminal["status"]).toBe("completed");
    expect(duringTurn).toEqual([true]);
    expect(
      registry.forIdentity({
        agentId: "default",
        sessionId: "sess-1",
        userId: "u1",
        channel: "console",
      }),
    ).toBeNull();
    expect(query.isRunning("sess-1")).toBe(false);
    expect(
      catalog.hasSession({
        session_id: "sess-1",
        user_id: "u1",
        channel: "console",
      }),
    ).toBe(true);

    // Second turn: session_state restored from transcript runtime
    // snapshot, so the model request carries the first turn.
    for await (const _item of query.streamQuery(
      userRequest("second question", "msg-2"),
    )) {
      void _item;
    }
    expect(captured.length).toBeGreaterThanOrEqual(2);
    const secondMessages = JSON.stringify(captured[1]?.["messages"] ?? []);
    expect(secondMessages).toContain("first question");
    expect(secondMessages).toContain("hello from model");
    expect(secondMessages).toContain("second question");
  });

  test("non-console channel does not register steer control", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const duringTurn: boolean[] = [];
    const registry = new SteerRegistry();
    const query = makeQuery(captured, registry, duringTurn);
    const req = userRequest("hi", "msg-1");
    req.channel = "telegram";
    for await (const _item of query.streamQuery(req)) {
      void _item;
    }
    expect(duringTurn).toEqual([false]);
  });

  test("builder failure surfaces ConfigurationException and settles failed", async () => {
    const holder = createSteerHolder();
    const hooks = new HookRegistry();
    hooks.register(
      new SessionLoadHook({ loader: transcriptSessionStateLoader(catalog) }),
    );
    hooks.register(new SessionSaveHook({}));
    const builder = new AgentBuilder({
      modelSource: { loadAll: () => [], loadActiveModel: () => null },
      workingDir: dir,
      steerControl: () => holder.current,
    });
    const query = new WorkspaceStreamQuery({
      agentId: "default",
      workspaceDir: dir,
      catalog,
      hooks,
      builder,
      steerHolder: holder,
    });
    const items: unknown[] = [];
    let caught: unknown = null;
    try {
      for await (const item of query.streamQuery(userRequest("hi", "msg-1"))) {
        items.push(item);
      }
    } catch (err) {
      caught = err;
    }
    expect(caught).not.toBeNull();
    expect(query.isRunning("sess-1")).toBe(false);
  });

  test("slash /stop dispatches through control handler without building agent", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const duringTurn: boolean[] = [];
    const registry = new SteerRegistry();
    const control = new ControlCommandRegistry();
    control.registerCommand(new StopCommandHandler());
    const slash = new SlashCommandRegistry();
    for (const spec of collectControlCommandSpecs(control)) {
      slash.register(spec);
    }
    const query = makeQuery(captured, registry, duringTurn, {
      slashCommands: slash,
      workspaceFor: () => ({
        workspaceDir: dir,
        chatManager: {
          getChatIdBySession: async () => null,
          setShellBackend: async () => true,
          getChat: async () => null,
        },
        taskTracker: { requestStop: async () => false },
        channelManager: {
          clearQueue: async () => 0,
          getChannel: async () => ({ channel: "console" }),
        },
      }),
    });
    const items: unknown[] = [];
    for await (const item of query.streamQuery(userRequest("/stop", "msg-1"))) {
      items.push(item);
    }
    expect(JSON.stringify(items)).toContain("No Active Task");
    expect(captured).toEqual([]);
  });
});
