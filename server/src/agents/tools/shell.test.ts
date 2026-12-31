import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolResultError, type ToolContext } from "../../agentscope/toolkit.ts";
import {
  collapseEmbeddedNewlines,
  ensureUserBinsOnPath,
  executeShellCommandTool,
  isDangerousSelfKill,
  resolveShellCommandTimeout,
  smartDecode,
} from "./shell.ts";
import { parseShellMemoryLimit } from "../../utils/shell-resources.ts";

let dir: string;
let ctx: ToolContext;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-shell-"));
  ctx = { workspaceDir: dir, projectDirs: [dir] };
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("helpers (Python semantics)", () => {
  test("dangerous self-kill detection", () => {
    expect(isDangerousSelfKill(`kill -9 ${process.pid}`)).toBe(true);
    expect(isDangerousSelfKill("kill -9 $$")).toBe(true);
    expect(isDangerousSelfKill("kill python")).toBe(true);
    expect(isDangerousSelfKill(`echo "do not kill python"`)).toBe(false);
    expect(isDangerousSelfKill("ls -la")).toBe(false);
    expect(isDangerousSelfKill("kill -9 999999")).toBe(false);
  });

  test("self-kill detection covers every target and wrapper form", () => {
    const self = process.pid;
    expect(isDangerousSelfKill(`kill -TERM ${self} 111`)).toBe(true);
    expect(isDangerousSelfKill(`kill -TERM 111 ${self}`)).toBe(true);
    expect(isDangerousSelfKill(`sudo kill ${self}`)).toBe(true);
    expect(isDangerousSelfKill(`env A=1 kill ${self}`)).toBe(true);
    expect(isDangerousSelfKill(`command kill ${self}`)).toBe(true);
    expect(isDangerousSelfKill(`kill -TERM -${self}`)).toBe(true);
    expect(isDangerousSelfKill("kill -TERM -1")).toBe(true);
    expect(isDangerousSelfKill("killall python")).toBe(true);
    expect(isDangerousSelfKill("pkill -f qwenpaw")).toBe(true);
    expect(isDangerousSelfKill(`taskkill /PID ${self}`)).toBe(true);
    expect(isDangerousSelfKill(`Stop-Process -Id ${self}`)).toBe(true);
  });

  test("ordinary kills and unrelated pid mentions are not self-kills", () => {
    expect(isDangerousSelfKill("kill -TERM 999999")).toBe(false);
    expect(isDangerousSelfKill("kill -TERM -12345")).toBe(false);
    expect(isDangerousSelfKill("kill -1 12345")).toBe(false);
    expect(isDangerousSelfKill("echo $pid; kill 12345")).toBe(false);
    expect(isDangerousSelfKill("pkill -f canary")).toBe(false);
    expect(isDangerousSelfKill("kill -TERM $(cat /tmp/pid)")).toBe(false);
  });

  test("variable targets are resolved by value, not by variable name", () => {
    const self = process.pid;
    expect(isDangerousSelfKill(`v=${self}; kill -TERM "$v"`)).toBe(true);
    expect(isDangerousSelfKill(`t=$((${self}-1+1)); kill -TERM $t`)).toBe(true);
    expect(isDangerousSelfKill(`pid=999999; kill -0 "$pid"`)).toBe(false);
    expect(isDangerousSelfKill(`kill -0 "$pid"`)).toBe(false);
    expect(isDangerousSelfKill(`p=$$; kill -9 $p`)).toBe(true);
    expect(isDangerousSelfKill("kill -0 $$")).toBe(false);
    expect(isDangerousSelfKill("kill -0 $PPID")).toBe(true);
  });

  test("nested shells and eval bodies are checked recursively", () => {
    const self = process.pid;
    expect(isDangerousSelfKill(`sh -c 'kill -0 ${self}'`)).toBe(true);
    expect(isDangerousSelfKill(`eval "kill -0 ${self}"`)).toBe(true);
    expect(isDangerousSelfKill(`/bin/kill -0 ${self}`)).toBe(true);
    expect(isDangerousSelfKill(`v=${self} sh -c 'kill -TERM $v'`)).toBe(true);
    expect(isDangerousSelfKill("sh -c 'kill -TERM 999999'")).toBe(false);
  });

  test("smartDecode strips CR/LF ends", () => {
    expect(smartDecode(new TextEncoder().encode("hi\r\n"))).toBe("hi");
    expect(smartDecode(new TextEncoder().encode("\n\nhi\n"))).toBe("hi");
  });

  test("timeout resolution honors configured default at 60", () => {
    expect(resolveShellCommandTimeout(60, { shellCommandTimeout: 120 })).toBe(
      120,
    );
    expect(resolveShellCommandTimeout(5, { shellCommandTimeout: 120 })).toBe(5);
    expect(resolveShellCommandTimeout("abc", {})).toBe(60);
    expect(resolveShellCommandTimeout(60, {})).toBe(60);
  });

  test("posix line continuations collapse, plain newlines kept", () => {
    expect(collapseEmbeddedNewlines("echo a\\\nb")).toBe("echo ab");
    expect(collapseEmbeddedNewlines("echo a\necho b")).toBe("echo a\necho b");
  });

  test("ensureUserBinsOnPath prepends existing dirs once", () => {
    const env = ensureUserBinsOnPath({ PATH: "/usr/bin" }, join(dir, "home"));
    void env;
    const home2 = dir;
    const env2 = ensureUserBinsOnPath(
      { PATH: join(home2, ".local", "bin") },
      home2,
    );
    expect(env2.PATH).toBe(join(home2, ".local", "bin"));
  });

  test("parseShellMemoryLimit", () => {
    expect(parseShellMemoryLimit("auto")).toBeNull();
    expect(parseShellMemoryLimit("0")).toBe(0);
    expect(parseShellMemoryLimit("512")).toBe(512);
    expect(() => parseShellMemoryLimit("lots")).toThrow(
      "Use 0, auto, or a positive integer for the memory limit",
    );
  });
});

describe("execute_shell_command", () => {
  test("stdout, stderr sections, exit codes, empty output", async () => {
    expect(await executeShellCommandTool({ command: "echo hello" }, ctx)).toBe(
      "hello",
    );
    expect(
      await executeShellCommandTool({ command: "echo out; echo err >&2" }, ctx),
    ).toBe("out\n[stderr]\nerr");
    expect(await executeShellCommandTool({ command: "true" }, ctx)).toBe(
      "Command executed successfully (no output).",
    );
    expect(await executeShellCommandTool({ command: "exit 3" }, ctx)).toBe(
      "Command failed with exit code 3.",
    );
    expect(
      await executeShellCommandTool(
        { command: "echo o; echo e >&2; exit 2" },
        ctx,
      ),
    ).toBe("Command failed with exit code 2.\n[stdout]\no\n[stderr]\ne");
  });

  test("cwd relative resolves against project dir", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "sub", "f.txt"), "x");
    expect(
      await executeShellCommandTool({ command: "cat f.txt", cwd: "sub" }, ctx),
    ).toBe("x");
  });

  test("blocked self-kill is an error result", async () => {
    try {
      await executeShellCommandTool({ command: `kill -9 ${process.pid}` }, ctx);
      throw new Error("expected throw");
    } catch (err) {
      expect(err).toBeInstanceOf(ToolResultError);
      expect((err as Error).message).toContain(
        "Blocked: this command would terminate",
      );
    }
  });

  test("timeout kills and appends TimeoutError suffix", async () => {
    const text = await executeShellCommandTool(
      { command: "sleep 5", timeout: 0.3 },
      ctx,
    );
    expect(text).toContain("Command failed with timeout after 0.3 seconds");
    expect(text).toContain("[timeout=true]");
    expect(text).toContain(
      "⚠️ TimeoutError: The command execution exceeded the timeout of 0.3 seconds.",
    );
  });

  test("abort signal produces cancelled suffix by reason", async () => {
    const ac = new AbortController();
    const promise = executeShellCommandTool(
      { command: "sleep 5", timeout: 30 },
      { ...ctx, signal: ac.signal },
    );
    setTimeout(() => ac.abort("user"), 200);
    const text = await promise;
    expect(text).toContain("Command failed with exit code -1.");
    expect(text).toContain("cancelled by the user");
  });

  test("background descendant does not hang the wait", async () => {
    const text = await executeShellCommandTool(
      {
        command: "(sleep 3; echo late) >/dev/null 2>&1 & echo done",
        timeout: 10,
      },
      ctx,
    );
    expect(text).toBe("done");
  });

  test("output truncation notice over 1MB capture", async () => {
    const text = await executeShellCommandTool(
      { command: "head -c 2000000 /dev/zero | tr '\\0' 'x'" },
      ctx,
    );
    expect(text.length).toBeLessThan(2_000_100);
    expect(text).toContain(
      "⚠️ Output truncated: captured the first 1048576 bytes",
    );
  });

  test("sandbox seam: violation, success format, missing executor fails closed", async () => {
    const violating: ToolContext = {
      ...ctx,
      sandboxConfig: {},
      sandboxExecutor: async () => ({
        exitCode: 1,
        stdout: "",
        stderr: "denied",
        sandboxViolation: "read outside workspace",
      }),
    };
    try {
      await executeShellCommandTool({ command: "cat /etc/passwd" }, violating);
      throw new Error("expected throw");
    } catch (err) {
      expect((err as Error).message).toBe(
        "Sandbox violation: read outside workspace\nCommand was blocked by sandbox security policy.",
      );
    }

    const ok: ToolContext = {
      ...ctx,
      sandboxConfig: {},
      sandboxExecutor: async (req) => ({
        exitCode: 0,
        stdout: `ran:${req.command}@${req.cwd}`,
        stderr: "",
      }),
    };
    expect(await executeShellCommandTool({ command: "id" }, ok)).toBe(
      `ran:id@${dir}`,
    );

    try {
      await executeShellCommandTool(
        { command: "id" },
        { ...ctx, sandboxConfig: {} },
      );
      throw new Error("expected throw");
    } catch (err) {
      expect((err as Error).message).toContain(
        "no sandbox executor is configured",
      );
    }
  });

  test("nonexistent cwd surfaces the execution-failed text", async () => {
    const text = await executeShellCommandTool(
      { command: "pwd", cwd: "/nonexistent-dir-xyz" },
      ctx,
    );
    expect(
      text.startsWith("Error: Shell command execution failed due to \n"),
    ).toBe(true);
  });
});
