import { mkdir, rename, writeFile, readFile, unlink } from "node:fs/promises";
import { dirname, relative } from "node:path";
import {
  FactError,
  hash,
  lifecycle,
  normalized,
  validDate,
  type Fact,
} from "./facts.ts";
import { memoryPath, type MemoryIndex } from "./memory-index.ts";
import type { ReMeLightSettings } from "./memory-config.ts";

const defaults = {
  enabled: true,
  graceDays: 30,
  journalDays: 90,
  digestDays: 365,
  reviewDays: 90,
  warningMiB: 1024,
};
type Policy = typeof defaults;
function policy(data: Record<string, unknown>): Policy {
  const result = { ...defaults };
  if (typeof data.enabled !== "boolean")
    throw new FactError("Invalid cleanup switch");
  result.enabled = data.enabled;
  for (const field of [
    "graceDays",
    "journalDays",
    "digestDays",
    "reviewDays",
    "warningMiB",
  ] as const) {
    const value = data[field];
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < 1 ||
      value > (field === "warningMiB" ? 1048576 : 36500)
    )
      throw new FactError("Invalid " + field);
    result[field] = value;
  }
  return result;
}
const days = (today: string, date: string) =>
  (Date.parse(today) - Date.parse(date)) / 86400000;

export class MemoryStorage {
  constructor(
    private ws: string,
    private config: ReMeLightSettings,
    private index: MemoryIndex,
  ) {
    index.db
      .exec(`CREATE TABLE IF NOT EXISTS generated(path TEXT PRIMARY KEY,revision TEXT);
 CREATE TABLE IF NOT EXISTS retention(id INTEGER PRIMARY KEY,policy TEXT,reviewed TEXT,checks TEXT,warned INTEGER DEFAULT 0);
 INSERT OR IGNORE INTO retention(id) VALUES(1);`);
  }
  private state() {
    const row = this.index.db
      .query<
        {
          policy: string | null;
          reviewed: string | null;
          checks: string | null;
          warned: number;
        },
        []
      >("SELECT * FROM retention WHERE id=1")
      .get()!;
    let storedPolicy: Policy = defaults;
    if (row.policy) {
      try {
        storedPolicy = policy(
          JSON.parse(row.policy) as Record<string, unknown>,
        );
      } catch (e) {
        console.error(
          "Stored memory retention policy is invalid; using defaults:",
          e instanceof Error ? e.message : "parse error",
        );
      }
    }
    let checks = new Set<string>();
    if (row.checks) {
      try {
        const parsed: unknown = JSON.parse(row.checks);
        if (Array.isArray(parsed))
          checks = new Set(
            parsed.filter((v): v is string => typeof v === "string"),
          );
      } catch {
        console.error("Stored memory review checks are invalid; ignoring them");
      }
    }
    return {
      policy: storedPolicy,
      reviewed: row.reviewed ?? "",
      checks,
      warned: !!row.warned,
    };
  }
  checks() {
    return this.state().checks;
  }
  async write(absolute: string, content: string, previous: string) {
    await mkdir(dirname(absolute), { recursive: true });
    const tmp = absolute + "." + crypto.randomUUID() + ".tmp";
    await writeFile(tmp, content, { mode: 0o600 });
    await rename(tmp, absolute);
    const path = relative(this.ws, absolute).replaceAll("\\", "/");
    if (!previous)
      this.index.db
        .query("INSERT OR REPLACE INTO generated VALUES(?,?)")
        .run(path, hash(content));
    else
      this.index.db
        .query("UPDATE generated SET revision=? WHERE path=? AND revision=?")
        .run(hash(content), path, hash(previous));
  }
  private review(facts: Fact[], today: string) {
    const seen = new Map<string, string>();
    const checks = new Set<string>();
    for (const f of facts) {
      if (lifecycle(f, today) !== "longTerm") continue;
      if (days(today, f.date) >= 365) checks.add(f.revision);
      for (const key of [
        "key:" + normalized(f.key),
        "body:" + normalized(f.fact),
      ]) {
        const k = dirname(f.path) + "/" + key;
        const previous = seen.get(k);
        if (previous) {
          checks.add(previous);
          checks.add(f.revision);
        }
        seen.set(k, f.revision);
      }
    }
    this.index.db
      .query("UPDATE retention SET reviewed=?,checks=? WHERE id=1")
      .run(today, JSON.stringify([...checks]));
    return checks;
  }
  async run(
    facts: Fact[],
    today: string,
    data: Record<string, unknown>,
    notify?: (action: string, body: string) => void,
  ) {
    const state = this.state();
    const scheduled = data.action === "scheduled";
    if (data.action === "save") {
      state.policy = policy(data);
      this.index.db
        .query("UPDATE retention SET policy=? WHERE id=1")
        .run(JSON.stringify(state.policy));
    }
    const p = state.policy;
    const clean = data.action === "clean" || (scheduled && p.enabled);
    const { dailyDir, digestDir } = this.config;
    const byPath = new Map(facts.map((f) => [f.path, f]));
    const files = await this.index.inventory();
    const candidates = [];
    const journals = [];
    for (const file of files) {
      if (!file.revision) continue;
      const f = byPath.get(file.path);
      if (f) {
        if (
          f.pinned ||
          f.manual ||
          f.pending ||
          f.revision !== file.revision ||
          lifecycle(f, today) !== "expired"
        )
          continue;
        const age = f.expires
          ? days(today, f.expires)
          : days(today, f.date) - (f.importance <= 2 ? 30 : 180);
        if (age >= p.graceDays) candidates.push(file);
        continue;
      }
      const date = file.path.split("/").at(-1)!.replace(/\.md$/, "");
      if (!validDate(date)) continue;
      const dir = dirname(file.path);
      const journal =
        dir === dailyDir ||
        (dir.startsWith(dailyDir + "/") &&
          /^channels\/[a-f0-9]{32}$/.test(dir.slice(dailyDir.length + 1)));
      const digest = ["auto_dream", "auto_fin", "daily_paper"].some(
        (action) => dir === digestDir + "/" + action,
      );
      if (journal && days(today, date) < p.journalDays) {
        journals.push(file);
        continue;
      }
      if (!journal && !(digest && days(today, date) >= p.digestDays)) continue;
      if (
        hash(await readFile(memoryPath(this.ws, file.path), "utf8")) ===
        file.revision
      )
        candidates.push(file);
    }
    const token = hash(
      JSON.stringify([p, candidates.map((f) => [f.path, f.revision])]),
    );
    if (data.action === "clean" && data.token !== token)
      throw new FactError("Cleanup preview changed", 409);
    let removed = 0;
    const removedFacts = new Set<string>();
    if (clean) {
      for (const f of candidates) {
        const path = memoryPath(this.ws, f.path);
        if (hash(await readFile(path, "utf8")) !== f.revision) continue;
        await unlink(path);
        if (byPath.has(f.path)) removedFacts.add(f.path);
        removed++;
      }
      if (removedFacts.size)
        for (const journal of journals) {
          const path = memoryPath(this.ws, journal.path);
          const body = await readFile(path, "utf8");
          if (hash(body) !== journal.revision) continue;
          const updated = body
            .split("\n")
            .filter((line) => {
              const target = /^- \[\[([^|]+)\|/.exec(line)?.[1];
              return !target || !removedFacts.has(target);
            })
            .join("\n");
          if (updated !== body) await this.write(path, updated, body);
        }
      await this.index.compact();
      if (!state.reviewed || days(today, state.reviewed) >= p.reviewDays) {
        state.checks = this.review(facts, today);
        state.reviewed = today;
        if (state.checks.size)
          notify?.("memory_review", "待复核的长期记忆 · " + state.checks.size);
      }
    }
    const current = removed ? await this.index.inventory() : files;
    const bytes =
      current.reduce((n, f) => n + f.bytes, 0) + this.index.databaseBytes();
    const warning = bytes >= p.warningMiB * 1048576;
    if (scheduled) {
      if (warning && !state.warned)
        notify?.(
          "memory_storage",
          "记忆空间已达到预警值 · " + Math.ceil(bytes / 1048576) + " MiB",
        );
      this.index.db
        .query("UPDATE retention SET warned=? WHERE id=1")
        .run(Number(warning));
    }
    const expired = facts.filter(
      (f) => lifecycle(f, today) === "expired",
    ).length;
    const deletedFacts = removedFacts.size;
    return {
      policy: p,
      bytes,
      warning,
      expired: expired - deletedFacts,
      total: facts.length - deletedFacts,
      reviewed: state.reviewed,
      review: facts.filter((f) => state.checks.has(f.revision)).length,
      token,
      count: clean ? 0 : candidates.length,
      reclaim: clean ? 0 : candidates.reduce((n, f) => n + f.bytes, 0),
      removed,
    };
  }
}
