// Port of agents/context/visual_compression/pipeline/precision.py:
// deterministic exact-value precision lane for rendered text.
// Python re.ASCII word semantics match JavaScript default \w / \b (both
// ASCII-only without the u flag). len() in Python counts code points;
// cpLen mirrors that. The flag finder pattern is the only pattern with a
// capture group; its token is group 1 and its span key starts at group 1.
import {
  FACTSHEET_MAX_CHUNK_CHARS,
  FACTSHEET_MAX_DISTINCT,
  FACTSHEET_MAX_ENTRIES,
  FACTSHEET_MAX_SCAN_CHARS,
  FACTSHEET_PAGE_CHARS,
} from "../config.ts";

export interface FactEntry {
  value: string;
  count: number;
}

// Explicit context whitespace includes BOM and Unicode line separators.
const CONTEXT_WHITESPACE =
  "\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680" +
  "\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009" +
  "\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

function escapeClassChars(s: string): string {
  return s.replace(/[\\\]^-]/g, "\\$&");
}
const WS_CLASS = escapeClassChars(CONTEXT_WHITESPACE);
const NON_WS_CLASS = `[^${WS_CLASS}]`;
const NON_WS_CLASS_EXCL = `[^${WS_CLASS})"'<>]`;
const TEXT_CHUNK = new RegExp(`${NON_WS_CLASS}+`, "g");
const TRIM_RE = new RegExp(`^[${WS_CLASS}]+|[${WS_CLASS}]+$`, "g");

function trimContextWhitespace(value: string): string {
  return value.replace(TRIM_RE, "");
}
function cpLen(s: string): number {
  return [...s].length;
}

const UUID_RE =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const EMAIL_RE =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const IBAN_RE = /^[A-Z]{2}\d{2}[A-Z0-9]{8,30}$/;
const CURRENCY_RE =
  /^(?:[$\u20ac\u00a3\u00a5]|(?:USD|EUR|GBP|CAD|AUD|CHF|JPY))\d(?:[\d,_]*\d)?(?:\.\d{2})?$/;
const HEX_RE = /^(?=[0-9a-fA-F]*\d)[0-9a-fA-F]{7,40}$/;
const CONST_RE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
const TICKET_RE = /^(?=[A-Z0-9-]*\d)[A-Z][A-Z0-9]+(?:-[A-Z0-9]+)+$/;
const FLAG_RE = /^--?[A-Za-z][\w-]+$/;
const NUMBER_RE = /^\d[\d,_]*$|^\d+\.\d+$/;
const URL_RE = /^https?:\/\//;
const CAMEL_RE = /^(?:[a-z]+|[A-Z][a-z0-9]+)(?:[A-Z][a-z0-9]*)+$/;
const ASSIGNMENT_RE = new RegExp(`^[A-Z][A-Z0-9_]{2,}=${NON_WS_CLASS}+$`);

const PROTECTED = [
  ASSIGNMENT_RE,
  HEX_RE,
  UUID_RE,
  EMAIL_RE,
  IBAN_RE,
  CURRENCY_RE,
  CONST_RE,
  TICKET_RE,
  FLAG_RE,
  NUMBER_RE,
];

interface FinderPattern {
  re: RegExp;
  grouped: boolean;
}
const PATTERNS: FinderPattern[] = [
  {
    re: new RegExp(`\\b[A-Z][A-Z0-9_]{2,}=${NON_WS_CLASS_EXCL}+`, "g"),
    grouped: false,
  },
  { re: new RegExp(`\\bhttps?://${NON_WS_CLASS_EXCL}+`, "g"), grouped: false },
  {
    re: /\b[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+\b/g,
    grouped: false,
  },
  {
    re: /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g,
    grouped: false,
  },
  { re: /\b[A-Z]{2}\d{2}[A-Z0-9]{8,30}\b/g, grouped: false },
  {
    re: /(?:[$\u20ac\u00a3\u00a5]|(?:USD|EUR|GBP|CAD|AUD|CHF|JPY))\d(?:[\d,_]*\d)?(?:\.\d{2})?\b/g,
    grouped: false,
  },
  { re: /(?:[\w@~+-]+)?(?:\/[\w.@+-]+)+\.[A-Za-z]\w{0,8}\b/g, grouped: false },
  { re: /\/[\w.@+-]+(?:\/[\w.@+-]+)+\/?/g, grouped: false },
  { re: /\b(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/g, grouped: false },
  { re: /\bv?\d+\.\d+(?:\.\d+)?(?:[-+][\w.]+)?\b/g, grouped: false },
  { re: /(?:^|[^\w-])(--?[A-Za-z][\w-]+)/gm, grouped: true },
  { re: /\b\d[\d,_]{3,}\b/g, grouped: false },
  { re: /\b\d+\.\d+\b/g, grouped: false },
  { re: /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g, grouped: false },
  { re: /\b(?:[a-z]+|[A-Z][a-z0-9]+)(?:[A-Z][a-z0-9]*)+\b/g, grouped: false },
  {
    re: /\b(?=[A-Z0-9-]{0,119}\d)[A-Z][A-Z0-9]+(?:-[A-Z0-9]+)+\b/g,
    grouped: false,
  },
];

function priority(token: string): number {
  if (
    PROTECTED.some((p) => p.test(token)) ||
    (CAMEL_RE.test(token) && cpLen(token) >= 8)
  )
    return 1;
  return URL_RE.test(token) ? 3 : 2;
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function select(counts: Map<string, number>, limit: number): FactEntry[] {
  const specific: string[] = [];
  const byLength = [...counts.keys()].sort(
    (a, b) => cpLen(b) - cpLen(a) || cmpStr(a, b),
  );
  for (const token of byLength) {
    if (!specific.some((kept) => kept.includes(token))) specific.push(token);
  }
  const ranked = specific.sort(
    (a, b) => priority(a) - priority(b) || cpLen(b) - cpLen(a) || cmpStr(a, b),
  );
  const selected: FactEntry[] = [];
  let urls = 0;
  for (const token of ranked) {
    if (URL_RE.test(token)) {
      if (urls >= 8) continue;
      urls += 1;
    }
    selected.push({ value: token, count: counts.get(token) ?? 0 });
    if (selected.length >= limit) break;
  }
  return selected;
}

function extractPage(text: string, limit: number): FactEntry[] {
  const counts = new Map<string, number>();
  for (const chunkMatch of text.matchAll(TEXT_CHUNK)) {
    const chunk = chunkMatch[0];
    const chunkLen = cpLen(chunk);
    if (chunkLen < 3 || chunkLen > FACTSHEET_MAX_CHUNK_CHARS) continue;
    const spans = new Set<string>();
    for (const pattern of PATTERNS) {
      pattern.re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = pattern.re.exec(chunk)) !== null) {
        const rawToken = pattern.grouped ? (m[1] ?? "") : m[0];
        const token = trimContextWhitespace(rawToken).replace(/[.,;:!?]+$/, "");
        const tokenLen = cpLen(token);
        if (tokenLen < 3 || tokenLen > 120) continue;
        const start = pattern.grouped
          ? m.index + (m[0].length - rawToken.length)
          : m.index;
        const key = `${start}\u0000${token}`;
        if (spans.has(key)) continue;
        spans.add(key);
        counts.set(token, (counts.get(token) ?? 0) + 1);
        if (m[0].length === 0) pattern.re.lastIndex += 1;
      }
    }
    if (counts.size >= FACTSHEET_MAX_DISTINCT) break;
  }
  return select(counts, limit);
}

export function extractFactEntries(
  text: string,
  limit: number = FACTSHEET_MAX_ENTRIES,
): FactEntry[] {
  if (!text || limit <= 0) return [];
  if (cpLen(text) <= FACTSHEET_MAX_SCAN_CHARS) return extractPage(text, limit);
  const merged = new Map<string, number>();
  const codePoints = [...text];
  const pages = Math.max(
    1,
    Math.ceil(codePoints.length / FACTSHEET_PAGE_CHARS),
  );
  for (let page = 0; page < pages; page += 1) {
    const start = page * FACTSHEET_PAGE_CHARS;
    const chunk = codePoints
      .slice(start, start + FACTSHEET_PAGE_CHARS)
      .join("");
    for (const entry of extractPage(chunk, limit)) {
      merged.set(entry.value, (merged.get(entry.value) ?? 0) + entry.count);
    }
  }
  return select(merged, limit);
}

export function factsheetText(
  text: string,
  limit: number = FACTSHEET_MAX_ENTRIES,
): string {
  const facts = extractFactEntries(text, limit);
  if (facts.length === 0) return "";
  const repeated = facts.some((e) => e.count >= 2);
  const opener =
    "[Exact identifiers from the rendered context above (paths, ids, " +
    "versions, numbers) \u2014 quote these verbatim instead of transcribing " +
    "them from the image" +
    (repeated
      ? "; \u00d7N marks a token that occurs N times within the imaged content: "
      : ": ");
  const body = facts
    .map((e) => e.value + (e.count >= 2 ? ` \u00d7${e.count}` : ""))
    .join(" \u00b7 ");
  return opener + body + "]";
}
