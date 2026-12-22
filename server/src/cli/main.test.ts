import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { main } from "./main.ts";

const dirs: string[] = [];
const prevWorkdir = process.env.QWENPAW_WORKING_DIR;
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  if (prevWorkdir === undefined) delete process.env.QWENPAW_WORKING_DIR;
  else process.env.QWENPAW_WORKING_DIR = prevWorkdir;
});

describe("qwenpaw init", () => {
  test("creates config.json with defaults and is idempotent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-init-"));
    dirs.push(dir);
    process.env.QWENPAW_WORKING_DIR = dir;
    expect(await main(["init", "--defaults", "--accept-security"])).toBe(0);
    const path = join(dir, "config.json");
    expect(existsSync(path)).toBe(true);
    const created = (await Bun.file(path).json()) as {
      agents: { active_agent: string };
    };
    expect(created.agents.active_agent).toBe("default");
    expect(await main(["init", "--defaults", "--accept-security"])).toBe(0);
    const again = (await Bun.file(path).json()) as typeof created;
    expect(again).toEqual(created);
  });

  test("--force overwrites an existing config", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-init-"));
    dirs.push(dir);
    process.env.QWENPAW_WORKING_DIR = dir;
    const path = join(dir, "config.json");
    await Bun.write(path, '{"custom":true}');
    expect(await main(["init", "--force"])).toBe(0);
    const written = (await Bun.file(path).json()) as Record<string, unknown>;
    expect(written.custom).toBeUndefined();
  });
});
