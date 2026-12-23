import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSandboxExecutor, buildBwrapArgs } from "./sandbox.ts";
import {
  defaultSandboxConfig,
  findOnPath,
  probeSandboxSupport,
  resetSandboxProbeForTests,
  type SandboxConfig,
} from "./config.ts";
import { compileSandboxConfig, DEFAULT_SANDBOX_DENY_PATHS } from "./compile.ts";

function cfg(): SandboxConfig {
  return {
    ...defaultSandboxConfig({ mode: "bubblewrap", workspaceDir: "/tmp/ws" }),
    mounts: [{ path: "/tmp/ws", writable: true, executable: true }],
    denyPaths: [],
    networkAllow: ["*"],
    timeoutSeconds: 30,
  };
}

beforeAll(() => {
  // Fixture dirs shared with the Python cross-check.
  for (const d of ["/tmp/sbx/ws", "/tmp/sbx/proj", "/tmp/sbx/deny"]) {
    mkdirSync(d, { recursive: true });
  }
  writeFileSync("/tmp/sbx/denyfile.txt", "x\n");
});

// Fixture dirs shared with the Python cross-check:
// /tmp/sbx/ws + /tmp/sbx/proj (ro mount) + deny dir/file/missing.
describe("bwrap argv (bubblewrap_sandbox.py 对拍)", () => {
  test("allow_read_all 模式 argv 与 Python 逐项一致", () => {
    const c: SandboxConfig = {
      ...cfg(),
      workspaceDir: "/tmp/sbx/ws",
      mounts: [
        { path: "/tmp/sbx/ws", writable: true, executable: true },
        { path: "/tmp/sbx/proj", writable: false, executable: true },
      ],
      denyPaths: ["/tmp/sbx/deny", "/tmp/sbx/denyfile.txt", "/tmp/sbx/missing"],
    };
    expect(buildBwrapArgs(c, "echo hi", "/tmp/sbx/ws")).toEqual([
      "--new-session",
      "--die-with-parent",
      "--ro-bind",
      "/",
      "/",
      "--dev",
      "/dev",
      "--bind",
      "/tmp",
      "/tmp",
      "--bind",
      "/dev/shm",
      "/dev/shm",
      "--bind",
      "/tmp/sbx/ws",
      "/tmp/sbx/ws",
      "--tmpfs",
      "/tmp/sbx/deny",
      "--ro-bind",
      "/dev/null",
      "/tmp/sbx/denyfile.txt",
      "--unshare-user",
      "--uid",
      "0",
      "--gid",
      "0",
      "--unshare-pid",
      "--proc",
      "/proc",
      "--chdir",
      "/tmp/sbx/ws",
      "--",
      "/bin/sh",
      "-c",
      "echo hi",
    ]);
  });

  test("allow_read_all=false 时 tmpfs 根加系统路径与只读挂载", () => {
    const c: SandboxConfig = {
      ...cfg(),
      allowReadAll: false,
      mounts: [{ path: "/tmp/sbx/proj", writable: false, executable: true }],
    };
    const args = buildBwrapArgs(c, "true", "/tmp/sbx/ws");
    expect(args.slice(2, 6)).toEqual(["--tmpfs", "/", "--ro-bind", "/usr"]);
    expect(args).toContain("--ro-bind");
    expect(args).toContain("/tmp/sbx/proj");
  });
});

describe("compileSandboxConfig", () => {
  test("workspace 与项目目录可写挂载、默认 deny、网络全开、60 秒", () => {
    const c = compileSandboxConfig({
      workspaceDir: "/tmp/sbx/ws",
      projectDir: "/tmp/sbx/proj",
      extraProjectDirs: ["/tmp/sbx/other", "/tmp/sbx/proj"],
    });
    expect(c.mounts.map((m) => m.path)).toEqual([
      "/tmp/sbx/ws",
      "/tmp/sbx/proj",
      // resolve() applied to extra dirs
      "/tmp/sbx/other",
    ]);
    expect(c.mounts.every((m) => m.writable)).toBe(true);
    expect(c.denyPaths).toEqual(DEFAULT_SANDBOX_DENY_PATHS);
    expect(c.networkAllow).toEqual(["*"]);
    expect(c.timeoutSeconds).toBe(60);
    expect(DEFAULT_SANDBOX_DENY_PATHS).toContain("~/.ssh");
    expect(DEFAULT_SANDBOX_DENY_PATHS).toContain("~/.gitconfig");
  });

  test("envBlacklist 编译为空值 env_vars", () => {
    const c = compileSandboxConfig({
      workspaceDir: "/tmp/sbx/ws",
      envBlacklist: ["AWS_SECRET_ACCESS_KEY"],
    });
    expect(c.envVars).toEqual({ AWS_SECRET_ACCESS_KEY: "" });
  });

  test("secretDir 加入 denyPaths", () => {
    const c = compileSandboxConfig({
      workspaceDir: "/tmp/sbx/ws",
      secretDir: "/app/working.secret",
    });
    expect(c.denyPaths).toContain("/app/working.secret");
  });

  test("isSandboxEnabled 默认开、显式 false 才关", async () => {
    const { isSandboxEnabled } = await import("./config.ts");
    expect(isSandboxEnabled(undefined)).toBe(true);
    expect(isSandboxEnabled({})).toBe(true);
    expect(isSandboxEnabled({ sandbox_enabled: true })).toBe(true);
    expect(isSandboxEnabled({ sandbox_enabled: false })).toBe(false);
  });
});

describe("probeSandboxSupport", () => {
  afterEach(() => resetSandboxProbeForTests());
  test("本机有 bwrap 时 supported 且 mode=bubblewrap", () => {
    resetSandboxProbeForTests();
    if (findOnPath("bwrap") === null) {
      const cap = probeSandboxSupport();
      expect(cap.supported).toBe(false);
      return;
    }
    const cap = probeSandboxSupport();
    expect(cap.supported).toBe(true);
    expect(cap.mode).toBe("bubblewrap");
  });
});

const hasBwrap = (): boolean => findOnPath("bwrap") !== null;

describe("bwrap 活体执行", () => {
  let dir: string;
  let ws: string;
  let deny: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "qp-sbx-"));
    ws = join(dir, "ws");
    deny = join(dir, "deny");
    mkdirSync(ws, { recursive: true });
    mkdirSync(deny, { recursive: true });
    writeFileSync(join(deny, "key.txt"), "SECRET\n");
    writeFileSync(join(ws, "f.txt"), "orig\n");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("echo / deny 不可见 / workspace 可写 / 超时", async () => {
    if (!hasBwrap() || process.platform !== "linux") return;
    const c: SandboxConfig = {
      ...cfg(),
      workspaceDir: ws,
      mounts: [{ path: ws, writable: true, executable: true }],
      denyPaths: [deny],
      timeoutSeconds: 30,
    };
    const exec = createSandboxExecutor(c);
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (typeof v === "string") env[k] = v;
    }
    const echo = await exec({
      command: "echo hello",
      cwd: ws,
      timeoutSeconds: 30,
      env,
    });
    expect(echo.exitCode).toBe(0);
    expect(echo.stdout).toBe("hello\n");
    const denied = await exec({
      command: `cat ${join(deny, "key.txt")}`,
      cwd: ws,
      timeoutSeconds: 30,
      env,
    });
    expect(denied.exitCode).not.toBe(0);
    expect(denied.stdout).toBe("");
    expect(existsSync(join(ws, "f.txt"))).toBe(true);
    const written = await exec({
      command: `echo new >> ${join(ws, "f.txt")} && cat ${join(ws, "f.txt")}`,
      cwd: ws,
      timeoutSeconds: 30,
      env,
    });
    expect(written.stdout).toBe("orig\nnew\n");
    expect(readFileSync(join(ws, "f.txt"), "utf8")).toBe("orig\nnew\n");
    const timed = await exec({
      command: "sleep 5",
      cwd: ws,
      timeoutSeconds: 1,
      env,
    });
    expect(timed.timedOut).toBe(true);
    expect(timed.exitCode).toBe(-1);
    expect(timed.stderr).toBe("Command timed out");
  });
});
