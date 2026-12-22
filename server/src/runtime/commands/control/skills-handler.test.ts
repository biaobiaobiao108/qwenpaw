import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ControlContext } from "./base.ts";
import { SkillsCommandHandler } from "./skills-handler.ts";
import { SkillService } from "../../../agents/skill-system/workspace-service.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qp-skills-cmd-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function ctx(workspaceDir: string | null, channel = "console"): ControlContext {
  return {
    workspace: {
      chatManager: {
        getChatIdBySession: async () => null,
        setShellBackend: async () => true,
      },
      taskTracker: { requestStop: async () => false },
      channelManager: { clearQueue: async () => 0 },
      workspaceDir,
    },
    payload: {},
    channel: { channel },
    sessionId: "s1",
    userId: "u1",
    agentId: "default",
    args: {},
  };
}

describe("SkillsCommandHandler", () => {
  test("lists effective skills with truncated descriptions and footer", async () => {
    const svc = new SkillService(dir);
    svc.createSkill(
      "alpha",
      "---\nname: alpha\ndescription: A very long description that exceeds thirty two characters limit\n---\n\nBody.\n",
      { enable: true },
    );
    svc.createSkill(
      "beta",
      "---\nname: beta\ndescription: Beta desc\n---\n\nBody.\n",
      { enable: true },
    );
    const out = await new SkillsCommandHandler().handle(ctx(dir));
    expect(out).toContain("**alpha**: A very long description that...");
    expect(out).toContain("**beta**: Beta desc");
    expect(out).toContain("*Use `/<skill_name>` for details");
  });

  test("channel filtering and empty/error cases", async () => {
    const svc = new SkillService(dir);
    svc.createSkill(
      "alpha",
      "---\nname: alpha\ndescription: Alpha\n---\n\nBody.\n",
      { enable: true },
    );
    svc.setSkillChannels("alpha", ["telegram"]);
    expect(await new SkillsCommandHandler().handle(ctx(dir, "console"))).toBe(
      "No skills are currently available for this channel.",
    );
    expect(
      await new SkillsCommandHandler().handle(ctx(dir, "telegram")),
    ).toContain("**alpha**: Alpha");
    expect(await new SkillsCommandHandler().handle(ctx(null))).toBe(
      "**Error**: Workspace not initialized.",
    );
  });

  test("truncateDescription normalizes whitespace", () => {
    expect(SkillsCommandHandler.truncateDescription("  a   b\n c ")).toBe(
      "a b c",
    );
    expect(SkillsCommandHandler.truncateDescription("x".repeat(40))).toBe(
      `${"x".repeat(29)}...`,
    );
  });
});
