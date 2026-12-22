import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  normalizeJob,
  type CronExecutionRecord,
  type CronJobSpec,
} from "./models.ts";
// Port of app/crons/repo/json_repo.py: jobs.json plus per-job history
// files under jobs_history/, history filenames URL-encoded like the
// Python quote(job_id, safe="") mapping.
export interface JobsFileData {
  version: number;
  jobs: CronJobSpec[];
}
function stableStringify(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (typeof v === "object" && v !== null) {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(v).sort())
        out[key] = sort((v as Record<string, unknown>)[key]);
      return out;
    }
    return v;
  };
  return JSON.stringify(sort(value), null, 2);
}
function writeJsonAtomicSorted(path: string, payload: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  const tmp = path + ".tmp";
  writeFileSync(tmp, stableStringify(payload), "utf8");
  renameSync(tmp, path);
}
function readJsonFile(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8")) as unknown;
}
export class JobsStore {
  readonly path: string;
  readonly historyDir: string;
  constructor(jobsPath: string) {
    this.path = jobsPath;
    this.historyDir = join(jobsPath, "..", "jobs_history");
  }
  load(): JobsFileData {
    if (!existsSync(this.path)) return { version: 2, jobs: [] };
    const data = readJsonFile(this.path);
    const doc =
      typeof data === "object" && data !== null && !Array.isArray(data)
        ? (data as Record<string, unknown>)
        : {};
    const rawJobs = Array.isArray(doc.jobs) ? doc.jobs : [];
    const jobs: CronJobSpec[] = [];
    for (const raw of rawJobs) {
      try {
        jobs.push(normalizeJob(raw, { legacyRuntime: true }));
      } catch (exc) {
        console.warn(
          "Skipping invalid cron job in " + this.path + ": " + String(exc),
        );
      }
    }
    return {
      version: typeof doc.version === "number" ? doc.version : 2,
      jobs,
    };
  }
  save(data: JobsFileData): void {
    writeJsonAtomicSorted(this.path, {
      version: data.version,
      jobs: data.jobs,
    });
  }
  listJobs(): CronJobSpec[] {
    return this.load().jobs;
  }
  getJob(jobId: string): CronJobSpec | null {
    return this.load().jobs.find((j) => j.id === jobId) ?? null;
  }
  upsertJob(spec: CronJobSpec): void {
    const data = this.load();
    const index = data.jobs.findIndex((j) => j.id === spec.id);
    if (index >= 0) data.jobs[index] = spec;
    else data.jobs.push(spec);
    this.save(data);
  }
  deleteJob(jobId: string): boolean {
    const data = this.load();
    const before = data.jobs.length;
    data.jobs = data.jobs.filter((j) => j.id !== jobId);
    if (data.jobs.length === before) return false;
    this.save(data);
    return true;
  }
  historyPath(jobId: string): string {
    return join(this.historyDir, encodeURIComponent(jobId) + ".json");
  }
  getHistory(jobId: string): CronExecutionRecord[] {
    const path = this.historyPath(jobId);
    if (!existsSync(path)) return [];
    try {
      const data = readJsonFile(path);
      if (!Array.isArray(data)) return [];
      return data.filter(
        (item): item is CronExecutionRecord =>
          typeof item === "object" && item !== null && !Array.isArray(item),
      );
    } catch {
      return [];
    }
  }
  appendHistory(
    jobId: string,
    record: CronExecutionRecord,
    limit = 50,
  ): CronExecutionRecord[] {
    const records = this.getHistory(jobId);
    records.unshift(record);
    records.length = Math.min(records.length, limit);
    writeJsonAtomicSorted(this.historyPath(jobId), records);
    return records;
  }
  deleteHistory(jobId: string): void {
    try {
      unlinkSync(this.historyPath(jobId));
    } catch {
      void 0;
    }
  }
  pruneOrphanHistory(validJobIds: Set<string>): void {
    if (!existsSync(this.historyDir)) return;
    const valid = new Set(
      [...validJobIds].map((id) => encodeURIComponent(id) + ".json"),
    );
    for (const name of readdirSync(this.historyDir)) {
      if (name.endsWith(".json") && !valid.has(name)) {
        try {
          unlinkSync(join(this.historyDir, name));
        } catch {
          void 0;
        }
      }
    }
  }
}
function backupAndRewrite(
  path: string,
  data: Record<string, unknown>,
  mutate: (doc: Record<string, unknown>) => boolean,
  label: string,
): boolean {
  let mutated: boolean;
  try {
    mutated = mutate(data);
  } catch {
    return false;
  }
  if (!mutated) return false;
  try {
    const backup =
      path.replace(/(\.[^.]+)$/, "") +
      "." +
      crypto.randomUUID().slice(0, 8) +
      label +
      ".bak";
    copyFileSync(path, backup);
    const tmp = path + ".tmp";
    writeFileSync(tmp, stableStringify(data) + "\n", "utf8");
    renameSync(tmp, path);
    console.warn(
      `Migrated cron jobs.json (${label}): ${path} (backup: ${backup})`,
    );
    return true;
  } catch (exc) {
    console.error("Failed to migrate cron jobs.json: " + String(exc));
    return false;
  }
}
export function migrateLegacyWeixinJobsFile(jobsPath: string): void {
  if (!existsSync(jobsPath)) return;
  let data: Record<string, unknown>;
  try {
    const parsed = readJsonFile(jobsPath);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      return;
    data = parsed as Record<string, unknown>;
  } catch {
    return;
  }
  backupAndRewrite(
    jobsPath,
    data,
    (doc) => {
      let mutated = false;
      const jobs = Array.isArray(doc.jobs) ? doc.jobs : [];
      for (const jobRaw of jobs) {
        if (typeof jobRaw !== "object" || jobRaw === null) continue;
        const dispatch = (jobRaw as Record<string, unknown>).dispatch as Record<
          string,
          unknown
        > | null;
        const target = dispatch?.target as Record<string, unknown> | null;
        const sid = target?.session_id;
        if (typeof sid === "string" && sid.startsWith("weixin:")) {
          target!.session_id = "wechat:" + sid.slice("weixin:".length);
          mutated = true;
        }
      }
      return mutated;
    },
    ".weixin-migrate",
  );
}
export function migrateFinalModeToStream(jobsPath: string): void {
  if (!existsSync(jobsPath)) return;
  let data: Record<string, unknown>;
  try {
    const parsed = readJsonFile(jobsPath);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      return;
    data = parsed as Record<string, unknown>;
  } catch {
    return;
  }
  if (typeof data.version === "number" && data.version >= 2) return;
  const jobs = Array.isArray(data.jobs) ? data.jobs : [];
  let mutated = false;
  for (const jobRaw of jobs) {
    if (typeof jobRaw !== "object" || jobRaw === null) continue;
    const dispatch = (jobRaw as Record<string, unknown>).dispatch as Record<
      string,
      unknown
    > | null;
    if (dispatch && dispatch.mode === "final") {
      dispatch.mode = "stream";
      mutated = true;
    }
  }
  data.version = 2;
  try {
    if (mutated) {
      const backup =
        jobsPath.replace(/(\.[^.]+)$/, "") +
        "." +
        crypto.randomUUID().slice(0, 8) +
        ".final-mode-migrate.bak";
      copyFileSync(jobsPath, backup);
    }
    const tmp = jobsPath + ".tmp";
    writeFileSync(tmp, stableStringify(data) + "\n", "utf8");
    renameSync(tmp, jobsPath);
    if (mutated)
      console.warn(
        "Migrated cron dispatch mode 'final' -> 'stream': " + jobsPath,
      );
  } catch (exc) {
    console.warn("Failed to bump/migrate jobs.json version: " + String(exc));
  }
}
