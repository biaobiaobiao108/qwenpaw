// Port of app/task_artifacts.py: spill oversized task results to
// WORKING_DIR/task_artifacts/<task_id>/result.json and serve only
// allowlisted names from the task's own directory.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
  renameSync,
} from "node:fs";
import { join } from "node:path";
import { pythonJsonDumps } from "../runtime/schemas.ts";

export const MAX_INLINE_RESULT_BYTES = 32 * 1024;
export const RESULT_ARTIFACT_NAME = "result.json";
const ALLOWED_ARTIFACTS = new Set([RESULT_ARTIFACT_NAME]);
const SAFE_TASK_ID = /^[A-Za-z0-9_-]{1,128}$/;

export class TaskArtifacts {
  readonly artifactsDir: string;
  constructor(workingDir: string) {
    this.artifactsDir = join(workingDir, "task_artifacts");
  }

  artifactDir(taskId: string): string {
    if (!SAFE_TASK_ID.test(String(taskId))) {
      throw new Error(`invalid task id: ${JSON.stringify(String(taskId))}`);
    }
    return join(this.artifactsDir, String(taskId));
  }

  private existingArtifactDir(taskId: string): string {
    if (!SAFE_TASK_ID.test(String(taskId))) {
      throw new Error(`invalid task id: ${JSON.stringify(String(taskId))}`);
    }
    const wanted = String(taskId);
    if (existsSync(this.artifactsDir)) {
      for (const entry of readdirSync(this.artifactsDir)) {
        const full = join(this.artifactsDir, entry);
        if (entry === wanted && statSync(full).isDirectory()) return full;
      }
    }
    throw new Error(`artifact directory not found: ${JSON.stringify(wanted)}`);
  }

  async prepareResult(
    taskId: string,
    result: unknown,
  ): Promise<{ inline: unknown; artifacts: Array<Record<string, unknown>> }> {
    if (result === null || result === undefined) {
      return { inline: null, artifacts: [] };
    }
    const payload = pythonJsonDumps(result);
    const bytes = Buffer.byteLength(payload, "utf8");
    if (bytes <= MAX_INLINE_RESULT_BYTES) {
      return { inline: result, artifacts: [] };
    }
    const dir = this.artifactDir(taskId);
    mkdirSync(dir, { recursive: true });
    const target = join(dir, RESULT_ARTIFACT_NAME);
    const tmp = `${target}.tmp-${process.pid}`;
    writeFileSync(tmp, payload, { encoding: "utf8", mode: 0o644 });
    renameSync(tmp, target);
    const rec = result as Record<string, unknown>;
    const inline: Record<string, unknown> = {};
    for (const key of ["status", "session_id", "error"]) {
      if (key in rec) inline[key] = rec[key];
    }
    return {
      inline,
      artifacts: [
        {
          name: RESULT_ARTIFACT_NAME,
          size: bytes,
          created_at: Date.now() / 1000,
        },
      ],
    };
  }

  readArtifact(taskId: string, name: string): Buffer {
    if (!ALLOWED_ARTIFACTS.has(name)) {
      throw new Error(`artifact not allowed: ${name}`);
    }
    const base = this.existingArtifactDir(taskId);
    const resolvedBase = realpathSync(base);
    const path = realpathSync(join(base, name));
    if (path !== resolvedBase && !path.startsWith(resolvedBase + "/")) {
      throw new Error(`artifact not allowed: ${name}`);
    }
    return readFileSync(path);
  }

  deleteTaskArtifactsSync(taskId: string): void {
    let base: string;
    try {
      base = this.artifactDir(taskId);
    } catch {
      return;
    }
    rmSync(base, { recursive: true, force: true });
  }

  cleanupOrphansSync(knownTaskIds: Set<string>): number {
    if (!existsSync(this.artifactsDir)) return 0;
    let removed = 0;
    for (const entry of readdirSync(this.artifactsDir)) {
      const full = join(this.artifactsDir, entry);
      if (statSync(full).isDirectory() && !knownTaskIds.has(entry)) {
        rmSync(full, { recursive: true, force: true });
        removed += 1;
      }
    }
    return removed;
  }
}
