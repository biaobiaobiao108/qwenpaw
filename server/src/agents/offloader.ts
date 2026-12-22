// Port of agents/offloader.py (QwenPawOffloader): compressed context
// goes to date-grouped JSONL under the dialog path; tool results go
// to individual text files (fresh uuid, or a deduplicated sha256
// archive for decision compaction). Retention cleanup deletes
// tool-result files unreferenced for the configured number of days.
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pythonJsonDumps } from "../runtime/schemas.ts";
import type { Msg, ToolResultBlock } from "../agentscope/message.ts";

function todayString(now: Date): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export class QwenPawOffloader {
  private readonly dialogPath: string;
  private readonly toolResultsDir: string;

  constructor(dialogPath: string, toolResultsDir: string) {
    this.dialogPath = dialogPath;
    this.toolResultsDir = toolResultsDir;
  }

  // Messages are grouped by the date part of their timestamp (now
  // when missing/unparseable), appended sorted by timestamp within
  // each date, one JSON object per line (Python json.dumps default
  // separators, ensure_ascii=False).
  offloadContext(msgs: Msg[], now: Date = new Date()): string {
    if (msgs.length === 0) return "";
    mkdirSync(this.dialogPath, { recursive: true });
    const byDate = new Map<string, Msg[]>();
    for (const msg of msgs) {
      let dateStr: string;
      try {
        // AS timestamps are "YYYY-MM-DD HH:MM:SS"; TS Msg stamps are
        // ISO with a T separator. Both share the 10-char date prefix.
        dateStr = msg.timestamp ? msg.timestamp.slice(0, 10) : todayString(now);
        if (!dateStr) dateStr = todayString(now);
      } catch {
        dateStr = todayString(now);
      }
      const list = byDate.get(dateStr);
      if (list) list.push(msg);
      else byDate.set(dateStr, [msg]);
    }
    let lastPath = "";
    for (const [dateStr, dateMsgs] of byDate) {
      const filepath = join(this.dialogPath, `${dateStr}.jsonl`);
      const sorted = [...dateMsgs].sort((a, b) =>
        (a.timestamp ?? "").localeCompare(b.timestamp ?? ""),
      );
      const lines = sorted
        .map((m) => pythonJsonDumps(JSON.parse(JSON.stringify(m)) as unknown))
        .join("\n");
      appendFileSync(filepath, `${lines}\n`, "utf8");
      lastPath = filepath;
      console.info(`Offloaded ${sorted.length} messages to ${filepath}`);
    }
    return lastPath;
  }

  offloadToolResult(
    sessionId: string,
    toolResult: ToolResultBlock,
    opts: { deduplicate?: boolean } = {},
  ): string {
    const output = toolResult.output ?? "";
    let content: string;
    if (Array.isArray(output)) {
      const parts: string[] = [];
      for (const block of output) {
        if (block.type === "text") parts.push(block.text);
      }
      content = parts.join("\n");
    } else {
      content = String(output);
    }
    if (opts.deduplicate) {
      const archiveId = createHash("sha256")
        .update(pythonJsonDumps([sessionId, toolResult.id, content]), "utf8")
        .digest("hex");
      mkdirSync(this.toolResultsDir, { recursive: true });
      const path = join(this.toolResultsDir, `${archiveId}.txt`);
      // Publish or renew without racing retention cleanup: an
      // existing archive only refreshes its mtime.
      if (existsSync(path)) {
        const now = new Date();
        utimesSync(path, now, now);
      } else {
        writeFileSync(path, content, "utf8");
      }
      return path;
    }
    mkdirSync(this.toolResultsDir, { recursive: true });
    const filepath = join(
      this.toolResultsDir,
      `${crypto.randomUUID().replace(/-/g, "")}.txt`,
    );
    writeFileSync(filepath, content, "utf8");
    console.info(`Offloaded tool result to ${filepath}`);
    return filepath;
  }

  cleanupExpired(retentionDays = 5, now: Date = new Date()): number {
    if (!existsSync(this.toolResultsDir)) return 0;
    const cutoff = now.getTime() - retentionDays * 24 * 60 * 60 * 1000;
    let deleted = 0;
    let failed = 0;
    for (const name of readdirSync(this.toolResultsDir)) {
      if (!name.endsWith(".txt")) continue;
      const fp = join(this.toolResultsDir, name);
      try {
        if (statSync(fp).mtimeMs < cutoff) {
          unlinkSync(fp);
          deleted += 1;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
        failed += 1;
        console.warn(
          `Failed to delete ${fp}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (deleted || failed) {
      console.info(
        `Cleaned up ${deleted} expired tool result files (${failed} failed)`,
      );
    }
    return deleted;
  }
}
