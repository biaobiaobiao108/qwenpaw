// Port of checkpoints/render.py.
import { refDisplayName, refKind, refSessionKey } from "./policy.ts";
import type { CheckpointEntry, GcResult, RestoreResult } from "./models.ts";

function formatTimestamp(timestampMs: number): string {
  const date = new Date(timestampMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  let offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  offsetMinutes = Math.abs(offsetMinutes);
  const offH = pad(Math.floor(offsetMinutes / 60));
  const offM = pad(offsetMinutes % 60);
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())} ${sign}${offH}${offM}`
  );
}

export function renderTimeline(
  entries: CheckpointEntry[],
  opts: { queryPreviewChars: number; includeAll?: boolean },
): string {
  if (!entries.length) {
    const scope = opts.includeAll ? "this workspace" : "this session";
    return (
      `**Checkpoint timeline**\n\nNo checkpoints found for ${scope}.\n\n` +
      "- Create one: `/checkpoint snapshot [name]`\n" +
      "- Enable automatic checkpoints: `/checkpoint auto on`"
    );
  }
  const showSessions = new Set(entries.map((e) => e.session_key)).size > 1;
  const lines = ["**Checkpoint timeline**"];
  if (showSessions) {
    const bySession = new Map<string, CheckpointEntry[]>();
    for (const entry of entries) {
      const list = bySession.get(entry.session_key) ?? [];
      list.push(entry);
      bySession.set(entry.session_key, list);
    }
    for (const [session, sessionEntries] of bySession) {
      lines.push("", `Session \`${session}\``);
      lines.push(...renderTimelineGraph(sessionEntries));
    }
  } else {
    lines.push(...renderTimelineGraph(entries));
  }
  let header = "| # | HEAD | Type | Name | SHA | Time | Query |";
  let separator = "|--:|:----:|------|------|-----|------|-------|";
  if (showSessions) {
    header = "| # | Session | HEAD | Type | Name | SHA | Time | Query |";
    separator = "|--:|---------|:----:|------|------|-----|------|-------|";
  }
  lines.push("", header, separator);
  const kindLabels: Record<string, string> = {
    auto: "auto",
    snap: "snapshot",
    "pre-restore": "pre-restore",
  };
  for (const entry of entries) {
    const idx =
      entry.restore_index !== null && entry.restore_index !== undefined
        ? String(entry.restore_index)
        : "-";
    const kindLabel = kindLabels[entry.kind] ?? entry.kind;
    let name = entry.kind === "snap" && entry.name ? entry.name : "";
    const dateText = formatTimestamp(entry.timestamp_ms);
    let query = entry.query
      ? entry.query.split(/\s+/).filter(Boolean).join(" ")
      : "";
    if (query.length > opts.queryPreviewChars) {
      query = query.slice(0, opts.queryPreviewChars - 3) + "...";
    }
    query = escapeTable(query);
    name = escapeTable(name);
    const values = [
      idx,
      entry.is_head ? "*" : "",
      kindLabel,
      name ? `\`${name}\`` : "",
      `\`${entry.commit.slice(0, 8)}\``,
      dateText,
      query,
    ];
    if (showSessions)
      values.splice(1, 0, `\`${escapeTable(entry.session_key)}\``);
    lines.push(`| ${values.join(" | ")} |`);
  }
  lines.push(
    "",
    `Showing ${entries.length} checkpoint(s).`,
    "Restore by number: `/checkpoint restore #N --dry-run`",
  );
  return lines.join("\n");
}

function escapeTable(value: string): string {
  return (value ?? "").replaceAll("|", "\\|").replaceAll("`", "\\`");
}

export function restoreConfirmCommand(result: RestoreResult): string {
  let command = `/checkpoint restore ${result.commit}`;
  if (result.include_memory) command += " --include-memory";
  if (result.include_files && result.file_paths.length) {
    command += " --include-files";
    for (const path of result.file_paths) {
      command += ` --files "${path.replaceAll('"', '\\"')}"`;
    }
  }
  return `${command} --confirm`;
}

function renderTimelineGraph(entries: CheckpointEntry[]): string[] {
  const byCommit = new Map(entries.map((e) => [e.commit, e]));
  const head = entries.find((e) => e.is_head) ?? null;
  const active = new Set<string>();
  let current: CheckpointEntry | null | undefined = head;
  while (current && !active.has(current.commit)) {
    active.add(current.commit);
    current = current.parent_commit
      ? byCommit.get(current.parent_commit)
      : undefined;
  }
  const children = new Map<string | null, CheckpointEntry[]>();
  for (const entry of entries) {
    const parent =
      entry.parent_commit && byCommit.has(entry.parent_commit)
        ? entry.parent_commit
        : null;
    const list = children.get(parent) ?? [];
    list.push(entry);
    children.set(parent, list);
  }
  for (const siblings of children.values()) {
    siblings.sort((a, b) => {
      const aIn = active.has(a.commit) ? 0 : 1;
      const bIn = active.has(b.commit) ? 0 : 1;
      return aIn - bIn || a.timestamp_ms - b.timestamp_ms;
    });
  }
  const graphLines = ["ROOT"];
  const visited = new Set<string>();
  const kindLabels: Record<string, string> = {
    snap: "snapshot",
    "pre-restore": "safety",
  };
  const walk = (parent: string | null, prefix: string): void => {
    const siblings = children.get(parent) ?? [];
    siblings.forEach((entry, i) => {
      if (visited.has(entry.commit)) return;
      visited.add(entry.commit);
      const isLast = i === siblings.length - 1;
      const connector = isLast ? "\\-- " : "+-- ";
      const marker = entry.is_head ? "*" : active.has(entry.commit) ? "o" : "x";
      const idx =
        entry.restore_index !== null && entry.restore_index !== undefined
          ? String(entry.restore_index)
          : "-";
      const indexLabel = idx !== "-" ? ` #${idx}` : "";
      const name = entry.kind === "snap" && entry.name ? ` ${entry.name}` : "";
      const kindLabel = kindLabels[entry.kind] ?? entry.kind;
      graphLines.push(
        `${prefix}${connector}${marker}${indexLabel} ${kindLabel}${name} ${entry.commit.slice(0, 8)}`,
      );
      walk(entry.commit, prefix + (isLast ? "    " : "|   "));
    });
  };
  walk(null, "");
  return [
    "",
    "```text",
    `  * = HEAD    o = active path    x = branch    (${entries.length} entries)`,
    "",
    ...graphLines,
    "```",
  ];
}

export function renderRestore(result: RestoreResult): string {
  const title = result.dry_run ? "Restore preview" : "Restore complete";
  const action = result.dry_run ? "Would restore" : "Restored";
  const deleteAction = result.dry_run ? "Would delete" : "Deleted";
  const scopeParts = ["conversation"];
  if (result.include_memory) scopeParts.push("memory");
  if (result.include_files) scopeParts.push("files");
  const conversationPaths = result.restored_paths.filter((p) =>
    p.startsWith(".qwenpaw-checkpoint/"),
  );
  const changedPaths = result.restored_paths.filter(
    (p) => !p.startsWith(".qwenpaw-checkpoint/"),
  );
  const showAllPaths = result.dry_run && result.include_files;
  const lines = [
    `**${title}**`,
    "",
    `- Target: \`${result.target}\``,
    `- Commit: \`${result.commit.slice(0, 12)}\``,
    `- Scope: ${scopeParts.join(" + ")}`,
    `- Conversation: ${result.dry_run ? "would be restored" : "restored"}`,
  ];
  if (changedPaths.length) {
    lines.push("", `**${action} (${changedPaths.length})**`);
    const shown = showAllPaths ? changedPaths : changedPaths.slice(0, 20);
    for (const path of shown) lines.push(`- \`${path}\``);
    if (!showAllPaths && changedPaths.length > 20) {
      lines.push(`- ... and ${changedPaths.length - 20} more`);
    }
  }
  if (result.deleted_paths.length) {
    lines.push("", `**${deleteAction} (${result.deleted_paths.length})**`);
    const shown = showAllPaths
      ? result.deleted_paths
      : result.deleted_paths.slice(0, 20);
    for (const path of shown) lines.push(`- \`${path}\``);
    if (!showAllPaths && result.deleted_paths.length > 20) {
      lines.push(`- ... and ${result.deleted_paths.length - 20} more`);
    }
  }
  if (
    (result.include_memory || result.include_files) &&
    !changedPaths.length &&
    !result.deleted_paths.length
  ) {
    lines.push("", "No memory or workspace file changes are needed.");
  }
  if (result.pre_restore_ref) {
    lines.push("", `Safety checkpoint: \`${result.pre_restore_ref}\``);
  }
  if (result.dry_run) {
    lines.push(
      "",
      "No changes were made with '--dry-run'.",
      "",
      "Apply this exact checkpoint:",
      "```text",
      restoreConfirmCommand(result),
      "```",
    );
  } else if (conversationPaths.length) {
    lines.push("", "The restored context will be used by the next turn.");
  }
  return lines.join("\n");
}

export function renderGc(result: GcResult): string {
  const title = result.dry_run
    ? "Checkpoint cleanup preview"
    : "Checkpoint cleanup complete";
  const lines = [
    `**${title}**`,
    "",
    `- ${result.dry_run ? "Would remove" : "Removed"}: ${result.deleted_refs.length} eligible checkpoint(s)`,
    `- Kept by retention policy: ${result.kept_refs.length}`,
  ];
  if (result.deleted_refs.length) {
    lines.push("", "**Checkpoints**");
    for (const ref of result.deleted_refs.slice(0, 15)) {
      const kind = refKind(ref);
      const name = refDisplayName(ref) || refSessionKey(ref) || ref;
      lines.push(`- \`${name}\` (${kind})`);
    }
    if (result.deleted_refs.length > 15) {
      lines.push(`- ... and ${result.deleted_refs.length - 15} more`);
    }
  } else {
    lines.push("", "Nothing is eligible for cleanup.");
  }
  if (result.dry_run) {
    lines.push("", "No changes were made. Add `--confirm` to apply.");
  }
  return lines.join("\n");
}
