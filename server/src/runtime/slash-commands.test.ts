// Ported subsets of the Python slash-registry/daemon tests.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HookContext } from "./hooks.ts";
import { SlashCommandRegistry } from "./slash-command-registry.ts";
import { collectDaemonCommandSpecs } from "./builtin-commands.ts";
import {
  getLastLines,
  handleDaemonCommand,
  parseDaemonQuery,
  runDaemonRestart,
  runDaemonStatus,
} from "./commands/daemon.ts";
import { msgText } from "../agentscope/message.ts";

function ctx(workspace: unknown = null): HookContext {
  return new HookContext({
    request: {},
    sessionId: "s1",
    agentId: "agent-A",
    rootSessionId: "s1",
    rootAgentId: "agent-A",
    workspace,
  });
}

describe("SlashCommandRegistry", () => {
  test("resolve is case-insensitive, args verbatim after first space", async () => {
    const reg = new SlashCommandRegistry();
    reg.register({
      name: "Echo",
      aliases: ["e"],
      helpText: "echo things",
      handler: async (_c, args) => {
        void _c;
        return {
          id: "1",
          role: "assistant",
          content: [{ type: "text", text: args }],
        };
      },
    });
    expect(reg.resolve("  /ECHO   hi  there ")).toEqual([
      expect.objectContaining({ name: "Echo" }),
      "hi  there ",
    ]);
    expect(reg.resolve("/e x")?.[0].name).toBe("Echo");
    expect(reg.resolve("echo x")).toBe(null);
    expect(reg.resolve("/")).toBe(null);
    expect(reg.resolve("")).toBe(null);
    const msg = await reg.dispatch("/echo hi", ctx());
    expect(msg && msgText(msg)).toBe("hi");
  });

  test("duplicate and empty names rejected; fallback single", async () => {
    const reg = new SlashCommandRegistry();
    const spec = { name: "x", handler: async () => null };
    reg.register(spec);
    expect(() =>
      reg.register({ name: "X", handler: async () => null }),
    ).toThrow();
    expect(() =>
      reg.register({ name: "", handler: async () => null }),
    ).toThrow();
    expect(() =>
      reg.register({ name: "y", aliases: ["y"], handler: async () => null }),
    ).toThrow();
    reg.registerFallback(async (raw) => ({
      id: "f",
      role: "assistant",
      content: [{ type: "text", text: `fb:${raw}` }],
    }));
    expect(() => reg.registerFallback(async () => null)).toThrow(
      /already registered/,
    );
    const msg = await reg.dispatch("/unknown arg", ctx());
    expect(msg && msgText(msg)).toBe("fb:/unknown arg");
    expect(await reg.dispatch("plain", ctx())).toBe(null);
  });

  test("unregister by spec identity removes aliases", () => {
    const reg = new SlashCommandRegistry();
    const spec = { name: "gone", aliases: ["g"], handler: async () => null };
    reg.register(spec);
    expect(
      reg.unregister("gone", { name: "gone", handler: spec.handler }),
    ).toBe(false);
    expect(reg.unregister("G", spec)).toBe(true);
    expect(reg.names()).toEqual([]);
  });

  test("advertisable dedupes aliases and applies exclusions", () => {
    const reg = new SlashCommandRegistry();
    reg.register({
      name: "help",
      aliases: ["h"],
      helpText: "show help",
      handler: async () => null,
    });
    reg.register({ name: "quiet", handler: async () => null });
    reg.register({
      name: "daemonx",
      category: "daemon",
      helpText: "d",
      handler: async () => null,
    });
    expect(reg.advertisableCommands()).toEqual([
      ["help", "show help"],
      ["daemonx", "d"],
    ]);
    expect(
      reg.advertisableCommands({ excludeCategories: new Set(["daemon"]) }),
    ).toEqual([["help", "show help"]]);
    // Python excludes by entry name before the identity dedupe, so
    // the alias entry survives when the primary name is excluded.
    expect(
      reg.advertisableCommands({ excludeNames: new Set(["help"]) }),
    ).toEqual([
      ["h", "show help"],
      ["daemonx", "d"],
    ]);
  });
});

describe("daemon commands", () => {
  test("parseDaemonQuery forms", () => {
    expect(parseDaemonQuery("/daemon")).toEqual(["status", []]);
    expect(parseDaemonQuery("/daemon reload_config")).toEqual([
      "reload-config",
      [],
    ]);
    expect(parseDaemonQuery("/daemon bogus")).toBe(null);
    expect(parseDaemonQuery("/restart now")).toEqual(["restart", ["now"]]);
    expect(parseDaemonQuery("daemon status")).toBe(null);
    expect(parseDaemonQuery("")).toBe(null);
  });

  test("status/version/logs/restart texts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-daemon-"));
    writeFileSync(join(dir, "qwenpaw.log"), "l1\nl2\nl3\n");
    const base = {
      workingDir: dir,
      loadConfigFn: () => ({ running: { max_input_length: 4096 } }),
    };
    expect(runDaemonStatus(base)).toContain("Config loaded: yes");
    expect(runDaemonStatus(base)).toContain("Max input length: 4096");
    expect(runDaemonStatus(base)).toContain("Memory manager: not attached");
    expect(runDaemonStatus({ ...base, memoryManager: {} })).toContain(
      "Memory manager: running",
    );
    expect(
      runDaemonStatus({
        loadConfigFn: () => {
          throw new Error("bad cfg");
        },
      }),
    ).toContain("Config loaded: no (bad cfg)");

    const msg = await handleDaemonCommand("/daemon logs 2", base);
    expect(msgText(msg)).toContain("l2\nl3");
    const unknown = await handleDaemonCommand("/daemon nope", base);
    expect(msgText(unknown)).toBe("Unknown daemon command.");

    expect(await runDaemonRestart({})).toContain("Not running inside app");
    let reloaded = "";
    const restarted = await runDaemonRestart({
      agentId: "agent-A",
      manager: {
        scheduleReload: (id: string) => {
          reloaded = id;
        },
      },
    });
    expect(restarted).toContain("Restart scheduled");
    expect(reloaded).toBe("agent-A");
  });

  test("getLastLines bounds", () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-daemon-"));
    const p = join(dir, "x.log");
    writeFileSync(p, "a\nb\nc\n");
    expect(getLastLines(p, 2)).toBe("b\nc");
    expect(getLastLines(p)).toBe("a\nb\nc");
    expect(getLastLines(join(dir, "missing.log"))).toContain("not found");
    writeFileSync(p, "");
    expect(getLastLines(p)).toBe("(empty)");
  });

  test("daemon specs dispatch through registry", async () => {
    const reg = new SlashCommandRegistry();
    for (const spec of collectDaemonCommandSpecs({
      loadAgentConfig: () => ({ name: "Tester" }),
      loadConfigFnForAgent: () => () => ({}),
    }))
      reg.register(spec);
    expect(reg.names()).toContain("daemon");
    expect(reg.names()).toContain("reload_config");
    const status = await reg.dispatch("/status", ctx(null));
    expect(status && msgText(status)).toContain("Daemon Status");
    expect(status?.name).toBe("Tester");
    const bad = await reg.dispatch("/daemon bogus", ctx(null));
    expect(bad && msgText(bad)).toBe("Unknown daemon command.");
    const ver = await reg.dispatch("/daemon version", ctx(null));
    expect(ver && msgText(ver)).toContain("Daemon version");
  });
});
