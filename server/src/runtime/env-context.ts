// Port of app/chats/utils.py build_env_context and the environment
// facts it embeds. Platform is always Linux (Docker-only
// deployment); the machine name maps x64 to x86_64 to match
// Python platform.machine().
import { arch, release } from "node:os";

export interface EnvContextArgs {
  sessionId?: string | null;
  userId?: string | null;
  userName?: string | null;
  channel?: string | null;
  workingDir?: string | null;
  defaultShell?: string | null;
  projectDir?: string | null;
  activeModelName?: string | null;
  agentId?: string | null;
  userTimezone?: string;
  now?: Date;
}

function platformSystem(): string {
  return "Linux";
}

function platformMachine(): string {
  const value = arch();
  return value === "x64" ? "x86_64" : value;
}

function formatDateInZone(
  now: Date,
  timeZone: string,
): { date: string; weekday: string; timeZone: string } {
  try {
    const dateFmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    const parts = dateFmt.formatToParts(now);
    const get = (kind: string) =>
      parts.find((p) => p.type === kind)?.value ?? "";
    const weekdayFmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      weekday: "long",
    });
    return {
      date: `${get("year")}-${get("month")}-${get("day")}`,
      weekday: weekdayFmt.format(now),
      timeZone,
    };
  } catch {
    console.warn(`Invalid timezone '${timeZone}', falling back to UTC`);
    return formatDateInZone(now, "UTC");
  }
}

export function buildEnvContext(args: EnvContextArgs = {}): string {
  const parts: string[] = [];
  const powered = args.activeModelName
    ? `, powered by ${args.activeModelName}`
    : "";
  parts.push(
    `- About: You are a personal AI assistant${powered}. ` +
      `You operate in QwenPaw, an open-source agent ` +
      `framework built by AgentScope team from Qwen lab.`,
  );
  parts.push("- GitHub: https://github.com/agentscope-ai/QwenPaw");
  parts.push("- Docs: https://qwenpaw.agentscope.io/");
  parts.push(`- OS: ${platformSystem()} ${release()} (${platformMachine()})`);
  if (args.defaultShell) {
    parts.push(`- Default Shell: ${args.defaultShell}`);
  }
  if (args.projectDir) {
    parts.push(
      `- Project directory (relative files and commands resolve here): ${args.projectDir}`,
    );
    if (
      args.workingDir !== null &&
      args.workingDir !== undefined &&
      String(args.workingDir) !== String(args.projectDir)
    ) {
      parts.push(
        `- Agent workspace (internal — do NOT touch unless the user explicitly asks): ${args.workingDir}`,
      );
    }
  } else if (args.workingDir !== null && args.workingDir !== undefined) {
    parts.push(`- Working directory: ${args.workingDir}`);
  }
  if (args.agentId) {
    parts.push(
      `- Agent Identity: Your agent id is ${JSON.stringify(String(args.agentId))}. ` +
        `This is your unique identifier in the multi-agent system.`,
    );
  }
  if (args.channel !== null && args.channel !== undefined) {
    parts.push(`- Channel: ${args.channel}`);
  }
  if (args.userName) {
    parts.push(`- User Name: ${args.userName}`);
  }
  if (args.userId !== null && args.userId !== undefined) {
    parts.push(`- User ID: ${args.userId}`);
  }
  if (args.sessionId !== null && args.sessionId !== undefined) {
    parts.push(`- Session ID: ${args.sessionId}`);
  }
  const userTz = args.userTimezone || "UTC";
  const formatted = formatDateInZone(args.now ?? new Date(), userTz);
  parts.push(
    `- Current date: ${formatted.date} ${formatted.timeZone} (${formatted.weekday})`,
  );
  return `====================\n${parts.join("\n")}\n====================`;
}
