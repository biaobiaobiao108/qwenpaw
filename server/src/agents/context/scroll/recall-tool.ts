// Parameterized, bound, read-only queries over MemorySpace in-
// process (no sandbox, no approval). Cursor pagination is bound to
// the request and result snapshot fingerprints; the loop guard
// rejects duplicate pages within one real user turn. Page metadata
// rides on the first text block and is lifted onto the live
// tool_result block by AgentLoop.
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

export const RECALL_OPS = [
  "expand",
  "search",
  "recall_tool",
  "days_between",
] as const;
export type RecallOp = (typeof RECALL_OPS)[number];
const OP_FIELDS: Record<RecallOp, readonly string[]> = {
  search: [
    "query",
    "k",
    "detail",
    "kind",
    "created_on",
    "created_from",
    "created_to",
    "cursor",
  ],
  expand: ["lo", "hi", "cursor"],
  recall_tool: ["tool_call_id", "cursor"],
  days_between: ["start", "end", "inclusive"],
};

function validateRecallFields(op: string, input: Payload) {
  if (!Object.hasOwn(OP_FIELDS, op))
    throw new ToolResultError(
      "RECALL FAILED — unknown op " +
        pyRepr(op) +
        ". Use one of: " +
        RECALL_OPS.join(", "),
    );
  const allowed = OP_FIELDS[op as RecallOp];
  for (const [key, value] of Object.entries(input)) {
    if (key === "op" || value === null || value === undefined) continue;
    if (!allowed.includes(key)) {
      const hint =
        key === "detail"
          ? "detail applies only to search. Omit it to retrieve original records."
          : key === "cursor"
            ? "This operation does not paginate."
            : "Allowed fields: " + allowed.join(", ");
      throw new ToolResultError(
        "invalid_argument: " + op + " does not accept " + key + ". " + hint,
      );
    }
    if (
      key === "inclusive"
        ? typeof value !== "boolean"
        : key !== "lo" &&
          key !== "hi" &&
          key !== "k" &&
          typeof value !== "string"
    )
      throw new ToolResultError("invalid_argument: invalid type for " + key);
  }
  if (
    input.kind != null &&
    input.kind !== "model_turn" &&
    input.kind !== "tool_result"
  )
    throw new ToolResultError(
      "invalid_argument: kind must be model_turn or tool_result",
    );
}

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
    if (normalized["k"] === undefined) normalized["k"] = 5;
    normalized["detail"] ??= "summary";
    return pick(normalized, [
      "detail",
      "query",
      "k",
      "kind",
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
  private seenRows = new Set<string>();
  // Only track complete, single-page observations. A cursor must remain replayable after snapshot changes.
  repeatedRows(rows: Row[]): boolean {
    const keys = rows.map((row) => resultFingerprint([row]));
    const repeated = keys.every((key) => this.seenRows.has(key));
    for (const key of keys) this.seenRows.add(key);
    return repeated;
  }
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
      this.seenRows.clear();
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
  "Recall recorded turns in this conversation and context generation only. Use search (query or dates, default 5 hits with short excerpts; detail=full for full turns), expand (lo, hi; always original records, omit detail), recall_tool (tool_call_id), or days_between (start, end). Continue with the same arguments and next_cursor as cursor.";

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

function evidenceSource(row: Row): string {
  if (row.kind === "tool_result") return "archived tool output";
  if (row.role === "assistant") return "past assistant response";
  if (row.role === "user") return "past user message";
  return "history";
}

function searchSummary(row: Row, query: string): string {
  const turn = row.turn as Row[];
  const hit = turn.find((r) => r.seq === row.seq) ?? row;
  const title =
    hit.headline ?? [...turn].reverse().find((r) => r.headline)?.headline;
  const body = String(row.content ?? "").replace(/\s+/g, " ");
  const terms = query
    .slice(0, 1024)
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t && t !== "or");
  const lower = body.toLowerCase();
  const pos = Math.min(
    ...terms.map((t) => lower.indexOf(t)).filter((i) => i >= 0),
  );
  const start = Number.isFinite(pos) ? Math.max(0, pos - 90) : 0;
  const text = Array.from(body.slice(start, start + 600))
    .slice(0, 300)
    .join("");
  return [
    `— matched_seq=${row.seq} turn_seq=${row.turn_start_seq}–${row.turn_end_seq} source=[${evidenceSource(hit)}] role=${hit.role} kind=${hit.kind} created_at=${hit.created_at}`,
    title ? "headline=" + Array.from(String(title)).slice(0, 120).join("") : "",
    (start ? "…" : "") + text + (start + text.length < body.length ? "…" : ""),
  ]
    .filter(Boolean)
    .join("\n");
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
    if (typeof row.summary === "string") {
      parts.push(row.summary);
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
    const head =
      `— seq=${String(row.seq)} [${evidenceSource(row)}]` +
      (meta ? ` ${meta}` : "");
    const body = String(row["content"] ?? "").trimEnd();
    const rowParts = [head];
    if (body) rowParts.push(body);
    rowParts.push(...renderRowBlocks(row, body));
    if (row.kind === "tool_result") {
      const quoted = rowParts.slice(1).join("\n").replace(/^/gm, "> ");
      parts.push(head + "\n" + quoted + "\n[end archived tool output]");
    } else parts.push(rowParts.join("\n"));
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

function pageContinuation(cursor: string) {
  return (
    "\n\n[recall page incomplete] Continue with the same operation " +
    `and cursor="${cursor}". Do not repeat the previous cursor.`
  );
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
  const contentLimit =
    opts.maxBytes -
    Buffer.byteLength(
      pageContinuation(
        encodeCursor(
          Number.MAX_SAFE_INTEGER,
          Number.MAX_SAFE_INTEGER,
          opts.requestFingerprint,
          resultFp,
        ),
      ),
    );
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
    if (available < 4 && parts.length > 1) {
      nextCursor = encodeCursor(
        rowIndex,
        charOffset,
        opts.requestFingerprint,
        resultFp,
      );
      break;
    }
    if (available < 4) {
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
    parts.push(pageContinuation(nextCursor));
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
    const ms = new MemorySpace({
      historyDbPath: deps.historyDbPath,
      scopedRecall: true,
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
        if (args.detail !== "full" && args.detail !== "summary")
          throw new ValueError("detail must be summary or full");
        if (!Number.isSafeInteger(args.k) || Number(args.k) < 1)
          throw new ValueError("k must be a positive integer");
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
          kind: (args["kind"] as string | null | undefined) ?? null,
          k: Math.trunc(Number(args["k"] ?? 5)),
          createdOn,
          createdFrom,
          createdTo,
        });
        if (args.detail === "summary")
          for (const row of rows) {
            if (!Array.isArray(row.turn)) continue;
            row.summary = searchSummary(row, query ?? "");
            delete row.turn;
            delete row.content;
            delete row.metadata;
          }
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
    if (
      (op === "search" || op === "expand") &&
      !cursor &&
      page.complete &&
      rows.every((row) => typeof row.seq === "number") &&
      loopGuard?.repeatedRows(rows)
    ) {
      const seqs = rows
        .slice(0, 12)
        .map((row) => row.seq)
        .join(", ");
      return [
        "[Already retrieved this turn] " +
          rows.length +
          " matching records (seq " +
          seqs +
          (rows.length > 12 ? ", …" : "") +
          "). No new evidence. Use earlier results, expand missing details, or finish.",
        true,
        page,
        [],
      ];
    }
    const media =
      op === "recall_tool" && toolCallId && !cursor
        ? recallToolMedia(rows, toolCallId)
        : [];
    return [text, true, page, media];
  };

  const execute = async (
    input: Record<string, unknown>,
  ): Promise<ToolOutput> => {
    if (
      ["all_agents", "agent_id", "session_id"].some((key) =>
        Object.hasOwn(input, key),
      )
    )
      throw new ToolResultError("Recall scope is fixed by the runtime");
    const op = String(input["op"] ?? "");
    validateRecallFields(op, input);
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
      k: input["k"] ?? 5,
      detail: input.detail ?? "summary",
      kind: input["kind"] ?? null,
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
      if (process.env.QWENPAW_HARNESS_DEBUG === "1")
        console.info("recall", {
          ok,
          op: RECALL_OPS.some((name) => name === op) ? op : "unknown",
          paged: page !== null,
        });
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
        k: {
          type: "integer",
          minimum: 1,
          description: "Search only. Defaults to 5.",
        },
        detail: {
          type: "string",
          enum: ["summary", "full"],
          description:
            "Search only. Defaults to summary. Use full for complete turns.",
        },
        kind: { type: "string", enum: ["model_turn", "tool_result"] },
        created_on: { type: "string" },
        created_from: { type: "string" },
        created_to: { type: "string" },
        tool_call_id: { type: "string" },
        start: { type: "string" },
        end: { type: "string" },
        inclusive: { type: "boolean", description: "days_between only." },
        cursor: { type: "string" },
      },
      required: ["op"],
      additionalProperties: false,
    },
    execute,
  };
}
