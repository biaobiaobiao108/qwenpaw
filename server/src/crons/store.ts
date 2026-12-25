import {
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
// jobs.json plus per-job history files under jobs_history/;
// history filenames are quote(job_id, safe="")-encoded.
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
function storedId(job: unknown) {
  return job && typeof job === "object" && "id" in job ? job.id : undefined;
}
export class JobsStore {
  readonly path: string;
  readonly historyDir: string;
  constructor(jobsPath: string) {
    this.path = jobsPath;
    this.historyDir = join(jobsPath, "..", "jobs_history");
  }
  private readDocument(): Record<string, unknown> & { jobs: unknown[] } {
    if (!existsSync(this.path)) return { version: 2, jobs: [] };
    const data = readJsonFile(this.path);
    const doc =
      typeof data === "object" && data !== null && !Array.isArray(data)
        ? (data as Record<string, unknown>)
        : {};
    if (!Array.isArray(doc.jobs))
      throw new Error("Invalid jobs file: " + this.path);
    return { ...doc, jobs: doc.jobs };
  }
  load(): JobsFileData {
    const doc = this.readDocument();
    const jobs: CronJobSpec[] = [];
    for (const raw of doc.jobs) {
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
  listJobs(): CronJobSpec[] {
    return this.load().jobs;
  }
  getJob(jobId: string): CronJobSpec | null {
    return this.load().jobs.find((j) => j.id === jobId) ?? null;
  }
  // Mutate the stored document directly so skipped and legacy records survive.
  upsertJob(spec: CronJobSpec): void {
    const data = this.readDocument();
    const index = data.jobs.findIndex((j) => storedId(j) === spec.id);
    if (index >= 0) data.jobs[index] = spec;
    else data.jobs.push(spec);
    writeJsonAtomicSorted(this.path, data);
  }
  deleteJob(jobId: string): boolean {
    const data = this.readDocument();
    const before = data.jobs.length;
    data.jobs = data.jobs.filter((j) => storedId(j) !== jobId);
    if (data.jobs.length === before) return false;
    writeJsonAtomicSorted(this.path, data);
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
  pruneOrphanHistory(): void {
    if (!existsSync(this.historyDir)) return;
    const valid = new Set(
      this.readDocument()
        .jobs.map(storedId)
        .filter((id): id is string => typeof id === "string")
        .map((id) => encodeURIComponent(id) + ".json"),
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
