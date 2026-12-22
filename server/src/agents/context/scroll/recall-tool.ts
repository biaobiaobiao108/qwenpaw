// Port of agents/context/scroll/recall_tool.py: the structured
// ``recall_history`` tool. Parameterized, bound, read-only queries
// over MemorySpace executed in-process (no sandbox, no approval).
// Cursor pagination is bound to the request fingerprint and the
// result snapshot fingerprint; the loop guard atomically rejects
// duplicate pages within one real user turn.
//
// TS adaptations: the tool returns the TS ToolOutput contract
// (string = success text, thrown ToolResultError = error text,
// block list = text plus restored media). Page metadata rides on
// the first text block's metadata and is lifted onto the live
// tool_result block by AgentLoop (see agent-loop.ts).
import { createHash, randomUUID } from "node:crypto";
import type { ContentBlock, DataBlock } from "../../../agentscope/message.ts";
import {
  ToolResultError,
  type Tool,
  type ToolOutput,
} from "../../../agentscope/toolkit.ts";
import { DEFAULT_MAX_BYTES } from "../../tools/utils.ts";
import {
  MemorySpace,
  canonicalCompactString,
  type Row,
} from "./memoryspace.ts";
import { pyRepr } from "../../tools/agent-api.ts";

const UNSANDBOXED_ENV = "QWENPAW_ALLOW_UNSANDBOXED_RECALL";
const UNSANDBOXED_TRUTHY = new Set(["1", "true", "yes", "on"]);

// Port of scroll_unsandboxed_allowed (agents/context/__init__.py):
// the per-agent allow_unsandboxed flag counts only when the
// deployment-layer env var also grants it. agent.json alone can
// never enable unsandboxed recall.
export function scrollUnsandboxedAllowed(
  configAllowUnsandboxed: boolean,
): boolean {
  const granted = (process.env[UNSANDBOXED_ENV] ?? "").trim().toLowerCase();
  if (!UNSANDBOXED_TRUTHY.has(granted)) return false;
  return configAllowUnsandboxed === true;
}

export const RECALL_OPS = [
  "expand",
  "search",
  "recall_tool",
  "days_between",
] as const;
export type RecallOp = (typeof RECALL_OPS)[number];
export const RECALL_PAGE_METADATA_KEY = "qwenpaw_recall_page";
const RECALL_BLOCKED_NOTICE =
  "RECALL LOOP BLOCKED \u2014 this exact recall page already completed in the " +
  "current user turn. Do not repeat it. If the page returned next_cursor, " +
  "continue with that cursor; otherwise narrow the range or change the " +
  "search query.";
const RECALL_IN_FLIGHT_NOTICE =
  "RECALL LOOP BLOCKED \u2014 this exact recall page is already running in the " +
  "current user turn. Wait for that result instead of issuing a duplicate " +
  "concurrent recall.";
const RECALL_OBSERVATION_TRUNCATED =
  "\n[\u2026 recall observation truncated to byte limit]";
const ROW_META_KEYS = [
  "kind",
  "role",
  "name",
  "headline",
  "session_id",
  "created_at",
];
const STRUCTURED_FIELD_MAX_BYTES = 4096;
const MEDIA_REF_MAX_BYTES = 2048;

export class RecallSnapshotChangedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecallSnapshotChangedError";
  }
}

export interface RecallPage {
  cursor: string | null;
  next_cursor: string | null;
  total_rows: number;
  complete: boolean;
}

type Payload = Record<string, unknown>;

export function normalizeSeqArg(value: unknown, name: string): number | null {
  if (value === null || value === undefined) return null;
  let normalized: number;
  if (typeof value === "number") {
    if (!Number.isInteger(value)) {
      throw new ValueError(
        `${name} must be a positive JSON integer or an ASCII-decimal integer string`,
      );
    }
    normalized = value;
  } else if (
    typeof value === "string" &&
    value !== "" &&
    /^[0-9]+$/.test(value)
  ) {
    normalized = Number(value);
  } else {
    throw new ValueError(
      `${name} must be a positive JSON integer or an ASCII-decimal integer string`,
    );
  }
  if (normalized <= 0) {
    throw new ValueError(`${name} must be greater than zero`);
  }
  return normalized;
}

class ValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValueError";
  }
}

export function normalizeExpandArgs(
  op: string,
  lo: unknown,
  hi: unknown,
): { lo: number | null; hi: number | null } | ToolResultError {
  if (op !== "expand") return { lo: null, hi: null };
  try {
    const normalizedLo = normalizeSeqArg(lo, "lo");
    const normalizedHi = normalizeSeqArg(hi, "hi");
    if (
      normalizedLo !== null &&
      normalizedHi !== null &&
      normalizedLo > normalizedHi
    ) {
      throw new ValueError(
        `lo (${normalizedLo}) must be less than or equal to hi (${normalizedHi}); swap lo and hi and retry`,
      );
    }
    return { lo: normalizedLo, hi: normalizedHi };
  } catch (err) {
    return new ToolResultError(
      `RECALL FAILED \u2014 invalid op="expand" seq span (ValueError: ${err instanceof Error ? err.message : String(err)}).`,
    );
  }
}

export function canonicalRequestPayload(op: string, payload: Payload): Payload {
  const pick = (obj: Payload, keys: string[]): Payload => {
    const out: Payload = {};
    for (const key of keys) {
      if (obj[key] !== null && obj[key] !== undefined) out[key] = obj[key];
    }
    return out;
  };
  if (op === "expand") return pick(payload, ["lo", "hi"]);
  if (op === "search") {
    const normalized: Payload = { ...payload };
    if (normalized["k"] === undefined) normalized["k"] = 10;
    if (normalized["all_agents"] === undefined)
      normalized["all_agents"] = false;
    return pick(normalized, [
      "query",
      "k",
      "kind",
      "all_agents",
      "session_id",
      "agent_id",
      "created_on",
      "created_from",
      "created_to",
    ]);
  }
  if (op === "recall_tool") return { tool_call_id: payload["tool_call_id"] };
  if (op === "days_between") {
    const normalized: Payload = { ...payload };
    if (normalized["inclusive"] === undefined) normalized["inclusive"] = false;
    return pick(normalized, ["start", "end", "inclusive"]);
  }
  const out: Payload = {};
  for (const [k, v] of Object.entries(payload)) {
    if (k !== "cursor") out[k] = v;
  }
  return out;
}

export function requestFingerprint(op: string, payload: Payload): string {
  const canonical = { op, parameters: canonicalRequestPayload(op, payload) };
  const encoded = canonicalCompactString(canonical);
  return createHash("sha256").update(encoded, "utf8").digest("hex");
}

export class RecallLoopGuard {
  turnId: string | null = null;
  blocked = new Set<string>();
  private generation = 0;
  private inFlight = new Map<string, number>();

  static key(op: string, payload: Payload): string {
    const relevant = canonicalRequestPayload(op, payload);
    if (payload["cursor"] !== null && payload["cursor"] !== undefined) {
      relevant["cursor"] = payload["cursor"];
    }
    return `${op}:` + canonicalCompactString(relevant);
  }

  beginTurn(turnId: string | null): void {
    if (turnId !== this.turnId) {
      this.turnId = turnId;
      this.generation += 1;
      this.blocked.clear();
      this.inFlight.clear();
    }
  }

  claim(op: string, payload: Payload): [number | null, string | null] {
    const key = RecallLoopGuard.key(op, payload);
    if (this.blocked.has(key)) return [null, RECALL_BLOCKED_NOTICE];
    if (this.inFlight.has(key)) return [null, RECALL_IN_FLIGHT_NOTICE];
    const generation = this.generation;
    this.inFlight.set(key, generation);
    return [generation, null];
  }

  finish(
    op: string,
    payload: Payload,
    generation: number,
    opts: { block: boolean },
  ): void {
    const key = RecallLoopGuard.key(op, payload);
    if (this.inFlight.get(key) !== generation) return;
    this.inFlight.delete(key);
    if (opts.block && generation === this.generation) {
      this.blocked.add(key);
    }
  }

  allowRestart(op: string, payload: Payload): void {
    const base: Payload = { ...payload };
    delete base["cursor"];
    this.blocked.delete(RecallLoopGuard.key(op, base));
  }

  isBlocked(op: string, payload: Payload): boolean {
    return this.blocked.has(RecallLoopGuard.key(op, payload));
  }
}

export const RECALL_HISTORY_DOC =
  'Recall your recorded conversation history (raw turns) — structured.\n\nRead back verbatim turns from the durable log: this session\'s turns that\nscrolled out of context (seq spans come from the [context compressed] map)\nplus your earlier sessions. Pick an op:\n\n  • op="expand", lo=180, hi=184 — turns in the seq span [lo, hi], oldest\n    first. Results are explicit pages that never silently truncate; pass the\n    returned cursor unchanged to continue.\n  • op="search", query="flight number", k=10 — full-text search over your\n    whole history (across your past sessions). Whether the keyword matches a\n    user, assistant, or tool-result row, each result includes that row\'s full\n    user-bounded turn. Query with keywords, not full sentences (all terms\n    must appear); use OR for alternatives and a generous k to cast a wide net:\n    query="tank OR aquarium OR goldfish", k=20. Your current in-progress turn\n    is never a hit — it is already in front of you.\n    Optional: kind="model_turn"/"tool_result"; all_agents=true to span every\n    agent; session_id/agent_id to pin a specific one (take precedence). If a\n    question asks what happened on a date, pass created_on="YYYY-MM-DD"; use\n    created_from/created_to for an inclusive date range. Date filters use the\n    source message\'s created_at and may be used with an empty query. If a\n    large tool result was saved outside the DB, search can return a saved tool\n    output match with file_path and nearby matching lines.\n  • op="recall_tool", tool_call_id="call_abc" — a tool call and its result.\n    For truncated large outputs, this also reports the saved full-output file.\n    The first page includes all archived inline media from that tool result;\n    continuation pages contain text only. Images are restored from history,\n    not reloaded from their original paths. URL-only media remains a reference.\n    This reads the current agent\'s history across sessions. Search/expand\n    show text and media references; use the tool-call ID to view tool media.\n  • op="days_between", start="2024-11-01", end="2024-12-16" — signed\n    calendar-day difference (end minus start). Accepts strict ISO dates and\n    timestamps, including Z or +/-HH:MM timezones. Set inclusive=true to count\n    both endpoints while preserving direction. This operation never pages.\n\nSearch turns show their matched seq(s), actual complete seq span, loaded end,\nand whether the turn payload is complete. Other ops return individual rows\nwith their seq. A page ending in next_cursor is incomplete; continue with the\nSAME arguments plus cursor=next_cursor. Never retry the same cursor. The\ncursor is bound to the original arguments and result snapshot; changing the\nquery, range, filters, or k fails. An empty result is stated explicitly and\nmeans the history genuinely holds nothing for that span/query. For anything\nbeyond these operations, use a more advanced Python recall tool if one is\navailable to you.\n\nArgs:\n    op (str): One of "expand", "search", "recall_tool", "days_between".\n    lo (int | str): expand only — first positive seq of the span; an ASCII\n        decimal integer string is accepted for model compatibility.\n    hi (int | str): expand only — last positive seq of the span; an ASCII\n        decimal integer string is accepted for model compatibility.\n    query (str): search only — keyword query (OR supported).\n    k (int): search only — max hits to return (default 10).\n    kind (str): search only — optional row-kind filter\n        ("model_turn" / "tool_result").\n    all_agents (bool): search only — span every agent\'s history.\n    session_id (str): search only — pin one conversation\n        (e.g. "cron:<job>").\n    agent_id (str): search only — pin one agent\'s history.\n    created_on (str): search only — exact ISO calendar date.\n    created_from (str): search only — inclusive ISO start date.\n    created_to (str): search only — inclusive ISO end date.\n    tool_call_id (str): recall_tool only — the tool call to re-read.\n    start (str): days_between only — strict ISO start date/timestamp.\n    end (str): days_between only — strict ISO end date/timestamp.\n    inclusive (bool): days_between only — include both endpoints.\n    cursor (str): Opaque continuation cursor returned by a previous page.\n';

function utf8Prefix(text: string, maxBytes: number): [string, number] {
  if (maxBytes <= 0) return ["", 0];
  const raw = Buffer.from(text, "utf8");
  if (raw.length <= maxBytes) return [text, Array.from(text).length];
  // Decode ignoring a split trailing sequence (Python errors="ignore").
  let end = maxBytes;
  while (
    end > 0 &&
    raw[end] !== undefined &&
    (raw[end] as number) >= 0x80 &&
    (raw[end] as number) < 0xc0
  ) {
    end -= 1;
  }
  const prefix = raw.subarray(0, end).toString("utf8");
  return [prefix, Array.from(prefix).length];
}

export function boundObservation(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const noticeBytes = Buffer.byteLength(RECALL_OBSERVATION_TRUNCATED, "utf8");
  if (noticeBytes >= maxBytes) {
    return utf8Prefix(RECALL_OBSERVATION_TRUNCATED, maxBytes)[0];
  }
  const [prefix] = utf8Prefix(text, maxBytes - noticeBytes);
  return prefix + RECALL_OBSERVATION_TRUNCATED;
}

function parseRowBlocks(value: unknown): Array<Record<string, unknown>> {
  let parsed: unknown = value;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed) as unknown;
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (item): item is Record<string, unknown> =>
      item !== null && typeof item === "object" && !Array.isArray(item),
  );
}

function boundedStructuredValue(value: unknown): string {
  let rendered: string;
  if (typeof value === "string") {
    rendered = value;
  } else {
    try {
      rendered = canonicalCompactString(value);
    } catch {
      rendered = String(value);
    }
  }
  if (Buffer.byteLength(rendered, "utf8") <= STRUCTURED_FIELD_MAX_BYTES) {
    return rendered;
  }
  const [prefix] = utf8Prefix(rendered, STRUCTURED_FIELD_MAX_BYTES - 3);
  return prefix + "...";
}

function safeMediaRef(block: Record<string, unknown>): string | null {
  if (block["type"] !== "data") return null;
  const sourceRaw: unknown = block["source"];
  const source: Record<string, unknown> =
    sourceRaw !== null &&
    typeof sourceRaw === "object" &&
    !Array.isArray(sourceRaw)
      ? (sourceRaw as Record<string, unknown>)
      : {};
  const mediaType = String(source["media_type"] ?? "");
  let kind = mediaType.includes("/")
    ? (mediaType.split("/", 1)[0] ?? "")
    : "file";
  if (!["image", "audio", "video"].includes(kind)) kind = "file";
  const name = boundedStructuredValue(block["name"] ?? "");
  const rawUrl: unknown = source["type"] === "url" ? source["url"] : null;
  let ref: string;
  if (rawUrl && !String(rawUrl).toLowerCase().startsWith("data:")) {
    ref = String(rawUrl);
    if (Buffer.byteLength(ref, "utf8") > MEDIA_REF_MAX_BYTES) {
      ref = utf8Prefix(ref, MEDIA_REF_MAX_BYTES - 3)[0] + "...";
    }
  } else {
    ref = `<${mediaType || "binary"}>`;
  }
  return name ? `[${kind}: ${name} \u2014 ${ref}]` : `[${kind}: ${ref}]`;
}

function renderToolResultOutput(output: unknown): string {
  if (typeof output === "string") return boundedStructuredValue(output);
  if (!Array.isArray(output)) return "";
  const parts: string[] = [];
  for (const item of output) {
    if (item === null || typeof item !== "object" || Array.isArray(item))
      continue;
    const rec = item as Record<string, unknown>;
    if (rec["type"] === "text" && rec["text"]) {
      parts.push(boundedStructuredValue(rec["text"]));
      continue;
    }
    const mediaRef = safeMediaRef(rec);
    if (mediaRef) parts.push(mediaRef);
  }
  return parts.join("\n");
}

function renderRowBlocks(row: Row, body: string): string[] {
  const rendered: string[] = [];
  for (const block of parseRowBlocks(row["blocks"])) {
    const blockType = block["type"];
    if (blockType === "text") {
      const text = String(block["text"] ?? "").trimEnd();
      if (text && !body) rendered.push(text);
      continue;
    }
    if (blockType === "tool_call" || blockType === "tool_use") {
      const fields = ["name", "id"]
        .filter(
          (key) =>
            block[key] !== null &&
            block[key] !== undefined &&
            block[key] !== "",
        )
        .map((key) => `${key}=${String(block[key])}`)
        .join(" ");
      let call = "[tool_call" + (fields ? ` ${fields}` : "") + "]";
      if (block["input"] !== null && block["input"] !== undefined) {
        call += "\ninput=" + boundedStructuredValue(block["input"]);
      }
      rendered.push(call);
      continue;
    }
    if (blockType === "tool_result") {
      const fields = ["name", "id", "state"]
        .filter(
          (key) =>
            block[key] !== null &&
            block[key] !== undefined &&
            block[key] !== "",
        )
        .map((key) => `${key}=${String(block[key])}`)
        .join(" ");
      let result = "[tool_result" + (fields ? ` ${fields}` : "") + "]";
      if (!body && block["output"] !== null && block["output"] !== undefined) {
        const output = renderToolResultOutput(block["output"]);
        if (output) result += "\n" + output;
      }
      rendered.push(result);
      continue;
    }
    const mediaRef = safeMediaRef(block);
    if (mediaRef && !body.includes(mediaRef)) rendered.push(mediaRef);
  }
  return rendered;
}

export function renderRows(rows: Row[]): string {
  const parts: string[] = [];
  for (const row of rows) {
    if (row["_truncated"]) {
      parts.push(
        `[\u2026 truncated at ${String(row["_row_cap"])} rows \u2014 narrow the span]`,
      );
      continue;
    }
    const turn: unknown = row["turn"];
    if (Array.isArray(turn)) {
      const matchedRaw: unknown = row["matched_seqs"];
      const matchedSeqs: unknown[] = Array.isArray(matchedRaw)
        ? matchedRaw
        : [row["seq"]];
      const matched = matchedSeqs.map(String).join(",");
      const span = `${String(row["turn_start_seq"])}\u2013${String(row["turn_end_seq"])}`;
      const lineage = ["session_id", "agent_id"]
        .filter(
          (key) =>
            row[key] !== null && row[key] !== undefined && row[key] !== "",
        )
        .map((key) => `${key}=${String(row[key])}`)
        .join(" ");
      let header = `\u2014 matched_seq=${matched} turn_seq=${span}`;
      if (row["turn_complete"] === false) {
        header += ` turn_complete=false loaded_through=${String(row["turn_loaded_end_seq"])}`;
      }
      if (lineage) header += ` ${lineage}`;
      const renderedTurn = renderRows(turn as Row[]);
      const matchedRow = (turn as Row[]).find(
        (item) => item["seq"] === row["match_seq"],
      );
      const matchContent = String(row["content"] ?? "").trimEnd();
      if (
        matchedRow &&
        matchContent !== String(matchedRow["content"] ?? "").trimEnd()
      ) {
        header += `\n[matched content excerpt]\n${matchContent}`;
      }
      parts.push(header + (renderedTurn ? `\n${renderedTurn}` : ""));
      continue;
    }
    const meta = ROW_META_KEYS.filter(
      (k) => row[k] !== null && row[k] !== undefined && row[k] !== "",
    )
      .map((k) => `${k}=${String(row[k])}`)
      .join(" ");
    const head = `\u2014 seq=${String(row["seq"])}` + (meta ? ` ${meta}` : "");
    const body = String(row["content"] ?? "").trimEnd();
    const rowParts = [head];
    if (body) rowParts.push(body);
    rowParts.push(...renderRowBlocks(row, body));
    parts.push(rowParts.join("\n"));
  }
  return parts.join("\n\n");
}

function resultFingerprint(rows: Row[]): string {
  return createHash("sha256")
    .update(canonicalCompactString(rows), "utf8")
    .digest("hex");
}

function encodeCursor(
  rowIndex: number,
  charOffset: number,
  requestFingerprint: string,
  resultFingerprint: string,
): string {
  const payload = canonicalCompactString({
    c: charOffset,
    q: requestFingerprint,
    r: rowIndex,
    s: resultFingerprint,
  });
  const token = Buffer.from(payload, "utf8")
    .toString("base64url")
    .replace(/=+$/, "");
  return `v1.${token}`;
}

function parseCursor(
  cursor: string | null | undefined,
  totalRows: number,
  requestFingerprint: string,
  resultFingerprint: string,
): [number, number] {
  if (!cursor) return [0, 0];
  let rowIndex: number;
  let charOffset: number;
  let cursorRequest: string;
  let cursorResult: string;
  try {
    const dot = cursor.indexOf(".");
    if (dot < 0) throw new Error("unsupported cursor version");
    const prefix = cursor.slice(0, dot);
    const token = cursor.slice(dot + 1);
    if (prefix !== "v1" || !token)
      throw new Error("unsupported cursor version");
    if (!/^[A-Za-z0-9_-]+$/.test(token)) throw new Error("bad cursor token");
    const decoded = Buffer.from(token, "base64url").toString("utf8");
    const payload = JSON.parse(decoded) as Record<string, unknown>;
    rowIndex = Number(payload["r"]);
    charOffset = Number(payload["c"]);
    cursorRequest = String(payload["q"]);
    cursorResult = String(payload["s"]);
    if (!Number.isInteger(rowIndex) || !Number.isInteger(charOffset)) {
      throw new Error("bad cursor fields");
    }
  } catch {
    throw new ValueError(
      "cursor must be the exact value returned by recall_history",
    );
  }
  if (cursorRequest !== requestFingerprint) {
    throw new ValueError(
      "cursor belongs to a different recall request; restart without cursor or restore the original arguments",
    );
  }
  if (cursorResult !== resultFingerprint) {
    throw new RecallSnapshotChangedError(
      "recall results changed since the previous page; restart the same request without cursor",
    );
  }
  if (rowIndex < 0 || rowIndex > totalRows || charOffset < 0) {
    throw new ValueError("cursor is outside the available recall result");
  }
  if (rowIndex === totalRows && charOffset) {
    throw new ValueError("cursor is outside the available recall result");
  }
  return [rowIndex, charOffset];
}

function renderPage(
  rows: Row[],
  opts: {
    label: string;
    cursor: string | null | undefined;
    maxBytes: number;
    requestFingerprint: string;
  },
): [string, RecallPage] {
  const resultFp = resultFingerprint(rows);
  let [rowIndex, charOffset] = parseCursor(
    opts.cursor ?? null,
    rows.length,
    opts.requestFingerprint,
    resultFp,
  );
  let boundedLabel: string;
  if (Buffer.byteLength(opts.label, "utf8") <= 160) {
    boundedLabel = opts.label;
  } else {
    boundedLabel = utf8Prefix(opts.label, 157)[0] + "...";
  }
  const intro = `${rows.length} row(s) for ${boundedLabel}; recall page:`;
  const parts: string[] = [intro];
  let used = Buffer.byteLength(intro, "utf8");
  const contentLimit = Math.max(128, opts.maxBytes - 512);
  let nextCursor: string | null = null;
  while (rowIndex < rows.length) {
    let rendered = renderRows([rows[rowIndex] as Row]);
    if (charOffset) {
      const chars = Array.from(rendered);
      if (charOffset >= chars.length) {
        throw new ValueError("cursor is outside the available recall row");
      }
      rendered = chars.slice(charOffset).join("");
    }
    const separator = "\n\n";
    const available =
      contentLimit - used - Buffer.byteLength(separator, "utf8");
    if (available <= 0) {
      throw new ValueError(
        "recall page byte limit is too small to make progress",
      );
    }
    if (Buffer.byteLength(rendered, "utf8") <= available) {
      parts.push(separator + rendered);
      used += Buffer.byteLength(separator + rendered, "utf8");
      rowIndex += 1;
      charOffset = 0;
      continue;
    }
    const [chunk, consumedChars] = utf8Prefix(rendered, available);
    if (chunk) parts.push(separator + chunk);
    nextCursor = encodeCursor(
      rowIndex,
      charOffset + consumedChars,
      opts.requestFingerprint,
      resultFp,
    );
    break;
  }
  if (nextCursor) {
    parts.push(
      "\n\n[recall page incomplete] Continue with the same operation " +
        `and cursor="${nextCursor}". Do not repeat the previous cursor.`,
    );
  } else {
    parts.push("\n\n[recall page complete]");
  }
  const page: RecallPage = {
    cursor: opts.cursor ?? null,
    next_cursor: nextCursor,
    total_rows: rows.length,
    complete: nextCursor === null,
  };
  return [parts.join(""), page];
}

function recallToolMedia(rows: Row[], toolCallId: string): DataBlock[] {
  const media: DataBlock[] = [];
  for (const row of rows) {
    for (const block of parseRowBlocks(row["blocks"])) {
      if (block["type"] !== "tool_result" || block["id"] !== toolCallId)
        continue;
      const output: unknown = block["output"];
      if (!Array.isArray(output)) continue;
      for (const item of output) {
        if (item === null || typeof item !== "object" || Array.isArray(item))
          continue;
        const rec = item as Record<string, unknown>;
        if (rec["type"] !== "data") continue;
        const source: unknown = rec["source"];
        if (
          source === null ||
          typeof source !== "object" ||
          Array.isArray(source) ||
          (source as Record<string, unknown>)["type"] !== "base64"
        ) {
          continue;
        }
        if (!(source as Record<string, unknown>)["data"]) {
          throw new ValueError("Archived inline media bytes are missing");
        }
        const mediaType = String(
          (source as Record<string, unknown>)["media_type"] ?? "",
        );
        const prefix = mediaType.includes("/")
          ? (mediaType.split("/", 1)[0] ?? "")
          : "";
        const kind: DataBlock["type"] =
          prefix === "image" || prefix === "audio" || prefix === "video"
            ? prefix
            : "file";
        const filename = rec["name"];
        media.push({
          type: kind,
          source: source as DataBlock["source"],
          ...(typeof filename === "string" && filename ? { filename } : {}),
          id: `data_${randomUUID().replace(/-/g, "")}`,
        } as DataBlock);
      }
    }
  }
  return media;
}

export interface RecallHistoryDeps {
  historyDbPath: string;
  sessionId: string | null;
  agentId?: string | null;
  loopGuard?: RecallLoopGuard | null;
  pageMaxBytes?: number;
  onDatabaseError?: ((err: unknown) => void) | null;
}

function executionErrorDetail(op: string): string {
  if (op === "days_between") {
    return "the date difference was NOT computed; fix the parameters and retry";
  }
  return (
    "the history was NOT read. This is an execution error, not an empty " +
    "history: fix the parameters and retry, or say explicitly that you " +
    "could not retrieve the context"
  );
}

function isDatabaseError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return /sqlite|database/i.test(err.message);
}

export function makeRecallHistory(deps: RecallHistoryDeps): Tool {
  const pageMaxBytes = deps.pageMaxBytes ?? DEFAULT_MAX_BYTES;
  const loopGuard = deps.loopGuard ?? null;

  const runOp = (
    op: string,
    args: Payload,
    requestFp: string,
  ): [string, boolean, RecallPage | null, DataBlock[]] => {
    if (!(RECALL_OPS as readonly string[]).includes(op)) {
      return [
        `RECALL FAILED \u2014 unknown op ${pyRepr(op)}. Use one of: ${RECALL_OPS.join(", ")}.`,
        false,
        null,
        [],
      ];
    }
    const ms = new MemorySpace({
      historyDbPath: deps.historyDbPath,
      sessionId: deps.sessionId,
      agentId: deps.agentId ?? null,
    });
    try {
      const cursor = (args["cursor"] as string | null | undefined) ?? null;
      if (op === "expand") {
        const lo = args["lo"] as number | null;
        const hi = args["hi"] as number | null;
        if (lo === null || hi === null) {
          return [
            'RECALL FAILED \u2014 op="expand" needs lo and hi (seq span; one turn is lo == hi).',
            false,
            null,
            [],
          ];
        }
        const rows = ms.expand(lo, hi);
        const label = `expand [${lo}, ${hi}]`;
        return finishRows(rows, label, cursor, requestFp, op, null);
      }
      if (op === "search") {
        const query = (args["query"] as string | null | undefined) ?? null;
        const createdOn =
          (args["created_on"] as string | null | undefined) ?? null;
        const createdFrom =
          (args["created_from"] as string | null | undefined) ?? null;
        const createdTo =
          (args["created_to"] as string | null | undefined) ?? null;
        if (!(query ?? "").trim() && !createdOn && !createdFrom && !createdTo) {
          throw new ValueError(
            'op="search" needs a query or a created-at date filter',
          );
        }
        const rows = ms.search(query ?? "", {
          sessionId: (args["session_id"] as string | null | undefined) ?? null,
          agentId: (args["agent_id"] as string | null | undefined) ?? null,
          allAgents: Boolean(args["all_agents"] ?? false),
          kind: (args["kind"] as string | null | undefined) ?? null,
          k: Math.trunc(Number(args["k"] ?? 10)),
          createdOn,
          createdFrom,
          createdTo,
        });
        let label = `search ${pyRepr(query ?? "")}`;
        if (createdOn) label += ` created_on=${pyRepr(createdOn)}`;
        else if (createdFrom || createdTo) {
          label += ` created_from=${pyRepr(createdFrom)} created_to=${pyRepr(createdTo)}`;
        }
        return finishRows(rows, label, cursor, requestFp, op, null);
      }
      if (op === "recall_tool") {
        const toolCallId =
          (args["tool_call_id"] as string | null | undefined) ?? null;
        if (!(toolCallId ?? "").trim()) {
          return [
            'RECALL FAILED \u2014 op="recall_tool" needs a tool_call_id.',
            false,
            null,
            [],
          ];
        }
        const rows = ms.recallTool(toolCallId as string);
        const label = `recall_tool ${pyRepr(toolCallId)}`;
        return finishRows(rows, label, cursor, requestFp, op, toolCallId);
      }
      // days_between
      const start = (args["start"] as string | null | undefined) ?? null;
      const end = (args["end"] as string | null | undefined) ?? null;
      const inclusive = Boolean(args["inclusive"] ?? false);
      if (start === null || end === null) {
        return [
          'RECALL FAILED \u2014 op="days_between" needs start and end ISO date/timestamp strings.',
          false,
          null,
          [],
        ];
      }
      if (cursor !== null) {
        return [
          'RECALL FAILED \u2014 op="days_between" does not paginate; omit cursor.',
          false,
          null,
          [],
        ];
      }
      const difference = ms.daysBetween(start, end, { inclusive });
      return [
        `days_between(start=${pyRepr(start)}, end=${pyRepr(end)}, inclusive=${inclusive}) = ${difference}`,
        true,
        null,
        [],
      ];
    } finally {
      ms.close();
    }
  };

  const finishRows = (
    rows: Row[],
    label: string,
    cursor: string | null,
    requestFp: string,
    op: string,
    toolCallId: string | null,
  ): [string, boolean, RecallPage | null, DataBlock[]] => {
    if (rows.length === 0) {
      parseCursor(cursor, 0, requestFp, resultFingerprint([]));
      return [
        `0 rows for ${label} \u2014 the history genuinely holds nothing there. For a search, verify the keywords and date filters before concluding.`,
        true,
        { cursor, next_cursor: null, total_rows: 0, complete: true },
        [],
      ];
    }
    const [text, page] = renderPage(rows, {
      label,
      cursor,
      maxBytes: pageMaxBytes,
      requestFingerprint: requestFp,
    });
    const media =
      op === "recall_tool" && toolCallId && !cursor
        ? recallToolMedia(rows, toolCallId)
        : [];
    return [text, true, page, media];
  };

  const execute = async (
    input: Record<string, unknown>,
  ): Promise<ToolOutput> => {
    const op = String(input["op"] ?? "");
    const normalized = normalizeExpandArgs(
      op,
      input["lo"] ?? null,
      input["hi"] ?? null,
    );
    if (normalized instanceof ToolResultError) {
      throw new ToolResultError(
        boundObservation(normalized.message, pageMaxBytes),
      );
    }
    const payload: Payload = {
      lo: normalized.lo,
      hi: normalized.hi,
      query: input["query"] ?? null,
      k: input["k"] ?? 10,
      kind: input["kind"] ?? null,
      all_agents: input["all_agents"] ?? false,
      session_id: input["session_id"] ?? null,
      agent_id: input["agent_id"] ?? null,
      created_on: input["created_on"] ?? null,
      created_from: input["created_from"] ?? null,
      created_to: input["created_to"] ?? null,
      tool_call_id: input["tool_call_id"] ?? null,
      start: input["start"] ?? null,
      end: input["end"] ?? null,
      inclusive: input["inclusive"] ?? false,
      cursor: input["cursor"] ?? null,
    };
    const requestFp = requestFingerprint(op, payload);
    let claimGeneration: number | null = null;
    if (loopGuard) {
      const [generation, blockedNotice] = loopGuard.claim(op, payload);
      claimGeneration = generation;
      if (blockedNotice !== null) {
        throw new ToolResultError(
          boundObservation(blockedNotice, pageMaxBytes),
        );
      }
    }
    let ok = false;
    try {
      let text: string;
      let page: RecallPage | null;
      let media: DataBlock[];
      try {
        [text, ok, page, media] = runOp(op, payload, requestFp);
      } catch (err) {
        if (deps.onDatabaseError && isDatabaseError(err)) {
          try {
            deps.onDatabaseError(err);
          } catch {
            // notification seam must not mask the recall failure
          }
        }
        if (loopGuard && err instanceof RecallSnapshotChangedError) {
          loopGuard.allowRestart(op, payload);
        }
        const errorType =
          err instanceof RecallSnapshotChangedError
            ? "ValueError"
            : err instanceof Error
              ? err.name
              : "Error";
        const detail = executionErrorDetail(op);
        throw new ToolResultError(
          boundObservation(
            `RECALL FAILED \u2014 ${detail} (${errorType}: ${err instanceof Error ? err.message : String(err)}).`,
            pageMaxBytes,
          ),
        );
      }
      const bounded = boundObservation(text, pageMaxBytes);
      if (!ok) throw new ToolResultError(bounded);
      if (page !== null || media.length > 0) {
        const firstBlock = {
          type: "text",
          text: bounded,
          ...(page !== null
            ? { metadata: { [RECALL_PAGE_METADATA_KEY]: page } }
            : {}),
        } as ContentBlock & { metadata?: Record<string, unknown> };
        return [firstBlock, ...media];
      }
      return bounded;
    } finally {
      if (loopGuard && claimGeneration !== null) {
        loopGuard.finish(op, payload, claimGeneration, { block: ok });
      }
    }
  };

  return {
    name: "recall_history",
    description: RECALL_HISTORY_DOC.split("\n")[0] ?? "recall_history",
    parameters: {
      type: "object",
      properties: {
        op: { type: "string", enum: [...RECALL_OPS] },
        lo: { type: ["integer", "string"] },
        hi: { type: ["integer", "string"] },
        query: { type: "string" },
        k: { type: "integer", default: 10 },
        kind: { type: "string", enum: ["model_turn", "tool_result"] },
        all_agents: { type: "boolean", default: false },
        session_id: { type: "string" },
        agent_id: { type: "string" },
        created_on: { type: "string" },
        created_from: { type: "string" },
        created_to: { type: "string" },
        tool_call_id: { type: "string" },
        start: { type: "string" },
        end: { type: "string" },
        inclusive: { type: "boolean", default: false },
        cursor: { type: "string" },
      },
      required: ["op"],
    },
    execute,
  };
}
