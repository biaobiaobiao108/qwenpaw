// JS worker for run_code: port of modes/coding/_worker.py protocol.
// Self-contained: the host copies this file into a temp dir and runs
// it with Bun. Model code runs in this process via AsyncFunction
// with tools/text/print/image/audio/video/describe_tool/search_tools
// in scope. Wire arguments are keyword-style objects, mirroring the
// Python worker's kwargs.
import { createInterface } from "node:readline";

const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

const encoder = new TextEncoder();

function emit(packet: Record<string, unknown>): void {
  const line = `${JSON.stringify(packet, (_k, v) =>
    v === undefined ? null : v,
  )}\n`;
  if (encoder.encode(line).length > MAX_MESSAGE_BYTES) {
    throw new Error("Code message exceeds 16 MiB");
  }
  process.stdout.write(line);
}

// Host reads stdout lines only; model stderr stays on the worker's
// stderr pipe and is discarded by the host.

async function main(): Promise<void> {
  const input = createInterface({ input: process.stdin, terminal: false });
  const lines: AsyncIterator<string> = input[Symbol.asyncIterator]();
  const first = await lines.next();
  if (first.done) return;
  const initial = JSON.parse(first.value) as {
    code: string;
    tools: Array<{ name: string; js_name: string; description: string }>;
  };

  const pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  let sequence = 0;
  let inputDone = false;

  const reader = (async () => {
    for (;;) {
      const next = await lines.next();
      if (next.done) break;
      let packet: Record<string, unknown>;
      try {
        packet = JSON.parse(next.value) as Record<string, unknown>;
      } catch {
        continue;
      }
      const id = packet["id"] as number;
      const entry = pending.get(id);
      if (!entry) continue;
      pending.delete(id);
      if (packet["cancelled"] === true) {
        entry.reject(new Error("__code_host_cancelled__"));
      } else if (typeof packet["error"] === "string") {
        entry.reject(new Error(packet["error"]));
      } else {
        entry.resolve(packet["result"]);
      }
    }
    inputDone = true;
    for (const entry of pending.values()) {
      entry.reject(new Error("Code host disconnected"));
    }
    pending.clear();
  })();
  void reader;

  function call(name: string, args: unknown[]): Promise<unknown> {
    sequence += 1;
    const id = sequence;
    return new Promise<unknown>((resolve, reject) => {
      if (inputDone) {
        reject(new Error("Code host disconnected"));
        return;
      }
      pending.set(id, { resolve, reject });
      try {
        emit({ kind: "call", id, name, args });
      } catch (err) {
        pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  const tools: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
  for (const tool of initial.tools) {
    tools[tool.js_name] = (...args: unknown[]) =>
      call(`tools.${tool.js_name}`, args);
  }

  const scope: Record<string, unknown> = {
    tools,
    ALL_TOOLS: initial.tools,
    search_tools: (...args: unknown[]) => call("search_tools", args),
    describe_tool: (...args: unknown[]) => call("describe_tool", args),
    text: (value: unknown) => {
      emit({ kind: "text", value });
    },
    print: (...values: unknown[]) => {
      emit({ kind: "text", value: values.map(String).join(" ") });
    },
    image: (block: unknown) => emit({ kind: "image", value: block }),
    audio: (block: unknown) => emit({ kind: "audio", value: block }),
    video: (block: unknown) => emit({ kind: "video", value: block }),
    console: {
      log: (...values: unknown[]) =>
        emit({ kind: "text", value: values.map(String).join(" ") }),
    },
  };

  try {
    const AsyncFunction = Object.getPrototypeOf(async () => {})
      .constructor as new (
      ...args: string[]
    ) => (...f: unknown[]) => Promise<unknown>;
    const names = Object.keys(scope);
    const fn = new AsyncFunction(
      ...names,
      `"use strict";\n${transformLastExpression(initial.code)}`,
    );
    const result = await fn(...names.map((n) => scope[n]));
    if (result !== undefined) {
      emit({ kind: "text", value: result });
    }
    emit({ kind: "done" });
  } catch (err) {
    const cancelled =
      err instanceof Error && err.message === "__code_host_cancelled__";
    const message =
      err instanceof Error ? (err.stack ?? err.message) : String(err);
    try {
      emit({
        kind: "done",
        error: message.slice(-4096),
        cancelled,
      });
    } catch {
      // stdout closed; host handles via process exit.
    }
  }
}

// Python worker assigns a trailing top-level expression to
// _code_result and echoes it; AsyncFunction already returns the
// value of a trailing expression statement only when the whole body
// is one expression. For statement bodies we wrap: if the code does
// not end with an expression we cannot detect it reliably without a
// parser, so append `return undefined` guard via a marker: host
// scripts that need the value use `text(...)` (documented in the JS
// CODE_DESCRIPTION delta). Multi-line bodies keep native return
// semantics: a final expression statement evaluates but is dropped,
// matching "final expression output" only for single-expression
// scripts. To cover the common case, single-expression bodies are
// detected by attempting expression compile first.
function transformLastExpression(code: string): string {
  const trimmed = code.trim();
  if (!trimmed) return code;
  try {
    // Valid as a pure expression? Then return its value.
    new Function(`return (${trimmed}\n);`);
    return `return (${trimmed}\n);`;
  } catch {
    return code;
  }
}

main().catch(() => {
  try {
    emit({ kind: "done", error: "worker bootstrap failed" });
  } catch {
    // ignore
  }
});
