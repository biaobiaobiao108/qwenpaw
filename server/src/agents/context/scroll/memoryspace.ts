// Port of agents/context/scroll/memoryspace.py (MemorySpace): the
// model's SQLite working surface for recall. ``main`` is a scratch
// database the model owns read/write; the durable conversation
// history is ATTACHed as schema ``hist`` and read through bounded
// search/expand helpers.
//
// TS adaptations: bun:sqlite has no authorizer, no progress handler,
// and its ATTACH does not interpret URI filenames. The constructor
// therefore ATTACHes a plain resolved path, and every model-facing
// statement passes a guard (literals and quoted identifiers stripped,
// then ATTACH/DETACH, writes to ``hist.``, and reads of
// ``hist.event_log`` / ``hist.content_objects`` rejected). Search
// timeouts are enforced at page boundaries instead of inside the
// SQLite VM. ``sqlQuery`` materializes rows before applying the row
// cap instead of streaming.
import { Database } from "bun:sqlite";
import { closeSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { pythonResolve } from "../../../services/project-directory.ts";
import { pyRepr } from "../../tools/agent-api.ts";

export type Row = Record<string, unknown>;
type SqlParams = ReadonlyArray<unknown> | Record<string, unknown>;

const DEFAULT_ROW_CAP = 1000;
const DEFAULT_SEARCH_TURN_MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_SEARCH_MAX_SECONDS = 5.0;
const SEARCH_HIT_PAGE_SIZE = 64;
const TURN_BOUNDARY_BATCH_SIZE = 200;
const SAVED_TOOL_CANDIDATE_PAGE_SIZE = 200;
const SAVED_TOOL_SCAN_MAX_BYTES = 32 * 1024 * 1024;
const SAVED_TOOL_SCAN_MAX_SECONDS = 2.0;

const RECALL_TOOL_NAMES = ["recall_history_python", "recall_history"];
const RECALL_EXCL_PLACEHOLDERS = RECALL_TOOL_NAMES.map(() => "?").join(", ");
const SYNTHETIC_USER_TAGS = [
  "loop_continuation",
  "auto_continue",
  "rubric_evaluation",
  "task_notification",
];
const FTS_OPERATORS = new Set(["AND", "OR", "NOT"]);
const FTS_TOKEN_RE = /[\p{L}\p{M}\p{N}\p{Pc}]+/gu;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?$/;
const SAVED_TOOL_FILE_RE =
  /call `read_file` with file_path=(?:"([^"]*)"|(.+?))\s+start_line=(\d+)/g;
const CJK_QUERY_RE =
  /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\u{20000}-\u{2fa1f}]/u;

export class HistorySearchTimeoutError extends Error {
  constructor(message = "history search exceeded its execution timeout") {
    super(message);
    this.name = "TimeoutError";
  }
}

class FtsQueryError extends Error {}

export function canonicalCompactString(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalCompactString).join(",")}]`;
  }
  if (typeof value === "object") {
    const rec = value as Row;
    const keys = Object.keys(rec).sort();
    return `{${keys
      .map((k) => `${JSON.stringify(k)}:${canonicalCompactString(rec[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(String(value));
}

class ScanBudget {
  remaining: number;
  private readonly deadline: number;
  exhausted = false;
  constructor(remaining: number, maxSeconds: number) {
    this.remaining = remaining;
    this.deadline = performance.now() + maxSeconds * 1000;
  }
  isExhausted(): boolean {
    if (!this.exhausted && performance.now() >= this.deadline) {
      this.exhausted = true;
    }
    return this.exhausted;
  }
  readLine(reader: BufferedLineReader): Buffer | null {
    if (this.remaining <= 0 || this.isExhausted()) {
      this.exhausted = true;
      return null;
    }
    const cap = this.remaining + 1;
    let raw = reader.readLineCapped(cap);
    if (raw === null) return Buffer.alloc(0);
    if (raw.length > this.remaining) {
      raw = raw.subarray(0, this.remaining);
      this.remaining = 0;
      this.exhausted = true;
      return Buffer.from(raw);
    }
    this.remaining -= raw.length;
    return raw;
  }
}

class BufferedLineReader {
  private fd: number;
  private buf: Buffer = Buffer.alloc(0);
  private eof = false;
  constructor(path: string) {
    this.fd = openSync(path, "r");
  }
  readLineCapped(cap: number): Buffer | null {
    const parts: Buffer[] = [];
    let total = 0;
    for (;;) {
      const nl = this.buf.indexOf(0x0a);
      if (nl >= 0) {
        const take = Math.min(nl + 1, cap - total);
        if (take > 0) {
          parts.push(Buffer.from(this.buf.subarray(0, take)));
          total += take;
          this.buf = this.buf.subarray(nl + 1);
        } else {
          // Line longer than cap: the caller truncates at its budget and
          // stops; consume through end of line like readline() would not,
          // but the exhausted budget means no further reads matter.
          this.buf = this.buf.subarray(nl + 1);
        }
        break;
      }
      if (this.buf.length > 0) {
        const take = Math.min(this.buf.length, cap - total);
        parts.push(Buffer.from(this.buf.subarray(0, take)));
        total += take;
        this.buf = this.buf.subarray(take);
        if (total >= cap) break;
      }
      if (this.eof) break;
      const chunk = Buffer.alloc(8192);
      const n = readSync(this.fd, chunk, 0, chunk.length, null);
      if (n === 0) {
        this.eof = true;
        break;
      }
      this.buf = Buffer.concat([this.buf, chunk.subarray(0, n)]);
      if (total >= cap) break;
    }
    if (total === 0)
      return this.eof && this.buf.length === 0 ? null : Buffer.alloc(0);
    return Buffer.concat(parts, total);
  }
  close(): void {
    try {
      closeSync(this.fd);
    } catch {
      // already closed
    }
  }
}

class SearchBudget {
  remainingRows: number;
  remainingBytes: number;
  readonly deadline: number;
  readonly maxRows: number;
  readonly maxBytes: number;
  exhaustedReason: string | null = null;
  timedOut = false;
  constructor(maxRows: number, maxBytes: number, maxSeconds: number) {
    this.remainingRows = maxRows;
    this.remainingBytes = maxBytes;
    this.maxRows = maxRows;
    this.maxBytes = maxBytes;
    this.deadline = performance.now() + maxSeconds * 1000;
  }
  ensureTime(): void {
    if (this.timedOut || performance.now() >= this.deadline) {
      this.timedOut = true;
      throw new HistorySearchTimeoutError();
    }
  }
  hasTurnCapacity(): boolean {
    this.ensureTime();
    if (this.remainingRows <= 0) {
      this.exhaustedReason = "total turn row budget";
      return false;
    }
    if (this.remainingBytes <= 0) {
      this.exhaustedReason = "total turn byte budget";
      return false;
    }
    return true;
  }
  consumeTurnRow(row: Row): boolean {
    if (!this.hasTurnCapacity()) return false;
    const size = Buffer.byteLength(canonicalCompactString(row), "utf8");
    if (size > this.remainingBytes) {
      this.exhaustedReason = "total turn byte budget";
      return false;
    }
    this.remainingRows -= 1;
    this.remainingBytes -= size;
    return true;
  }
}

export function orQueryGroups(raw: string): string[] {
  const tokens = raw.split(/\s+/).filter((t) => t.length > 0);
  if (tokens.length === 0) return [raw];
  const groups: string[] = [];
  let current: string[] = [];
  for (const token of tokens) {
    if (token === "OR") {
      if (current.length === 0) return [raw];
      groups.push(current.join(" "));
      current = [];
    } else {
      current.push(token);
    }
  }
  if (current.length === 0) return [raw];
  groups.push(current.join(" "));
  return groups;
}

export function ftsMatchQuery(raw: string): string {
  const render = (group: string): string => {
    const toks = group.match(FTS_TOKEN_RE) ?? [];
    return toks
      .map((t) => (FTS_OPERATORS.has(t) ? t : `"${t.replace(/"/g, '""')}"`))
      .join(" ");
  };
  const rendered = orQueryGroups(raw).map(render);
  if (rendered.some((g) => g === "")) return render(raw);
  return rendered.join(" OR ");
}

export function likeSearchTerms(raw: string): string[] {
  const terms = raw.split(/\s+/).filter((t) => t.length > 0);
  return terms.length > 0 ? terms : [raw];
}

export function likeSearchGroups(raw: string): string[][] {
  return orQueryGroups(raw).map((g) => likeSearchTerms(g));
}

export function likePattern(term: string): string {
  const escaped = term
    .replace(/\\/g, "\\\\")
    .replace(/%/g, "\\%")
    .replace(/_/g, "\\_");
  return `%${escaped}%`;
}

export function sanitizeSuffix(sessionId: string | null | undefined): string {
  if (!sessionId) return "scratch";
  return sessionId.replace(/[^0-9A-Za-z_]/g, "_");
}

function isValidCalendarDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

export function parseDate(value: unknown): string {
  if (value instanceof Date) {
    const y = value.getFullYear();
    const m = String(value.getMonth() + 1).padStart(2, "0");
    const d = String(value.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  if (typeof value !== "string") {
    throw new TypeError(
      `date value must be an ISO string, date, or datetime; got ${typeof value}`,
    );
  }
  const invalid = (): never => {
    throw new Error(
      `invalid ISO date or timestamp '${value}'; expected YYYY-MM-DD or YYYY-MM-DDTHH:MM[:SS[.fraction]][Z|+/-HH:MM]`,
    );
  };
  const dateMatch = ISO_DATE_RE.exec(value);
  if (dateMatch) {
    const y = Number(dateMatch[1]);
    const m = Number(dateMatch[2]);
    const d = Number(dateMatch[3]);
    if (!isValidCalendarDate(y, m, d)) return invalid();
    return value;
  }
  const tsMatch = ISO_TIMESTAMP_RE.exec(value);
  if (tsMatch) {
    const y = Number(tsMatch[1]);
    const m = Number(tsMatch[2]);
    const d = Number(tsMatch[3]);
    const hh = Number(tsMatch[4]);
    const mm = Number(tsMatch[5]);
    const ss = tsMatch[6] === undefined ? 0 : Number(tsMatch[6]);
    if (!isValidCalendarDate(y, m, d) || hh > 23 || mm > 59 || ss > 59) {
      return invalid();
    }
    return `${tsMatch[1]}-${tsMatch[2]}-${tsMatch[3]}`;
  }
  return invalid();
}

function dateUpperBound(day: string): string {
  if (day === "9999-12-31") return "9999-12-32";
  const dt = new Date(`${day}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + 1);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function stripSqlLiterals(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i] as string;
    if (ch === "'") {
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      out += " ";
      continue;
    }
    if (ch === '"' || ch === "`") {
      const end = sql.indexOf(ch, i + 1);
      const stop = end < 0 ? sql.length : end + 1;
      out += ` ${sql.slice(i, stop)} `;
      i = stop;
      continue;
    }
    if (ch === "[") {
      const end = sql.indexOf("]", i + 1);
      const stop = end < 0 ? sql.length : end + 1;
      out += ` ${sql.slice(i, stop)} `;
      i = stop;
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-") {
      const end = sql.indexOf("\n", i);
      i = end < 0 ? sql.length : end;
      out += " ";
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end < 0 ? sql.length : end + 2;
      out += " ";
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function guardModelSql(sql: string): void {
  const stripped = stripSqlLiterals(sql).toLowerCase();
  for (const stmt of stripped.split(";")) {
    const s = stmt.replace(/\s+/g, " ").trim();
    if (s === "") continue;
    if (/\b(attach|detach)\b/.test(s)) {
      throw new Error("ATTACH/DETACH is not allowed on the recall connection");
    }
    if (/\bhist\s*\.\s*(event_log|content_objects)\b/.test(s)) {
      throw new Error(
        "hist.event_log and hist.content_objects are not readable",
      );
    }
    const histRef = /\bhist\s*\./.test(s);
    if (histRef) {
      const writeVerb =
        /\b(insert\s+into|replace\s+into|update|delete\s+from|create|drop|alter)\b/.test(
          s,
        );
      if (writeVerb) {
        throw new Error("writes to the read-only hist schema are rejected");
      }
    }
  }
}

export interface MemorySpaceDeps {
  historyDbPath?: string | null;
  sessionId?: string | null;
  agentId?: string | null;
  rowCap?: number;
  scratchDbPath?: string | null;
  savedToolScanMaxBytes?: number;
  savedToolScanMaxSeconds?: number;
  searchTurnMaxRows?: number;
  searchTurnMaxBytes?: number;
  searchMaxSeconds?: number;
}

export interface ScopeFilter {
  col: string;
  val: string;
}

type CreatedBounds = [string | null, string | null];

export class MemorySpace {
  private readonly conn: Database;
  private readonly rowCap: number;
  private readonly sessionIdValue: string | null;
  private readonly agentIdValue: string | null;
  private readonly savedToolScanMaxBytes: number;
  private readonly savedToolScanMaxSeconds: number;
  private readonly searchTurnMaxRows: number;
  private readonly searchTurnMaxBytes: number;
  private readonly searchMaxSeconds: number;
  readonly sessionSuffix: string;
  private ftsOk: boolean | null = null;
  private readonly historyRoot: string | null;
  private floorCache: number | null = null;
  private floorComputed = false;

  constructor(deps: MemorySpaceDeps = {}) {
    const main = deps.scratchDbPath
      ? pythonResolve(deps.scratchDbPath)
      : ":memory:";
    this.conn = new Database(main, { create: true });
    this.rowCap = deps.rowCap ?? DEFAULT_ROW_CAP;
    this.sessionIdValue = deps.sessionId ?? null;
    this.agentIdValue = deps.agentId ?? null;
    this.savedToolScanMaxBytes = Math.max(
      0,
      deps.savedToolScanMaxBytes ?? SAVED_TOOL_SCAN_MAX_BYTES,
    );
    this.savedToolScanMaxSeconds = Math.max(
      0,
      deps.savedToolScanMaxSeconds ?? SAVED_TOOL_SCAN_MAX_SECONDS,
    );
    this.searchTurnMaxRows = Math.max(
      0,
      Math.trunc(deps.searchTurnMaxRows ?? DEFAULT_ROW_CAP),
    );
    this.searchTurnMaxBytes = Math.max(
      0,
      Math.trunc(deps.searchTurnMaxBytes ?? DEFAULT_SEARCH_TURN_MAX_BYTES),
    );
    this.searchMaxSeconds = Math.max(
      0,
      deps.searchMaxSeconds ?? DEFAULT_SEARCH_MAX_SECONDS,
    );
    this.sessionSuffix = sanitizeSuffix(this.sessionIdValue);
    if (deps.historyDbPath) {
      const absPath = pythonResolve(deps.historyDbPath);
      this.historyRoot = dirname(absPath);
      this.conn.query("ATTACH DATABASE ? AS hist").run(absPath);
    } else {
      this.historyRoot = null;
    }
  }

  get sessionId(): string | null {
    return this.sessionIdValue;
  }

  get agentId(): string | null {
    return this.agentIdValue;
  }

  private bindArgs(params: SqlParams | undefined): unknown[] {
    if (params === undefined || params === null) return [];
    if (Array.isArray(params)) return [...params];
    return [params];
  }

  sqlExec(sql: string, params?: SqlParams): number {
    guardModelSql(sql);
    const result = this.conn
      .query(sql)
      .run(...(this.bindArgs(params) as never[]));
    return Number(result.lastInsertRowid || result.changes || 0);
  }

  sqlQuery(sql: string, params?: SqlParams): Row[] {
    guardModelSql(sql);
    return this.select(sql, params ?? []);
  }

  private queryAll(sql: string, params: ReadonlyArray<unknown>): Row[] {
    return this.conn.query(sql).all(...(params as never[])) as Row[];
  }

  private queryGet(sql: string, params: ReadonlyArray<unknown>): Row | null {
    const row = this.conn.query(sql).get(...(params as never[])) as Row | null;
    return row ?? null;
  }

  private select(sql: string, params: SqlParams): Row[] {
    let rows: Row[];
    if (Array.isArray(params)) {
      rows = this.queryAll(sql, params);
    } else {
      rows = this.conn.query(sql).all(params as never) as Row[];
    }
    if (rows.length > this.rowCap) {
      const capped = rows.slice(0, this.rowCap);
      capped.push({ _truncated: true, _row_cap: this.rowCap });
      return capped;
    }
    return rows;
  }

  expand(lo: number, hi: number): Row[] {
    const where: string[] = ["seq BETWEEN ? AND ?"];
    const params: unknown[] = [Math.trunc(lo), Math.trunc(hi)];
    if (this.sessionIdValue) {
      where.push("session_id = ?");
      params.push(this.sessionIdValue);
    }
    if (this.agentIdValue) {
      where.push("(agent_id = ? OR agent_id IS NULL)");
      params.push(this.agentIdValue);
    }
    return this.select(
      "SELECT seq, kind, role, name, content, headline, blocks, metadata, created_at " +
        "FROM hist.conversation_history WHERE " +
        where.join(" AND ") +
        " ORDER BY seq",
      params,
    );
  }

  recallTool(toolCallId: string, opts: { allAgents?: boolean } = {}): Row[] {
    const where: string[] = ["tool_call_id = ?"];
    const params: unknown[] = [String(toolCallId)];
    if (!opts.allAgents && this.agentIdValue) {
      where.push("agent_id = ?");
      params.push(this.agentIdValue);
    }
    const rows = this.select(
      "SELECT seq, kind, role, name, tool_input, tool_state, content, blocks, metadata, created_at " +
        "FROM hist.conversation_history WHERE " +
        where.join(" AND ") +
        " ORDER BY seq",
      params,
    );
    return this.attachSavedToolFileMatches(rows, "");
  }

  sessions(opts: { allAgents?: boolean; limit?: number } = {}): Row[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (!opts.allAgents && this.agentIdValue) {
      where.push("agent_id = ?");
      params.push(this.agentIdValue);
    }
    const clause = where.length ? `WHERE ${where.join(" AND ")} ` : "";
    params.push(Math.trunc(opts.limit ?? 50));
    return this.select(
      "SELECT session_id, COUNT(*) AS turns, MIN(seq) AS first_seq, " +
        "MAX(seq) AS last_seq, MAX(created_at) AS last_at " +
        `FROM hist.conversation_history ${clause}GROUP BY session_id ORDER BY last_seq DESC LIMIT ?`,
      params,
    );
  }

  session(
    sessionId: string,
    opts: { allAgents?: boolean; limit?: number } = {},
  ): Row[] {
    const where: string[] = ["session_id = ?"];
    const params: unknown[] = [String(sessionId)];
    if (!opts.allAgents && this.agentIdValue) {
      where.push("agent_id = ?");
      params.push(this.agentIdValue);
    }
    params.push(Math.trunc(opts.limit ?? 200));
    return this.select(
      "SELECT seq, kind, role, name, headline, content, created_at " +
        "FROM hist.conversation_history WHERE " +
        where.join(" AND ") +
        " ORDER BY seq LIMIT ?",
      params,
    );
  }

  agents(opts: { limit?: number } = {}): Row[] {
    return this.select(
      "SELECT agent_id, COUNT(DISTINCT session_id) AS sessions, " +
        "COUNT(*) AS turns, MAX(created_at) AS last_at " +
        "FROM hist.conversation_history GROUP BY agent_id ORDER BY last_at DESC LIMIT ?",
      [Math.trunc(opts.limit ?? 50)],
    );
  }

  private scopeFilters(
    allAgents: boolean,
    sessionId: string | null,
    agentId: string | null,
  ): ScopeFilter[] {
    if (sessionId !== null || agentId !== null) {
      const pinned: ScopeFilter[] = [];
      if (sessionId !== null)
        pinned.push({ col: "session_id", val: sessionId });
      if (agentId !== null) pinned.push({ col: "agent_id", val: agentId });
      return pinned;
    }
    if (allAgents) return [];
    if (this.agentIdValue) return [{ col: "agent_id", val: this.agentIdValue }];
    return [];
  }

  private computeActiveTurnFloor(): number | null {
    if (!this.sessionIdValue) return null;
    const where: string[] = [
      "session_id = ?",
      "kind = 'context_msg'",
      "role = 'user'",
    ];
    const params: unknown[] = [this.sessionIdValue];
    if (this.agentIdValue) {
      where.push("agent_id = ?");
      params.push(this.agentIdValue);
    }
    for (const tag of SYNTHETIC_USER_TAGS) {
      where.push("(metadata IS NULL OR metadata NOT LIKE ?)");
      params.push(`%"${tag}"%`);
    }
    try {
      const row = this.queryGet(
        "SELECT MAX(seq) AS s FROM hist.conversation_history WHERE " +
          where.join(" AND "),
        params,
      );
      if (!row || row["s"] === null || row["s"] === undefined) return null;
      return Number(row["s"]);
    } catch {
      return null;
    }
  }

  private activeTurnFloor(): number | null {
    if (!this.floorComputed) {
      this.floorCache = this.computeActiveTurnFloor();
      this.floorComputed = true;
    }
    return this.floorCache;
  }

  private activeTurnExclusion(
    prefix = "",
  ): { clause: string; params: unknown[] } | null {
    const floor = this.activeTurnFloor();
    if (floor === null) return null;
    const conds = [`${prefix}session_id = ?`];
    const params: unknown[] = [this.sessionIdValue];
    if (this.agentIdValue) {
      conds.push(`${prefix}agent_id = ?`);
      params.push(this.agentIdValue);
    }
    conds.push(`${prefix}seq >= ?`);
    params.push(floor);
    return { clause: `NOT (${conds.join(" AND ")})`, params };
  }

  private createdBounds(opts: {
    createdOn?: string | null;
    createdFrom?: string | null;
    createdTo?: string | null;
  }): CreatedBounds {
    const on = opts.createdOn ?? null;
    const from = opts.createdFrom ?? null;
    const to = opts.createdTo ?? null;
    if (on !== null && (from !== null || to !== null)) {
      throw new Error(
        "created_on cannot be combined with created_from/created_to",
      );
    }
    if (on !== null) {
      const day = parseDate(on);
      return [day, dateUpperBound(day)];
    }
    const lower = from !== null ? parseDate(from) : null;
    const finalDay = to !== null ? parseDate(to) : null;
    if (lower !== null && finalDay !== null && lower > finalDay) {
      throw new Error("created_from must not be after created_to");
    }
    return [lower, finalDay !== null ? dateUpperBound(finalDay) : null];
  }

  private createdConditions(
    bounds: CreatedBounds,
    prefix = "",
  ): { conditions: string[]; params: string[] } {
    const [lower, upper] = bounds;
    const conditions: string[] = [];
    const params: string[] = [];
    if (lower !== null) {
      conditions.push(`${prefix}created_at >= ?`);
      params.push(lower);
    }
    if (upper !== null) {
      conditions.push(`${prefix}created_at < ?`);
      params.push(upper);
    }
    return { conditions, params };
  }

  search(
    query: string,
    opts: {
      sessionId?: string | null;
      agentId?: string | null;
      allAgents?: boolean;
      kind?: string | null;
      k?: number;
      includeTurn?: boolean;
      createdOn?: string | null;
      createdFrom?: string | null;
      createdTo?: string | null;
    } = {},
  ): Row[] {
    const budget = new SearchBudget(
      this.searchTurnMaxRows,
      this.searchTurnMaxBytes,
      this.searchMaxSeconds,
    );
    budget.ensureTime();
    return this.searchImpl(query, opts, budget);
  }

  private searchImpl(
    query: string,
    opts: {
      sessionId?: string | null;
      agentId?: string | null;
      allAgents?: boolean;
      kind?: string | null;
      k?: number;
      includeTurn?: boolean;
      createdOn?: string | null;
      createdFrom?: string | null;
      createdTo?: string | null;
    },
    budget: SearchBudget,
  ): Row[] {
    const requested = Math.max(0, Math.trunc(opts.k ?? 10));
    if (requested === 0) return [];
    const targets = this.scopeFilters(
      opts.allAgents ?? false,
      opts.sessionId ?? null,
      opts.agentId ?? null,
    );
    const bounds = this.createdBounds(opts);
    const kind = opts.kind ?? null;
    const includeTurn = opts.includeTurn ?? true;
    if (query === "") {
      const fetchPage = (offset: number, pageLimit: number): Row[] =>
        this.searchDateRows(targets, kind, pageLimit, offset, bounds);
      if (!includeTurn) return fetchPage(0, requested);
      const [rows, rawPartial] = this.collectDistinctHits(
        fetchPage,
        requested,
        budget,
      );
      return this.attachSearchTurns(rows, requested, budget, rawPartial);
    }
    const match = ftsMatchQuery(query);
    const ftsAvailable = this.ftsAvailable();
    const useLikeInitial =
      !ftsAvailable || match === "" || CJK_QUERY_RE.test(query);
    if (!includeTurn) {
      return this.searchMatchingRowsOnly(
        query,
        match,
        targets,
        kind,
        requested,
        useLikeInitial,
        bounds,
        budget,
      );
    }
    const likePage = (offset: number, pageLimit: number): Row[] =>
      this.searchLikeRows(query, targets, kind, pageLimit, offset, bounds);
    const ftsPage = (offset: number, pageLimit: number): Row[] =>
      this.searchFtsRows(match, targets, kind, pageLimit, offset, bounds);
    let useLike = useLikeInitial;
    let rows: Row[];
    let rawPartial: boolean;
    let distinctCount: number;
    try {
      [rows, rawPartial, distinctCount] = this.collectDistinctHits(
        useLike ? likePage : ftsPage,
        requested,
        budget,
      );
    } catch (err) {
      if (!(err instanceof FtsQueryError)) throw err;
      budget.ensureTime();
      useLike = true;
      [rows, rawPartial, distinctCount] = this.collectDistinctHits(
        likePage,
        requested,
        budget,
      );
    }
    if (
      !rawPartial &&
      distinctCount < requested &&
      (kind === null || kind === "tool_result") &&
      rows.length < this.rowCap
    ) {
      rows.push(
        ...this.searchSavedToolFiles(query, targets, {
          limit: Math.max(0, this.rowCap - rows.length),
          createdBounds: bounds,
        }),
      );
    }
    if (useLike && !ftsAvailable) rows = [this.likeNotice(), ...rows];
    return this.attachSearchTurns(rows, requested, budget, rawPartial);
  }

  private searchMatchingRowsOnly(
    query: string,
    match: string,
    targets: ScopeFilter[],
    kind: string | null,
    limit: number,
    useLike: boolean,
    bounds: CreatedBounds,
    budget: SearchBudget,
  ): Row[] {
    if (useLike) return this.searchLike(query, targets, kind, limit, bounds);
    let rows: Row[];
    try {
      rows = this.searchFtsRows(match, targets, kind, limit, 0, bounds);
    } catch (err) {
      if (!(err instanceof FtsQueryError)) throw err;
      budget.ensureTime();
      return this.searchLike(query, targets, kind, limit, bounds);
    }
    if ((kind === null || kind === "tool_result") && rows.length < limit) {
      rows.push(
        ...this.searchSavedToolFiles(query, targets, {
          limit: limit - rows.length,
          createdBounds: bounds,
        }),
      );
    }
    return rows.slice(0, limit);
  }

  private collectDistinctHits(
    fetchPage: (offset: number, pageLimit: number) => Row[],
    limit: number,
    budget: SearchBudget,
  ): [Row[], boolean, number] {
    const rows: Row[] = [];
    const distinct = new Set<string>();
    let offset = 0;
    let hasMore = false;
    while (distinct.size < limit && offset < this.rowCap) {
      budget.ensureTime();
      const pageSize = Math.min(SEARCH_HIT_PAGE_SIZE, this.rowCap - offset);
      const fetched = fetchPage(offset, pageSize + 1);
      const page = fetched.slice(0, pageSize);
      hasMore = fetched.length > pageSize;
      if (page.length === 0) {
        hasMore = false;
        break;
      }
      rows.push(...page);
      const starts = this.turnStartSeqs(page, budget);
      for (const row of page) {
        if (row["_truncated"]) continue;
        const seqRaw = row["seq"];
        const seq = typeof seqRaw === "number" ? seqRaw : -1;
        if (seq < 0) continue;
        const start = starts.get(seq);
        distinct.add(
          JSON.stringify([
            row["session_id"] ?? null,
            row["agent_id"] ?? null,
            start ?? seq,
          ]),
        );
      }
      offset += page.length;
      if (!hasMore) break;
    }
    const rawPartial =
      distinct.size < limit && offset >= this.rowCap && hasMore;
    return [rows, rawPartial, distinct.size];
  }

  private searchFtsRows(
    match: string,
    targets: ScopeFilter[],
    kind: string | null,
    limit: number,
    offset: number,
    bounds: CreatedBounds,
  ): Row[] {
    const fts = "conversation_history_fts";
    const where: string[] = [
      `${fts} MATCH ?`,
      `(ch.name IS NULL OR ch.name NOT IN (${RECALL_EXCL_PLACEHOLDERS}))`,
    ];
    const params: unknown[] = [match, ...RECALL_TOOL_NAMES];
    const excl = this.activeTurnExclusion("ch.");
    if (excl) {
      where.push(excl.clause);
      params.push(...excl.params);
    }
    for (const t of targets) {
      where.push(`ch.${t.col} = ?`);
      params.push(t.val);
    }
    const created = this.createdConditions(bounds, "ch.");
    where.push(...created.conditions);
    params.push(...created.params);
    if (kind) {
      where.push("ch.kind = ?");
      params.push(kind);
    }
    const sql =
      "SELECT ch.seq, ch.session_id, ch.agent_id, ch.kind, ch.role, ch.name, ch.headline, ch.content, ch.metadata, ch.created_at " +
      `FROM hist.${fts} JOIN hist.conversation_history ch ON ch.seq = ${fts}.rowid WHERE ` +
      where.join(" AND ") +
      ` ORDER BY bm25(${fts}), ch.seq LIMIT ? OFFSET ?`;
    params.push(Math.trunc(limit), Math.trunc(offset));
    try {
      return this.queryAll(sql, params);
    } catch {
      throw new FtsQueryError(match);
    }
  }

  private realUserConditions(prefix = ""): {
    conditions: string[];
    params: unknown[];
  } {
    const conditions = [`${prefix}role = 'user'`];
    const params: unknown[] = [];
    for (const tag of SYNTHETIC_USER_TAGS) {
      conditions.push(
        `(${prefix}metadata IS NULL OR ${prefix}metadata NOT LIKE ?)`,
      );
      params.push(`%"${tag}"%`);
    }
    return { conditions, params };
  }

  private turnStartSeqs(
    rows: Row[],
    budget: SearchBudget,
  ): Map<number, number | null> {
    const seen = new Set<number>();
    const hitSeqs: number[] = [];
    for (const row of rows) {
      if (row["_truncated"]) continue;
      const seqRaw = row["seq"];
      const seq = typeof seqRaw === "number" ? seqRaw : -1;
      if (seq >= 0 && !seen.has(seq)) {
        seen.add(seq);
        hitSeqs.push(seq);
      }
    }
    const starts = new Map<number, number | null>();
    const { conditions, params: userParams } = this.realUserConditions("b.");
    for (
      let offset = 0;
      offset < hitSeqs.length;
      offset += TURN_BOUNDARY_BATCH_SIZE
    ) {
      budget.ensureTime();
      const batch = hitSeqs.slice(offset, offset + TURN_BOUNDARY_BATCH_SIZE);
      const placeholders = batch.map(() => "?").join(", ");
      const sql =
        "SELECT hit.seq AS hit_seq, " +
        "(SELECT MAX(b.seq) FROM hist.conversation_history b WHERE " +
        "b.session_id = hit.session_id AND b.agent_id IS hit.agent_id AND " +
        conditions.join(" AND ") +
        " AND b.seq <= hit.seq) AS start_seq " +
        `FROM hist.conversation_history hit WHERE hit.seq IN (${placeholders})`;
      const found = this.queryAll(sql, [...userParams, ...batch]);
      for (const row of found) {
        const hitSeq = Number(row["hit_seq"]);
        const startRaw = row["start_seq"];
        starts.set(
          hitSeq,
          startRaw === null || startRaw === undefined ? null : Number(startRaw),
        );
      }
    }
    return starts;
  }

  private loadTurn(
    hit: Row,
    startSeq: number | null,
    budget: SearchBudget,
  ): [number, number, number | null, boolean, Row[]] {
    budget.ensureTime();
    const hitSeq = Number(hit["seq"]);
    const lineage = ["session_id = ?", "agent_id IS ?"];
    const lineageParams: unknown[] = [
      hit["session_id"] ?? null,
      hit["agent_id"] ?? null,
    ];
    const selectColumns =
      "seq, session_id, agent_id, kind, role, name, headline, content, blocks, tool_call_id, tool_input, tool_state, metadata, created_at";
    let effectiveStart: number;
    let actualEnd: number;
    let turnRows: Row[];
    if (startSeq === null) {
      turnRows = this.queryAll(
        `SELECT ${selectColumns} FROM hist.conversation_history WHERE seq = ?`,
        [hitSeq],
      );
      effectiveStart = hitSeq;
      actualEnd = hitSeq;
    } else {
      const { conditions: userConditions, params: userParams } =
        this.realUserConditions();
      const nextRow = this.queryGet(
        "SELECT MIN(seq) AS seq FROM hist.conversation_history WHERE " +
          [...lineage, ...userConditions, "seq > ?"].join(" AND "),
        [...lineageParams, ...userParams, startSeq],
      );
      const nextUserSeq = nextRow ? nextRow["seq"] : null;
      const spanConditions = [...lineage, "seq >= ?"];
      const spanParams: unknown[] = [...lineageParams, startSeq];
      if (nextUserSeq !== null && nextUserSeq !== undefined) {
        spanConditions.push("seq < ?");
        spanParams.push(Number(nextUserSeq));
      }
      const endRow = this.queryGet(
        "SELECT MAX(seq) AS seq FROM hist.conversation_history WHERE " +
          spanConditions.join(" AND "),
        spanParams,
      );
      const endRaw = endRow ? endRow["seq"] : null;
      actualEnd =
        endRaw !== null && endRaw !== undefined ? Number(endRaw) : hitSeq;
      turnRows = this.queryAll(
        `SELECT ${selectColumns} FROM hist.conversation_history WHERE ` +
          spanConditions.join(" AND ") +
          " ORDER BY seq",
        spanParams,
      );
      effectiveStart = startSeq;
    }
    const turn: Row[] = [];
    for (const rawRow of turnRows) {
      budget.ensureTime();
      const row: Row = { ...rawRow };
      if (!budget.consumeTurnRow(row)) {
        turn.push({
          _truncated: true,
          _row_cap: budget.maxRows,
          _reason: budget.exhaustedReason,
        });
        break;
      }
      turn.push(row);
    }
    const realRows = turn.filter((r) => !r["_truncated"]);
    if (realRows.length === 0) {
      if (turn.length === 0)
        return [hitSeq, hitSeq, hitSeq, true, [{ ...hit }]];
      return [effectiveStart, actualEnd, null, false, turn];
    }
    const loadedEnd = Number(realRows[realRows.length - 1]?.["seq"]);
    const complete =
      loadedEnd === actualEnd && turn.every((r) => !r["_truncated"]);
    return [effectiveStart, actualEnd, loadedEnd, complete, turn];
  }

  private attachSearchTurns(
    rows: Row[],
    limit: number,
    budget: SearchBudget,
    rawHitsPartial = false,
  ): Row[] {
    const starts = this.turnStartSeqs(rows, budget);
    const notices: Row[] = [];
    const groups = new Map<
      string,
      { hit: Row; startSeq: number | null; matchedSeqs: number[] }
    >();
    for (const row of rows) {
      const seqRaw = row["seq"];
      const seq = typeof seqRaw === "number" ? seqRaw : -1;
      if (row["_truncated"] || seq < 0) {
        notices.push(row);
        continue;
      }
      const start = starts.get(seq) ?? null;
      const key = JSON.stringify([
        row["session_id"] ?? null,
        row["agent_id"] ?? null,
        start ?? seq,
      ]);
      const existing = groups.get(key);
      if (existing) {
        if (!existing.matchedSeqs.includes(seq)) existing.matchedSeqs.push(seq);
        continue;
      }
      if (groups.size >= limit) continue;
      groups.set(key, { hit: row, startSeq: start, matchedSeqs: [seq] });
    }
    const results: Row[] = [...notices];
    let loadedGroups = 0;
    for (const group of groups.values()) {
      if (!budget.hasTurnCapacity()) break;
      const row = group.hit;
      const [start, end, loadedEnd, complete, turn] = this.loadTurn(
        row,
        group.startSeq,
        budget,
      );
      results.push({
        ...row,
        match_seq: Number(row["seq"]),
        matched_seqs: [...group.matchedSeqs].sort((a, b) => a - b),
        turn_start_seq: start,
        turn_end_seq: end,
        turn_loaded_end_seq: loadedEnd,
        turn_complete: complete,
        turn,
      });
      loadedGroups += 1;
      if (budget.exhaustedReason !== null) break;
    }
    if (loadedGroups < groups.size || budget.exhaustedReason !== null) {
      results.push(this.turnBudgetNotice(budget));
    }
    if (rawHitsPartial) results.push(this.rawHitCapNotice());
    return results;
  }

  private turnBudgetNotice(budget: SearchBudget): Row {
    const reason = budget.exhaustedReason ?? "turn expansion budget";
    return {
      seq: -1,
      session_id: null,
      kind: "_notice",
      role: null,
      name: null,
      headline: "search turn expansion was partial",
      created_at: null,
      content:
        `NOTE: complete-turn expansion reached its ${reason} ` +
        `(${budget.maxRows} rows / ${budget.maxBytes} bytes total). ` +
        "Results are partial; narrow the query or lower k.",
    };
  }

  private rawHitCapNotice(): Row {
    return {
      seq: -1,
      session_id: null,
      kind: "_notice",
      role: null,
      name: null,
      headline: "search hit collection was partial",
      created_at: null,
      content:
        "NOTE: search inspected the maximum " +
        `${this.rowCap} matching rows before collecting the ` +
        "requested number of distinct turns. Results are partial; narrow the query.",
    };
  }

  private ftsAvailable(): boolean {
    if (this.ftsOk === null) {
      try {
        const row = this.queryGet(
          "SELECT 1 FROM hist.sqlite_master WHERE type='table' AND name='conversation_history_fts'",
          [],
        );
        this.ftsOk = row !== null;
      } catch {
        this.ftsOk = false;
      }
    }
    return this.ftsOk;
  }

  private searchLike(
    query: string,
    targets: ScopeFilter[],
    kind: string | null,
    k: number,
    bounds: CreatedBounds = [null, null],
  ): Row[] {
    const rows = this.searchLikeRows(query, targets, kind, k, 0, bounds);
    if (
      (kind === null || kind === "tool_result") &&
      rows.length < Math.trunc(k)
    ) {
      rows.push(
        ...this.searchSavedToolFiles(query, targets, {
          limit: Math.max(0, Math.trunc(k) - rows.length),
          createdBounds: bounds,
        }),
      );
    }
    if (!this.ftsAvailable()) rows.unshift(this.likeNotice());
    return rows;
  }

  private searchLikeRows(
    query: string,
    targets: ScopeFilter[],
    kind: string | null,
    limit: number,
    offset: number,
    bounds: CreatedBounds,
  ): Row[] {
    const groups = likeSearchGroups(query);
    const queryClauses: string[] = [];
    const queryParams: string[] = [];
    for (const terms of groups) {
      queryClauses.push(
        "(" + terms.map(() => "content LIKE ? ESCAPE '\\'").join(" AND ") + ")",
      );
      queryParams.push(...terms.map(likePattern));
    }
    const where: string[] = [
      "(" + queryClauses.join(" OR ") + ")",
      `(name IS NULL OR name NOT IN (${RECALL_EXCL_PLACEHOLDERS}))`,
    ];
    const params: unknown[] = [...queryParams, ...RECALL_TOOL_NAMES];
    const excl = this.activeTurnExclusion();
    if (excl) {
      where.push(excl.clause);
      params.push(...excl.params);
    }
    for (const t of targets) {
      where.push(`${t.col} = ?`);
      params.push(t.val);
    }
    const created = this.createdConditions(bounds);
    where.push(...created.conditions);
    params.push(...created.params);
    if (kind) {
      where.push("kind = ?");
      params.push(kind);
    }
    const sql =
      "SELECT seq, session_id, agent_id, kind, role, name, headline, content, metadata, created_at " +
      "FROM hist.conversation_history WHERE " +
      where.join(" AND ") +
      " ORDER BY seq DESC LIMIT ? OFFSET ?";
    params.push(Math.trunc(limit), Math.trunc(offset));
    return this.queryAll(sql, params);
  }

  private searchDateRows(
    targets: ScopeFilter[],
    kind: string | null,
    limit: number,
    offset: number,
    bounds: CreatedBounds,
  ): Row[] {
    const where: string[] = [
      `(name IS NULL OR name NOT IN (${RECALL_EXCL_PLACEHOLDERS}))`,
    ];
    const params: unknown[] = [...RECALL_TOOL_NAMES];
    const excl = this.activeTurnExclusion();
    if (excl) {
      where.push(excl.clause);
      params.push(...excl.params);
    }
    for (const t of targets) {
      where.push(`${t.col} = ?`);
      params.push(t.val);
    }
    const created = this.createdConditions(bounds);
    where.push(...created.conditions);
    params.push(...created.params);
    if (kind) {
      where.push("kind = ?");
      params.push(kind);
    }
    const sql =
      "SELECT seq, session_id, agent_id, kind, role, name, headline, content, metadata, created_at " +
      "FROM hist.conversation_history WHERE " +
      where.join(" AND ") +
      " ORDER BY seq DESC LIMIT ? OFFSET ?";
    params.push(Math.trunc(limit), Math.trunc(offset));
    return this.queryAll(sql, params);
  }

  private savedToolCandidates(
    targets: ScopeFilter[],
    opts: {
      limit?: number;
      beforeSeq?: number | null;
      createdBounds?: CreatedBounds;
    } = {},
  ): Row[] {
    const limit = opts.limit ?? SAVED_TOOL_CANDIDATE_PAGE_SIZE;
    const beforeSeq = opts.beforeSeq ?? null;
    const bounds = opts.createdBounds ?? [null, null];
    const where: string[] = [
      "kind = 'tool_result'",
      "(content LIKE '%call `read_file` with file_path=%' OR metadata LIKE '%\"file_path\"%')",
      `(name IS NULL OR name NOT IN (${RECALL_EXCL_PLACEHOLDERS}))`,
    ];
    const params: unknown[] = [...RECALL_TOOL_NAMES];
    const excl = this.activeTurnExclusion();
    if (excl) {
      where.push(excl.clause);
      params.push(...excl.params);
    }
    for (const t of targets) {
      where.push(`${t.col} = ?`);
      params.push(t.val);
    }
    const created = this.createdConditions(bounds);
    where.push(...created.conditions);
    params.push(...created.params);
    if (beforeSeq !== null) {
      where.push("seq < ?");
      params.push(Math.trunc(beforeSeq));
    }
    const sql =
      "SELECT seq, session_id, agent_id, kind, role, name, headline, tool_call_id, content, metadata, created_at " +
      "FROM hist.conversation_history WHERE " +
      where.join(" AND ") +
      " ORDER BY seq DESC LIMIT ?";
    params.push(Math.trunc(limit));
    return this.queryAll(sql, params);
  }

  private newSavedToolScanBudget(): ScanBudget {
    return new ScanBudget(
      this.savedToolScanMaxBytes,
      this.savedToolScanMaxSeconds,
    );
  }

  private searchSavedToolFiles(
    query: string,
    targets: ScopeFilter[],
    opts: { limit: number; createdBounds?: CreatedBounds },
  ): Row[] {
    const limit = opts.limit;
    if (limit <= 0) return [];
    const bounds = opts.createdBounds ?? [null, null];
    const needleGroups = MemorySpace.queryNeedleGroups(query);
    if (needleGroups.length === 0) return [];
    const rows: Row[] = [];
    const seen = new Set<string>();
    const budget = this.newSavedToolScanBudget();
    let beforeSeq: number | null = null;
    while (rows.length < limit && !budget.isExhausted()) {
      const candidates = this.savedToolCandidates(targets, {
        beforeSeq,
        createdBounds: bounds,
      });
      if (candidates.length === 0) break;
      let nextBeforeSeq = Number.POSITIVE_INFINITY;
      for (const c of candidates) {
        const s = Number(c["seq"]);
        if (s < nextBeforeSeq) nextBeforeSeq = s;
      }
      for (const row of candidates) {
        if (budget.isExhausted()) break;
        for (const path of this.savedToolPaths(
          row["content"],
          row["metadata"],
        )) {
          if (budget.isExhausted()) break;
          const matches = MemorySpace.fileLineMatches(path, needleGroups, {
            budget,
          });
          for (const match of matches) {
            const key = JSON.stringify([Number(row["seq"]), path, match.line]);
            if (seen.has(key)) continue;
            seen.add(key);
            const base = path.split("/").pop() ?? path;
            rows.push({
              seq: row["seq"],
              session_id: row["session_id"] ?? null,
              agent_id: row["agent_id"] ?? null,
              kind: row["kind"] ?? null,
              role: row["role"] ?? null,
              name: row["name"] ?? null,
              created_at: row["created_at"] ?? null,
              headline: `saved tool output match at ${base}:${match.line}`,
              content:
                "[saved tool output match]\n" +
                `tool_call_id=${row["tool_call_id"] ?? ""}\n` +
                `file_path=${path}\n` +
                `line=${match.line}\n` +
                match.excerpt,
            });
            if (rows.length >= limit) return rows;
          }
          if (budget.isExhausted()) break;
        }
      }
      beforeSeq = nextBeforeSeq;
      if (candidates.length < SAVED_TOOL_CANDIDATE_PAGE_SIZE) break;
    }
    if (budget.isExhausted() && rows.length < limit)
      rows.push(MemorySpace.artifactScanNotice());
    return rows;
  }

  private attachSavedToolFileMatches(rowsIn: Row[], query: string): Row[] {
    const needleGroups = MemorySpace.queryNeedleGroups(query);
    const out: Row[] = [];
    const budget = this.newSavedToolScanBudget();
    for (const row of rowsIn) {
      const rawRefs = MemorySpace.rawSavedToolRefs(
        row["content"],
        row["metadata"],
      );
      const savedRefs = this.savedToolRefs(row["content"], row["metadata"]);
      if (rawRefs.length > 0 && savedRefs.length === 0) {
        out.push({
          seq: row["seq"] ?? null,
          kind: "_saved_tool_output_unavailable",
          role: null,
          name: row["name"] ?? null,
          tool_input: null,
          tool_state: row["tool_state"] ?? null,
          content:
            "ARTIFACT_UNAVAILABLE \u2014 the complete saved tool output has expired, was deleted, or cannot be accessed safely. The bounded preview retained in Scroll history is returned below and may not contain the full original result.",
        });
      }
      for (const [path, info] of savedRefs) {
        const startLine =
          typeof info["start_line"] === "number" ? info["start_line"] : 1;
        const extra: Row = {
          seq: row["seq"] ?? null,
          kind: "_saved_tool_output",
          role: null,
          name: row["name"] ?? null,
          tool_input: null,
          tool_state: row["tool_state"] ?? null,
          content: `Full saved tool output is available at file_path=${pyRepr(path)} start_line=${startLine}.`,
        };
        if (needleGroups.length > 0 && !budget.isExhausted()) {
          const matches = MemorySpace.fileLineMatches(path, needleGroups, {
            limit: 3,
            budget,
          });
          if (matches.length > 0) {
            extra["content"] =
              `${String(extra["content"])}\n\n` +
              matches
                .map((m) => `match line ${m.line}:\n${m.excerpt}`)
                .join("\n\n");
          }
        }
        out.push(extra);
        if (budget.isExhausted()) {
          out.push(row);
          out.push(MemorySpace.artifactScanNotice());
          return out;
        }
      }
      out.push(row);
    }
    return out;
  }

  private savedToolPaths(content: unknown, metadata: unknown = null): string[] {
    return this.savedToolRefs(content, metadata).map(([p]) => p);
  }

  private savedToolRefs(
    content: unknown,
    metadata: unknown = null,
  ): Array<[string, Row]> {
    if (this.historyRoot === null) return [];
    let root: string;
    try {
      root = realpathSync(this.historyRoot);
    } catch {
      return [];
    }
    const refs: Array<[string, Row]> = [];
    const seen = new Set<string>();
    for (const [rawPath, info] of MemorySpace.rawSavedToolRefs(
      content,
      metadata,
    )) {
      const path = MemorySpace.resolveSavedToolPath(rawPath, root);
      if (path === null || seen.has(path)) continue;
      try {
        if (!statSync(path).isFile()) continue;
      } catch {
        continue;
      }
      seen.add(path);
      refs.push([path, info]);
    }
    return refs;
  }

  private static rawSavedToolRefs(
    content: unknown,
    metadata: unknown,
  ): Array<[string, Row]> {
    const rawRefs: Array<[string, Row]> = [];
    let parsed: unknown = metadata;
    if (typeof parsed === "string") {
      try {
        parsed = JSON.parse(parsed) as unknown;
      } catch {
        parsed = null;
      }
    }
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed)
    ) {
      const byBlock = (parsed as Row)["qwenpaw_truncation"];
      if (
        byBlock !== null &&
        typeof byBlock === "object" &&
        !Array.isArray(byBlock)
      ) {
        for (const info of Object.values(byBlock as Row)) {
          if (
            info !== null &&
            typeof info === "object" &&
            !Array.isArray(info)
          ) {
            const rec = info as Row;
            if (rec["file_path"])
              rawRefs.push([String(rec["file_path"]), { ...rec }]);
          }
        }
      }
    }
    const text =
      content === null || content === undefined ? "" : String(content);
    SAVED_TOOL_FILE_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = SAVED_TOOL_FILE_RE.exec(text)) !== null) {
      const rawPath = m[1] || m[2] || "";
      if (rawPath !== "") rawRefs.push([rawPath, { start_line: Number(m[3]) }]);
    }
    return rawRefs;
  }

  private static resolveSavedToolPath(
    rawPath: string,
    root: string,
  ): string | null {
    if (!rawPath) return null;
    try {
      const path = pythonResolve(rawPath);
      const realRoot = realpathSync(root);
      if (path !== realRoot && !path.startsWith(realRoot + "/")) return null;
      return path;
    } catch {
      return null;
    }
  }

  private static queryNeedleGroups(query: string): string[][] {
    const groups: string[][] = [];
    for (const rawGroup of orQueryGroups(query)) {
      const toks = rawGroup.match(FTS_TOKEN_RE) ?? [];
      const needles = toks
        .filter((t) => !FTS_OPERATORS.has(t))
        .map((t) => t.toLowerCase());
      if (needles.length === 0) return [];
      groups.push(needles);
    }
    return groups;
  }

  private static fileLineMatches(
    path: string,
    needleGroups: string[][],
    opts: { limit?: number; context?: number; budget?: ScanBudget } = {},
  ): Array<{ line: number; excerpt: string }> {
    const limit = opts.limit ?? 5;
    const context = opts.context ?? 1;
    if (
      needleGroups.length === 0 ||
      needleGroups.some((g) => g.length === 0) ||
      limit <= 0
    ) {
      return [];
    }
    const budget =
      opts.budget ??
      new ScanBudget(SAVED_TOOL_SCAN_MAX_BYTES, SAVED_TOOL_SCAN_MAX_SECONDS);
    const matches: Array<{ line: number; excerpt: string }> = [];
    const previous: Array<[number, string]> = [];
    interface PendingItem {
      line: number;
      lines: Array<[number, string]>;
      remaining: number;
    }
    const pending: PendingItem[] = [];
    let reader: BufferedLineReader;
    try {
      reader = new BufferedLineReader(path);
    } catch {
      return [];
    }
    try {
      let lineNo = 0;
      while (matches.length < limit) {
        const raw = budget.readLine(reader);
        if (raw === null || raw.length === 0) break;
        lineNo += 1;
        const line = raw.toString("utf8").replace(/[\r\n]+$/, "");
        for (const item of [...pending]) {
          item.lines.push([lineNo, line]);
          item.remaining -= 1;
          if (item.remaining <= 0) {
            matches.push(MemorySpace.finishFileMatch(item));
            pending.splice(pending.indexOf(item), 1);
          }
        }
        if (matches.length >= limit) break;
        const folded = line.toLowerCase();
        const hit = needleGroups.some((group) =>
          group.every((needle) => folded.includes(needle)),
        );
        if (hit) {
          const item: PendingItem = {
            line: lineNo,
            lines: [...previous, [lineNo, line] as [number, string]],
            remaining: Math.max(0, context),
          };
          if (context > 0) pending.push(item);
          else matches.push(MemorySpace.finishFileMatch(item));
        }
        previous.push([lineNo, line]);
        while (previous.length > Math.max(0, context)) previous.shift();
        if (budget.isExhausted()) break;
      }
      for (const item of pending) {
        if (matches.length >= limit) break;
        matches.push(MemorySpace.finishFileMatch(item));
      }
    } finally {
      reader.close();
    }
    return matches;
  }

  private static finishFileMatch(item: {
    line: number;
    lines: Array<[number, string]>;
  }): { line: number; excerpt: string } {
    const excerpt = item.lines.map(([n, l]) => `${n}: ${l}`).join("\n");
    return { line: item.line, excerpt };
  }

  private static artifactScanNotice(): Row {
    return {
      seq: -1,
      session_id: null,
      kind: "_notice",
      role: null,
      name: null,
      headline: "saved tool output search was partial",
      content:
        "NOTE: saved tool-output search reached its total scan byte or time budget. Results are partial; narrow the query or recall a specific tool_call_id/file_path.",
    };
  }

  private likeNotice(): Row {
    return {
      seq: -1,
      session_id: null,
      kind: "_notice",
      role: null,
      name: null,
      headline: "search degraded to LIKE (this SQLite lacks FTS5)",
      created_at: null,
      content:
        "NOTE: full-text search is unavailable (no FTS5 in this SQLite build), so this is a literal substring (LIKE) scan \u2014 no relevance ranking. Bare uppercase OR alternatives are supported; whitespace-separated terms within each alternative are AND-combined. Other boolean operators are matched as ordinary terms.",
    };
  }

  daysBetween(
    d1: unknown,
    d2: unknown,
    opts: { inclusive?: boolean } = {},
  ): number {
    const a = parseDate(d1);
    const b = parseDate(d2);
    const diff = Math.round(
      (Date.UTC(
        Number(b.slice(0, 4)),
        Number(b.slice(5, 7)) - 1,
        Number(b.slice(8, 10)),
      ) -
        Date.UTC(
          Number(a.slice(0, 4)),
          Number(a.slice(5, 7)) - 1,
          Number(a.slice(8, 10)),
        )) /
        86400000,
    );
    if (!opts.inclusive) return diff;
    return diff >= 0 ? diff + 1 : diff - 1;
  }

  tables(): string[] {
    const rows = this.queryAll(
      "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
      [],
    );
    return rows.map((r) => String(r["name"]));
  }

  schema(
    table: string,
  ): Array<{ name: string; type: string; notnull: boolean; pk: boolean }> {
    const rows = this.queryAll(`PRAGMA table_info(${table})`, []);
    return rows.map((row) => ({
      name: String(row["name"]),
      type: String(row["type"] ?? ""),
      notnull: Boolean(row["notnull"]),
      pk: Boolean(row["pk"]),
    }));
  }

  digest(): string {
    const names = this.tables();
    if (names.length === 0) return "scratch: (empty)";
    const lines: string[] = [`scratch (suffix _${this.sessionSuffix}):`];
    for (const name of names) {
      const cols = this.schema(name)
        .map((c) => c.name)
        .join(", ");
      let n: string;
      try {
        const row = this.queryGet(
          `SELECT COUNT(*) AS n FROM "${name.replace(/"/g, '""')}"`,
          [],
        );
        n = String(row?.["n"] ?? "?");
      } catch {
        n = "?";
      }
      lines.push(`  - ${name}(${cols}) [${n} rows]`);
    }
    return lines.join("\n");
  }

  close(): void {
    try {
      this.conn.close();
    } catch {
      // already closed
    }
  }

  toString(): string {
    return `<MemorySpace scratch=${JSON.stringify(this.tables())}>`;
  }
}
