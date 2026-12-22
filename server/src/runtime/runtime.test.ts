import { describe, expect, test } from "bun:test";
import {
  ConfigurationRequiredError,
  Runtime,
  cancellationReason,
  runtimeCancelMessage,
} from "./runtime.ts";
import {
  HookAction,
  HookBase,
  HookContext,
  HookRegistry,
  continueResult,
  type HookResult,
} from "./hooks.ts";
import { Phase } from "./phases.ts";
import { textMsg } from "../agentscope/message.ts";
import { SlashCommandRegistry } from "./slash-command-registry.ts";

class RecordingHook extends HookBase {
  private readonly calls: string[];
  private readonly result: HookResult | undefined;
  private readonly onRun: ((ctx: HookContext) => void) | undefined;
  constructor(
    phase: Phase,
    name: string,
    calls: string[],
    result?: HookResult,
    onRun?: (ctx: HookContext) => void,
  ) {
    super({ phase, name });
    this.calls = calls;
    this.result = result;
    this.onRun = onRun;
  }
  override async run(ctx: HookContext): Promise<HookResult> {
    this.calls.push(this.name);
    this.onRun?.(ctx);
    return this.result ?? continueResult();
  }
}

function fakeAgent(received: unknown[][] = []) {
  const state = { closed: false };
  const agent = {
    state: { context: [] as unknown[] },
    model: null,
    closeCount: 0,
    stateDict: () => ({ state: { context: [] } }),
    replyStream: async function* (msgs: unknown[]) {
      received.push([...msgs]);
      yield { type: "REPLY_START", reply_id: "reply-1" };
      yield { type: "TEXT_BLOCK_START", block_id: "b1" };
      yield {
        type: "TEXT_BLOCK_DELTA",
        block_id: "b1",
        delta: "hello from agent",
      };
      yield { type: "TEXT_BLOCK_END", block_id: "b1" };
      yield { type: "REPLY_END", reply_id: "reply-1" };
    },
  };
  return { agent, state };
}

async function collect(gen: AsyncGenerator<unknown>): Promise<unknown[]> {
  const out: unknown[] = [];
  // Envelope reuses mutable event objects across yields; snapshot here.
  for await (const ev of gen) out.push(structuredClone(ev));
  return out;
}

function objects(events: unknown[]): string[] {
  return events.map((e) =>
    e !== null && typeof e === "object"
      ? String((e as Record<string, unknown>)["object"] ?? "?")
      : "?",
  );
}

describe("Runtime lifecycle", () => {
  test("normal run builds agent, executes and finalizes", async () => {
    const calls: string[] = [];
    const hooks = new HookRegistry();
    hooks.register(new RecordingHook(Phase.PostResponse, "post", calls));
    hooks.register(new RecordingHook(Phase.Finally, "finally", calls));
    const received: unknown[][] = [];
    const { agent } = fakeAgent(received);
    let closed = 0;
    const runtime = new Runtime({
      hooks,
      buildAgent: async () => ({
        ...agent,
        close: async () => {
          closed++;
        },
      }),
    });
    const events = await collect(
      runtime.run({
        session_id: "s1",
        user_id: "u1",
        channel: "console",
        input: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    );
    expect(objects(events)).toContain("response");
    expect(events[0]).toMatchObject({ object: "response", status: "created" });
    expect(objects(events)).toContain("message");
    expect(received.length).toBe(1);
    expect(calls).toEqual(["post", "finally"]);
    expect(closed).toBe(1);
    const last = events[events.length - 1] as Record<string, unknown>;
    expect(last["object"]).toBe("response");
    expect(last["status"]).toBe("completed");
  });

  test("PRE_DISPATCH short-circuit skips build", async () => {
    const hooks = new HookRegistry();
    hooks.register(
      new RecordingHook(Phase.PreDispatch, "pre", [], {
        action: HookAction.ShortCircuit,
        payload: textMsg("assistant", "short"),
      }),
    );
    let built = false;
    const runtime = new Runtime({
      hooks,
      buildAgent: async () => {
        built = true;
        throw new Error("must not build");
      },
    });
    const events = await collect(
      runtime.run({
        session_id: "s1",
        input: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    );
    expect(built).toBe(false);
    const texts = events
      .filter(
        (e) =>
          e !== null &&
          typeof e === "object" &&
          (e as Record<string, unknown>)["type"] === "text",
      )
      .map((e) => (e as Record<string, unknown>)["text"]);
    expect(texts).toContain("short");
  });

  test("slash command dispatch skips agent", async () => {
    const registry = new SlashCommandRegistry();
    registry.register({
      name: "hi",
      description: "hi",
      aliases: [],
      priority: 1,
      helpText: "",
      handler: async () => textMsg("assistant", "slash says hi"),
    } as never);
    const runtime = new Runtime({
      hooks: new HookRegistry(),
      slashCommands: registry,
      buildAgent: async () => {
        throw new Error("must not build");
      },
    });
    const events = await collect(
      runtime.run({
        session_id: "s1",
        input: [{ role: "user", content: [{ type: "text", text: "/hi" }] }],
      }),
    );
    const texts = events
      .filter(
        (e) =>
          e !== null &&
          typeof e === "object" &&
          (e as Record<string, unknown>)["type"] === "text",
      )
      .map((e) => (e as Record<string, unknown>)["text"]);
    expect(texts).toContain("slash says hi");
  });

  test("context injections prepend a system hint", async () => {
    const hooks = new HookRegistry();
    hooks.register(
      new RecordingHook(Phase.PreExecute, "inject", [], undefined, (ctx) => {
        ctx.injectContext("dynamic hint", { priority: 1 });
      }),
    );
    const received: unknown[][] = [];
    const { agent } = fakeAgent(received);
    const runtime = new Runtime({
      hooks,
      buildAgent: async () => agent,
    });
    await collect(
      runtime.run({
        session_id: "s1",
        input: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    );
    const first = received[0]![0] as Record<string, unknown>;
    expect(first["name"]).toBe("system");
    expect(JSON.stringify(first["content"])).toContain("dynamic hint");
  });

  test("agent error yields error envelope and rethrows", async () => {
    const runtime = new Runtime({
      hooks: new HookRegistry(),
      buildAgent: async () => ({
        stateDict: () => ({}),
        replyStream: () => {
          throw new Error("model down");
        },
      }),
    });
    const events: unknown[] = [];
    let caught: unknown;
    try {
      for await (const ev of runtime.run({
        session_id: "s1",
        input: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }))
        events.push(ev);
    } catch (exc) {
      caught = exc;
    }
    expect(caught).toBeInstanceOf(Error);
    const statuses = events.map((e) =>
      e !== null && typeof e === "object"
        ? String((e as Record<string, unknown>)["status"] ?? "")
        : "",
    );
    expect(statuses).toContain("failed");
  });

  test("configuration error yields coded envelope and rethrows", async () => {
    const runtime = new Runtime({
      hooks: new HookRegistry(),
      buildAgent: async () => {
        throw new ConfigurationRequiredError("pick a model", "NO_MODEL");
      },
    });
    const events: unknown[] = [];
    let caught: unknown;
    try {
      for await (const ev of runtime.run({
        session_id: "s1",
        input: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }))
        events.push(ev);
    } catch (exc) {
      caught = exc;
    }
    expect(caught).toBeInstanceOf(ConfigurationRequiredError);
    const serialized = JSON.stringify(events);
    expect(serialized).toContain("NO_MODEL");
  });

  test("abort during execution cancels envelope and saves state", async () => {
    const saved: Array<Record<string, unknown>> = [];
    const runtime = new Runtime({
      hooks: new HookRegistry(),
      sessionSaver: async (args) => {
        saved.push(args as unknown as Record<string, unknown>);
      },
      buildAgent: async () => ({
        stateDict: () => ({ state: { context: [] } }),
        replyStream: () => {
          const err = new Error("cancelled");
          err.name = "AbortError";
          (err as Error & { reason?: string }).reason = "user";
          throw err;
        },
      }),
    });
    const events: unknown[] = [];
    let caught: unknown;
    try {
      for await (const ev of runtime.run({
        session_id: "s1",
        user_id: "u1",
        channel: "console",
        input: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }))
        events.push(ev);
    } catch (exc) {
      caught = exc;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(saved.length).toBe(1);
    expect(saved[0]!["sessionId"]).toBe("s1");
    const statuses = events.map((e) =>
      e !== null && typeof e === "object"
        ? String((e as Record<string, unknown>)["status"] ?? "")
        : "",
    );
    expect(statuses).toContain("cancelled");
  });

  test("early consumer close closes agent and runs FINALLY hooks", async () => {
    const calls: string[] = [];
    const hooks = new HookRegistry();
    hooks.register(new RecordingHook(Phase.Finally, "finally", calls));
    let closed = 0;
    const runtime = new Runtime({
      hooks,
      buildAgent: async () => ({
        close: async () => {
          closed++;
        },
        replyStream: async function* () {
          yield { type: "REPLY_START", reply_id: "r1" };
          yield { type: "TEXT_BLOCK_START", block_id: "b1" };
          yield { type: "TEXT_BLOCK_DELTA", block_id: "b1", delta: "one" };
          yield { type: "TEXT_BLOCK_END", block_id: "b1" };
          yield { type: "REPLY_END", reply_id: "r1" };
          yield { type: "REPLY_START", reply_id: "r2" };
        },
      }),
    });
    const gen = runtime.run({
      session_id: "s1",
      input: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    });
    for await (const _ev of gen) {
      void _ev;
      break;
    }
    expect(closed).toBe(1);
    expect(calls).toEqual(["finally"]);
  });

  test("normalizeRequest fills session and user defaults", () => {
    const runtime = new Runtime({
      hooks: new HookRegistry(),
      buildAgent: async () => {
        throw new Error("unused");
      },
    });
    const req = runtime.normalizeRequest({ input: [] });
    expect(req.session_id).toMatch(/^[0-9a-f]{32}$/);
    expect(req.user_id).toBe(req.session_id);
    const unknownActor = runtime.normalizeRequest({
      session_id: "sx",
      user_id: "",
      _channel_actor_unknown: true,
      input: [],
    });
    expect(unknownActor.user_id).toBe("");
  });

  test("cancellation reason vocabulary", () => {
    const err = new Error("x");
    err.name = "AbortError";
    (err as Error & { reason?: string }).reason = "timeout";
    expect(cancellationReason(err)).toBe("timeout");
    (err as Error & { reason?: string }).reason = "bogus";
    expect(cancellationReason(err)).toBeNull();
    expect(runtimeCancelMessage("user")).toBe(
      "<system-reminder>The tool call was cancelled by the user.</system-reminder>",
    );
    expect(runtimeCancelMessage(null)).toBe(
      "<system-reminder>The tool call was interrupted before completion.</system-reminder>",
    );
  });
});
