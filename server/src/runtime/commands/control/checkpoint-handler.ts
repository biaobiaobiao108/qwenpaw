// Port of runtime/commands/control/checkpoint_handler.py.
import { CheckpointError } from "../../../checkpoints/models.ts";
import { contextChannel } from "../../../checkpoints/policy.ts";
import {
  renderGc,
  renderRestore,
  renderTimeline,
} from "../../../checkpoints/render.ts";
import {
  CHECKPOINT_RUNTIME,
  type CheckpointRuntime,
  type WorkspaceLike,
} from "../../../checkpoints/runtime.ts";
import type { CheckpointService } from "../../../checkpoints/service.ts";
import { BaseControlCommandHandler, type ControlContext } from "./base.ts";
import { shlexSplit } from "../../../security/tool-guard/shell-words.ts";

export const CHECKPOINT_HELP = `**Checkpoint**

Save and restore conversation state, memory, and workspace files.

**Commands**
- \`/checkpoint auto [on|off]\` - show or change automatic checkpoints
- \`/checkpoint timeline [--limit=N] [--all]\` - view checkpoint history
- \`/checkpoint snapshot [name]\` - create a named checkpoint now
- \`/checkpoint restore <target> [options]\` - preview or restore a checkpoint
- \`/checkpoint gc [options]\` - preview or clean old automatic checkpoints
- \`/checkpoint reset --confirm\` - delete all checkpoint data in this workspace

**Restore targets**
- \`#N\` or \`N\` - number shown by \`timeline\`
- \`<name>\` - named snapshot
- \`<sha>\` - commit prefix shown by \`timeline\` (at least 7 characters)

**Restore options**
- \`--dry-run\` - show exactly what would change
- \`--confirm\` - apply the restore
- \`--include-memory\` - also restore \`MEMORY.md\` and \`memory/\`
- \`--include-files\` - preview workspace-file candidates
- \`--files <path...>\` - restore selected candidates
  (requires \`--include-files\`)

\`--include-memory\` and \`--include-files\` can be used together. File restore is
two-step: preview candidates with \`--include-files --dry-run\`, then apply the
chosen workspace-relative paths with \`--include-files --files ... --confirm\`.
Quote paths containing spaces. \`--files\` may be repeated, and comma-separated
paths are also accepted.

**GC options**
- \`--dry-run\` - show refs eligible for deletion
- \`--confirm\` - delete eligible refs
- \`--compact\` - remove all non-HEAD automatic checkpoints
- \`--all-sessions\` - include every session in this workspace\
`;

export function parseLimit(
  raw: string,
  defaultValue: number,
  maximum: number,
): number {
  for (const part of (raw ?? "").split(/\s+/)) {
    if (part.startsWith("--limit=")) {
      let value: number;
      try {
        value = Number.parseInt(part.split("=", 2)[1] as string, 10);
        if (Number.isNaN(value)) throw new Error("nan");
      } catch {
        throw new CheckpointError(
          "`--limit` must be a positive integer, for example `--limit=50`.",
        );
      }
      if (value < 1) throw new CheckpointError("`--limit` must be at least 1.");
      return Math.min(maximum, value);
    }
  }
  return defaultValue;
}

export function splitSubcommand(raw: string): [string, string] {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return ["", ""];
  const idx = trimmed.search(/\s/);
  if (idx === -1) return [trimmed.toLowerCase(), ""];
  return [
    trimmed.slice(0, idx).toLowerCase(),
    trimmed.slice(idx).replace(/^\s+/, ""),
  ];
}

export function parseFlags(raw: string): Set<string> {
  return new Set(
    (raw ?? "").split(/\s+/).filter((p) => p !== "" && p.startsWith("--")),
  );
}

export function commandTokens(raw: string): string[] {
  try {
    return shlexSplit(raw ?? "", false);
  } catch (exc) {
    throw new CheckpointError(
      `Invalid command quoting: ${exc instanceof Error ? exc.message : String(exc)}`,
    );
  }
}

function stripQuotes(value: string): string {
  if (
    value.length >= 2 &&
    value[0] === value[value.length - 1] &&
    (value[0] === '"' || value[0] === "'")
  )
    return value.slice(1, -1);
  return value;
}

export function parseSelectedFiles(raw: string): string[] | null {
  const tokens = commandTokens(raw);
  const selected: string[] = [];
  let sawFiles = false;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index] as string;
    const values: string[] = [];
    if (token === "--files") {
      sawFiles = true;
      index += 1;
      while (
        index < tokens.length &&
        !(tokens[index] as string).startsWith("--")
      ) {
        values.push(tokens[index] as string);
        index += 1;
      }
      if (!values.length) {
        throw new CheckpointError(
          "`--files` requires at least one workspace-relative path.",
        );
      }
      index -= 1;
    } else if (token.startsWith("--files=")) {
      sawFiles = true;
      values.push(token.split("=", 2)[1] as string);
    }
    for (const value of values) {
      for (const part of stripQuotes(value).split(",")) {
        const path = part.trim();
        if (path && !selected.includes(path)) selected.push(path);
      }
    }
  }
  if (sawFiles && !selected.length) {
    throw new CheckpointError(
      "`--files` requires at least one workspace-relative path.",
    );
  }
  return sawFiles ? selected : null;
}

export function formatSelectedFiles(paths: string[] | null): string {
  if (!paths?.length) return "";
  return paths.map((p) => ` --files "${p.replaceAll('"', '\\"')}"`).join("");
}

function firstPositional(raw: string): string | null {
  for (const part of (raw ?? "").split(/\s+/)) {
    if (part !== "" && !part.startsWith("--")) return part;
  }
  return null;
}

function validateFlags(
  raw: string,
  allowed: Set<string>,
  allowedPrefixes: string[] = [],
): void {
  const unknown = [...parseFlags(raw)]
    .filter(
      (flag) =>
        !allowed.has(flag) &&
        !allowedPrefixes.some((prefix) => flag.startsWith(prefix)),
    )
    .sort();
  if (unknown.length) {
    throw new CheckpointError(
      `Unknown option(s): ${unknown.map((f) => `\`${f}\``).join(", ")}`,
    );
  }
}

export class CheckpointCommandHandler extends BaseControlCommandHandler {
  readonly commandName = "/checkpoint";
  override readonly description =
    "Inspect and manage conversation checkpoints (auto / timeline / snapshot / restore / gc / reset).";
  private readonly runtime: CheckpointRuntime;

  constructor(runtime: CheckpointRuntime = CHECKPOINT_RUNTIME) {
    super();
    this.runtime = runtime;
  }

  private async engineFor(context: ControlContext): Promise<CheckpointService> {
    return this.runtime.getForWorkspaceAsync(
      context.workspace as unknown as WorkspaceLike,
    );
  }

  override async handle(context: ControlContext): Promise<string> {
    const raw = String(context.args["_raw_args"] ?? "");
    const [subcommand, subargs] = splitSubcommand(raw);
    if (
      subcommand === "" ||
      subcommand === "help" ||
      subcommand === "--help" ||
      subcommand === "-h"
    ) {
      return CHECKPOINT_HELP;
    }
    switch (subcommand) {
      case "auto":
        return this.handleAuto(context, subargs);
      case "timeline":
        return this.handleTimeline(context, subargs);
      case "snapshot":
        return this.handleSnapshot(context, subargs);
      case "restore":
        return this.handleRestore(context, subargs);
      case "gc":
        return this.handleGc(context, subargs);
      case "reset":
        return this.handleReset(context, subargs);
      default:
        return `Unknown subcommand \`${subcommand}\`.\n\n${CHECKPOINT_HELP}`;
    }
  }

  private async handleAuto(
    context: ControlContext,
    raw: string,
  ): Promise<string> {
    const engine = await this.engineFor(context);
    const arg = raw.trim().toLowerCase();
    if (["on", "true", "enable", "1"].includes(arg)) {
      const [, debounceSeconds] = await engine.setAutoEnabled(true);
      return (
        "**Auto checkpoint enabled**\n\n" +
        "A checkpoint will be created after each completed, non-command response " +
        `(debounce: ${debounceSeconds}s).\n\nDisable: \`/checkpoint auto off\``
      );
    }
    if (["off", "false", "disable", "0"].includes(arg)) {
      await engine.setAutoEnabled(false);
      return (
        "**Auto checkpoint disabled**\n\n" +
        "Use `/checkpoint snapshot [name]` to save checkpoints manually."
      );
    }
    if (arg) throw new CheckpointError("Usage: `/checkpoint auto [on|off]`");
    const [enabled] = await engine.autoSettings();
    const status = enabled ? "enabled" : "disabled";
    return (
      `**Auto checkpoint: ${status}**\n\n` +
      "- Enable: `/checkpoint auto on`\n- Disable: `/checkpoint auto off`"
    );
  }

  private async handleTimeline(
    context: ControlContext,
    raw: string,
  ): Promise<string> {
    validateFlags(raw, new Set(["--all"]), ["--limit="]);
    const engine = await this.engineFor(context);
    const includeAll = parseFlags(raw).has("--all");
    const entries = await engine.timeline({
      session_id: context.sessionId,
      user_id: context.userId,
      channel: contextChannel(context),
      limit: parseLimit(
        raw,
        engine.timelineDefaultLimit,
        engine.timelineMaxLimit,
      ),
      includeAll,
    });
    return renderTimeline(entries, {
      queryPreviewChars: engine.queryPreviewChars,
      includeAll,
    });
  }

  private async handleSnapshot(
    context: ControlContext,
    raw: string,
  ): Promise<string> {
    const engine = await this.engineFor(context);
    const name = await engine.snapshot({
      session_id: context.sessionId,
      user_id: context.userId,
      channel: contextChannel(context),
      message: raw,
    });
    return (
      "**Snapshot created**\n\n" +
      `- Name: \`${name}\`\n- Restore: \`/checkpoint restore ${name} --dry-run\``
    );
  }

  private async handleRestore(
    context: ControlContext,
    raw: string,
  ): Promise<string> {
    const flags = parseFlags(raw);
    validateFlags(
      raw,
      new Set([
        "--include-memory",
        "--include-files",
        "--files",
        "--dry-run",
        "--confirm",
      ]),
      ["--files="],
    );
    const includeMemory = flags.has("--include-memory");
    const includeFiles = flags.has("--include-files");
    const selectedFiles = parseSelectedFiles(raw);
    if (selectedFiles !== null && !includeFiles) {
      throw new CheckpointError(
        "`--files` can only be used together with `--include-files`.",
      );
    }
    const dryRun = flags.has("--dry-run");
    const confirm = flags.has("--confirm");
    if (dryRun && confirm) {
      throw new CheckpointError(
        "`--dry-run` and `--confirm` cannot be used together.",
      );
    }
    const target = firstPositional(raw);
    if (!target) {
      throw new CheckpointError(
        "Usage: /checkpoint restore <N | snap_name | sha> [--dry-run | --confirm]",
      );
    }
    if (includeFiles && selectedFiles === null && !dryRun) {
      const memoryFlag = includeMemory ? " --include-memory" : "";
      if (confirm) {
        throw new CheckpointError(
          "Applying workspace-file restore requires `--files`. " +
            "Preview candidates with `--include-files --dry-run`, " +
            "then select one or more paths.",
        );
      }
      return (
        "**File selection required**\n\n" +
        "Preview the changed workspace files, then explicitly select the paths to restore.\n\n" +
        `- Preview: \`/checkpoint restore ${target}${memoryFlag} --include-files --dry-run\`\n` +
        `- Apply: \`/checkpoint restore ${target}${memoryFlag} --include-files --files <path...> --confirm\``
      );
    }
    if (!dryRun && !confirm) {
      let extraFlags = "";
      if (includeMemory) extraFlags += " --include-memory";
      if (includeFiles) {
        extraFlags += " --include-files";
        extraFlags += formatSelectedFiles(selectedFiles);
      }
      const scope = ["conversation"];
      if (includeMemory) scope.push("memory");
      if (includeFiles) scope.push("workspace files");
      return (
        "**Confirmation required**\n\n" +
        `- Target: \`${target}\`\n- Scope: ${scope.join(" + ")}\n\n` +
        `- Preview: \`/checkpoint restore ${target}${extraFlags} --dry-run\`\n` +
        `- Apply: \`/checkpoint restore ${target}${extraFlags} --confirm\`\n\n` +
        "A safety checkpoint is created before applying changes."
      );
    }
    const engine = await this.engineFor(context);
    const identity = {
      session_id: context.sessionId,
      user_id: context.userId,
      channel: contextChannel(context),
    };
    const result = includeFiles
      ? await engine.restoreWithFiles({
          ...identity,
          target,
          dry_run: dryRun,
          include_memory: includeMemory,
          selected_files: selectedFiles ?? null,
        })
      : includeMemory
        ? await engine.restoreWithMemory({
            ...identity,
            target,
            dry_run: dryRun,
          })
        : await engine.restore({ ...identity, target, dry_run: dryRun });
    return renderRestore(result);
  }

  private async handleGc(
    context: ControlContext,
    raw: string,
  ): Promise<string> {
    const flags = parseFlags(raw);
    validateFlags(
      raw,
      new Set(["--dry-run", "--confirm", "--compact", "--all-sessions"]),
    );
    const dryRun = flags.has("--dry-run");
    const confirm = flags.has("--confirm");
    if (dryRun && confirm) {
      throw new CheckpointError(
        "`--dry-run` and `--confirm` cannot be used together.",
      );
    }
    if (!dryRun && !confirm) {
      let selected = "";
      if (flags.has("--compact")) selected += " --compact";
      if (flags.has("--all-sessions")) selected += " --all-sessions";
      return (
        "**Confirmation required**\n\n" +
        "GC removes eligible automatic and pre-restore checkpoints. Named snapshots are kept.\n\n" +
        `- Preview: \`/checkpoint gc${selected} --dry-run\`\n` +
        `- Apply: \`/checkpoint gc${selected} --confirm\`\n` +
        "- Aggressive: `/checkpoint gc --compact --confirm`\n" +
        "- All sessions: `/checkpoint gc --all-sessions --confirm`"
      );
    }
    const engine = await this.engineFor(context);
    const result = await engine.gc({
      session_id: context.sessionId,
      user_id: context.userId,
      channel: contextChannel(context),
      compact: flags.has("--compact"),
      allSessions: flags.has("--all-sessions"),
      dryRun,
    });
    return renderGc(result);
  }

  private async handleReset(
    context: ControlContext,
    raw: string,
  ): Promise<string> {
    validateFlags(raw, new Set(["--confirm"]));
    if (!parseFlags(raw).has("--confirm")) {
      return (
        "**Reset checkpoint data?**\n\n" +
        "This permanently deletes automatic checkpoints, named snapshots, safety checkpoints, and checkpoint settings for this workspace.\n\n" +
        "Conversation files, memory, and user workspace files are not deleted.\n\n" +
        "Run `/checkpoint reset --confirm` to continue."
      );
    }
    const engine = await this.engineFor(context);
    await engine.reset();
    return (
      "**Checkpoint data reset**\n\n" +
      "The checkpoint store was deleted and reinitialized. Automatic checkpoints are off by default."
    );
  }
}
