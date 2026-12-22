// Port of agents/context/visual_compression/runtime/recall_tool.py:
// current-context recall tool contract, message text projection and
// ReMe retrieval (RegexTokenizer + DefaultFileChunker + BM25Index,
// ported inline below from the ReMe components recall uses).
// Python returns a ToolChunk with ERROR state and a JSON error body;
// the TS contract maps that to a thrown ToolResultError carrying the
// same JSON text, and success to the returned JSON string.
import type { Tool } from "../../../../agentscope/toolkit.ts";
import { ToolResultError } from "../../../../agentscope/toolkit.ts";
import type { ContentBlock, Msg } from "../../../../agentscope/message.ts";
import { pythonStyleJson } from "../pipeline/messages.ts";

const RECALL_TOOLS = new Set([
  "recall_context",
  "recall_history",
  "recall_history_python",
]);

export const MAX_QUERIES = 4;
export const MAX_QUERY_CHARS = 1000;
const CHUNK_BYTES = 2048;
const CHUNK_OVERLAP_BYTES = 256;
const CANDIDATES_PER_QUERY = 10;
const PASSAGE_CONTEXT_CHARS = 32;

export const RECALL_DESCRIPTION =
  "Search conversation messages and tool interactions currently retained " +
  "in this session context " +
  "and return relevant passages with source-role prefixes. " +
  'Pass queries as objects, for example [{"query":"release port"}]. ' +
  "Use short queries with distinctive source terms. " +
  "Refine queries when evidence is insufficient; " +
  "stop when it is sufficient.";

export const RECALL_INPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  properties: {
    queries: {
      type: "array",
      minItems: 1,
      maxItems: MAX_QUERIES,
      description: "Independent searches over the current session context.",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          query: {
            type: "string",
            minLength: 1,
            maxLength: MAX_QUERY_CHARS,
            description:
              "A short query with distinctive terms likely to appear in the source.",
          },
        },
        required: ["query"],
      },
    },
  },
  required: ["queries"],
};

export class RecallRequestError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export function serializeResult(
  rows: Array<{ passage: string }>,
  status: string,
  error: { code: string; message: string } | null = null,
): string {
  return JSON.stringify({ status, results: rows, error });
}

// --- ReMe RegexTokenizer (filter_stopwords=False) -------------------------
// Each CJK char is its own token; the rest is split into word runs of 2+
// unicode word chars. Tokens are lowercased by the shared postprocess.
const CJK_RE = /[\u4e00-\u9fff]/g;
const WORD_RUN_RE = /[\p{L}\p{N}_]{2,}/gu;

export function regexTokenize(text: string): string[] {
  const cjk = text.match(CJK_RE) ?? [];
  const words = text.replace(CJK_RE, " ").match(WORD_RUN_RE) ?? [];
  return [...cjk, ...words].map((t) => t.toLowerCase());
}

// --- ReMe DefaultFileChunker (parse_links=False path) ---------------------
// Byte-range chunks of the UTF-8 encoding with overlap; a cut inside a
// multibyte character drops the partial sequence (Python errors="ignore").
function decodeUtf8Ignore(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i] as number;
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
      i += 1;
      continue;
    }
    let need!: number;
    let cp!: number;
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      need = 1;
      cp = b0 & 0x1f;
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      need = 2;
      cp = b0 & 0x0f;
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      need = 3;
      cp = b0 & 0x07;
    } else {
      i += 1;
      continue;
    }
    let ok = i + need < bytes.length + 1 && i + need <= bytes.length - 1;
    if (ok) {
      for (let j = 1; j <= need; j += 1) {
        const bx = bytes[i + j] as number;
        if (bx < 0x80 || bx > 0xbf) {
          ok = false;
          break;
        }
        cp = (cp << 6) | (bx & 0x3f);
      }
    }
    if (!ok) {
      // Invalid or truncated sequence: Python's errors="ignore" drops the
      // lead byte (and any partial tail at the slice end).
      if (i + need >= bytes.length) break;
      i += 1;
      continue;
    }
    const minCp = need === 1 ? 0x80 : need === 2 ? 0x800 : 0x10000;
    if (cp < minCp || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
      i += 1;
      continue;
    }
    out += String.fromCodePoint(cp);
    i += need + 1;
  }
  return out;
}

export function chunkContent(text: string): string[] {
  const bytes = Buffer.from(text, "utf8");
  const n = bytes.length;
  const chunks: string[] = [];
  let start = 0;
  while (start < n) {
    const end = Math.min(start + CHUNK_BYTES, n);
    chunks.push(decodeUtf8Ignore(bytes.subarray(start, end)));
    if (end >= n) break;
    let nextStart = end - CHUNK_OVERLAP_BYTES;
    if (nextStart <= start) nextStart = end;
    start = nextStart;
  }
  return chunks;
}

// --- ReMe BM25Index (in-memory add/retrieve surface only) -----------------
// k1=1.5, b=0.75; query terms deduplicated in order; only strictly
// positive scores returned. Python computes in float32 and picks top-k
// via argpartition, so exact ties may rank differently here.
interface Bm25Doc {
  id: string;
  len: number;
  tf: Map<string, number>;
}

export class Bm25Index {
  private docs: Bm25Doc[] = [];
  private df = new Map<string, number>();
  private totalLen = 0;

  addDocs(docs: Record<string, string>): void {
    for (const [id, content] of Object.entries(docs)) {
      const tokens = regexTokenize(content);
      if (tokens.length === 0) continue;
      const tf = new Map<string, number>();
      for (const token of tokens) tf.set(token, (tf.get(token) ?? 0) + 1);
      for (const token of tf.keys())
        this.df.set(token, (this.df.get(token) ?? 0) + 1);
      this.docs.push({ id, len: tokens.length, tf });
      this.totalLen += tokens.length;
    }
  }

  retrieve(query: string, limit: number): string[] {
    const nDocs = this.docs.length;
    if (nDocs === 0 || limit <= 0) return [];
    const queryIds = [...new Set(regexTokenize(query))].filter((t) =>
      this.df.has(t),
    );
    if (queryIds.length === 0) return [];
    const k1 = 1.5;
    const b = 0.75;
    const avgLen = this.totalLen / nDocs;
    const denomBase = k1 * (1 - b);
    const denomNorm = avgLen > 0 ? (k1 * b) / avgLen : 0;
    const scores = new Array<number>(nDocs).fill(0);
    for (const term of queryIds) {
      const df = this.df.get(term) as number;
      const idf = Math.log(1 + (nDocs - df + 0.5) / (df + 0.5));
      if (idf === 0) continue;
      for (let i = 0; i < nDocs; i += 1) {
        const doc = this.docs[i] as Bm25Doc;
        const tf = doc.tf.get(term);
        if (tf === undefined) continue;
        scores[i] =
          (scores[i] as number) +
          (idf * tf * (k1 + 1)) / (tf + denomBase + denomNorm * doc.len);
      }
    }
    const positives: Array<[number, number]> = [];
    for (let i = 0; i < nDocs; i += 1) {
      const score = scores[i] as number;
      if (score > 0) positives.push([i, score]);
    }
    positives.sort((a, b2) => b2[1] - a[1] || a[0] - b2[0]);
    return positives.slice(0, limit).map(([i]) => (this.docs[i] as Bm25Doc).id);
  }
}

// --- Message text projection ----------------------------------------------
export interface TextSource {
  text: string;
  prefix: string;
}

function mediaRef(
  block: Extract<ContentBlock, { type: "image" | "audio" | "video" | "file" }>,
): string {
  const source = block.source;
  const mediaType =
    ("media_type" in source ? source.media_type : undefined) ?? "";
  let kind = mediaType.includes("/")
    ? (mediaType.split("/")[0] as string)
    : "file";
  if (kind !== "image" && kind !== "audio" && kind !== "video") kind = "file";
  const url = source.type === "url" ? source.url : undefined;
  const ref =
    source.type === "url" &&
    url !== undefined &&
    url.slice(0, 5).toLowerCase() !== "data:"
      ? url
      : `<${mediaType || "binary"}>`;
  const name = block.filename;
  if (name && ref) return `[${kind}: ${name} \u2014 ${ref}]`;
  return `[${kind}: ${name || ref || "?"}]`;
}

export function flattenOutput(output: string | ContentBlock[]): string | null {
  if (typeof output === "string") return output;
  const parts: string[] = [];
  for (const block of output) {
    if (block.type === "text") {
      if (block.text) parts.push(block.text);
    } else if (
      block.type === "image" ||
      block.type === "audio" ||
      block.type === "video" ||
      block.type === "file"
    ) {
      parts.push(mediaRef(block));
    }
  }
  return parts.length > 0 ? parts.join("\n") : null;
}

export function messageSources(message: Msg): TextSource[] {
  const sources: TextSource[] = [];
  for (const block of message.content) {
    let text!: string;
    let prefix!: string;
    if (block.type === "tool_use" || block.type === "tool_result") {
      const name = block.name ?? "";
      if (RECALL_TOOLS.has(name.toLowerCase())) continue;
      text =
        block.type === "tool_use"
          ? pythonStyleJson(block.input)
          : (flattenOutput(block.output) ?? "");
      const kindName = block.type === "tool_use" ? "tool_call" : "tool_result";
      prefix = `${message.role} [${kindName} name=${name}]: `;
    } else if (block.type === "text") {
      text = block.text;
      prefix = `${message.role}: `;
    } else if (block.type === "hint") {
      text = block.hint;
      prefix = `${message.role} [hint]: `;
    } else {
      continue;
    }
    if (text) sources.push({ text, prefix });
  }
  return sources;
}

export function contextSources(state: { context: Msg[] } | null): TextSource[] {
  if (state === null) {
    throw new RecallRequestError(
      "context_unavailable",
      "Current agent context is unavailable.",
    );
  }
  const sources: TextSource[] = [];
  for (const message of state.context) {
    if (message.role === "system") continue;
    sources.push(...messageSources(message));
  }
  return sources;
}

export function normalizeQueries(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_QUERIES) {
    throw new RecallRequestError(
      "invalid_queries",
      "Use queries: one to four objects containing query.",
    );
  }
  const queries: string[] = [];
  const signatures = new Set<string>();
  for (const item of value) {
    if (
      typeof item !== "object" ||
      item === null ||
      Array.isArray(item) ||
      Object.keys(item).length !== 1 ||
      !("query" in item)
    ) {
      throw new RecallRequestError(
        "invalid_query",
        "Expected exactly one query field.",
      );
    }
    const raw = (item as Record<string, unknown>)["query"];
    if (
      typeof raw !== "string" ||
      !raw.trim() ||
      [...raw].length > MAX_QUERY_CHARS
    ) {
      throw new RecallRequestError(
        "invalid_query",
        "Query must contain 1\u20131000 characters.",
      );
    }
    const query = raw.trim();
    const signature = [...new Set(regexTokenize(query))].sort().join("\u0000");
    if (!signature) {
      throw new RecallRequestError(
        "invalid_query",
        "Use distinctive searchable words.",
      );
    }
    if (signatures.has(signature)) continue;
    signatures.add(signature);
    queries.push(query);
  }
  return queries;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function boundedPassage(
  rows: Array<{ passage: string }>,
  source: TextSource,
  query: string,
  maxBytes: number,
): [number, number] {
  // Spans are code-point indexes, matching Python str slicing.
  const cps = [...source.text];
  const fits = (bodyCps: string[]): boolean => {
    const row = { passage: source.prefix + bodyCps.join("") };
    const result = serializeResult([...rows, row], "success");
    return Buffer.byteLength(result, "utf8") <= maxBytes;
  };
  if (fits(cps)) return [0, cps.length];
  const terms = regexTokenize(query);
  const starts: number[] = [];
  for (const term of terms) {
    const m = new RegExp(escapeRegExp(term), "iu").exec(source.text);
    if (m) starts.push([...source.text.slice(0, m.index)].length);
  }
  const start0 = starts.length > 0 ? Math.min(...starts) : 0;
  const start = Math.max(0, start0 - PASSAGE_CONTEXT_CHARS);
  const body = cps.slice(start);
  let lo = 0;
  let hi = body.length;
  while (lo < hi) {
    const middle = Math.floor((lo + hi + 1) / 2);
    if (fits(body.slice(0, middle))) lo = middle;
    else hi = middle - 1;
  }
  return [start, start + lo];
}

export function searchSources(
  sources: TextSource[],
  queries: string[],
  maxBytes: number,
): string {
  // Repeated reads add no new passage evidence and must not consume top-k.
  // TextSource equality includes attribution, preserving different speakers.
  const seen = new Set<string>();
  const deduped: TextSource[] = [];
  for (const source of sources) {
    const key = `${source.prefix}\u0000${source.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(source);
  }
  const chunks: TextSource[] = [];
  for (const source of deduped) {
    for (const text of chunkContent(source.text)) {
      if (text) chunks.push({ text, prefix: source.prefix });
    }
  }
  const backend = new Bm25Index();
  const docs: Record<string, string> = {};
  chunks.forEach((chunk, number) => {
    docs[String(number)] = chunk.prefix + chunk.text;
  });
  backend.addDocs(docs);
  const lanes = queries.map((q) => backend.retrieve(q, CANDIDATES_PER_QUERY));

  const rows: Array<{ passage: string }> = [];
  const covered = new Map<string, Array<[number, number]>>();
  const maxRank = lanes.reduce((acc, lane) => Math.max(acc, lane.length), 0);
  for (let rank = 0; rank < maxRank; rank += 1) {
    for (let queryIndex = 0; queryIndex < queries.length; queryIndex += 1) {
      const lane = lanes[queryIndex] as string[];
      if (rank >= lane.length) continue;
      const key = lane[rank] as string;
      const chunk = chunks[Number(key)] as TextSource;
      const query = queries[queryIndex] as string;
      let candidateBudget = maxBytes;
      if (rank === 0) {
        // Share the remaining serialized budget among queries still
        // awaiting their first candidate; unused shares carry forward.
        let pending = 0;
        for (let i = queryIndex; i < lanes.length; i += 1) {
          if ((lanes[i] as string[]).length > 0) pending += 1;
        }
        const used = Buffer.byteLength(
          serializeResult(rows, "success"),
          "utf8",
        );
        candidateBudget =
          used + Math.floor(Math.max(0, maxBytes - used) / pending);
      }
      const [start, end] = boundedPassage(rows, chunk, query, candidateBudget);
      if (start === end) continue;
      const spans = covered.get(key) ?? [];
      if (spans.some(([lo, hi]) => lo <= start && end <= hi)) continue;
      const chunkCps = [...chunk.text];
      rows.push({
        passage: chunk.prefix + chunkCps.slice(start, end).join(""),
      });
      // Merge returned coverage only; a partial excerpt does not consume
      // the whole chunk for subsequent independent queries.
      const merged: Array<[number, number]> = [];
      for (const [lo, hi] of [...spans, [start, end] as [number, number]].sort(
        (a, b2) => a[0] - b2[0],
      )) {
        const last = merged[merged.length - 1];
        if (last && lo <= last[1]) last[1] = Math.max(last[1], hi);
        else merged.push([lo, hi]);
      }
      covered.set(key, merged);
    }
  }
  if (lanes.some((lane) => lane.length > 0) && rows.length === 0) {
    throw new RecallRequestError(
      "result_budget",
      "No passage fits the output budget.",
    );
  }
  return serializeResult(rows, rows.length > 0 ? "success" : "no_match");
}

export interface RecallContextDeps {
  maxBytes?: number;
  getCurrentState: () => { context: Msg[] } | null;
}

export function makeRecallContextTool(deps: RecallContextDeps): Tool {
  const maxBytes = deps.maxBytes ?? 50_000;
  return {
    name: "recall_context",
    description: RECALL_DESCRIPTION,
    parameters: structuredClone(RECALL_INPUT_SCHEMA) as Record<string, unknown>,
    execute: (input: Record<string, unknown>) => {
      try {
        const extraKeys = Object.keys(input).filter((k) => k !== "queries");
        if (extraKeys.length > 0) {
          throw new RecallRequestError("invalid_queries", "Use only queries.");
        }
        const normalized = normalizeQueries(input["queries"] ?? null);
        const sources = contextSources(deps.getCurrentState());
        const text = searchSources(sources, normalized, maxBytes);
        const after = contextSources(deps.getCurrentState());
        const unchanged =
          after.length === sources.length &&
          after.every((s, i) => {
            const before = sources[i] as TextSource;
            return s.text === before.text && s.prefix === before.prefix;
          });
        if (!unchanged) {
          throw new RecallRequestError(
            "context_changed",
            "Context changed; retry the query.",
          );
        }
        return text;
      } catch (err) {
        if (err instanceof RecallRequestError) {
          throw new ToolResultError(
            serializeResult([], "error", {
              code: err.code,
              message: err.message,
            }),
          );
        }
        console.error("Context recall failed", err);
        throw new ToolResultError(
          serializeResult([], "error", {
            code: "recall_failed",
            message: "Context recall failed.",
          }),
        );
      }
    },
  };
}
