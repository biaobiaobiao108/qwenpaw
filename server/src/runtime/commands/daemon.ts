// Port of runtime/commands/daemon.py. Config loading and model
// max-input lookup are injected (builder/CLI wiring), matching the
// Python DaemonContext.load_config_fn seam.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { textMsg, type Msg } from "../../agentscope/message.ts";
import { resolveWorkingDir } from "../../config/root-config.ts";

export const DAEMON_PREFIX = "/daemon";
export const DAEMON_SUBCOMMANDS = new Set([
  "status",
  "restart",
  "reload-config",
  "version",
  "logs",
]);
export const DAEMON_SHORT_ALIASES: Record<string, string> = {
  restart: "restart",
  status: "status",
  "reload-config": "reload-config",
  reload_config: "reload-config",
  version: "version",
  logs: "logs",
};

export function daemonLogPath(workingDir?: string): string {
  return join(workingDir ?? resolveWorkingDir(), "qwenpaw.log");
}

export function daemonVersion(): string {
  try {
    const pkgPath = new URL("../../../package.json", import.meta.url).pathname;
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
      version?: string;
    };
    return pkg.version ?? "unknown";
  } catch {
    return "unknown";
  }
}

export interface AgentManagerLike {
  scheduleReload(agentId: string): unknown;
}

export interface DaemonContext {
  workingDir?: string;
  loadConfigFn?: (() => unknown) | undefined;
  memoryManager?: unknown;
  manager?: AgentManagerLike | null;
  agentId?: string | null;
  sessionId?: string;
  agentName?: string;
  modelMaxInputLength?: (() => unknown) | undefined;
}

export function getLastLines(
  path: string,
  lines = 100,
  maxBytes = 512 * 1024,
): string {
  if (!existsSync(path) || !statSync(path).isFile()) {
    return `(Log file not found: ${path})`;
  }
  try {
    const size = statSync(path).size;
    if (size === 0) return "(empty)";
    const buf = readFileSync(path);
    let content: string;
    if (size <= maxBytes) {
      content = buf.toString("utf8");
    } else {
      content = buf.subarray(size - maxBytes).toString("utf8");
      const firstNl = content.indexOf("\n");
      content = firstNl === -1 ? "" : content.slice(firstNl + 1);
    }
    let all = content
      .split("\n")
      .map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
    if (all.length && all[all.length - 1] === "") all = all.slice(0, -1);
    // Python splitlines drops a trailing empty segment.
    const last = all.length > lines ? all.slice(all.length - lines) : all;
    const joined = last.join("\n");
    return joined === "" ? "(empty)" : joined;
  } catch (exc) {
    return `(Error reading log: ${exc instanceof Error ? exc.message : String(exc)})`;
  }
}

export function runDaemonStatus(context: DaemonContext): string {
  const parts = ["**Daemon Status**", ""];
  const workingDir = context.workingDir ?? resolveWorkingDir();
  try {
    const cfg = context.loadConfigFn ? context.loadConfigFn() : null;
    parts.push("- Config loaded: yes");
    let maxIn: unknown = "N/A";
    if (context.agentId && context.modelMaxInputLength) {
      try {
        maxIn = context.modelMaxInputLength();
      } catch {
        maxIn = "N/A";
      }
    }
    if (maxIn === "N/A" && cfg !== null && typeof cfg === "object") {
      const c = cfg as Record<string, unknown>;
      const running = c["running"] as Record<string, unknown> | undefined;
      const agents = c["agents"] as Record<string, unknown> | undefined;
      const agentsRunning = agents?.["running"] as
        Record<string, unknown> | undefined;
      if (running && "max_input_length" in running) {
        maxIn = running["max_input_length"] ?? "N/A";
      } else if (agentsRunning && "max_input_length" in agentsRunning) {
        maxIn = agentsRunning["max_input_length"] ?? "N/A";
      }
    }
    parts.push(`- Max input length: ${String(maxIn)}`);
  } catch (exc) {
    parts.push(
      `- Config loaded: no (${exc instanceof Error ? exc.message : String(exc)})`,
    );
  }
  parts.push(`- Working dir: ${workingDir}`);
  parts.push(
    context.memoryManager !== null && context.memoryManager !== undefined
      ? "- Memory manager: running"
      : "- Memory manager: not attached",
  );
  return parts.join("\n");
}

export async function runDaemonRestart(
  context: DaemonContext,
): Promise<string> {
  if (
    context.manager &&
    context.agentId !== null &&
    context.agentId !== undefined
  ) {
    try {
      await context.manager.scheduleReload(context.agentId);
      return (
        "**Restart scheduled**\n\n" +
        "- The agent will reload after any outgoing history writers finish saving."
      );
    } catch (exc) {
      return `**Restart failed**\n\n- ${exc instanceof Error ? exc.message : String(exc)}`;
    }
  }
  return (
    "**Restart**\n\n" +
    "- Not running inside app. Run the app (e.g. `qwenpaw app`) " +
    "and use /daemon restart in chat, or restart the process with systemd/supervisor/docker."
  );
}

export function runDaemonReloadConfig(context: DaemonContext): string {
  try {
    context.loadConfigFn?.();
    return "**Config reloaded**\n\n- load_config() re-invoked successfully.";
  } catch (exc) {
    return `**Reload failed**\n\n- ${exc instanceof Error ? exc.message : String(exc)}`;
  }
}

export function runDaemonVersion(context: DaemonContext): string {
  const workingDir = context.workingDir ?? resolveWorkingDir();
  return (
    `**Daemon version**\n\n- Version: ${daemonVersion()}\n` +
    `- Working dir: ${workingDir}\n- Log file: ${daemonLogPath(workingDir)}`
  );
}

export function runDaemonLogs(lines = 100, workingDir?: string): string {
  const content = getLastLines(daemonLogPath(workingDir), lines);
  return `**Console log (last ${lines} lines)**\n\n\`\`\`\n${content}\n\`\`\``;
}

export function parseDaemonQuery(query: string): [string, string[]] | null {
  if (!query || typeof query !== "string") return null;
  const raw = query.trim();
  if (!raw.startsWith("/")) return null;
  const rest = raw.replace(/^\/+/, "").trim();
  if (!rest) return null;
  const parts = rest.split(/\s+/).filter((s) => s !== "");
  const first = (parts[0] as string).toLowerCase();
  if (first === "daemon") {
    if (parts.length < 2) return ["status", []];
    let sub = (parts[1] as string).toLowerCase().replaceAll("_", "-");
    if (!DAEMON_SUBCOMMANDS.has(sub) && sub.includes("reload"))
      sub = "reload-config";
    if (!DAEMON_SUBCOMMANDS.has(sub)) return null;
    return [sub, parts.length > 2 ? parts.slice(2) : []];
  }
  const alias = DAEMON_SHORT_ALIASES[first];
  if (alias !== undefined) {
    return [alias, parts.length > 1 ? parts.slice(1) : []];
  }
  return null;
}

export async function handleDaemonCommand(
  query: string,
  context: DaemonContext,
): Promise<Msg> {
  const agentName = context.agentName ?? "QwenPaw";
  const parsed = parseDaemonQuery(query);
  if (!parsed)
    return textMsg("assistant", "Unknown daemon command.", agentName);
  const [sub, args] = parsed;
  let text: string;
  if (sub === "status") text = runDaemonStatus(context);
  else if (sub === "restart") text = await runDaemonRestart(context);
  else if (sub === "reload-config") text = runDaemonReloadConfig(context);
  else if (sub === "version") text = runDaemonVersion(context);
  else if (sub === "logs") {
    let n = 100;
    for (const a of args) {
      if (/^\d+$/.test(a)) {
        n = Math.max(1, Math.min(Number.parseInt(a, 10), 2000));
        break;
      }
    }
    text = runDaemonLogs(n, context.workingDir);
  } else {
    text = "Unknown daemon subcommand.";
  }
  console.info(`handle_daemon_command ${query} completed`);
  return textMsg("assistant", text, agentName);
}
