import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

// Port of src/qwenpaw/token_usage (buffer + manager + storage) for the
// read and record paths the HTTP layer uses. On-disk format is the
// same token_usage.json: { date: { key: entry } } with unit-separator
// composite keys for tracked events and legacy "provider:model" keys
// readable on query.

export interface UsageStats {
  prompt_tokens: number;
  completion_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cache_eligible_input_tokens: number;
  cache_observed_calls: number;
  call_count: number;
}

export interface TokenUsageRecord extends UsageStats {
  date: string;
  provider_id: string;
  model: string;
  agent_id: string | null;
}

export interface UsageEvent {
  provider_id: string;
  model_name: string;
  prompt_tokens: number;
  completion_tokens: number;
  date_str: string;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  cache_eligible_input_tokens?: number;
  cache_observed?: boolean;
  agent_id?: string;
}

type Entry = {
  provider_id: string;
  model_name: string;
  prompt_tokens: number;
  completion_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cache_eligible_input_tokens: number;
  cache_observed_calls: number;
  call_count: number;
  agent_id: string;
  [k: string]: unknown;
};

export type CacheData = Record<string, Record<string, Entry>>;

export function emptyStats(): UsageStats {
  return {
    prompt_tokens: 0,
    completion_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    cache_eligible_input_tokens: 0,
    cache_observed_calls: 0,
    call_count: 0,
  };
}

export function tokenUsagePath(
  workingDir: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const file = env.QWENPAW_TOKEN_USAGE_FILE ?? "token_usage.json";
  return file.startsWith("~")
    ? join(workingDir, file.replace(/^~\/?/, ""))
    : join(workingDir, file);
}

export function applyEvent(cache: CacheData, ev: UsageEvent): void {
  const agentId = ev.agent_id ?? "";
  const key = [agentId, ev.provider_id, ev.model_name].join("\u001f");
  const day = (cache[ev.date_str] ??= {});
  const entry: Entry = (day[key] ??= {
    provider_id: ev.provider_id,
    model_name: ev.model_name,
    prompt_tokens: 0,
    completion_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    cache_eligible_input_tokens: 0,
    cache_observed_calls: 0,
    call_count: 0,
    agent_id: agentId,
  });
  entry.prompt_tokens += ev.prompt_tokens;
  entry.completion_tokens += ev.completion_tokens;
  entry.cache_read_tokens =
    (entry.cache_read_tokens ?? 0) + (ev.cache_read_tokens ?? 0);
  entry.cache_write_tokens =
    (entry.cache_write_tokens ?? 0) + (ev.cache_write_tokens ?? 0);
  entry.cache_eligible_input_tokens =
    (entry.cache_eligible_input_tokens ?? 0) +
    (ev.cache_eligible_input_tokens ?? 0);
  entry.cache_observed_calls =
    (entry.cache_observed_calls ?? 0) + (ev.cache_observed ? 1 : 0);
  entry.call_count += 1;
}

export class TokenUsageStore {
  readonly path: string;
  private cache: CacheData | null = null;
  private dirty = false;
  private queue: Promise<void> = Promise.resolve();

  constructor(path: string) {
    this.path = path;
  }

  private loadDisk(): CacheData {
    if (!existsSync(this.path)) return {};
    try {
      const text = readFileSync(this.path, "utf8");
      const data = (text.trim() ? JSON.parse(text) : {}) as unknown;
      if (typeof data !== "object" || data === null || Array.isArray(data))
        return {};
      return data as CacheData;
    } catch (exc) {
      console.warn(
        `token_usage: failed to read ${this.path} — starting with empty data: ${String(exc)}`,
      );
      return {};
    }
  }

  private ensureCache(): CacheData {
    this.cache ??= this.loadDisk();
    return this.cache;
  }

  record(ev: UsageEvent): void {
    applyEvent(this.ensureCache(), ev);
    this.dirty = true;
    void this.flushSoon();
  }

  recordUsage(
    providerId: string,
    modelName: string,
    promptTokens: number,
    completionTokens: number,
    opts: {
      agentId?: string;
      date?: Date;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
      cacheEligibleInputTokens?: number;
      cacheObserved?: boolean;
    } = {},
  ): void {
    const when = opts.date ?? new Date();
    this.record({
      provider_id: providerId,
      model_name: modelName,
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      date_str: toLocalIsoDate(when),
      ...(opts.agentId !== undefined ? { agent_id: opts.agentId } : {}),
      ...(opts.cacheReadTokens !== undefined
        ? { cache_read_tokens: opts.cacheReadTokens }
        : {}),
      ...(opts.cacheWriteTokens !== undefined
        ? { cache_write_tokens: opts.cacheWriteTokens }
        : {}),
      ...(opts.cacheEligibleInputTokens !== undefined
        ? { cache_eligible_input_tokens: opts.cacheEligibleInputTokens }
        : {}),
      ...(opts.cacheObserved !== undefined
        ? { cache_observed: opts.cacheObserved }
        : {}),
    });
  }

  private flushSoon(): Promise<void> {
    const run = this.queue.then(() => this.flushOnce());
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  flush(): Promise<void> {
    return this.flushSoon();
  }

  private flushOnce(): void {
    if (!this.cache || !this.dirty) return;
    this.dirty = false;
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      const tmp = this.path.replace(/\.json$/, ".tmp");
      writeFileSync(tmp, JSON.stringify(this.cache, null, 2), "utf8");
      renameSync(tmp, this.path);
    } catch (exc) {
      console.warn(`token_usage: failed to write ${this.path}: ${String(exc)}`);
      this.dirty = true;
    }
  }

  private query(
    start: string,
    end: string,
    modelName: string | null,
    providerId: string | null,
  ): TokenUsageRecord[] {
    const cache = this.ensureCache();
    const out: TokenUsageRecord[] = [];
    // Records are bucketed by local calendar date at write time; enumerate
    // calendar dates in [start, end] so keys line up regardless of timezone.
    for (
      let dateStr = start;
      dateStr <= end;
      dateStr = shiftIsoDate(dateStr, 1)
    ) {
      const byKey = cache[dateStr] ?? {};
      for (const [key, entry] of Object.entries(byKey)) {
        const recProvider = entry.provider_id ?? "";
        const recAgent = "agent_id" in entry ? (entry.agent_id ?? "") : null;
        let recModel = entry.model_name ?? "";
        if (!recModel) {
          if (key.includes("\u001f"))
            recModel = key.split("\u001f").pop() ?? "";
          else if (key.includes(":"))
            recModel = key.slice(key.indexOf(":") + 1);
          else recModel = key;
        }
        if (modelName !== null && recModel !== modelName) continue;
        if (providerId !== null && recProvider !== providerId) continue;
        out.push({
          date: dateStr,
          provider_id: recProvider,
          model: recModel,
          prompt_tokens: entry.prompt_tokens ?? 0,
          completion_tokens: entry.completion_tokens ?? 0,
          cache_read_tokens: entry.cache_read_tokens ?? 0,
          cache_write_tokens: entry.cache_write_tokens ?? 0,
          cache_eligible_input_tokens: entry.cache_eligible_input_tokens ?? 0,
          cache_observed_calls: entry.cache_observed_calls ?? 0,
          call_count: entry.call_count ?? 0,
          agent_id: recAgent,
        });
      }
    }
    return out;
  }

  getDetails(range: DateRangeParams): TokenUsageRecord[] {
    const { start, end } = resolveRange(range);
    return this.query(start, end, range.model ?? null, range.provider ?? null);
  }

  getSummary(range: DateRangeParams) {
    const { start, end } = resolveRange(range);
    const records = this.query(
      start,
      end,
      range.model ?? null,
      range.provider ?? null,
    );
    const totals = emptyStats();
    let totalCalls = 0;
    let cacheEligible = 0;
    let cacheObserved = 0;
    let cacheRead = 0;
    const byModel = new Map<
      string,
      UsageStats & { provider_id: string; model: string }
    >();
    const byDate = new Map<string, UsageStats>();
    for (const r of records) {
      totals.prompt_tokens += r.prompt_tokens;
      totals.completion_tokens += r.completion_tokens;
      totals.cache_read_tokens += r.cache_read_tokens;
      totals.cache_write_tokens += r.cache_write_tokens;
      totals.cache_eligible_input_tokens += r.cache_eligible_input_tokens;
      totals.cache_observed_calls += r.cache_observed_calls;
      totals.call_count += r.call_count;
      totalCalls += r.call_count;
      cacheEligible += r.cache_eligible_input_tokens;
      cacheObserved += r.cache_observed_calls;
      cacheRead += r.cache_read_tokens;
      const modelKey = r.provider_id ? `${r.provider_id}:${r.model}` : r.model;
      const bm = byModel.get(modelKey) ?? {
        provider_id: r.provider_id,
        model: r.model,
        ...emptyStats(),
      };
      addStats(bm, r);
      byModel.set(modelKey, bm);
      const bd = byDate.get(r.date) ?? emptyStats();
      addStats(bd, r);
      byDate.set(r.date, bd);
    }
    const sortedModel: Record<
      string,
      UsageStats & { provider_id: string; model: string }
    > = {};
    for (const key of [...byModel.keys()].sort())
      sortedModel[key] = byModel.get(key)!;
    const sortedDate: Record<string, UsageStats> = {};
    for (const key of [...byDate.keys()].sort())
      sortedDate[key] = byDate.get(key)!;
    return {
      total_prompt_tokens: totals.prompt_tokens,
      total_completion_tokens: totals.completion_tokens,
      total_cache_read_tokens: totals.cache_read_tokens,
      total_cache_write_tokens: totals.cache_write_tokens,
      total_cache_eligible_input_tokens: totals.cache_eligible_input_tokens,
      cache_observed_calls: cacheObserved,
      cache_hit_rate:
        cacheEligible > 0 ? (cacheRead / cacheEligible) * 100 : null,
      total_calls: totalCalls,
      by_model: sortedModel,
      by_date: sortedDate,
    };
  }
}

function addStats(target: UsageStats, r: UsageStats): void {
  target.prompt_tokens += r.prompt_tokens;
  target.completion_tokens += r.completion_tokens;
  target.cache_read_tokens += r.cache_read_tokens;
  target.cache_write_tokens += r.cache_write_tokens;
  target.cache_eligible_input_tokens += r.cache_eligible_input_tokens;
  target.cache_observed_calls += r.cache_observed_calls;
  target.call_count += r.call_count;
}

export interface DateRangeParams {
  start_date?: string | null;
  end_date?: string | null;
  model?: string | null;
  provider?: string | null;
}

export function parseIsoDate(value: string | null | undefined): string | null {
  if (!value) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const d = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  // Reject overflow dates such as 2026-02-30 (JS rolls over silently).
  return d.toISOString().slice(0, 10) === value ? value : null;
}

export function resolveRange(params: DateRangeParams): {
  start: string;
  end: string;
} {
  let end = parseIsoDate(params.end_date) ?? toLocalIsoDate(new Date());
  let start = parseIsoDate(params.start_date) ?? shiftIsoDate(end, -30);
  if (start > end) [start, end] = [end, start];
  return { start, end };
}

export function toLocalIsoDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function shiftIsoDate(iso: string, days: number): string {
  const ms = Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}
