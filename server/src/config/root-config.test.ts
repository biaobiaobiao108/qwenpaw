import { mutateRootConfig } from "./agent-config.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  configPath,
  defaultRootConfig,
  loadRootConfig,
  resolveWorkingDir,
  sanitizeForSave,
} from "./root-config.ts";

const dirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "qp-config-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("working dir resolution", () => {
  test("explicit env wins", () => {
    expect(
      resolveWorkingDir({
        QWENPAW_WORKING_DIR: "/tmp/qp-x",
      } as NodeJS.ProcessEnv),
    ).toBe("/tmp/qp-x");
  });
});

describe("root config", () => {
  test("defaults include the default agent profile under the working dir", () => {
    const cfg = defaultRootConfig("/tmp/wd");
    expect(cfg.agents.active_agent).toBe("default");
    expect(cfg.agents.profiles.default?.workspace_dir).toBe(
      "/tmp/wd/workspaces/default",
    );
    expect(cfg.show_tool_details).toBe(true);
  });

  test("load merges file values over defaults and tolerates missing file", async () => {
    const dir = tempDir();
    const path = configPath(dir, {} as NodeJS.ProcessEnv);
    const missing = await loadRootConfig(path);
    expect(missing.agents.active_agent).toBe("default");
    await Bun.write(
      path,
      JSON.stringify({
        agents: { active_agent: "qa" },
        show_tool_details: false,
      }),
    );
    const loaded = await loadRootConfig(path);
    expect(loaded.agents.active_agent).toBe("qa");
    expect(loaded.agents.profiles.default).toBeDefined();
    expect(loaded.show_tool_details).toBe(false);
  });

  test("sanitize drops unknown root keys but keeps legacy key", () => {
    const cfg = defaultRootConfig("/tmp/wd") as Record<string, unknown>;
    cfg.bogus_unknown = 1;
    cfg.powercontext_installation_id = "abc";
    const out = sanitizeForSave(cfg as never);
    expect(out.bogus_unknown).toBeUndefined();
    expect(out.powercontext_installation_id).toBe("abc");
    expect(out.agents).toBeDefined();
  });
});

test("concurrent root changes survive a failed queued update", async () => {
  const dir = tempDir();
  const updates = await Promise.allSettled([
    mutateRootConfig(dir, (c) => {
      c.user_timezone = "Asia/Shanghai";
    }),
    mutateRootConfig(dir, () => {
      throw Error("invalid");
    }),
    mutateRootConfig(dir, (c) => {
      c.show_tool_details = false;
    }),
  ]);
  expect(updates.map((u) => u.status)).toEqual([
    "fulfilled",
    "rejected",
    "fulfilled",
  ]);
  expect(await Bun.file(configPath(dir)).json()).toMatchObject({
    user_timezone: "Asia/Shanghai",
    show_tool_details: false,
  });
});
