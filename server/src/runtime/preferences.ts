import { createHash } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { textMsg } from "../agentscope/message.ts";
import type { HookContext } from "./hooks.ts";
import { isEphemeralRequest } from "./session-hooks.ts";
import type { CommandSpec } from "./slash-command-registry.ts";

const options = {
  language: ["zh", "en", "auto"],
  detail: ["concise", "balanced", "detailed"],
  format: ["markdown", "plain"],
};
type Key = keyof typeof options;
type Preferences = Partial<Record<Key, string>>;
const keys = Object.keys(options) as Key[];
function fileFor(ctx: HookContext) {
  const { user_id, channel } = ctx.request as Record<string, unknown>;
  if (
    !ctx.workspace_dir ||
    isEphemeralRequest(ctx) ||
    typeof user_id !== "string" ||
    !user_id.trim() ||
    typeof channel !== "string" ||
    !channel.trim()
  )
    return null;
  const id = createHash("sha256")
    .update(JSON.stringify([ctx.agent_id, channel, user_id]))
    .digest("hex");
  return join(ctx.workspace_dir, ".preferences", id + ".json");
}
function read(file: string): Preferences {
  const prefs: Preferences = {};
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    for (const key of keys)
      if (options[key].includes(data?.[key])) prefs[key] = data[key];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return prefs;
}
export function preferencePrompt(ctx: HookContext) {
  const file = fileFor(ctx);
  if (!file) return "";
  try {
    const prefs = read(file);
    if (Object.keys(prefs).length)
      return (
        "\n\nDefault response preferences (the current user request takes precedence): " +
        JSON.stringify(prefs)
      );
  } catch {
    console.warn("Could not load response preferences");
  }
  return "";
}
const help =
  "/prefs | /prefs language zh|en|auto | /prefs detail concise|balanced|detailed | /prefs format markdown|plain | /prefs unset language|detail|format | /prefs clear";
export const preferencesCommand: CommandSpec = {
  name: "prefs",
  category: "conversation",
  helpText: help,
  async handler(ctx, args) {
    const reply = (s: string) => textMsg("assistant", s);
    const file = fileFor(ctx);
    if (!file)
      return reply(
        "需要非临时会话及用户和频道标识。 A persistent session with user and channel IDs is required.",
      );
    const [action, value, extra] = args.trim().split(/\s+/);
    try {
      if (args.trim() === "clear") {
        try {
          unlinkSync(file);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        }
        return reply("偏好已清除 / Preferences cleared");
      }
      const prefs = read(file);
      if (!action) return reply(JSON.stringify(prefs) + "\n" + help);
      if (!value || extra) return reply(help);
      if (action === "unset" && keys.includes(value as Key))
        delete prefs[value as Key];
      else if (
        keys.includes(action as Key) &&
        options[action as Key].includes(value)
      )
        prefs[action as Key] = value;
      else return reply(help);
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const temp = file + "." + crypto.randomUUID();
      writeFileSync(temp, JSON.stringify(prefs), { flag: "wx", mode: 0o600 });
      renameSync(temp, file);
      return reply("已保存 / Saved " + JSON.stringify(prefs));
    } catch {
      return reply("无法读写偏好 / Preferences unavailable");
    }
  },
};
