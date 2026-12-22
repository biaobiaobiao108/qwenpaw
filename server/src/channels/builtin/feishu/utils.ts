// Port of feishu/utils.py: session ids, sender display, post/card
// text extraction, broadcast-mention detection, and the markdown
// fence/table scanner used for rich-text posts and card chunks.
import { FEISHU_SESSION_ID_SUFFIX_LEN } from "./constants.ts";

type JsonObj = Record<string, unknown>;

function isObj(v: unknown): v is JsonObj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseJsonObj(content: string | null | undefined): JsonObj | null {
  if (!content) return null;
  try {
    const data = JSON.parse(content) as unknown;
    return isObj(data) ? data : null;
  } catch {
    return null;
  }
}

export function shortSessionIdFromFullId(fullId: string): string {
  const n = FEISHU_SESSION_ID_SUFFIX_LEN;
  return fullId.length >= n ? fullId.slice(-n) : fullId;
}

export function senderDisplayString(
  nickname: string | null | undefined,
  senderId: string,
): string {
  const nick = typeof nickname === "string" ? nickname.trim() : "";
  const sid = (senderId ?? "").trim();
  const suffix = sid.length >= 4 ? sid.slice(-4) : sid || "????";
  return `${nick || "unknown"}#${suffix}`;
}

export function extractJsonKey(
  content: string | null | undefined,
  ...keys: string[]
): string | null {
  if (!content) return null;
  const data = parseJsonObj(content);
  if (!data) return null;
  for (const k of keys) {
    const v = data[k] || data[k.replace(/_/g, "").toLowerCase()];
    if (v) return String(v).trim();
  }
  return null;
}

const MAGIC_BYTES_MAP: [number[], string][] = [
  [[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "png"],
  [[0x47, 0x49, 0x46, 0x38], "gif"],
  [[0x25, 0x50, 0x44, 0x46], "pdf"],
  [[0x50, 0x4b, 0x03, 0x04], "zip"],
  [[0x49, 0x44, 0x33], "mp3"],
  [[0xff, 0xfb], "mp3"],
  [[0xff, 0xfa], "mp3"],
  [[0x4f, 0x67, 0x67, 0x53], "ogg"],
  [[0x66, 0x4c, 0x61, 0x43], "flac"],
  [[0x1a, 0x45, 0xdf, 0xa3], "webm"],
];

function startsWithBytes(data: Uint8Array, prefix: number[]): boolean {
  if (data.length < prefix.length) return false;
  return prefix.every((b, i) => data[i] === b);
}

export function detectFileExt(data: Uint8Array, defaultExt = "bin"): string {
  if (!data || data.length === 0) return defaultExt;
  for (const [magic, ext] of MAGIC_BYTES_MAP) {
    if (startsWithBytes(data, magic)) return ext;
  }
  if (
    data.length > 12 &&
    data[0] === 0x52 &&
    data[1] === 0x49 &&
    data[2] === 0x46 &&
    data[3] === 0x46 &&
    data[8] === 0x57 &&
    data[9] === 0x45 &&
    data[10] === 0x42 &&
    data[11] === 0x50
  ) {
    return "webp";
  }
  if (
    data.length > 8 &&
    data[4] === 0x66 &&
    data[5] === 0x74 &&
    data[6] === 0x79 &&
    data[7] === 0x70
  ) {
    return "mp4";
  }
  if (
    data.length >= 3 &&
    data[0] === 0xff &&
    data[1] === 0xd8 &&
    data[2] === 0xff
  ) {
    return "jpg";
  }
  return defaultExt;
}

const TEXT_TAGS = new Set([
  "text",
  "code_block",
  "md",
  "plain_text",
  "lark_md",
  "markdown",
  "button",
]);
const CHILD_KEYS = ["elements", "columns", "body", "content", "actions"];

function collectSelectParts(item: JsonObj, parts: string[]): void {
  const placeholder = item.placeholder;
  if (typeof placeholder === "string" && placeholder.trim()) {
    parts.push(placeholder.trim());
  }
  const options = item.options;
  if (Array.isArray(options)) {
    for (const opt of options) {
      if (typeof opt === "string" && opt.trim()) {
        parts.push(opt.trim());
      } else if (isObj(opt)) {
        const optText = opt.text || opt.value || "";
        if (typeof optText === "string" && optText.trim()) {
          parts.push(optText.trim());
        }
      }
    }
  }
}

function collectTableParts(item: JsonObj, parts: string[]): void {
  const columns = Array.isArray(item.columns) ? item.columns : [];
  const colNames = columns.filter(isObj).map((c) => String(c.name ?? ""));
  const headers = columns
    .filter(isObj)
    .map((c) => String(c.display_name ?? ""));
  if (headers.length > 0) parts.push(headers.join(" | "));
  const rows = Array.isArray(item.rows) ? item.rows : [];
  for (const row of rows) {
    if (isObj(row)) {
      parts.push(colNames.map((n) => String(row[n] ?? "")).join(" | "));
    }
  }
}

function collectLinkParts(item: JsonObj, parts: string[]): void {
  const text = item.text == null ? "" : String(item.text);
  const href = item.href == null ? "" : String(item.href);
  if (href) {
    parts.push(text ? `[${text}](${href})` : href);
  } else if (text) {
    parts.push(text.trim());
  }
}

function collectPlainText(item: JsonObj, parts: string[]): void {
  let text: unknown = item.text || item.content || "";
  if (isObj(text)) text = text.content || text.text || "";
  if (typeof text === "string" && text.trim()) parts.push(text.trim());
}

function collectTextParts(item: unknown, parts: string[]): void {
  if (Array.isArray(item)) {
    for (const sub of item) collectTextParts(sub, parts);
    return;
  }
  if (!isObj(item)) return;
  const tag = typeof item.tag === "string" ? item.tag : "";
  if (TEXT_TAGS.has(tag)) {
    collectPlainText(item, parts);
  } else if (tag === "a") {
    collectLinkParts(item, parts);
  } else if (tag === "at") {
    const userName = item.user_name || item.user_id;
    if (typeof userName === "string" && userName.trim()) {
      parts.push(`@${userName.trim()}`);
    }
  } else if (
    tag === "select_static" ||
    tag === "select_person" ||
    tag === "overflow" ||
    tag === "date_picker" ||
    tag === "picker_time" ||
    tag === "picker_datetime"
  ) {
    collectSelectParts(item, parts);
  } else if (tag === "table") {
    collectTableParts(item, parts);
  }
  for (const childKey of CHILD_KEYS) {
    const children = item[childKey];
    if (Array.isArray(children)) collectTextParts(children, parts);
  }
}

function extractStructuredText(
  content: string | null | undefined,
  blocksKey = "content",
): string | null {
  const data = parseJsonObj(content);
  if (!data) return null;
  const parts: string[] = [];
  let title: unknown = data.title;
  const header = data.header;
  if (isObj(header)) {
    const titleObj = header.title;
    if (isObj(titleObj)) {
      title = titleObj.content || title;
    } else if (typeof titleObj === "string") {
      title = titleObj || title;
    }
  }
  if (typeof title === "string" && title.trim()) parts.push(title.trim());
  let blocks: unknown = data[blocksKey] || [];
  if (!Array.isArray(blocks) || blocks.length === 0) {
    const body = data.body;
    if (isObj(body)) blocks = body[blocksKey] || [];
  }
  if (Array.isArray(blocks)) collectTextParts(blocks, parts);
  return parts.length > 0 ? parts.join(" ") : null;
}

export function extractPostText(
  content: string | null | undefined,
): string | null {
  return extractStructuredText(content, "content");
}

export function extractInteractiveText(
  content: string | null | undefined,
): string | null {
  return extractStructuredText(content, "elements");
}

function iterPostItems(content: string | null | undefined): JsonObj[] {
  const data = parseJsonObj(content);
  if (!data) return [];
  const blocks = data.content;
  if (!Array.isArray(blocks)) return [];
  const items: JsonObj[] = [];
  for (const block of blocks) {
    if (!Array.isArray(block)) continue;
    for (const item of block) {
      if (isObj(item)) items.push(item);
    }
  }
  return items;
}

function extractPostKeys(
  content: string | null | undefined,
  tag: string,
  keyName: string,
): string[] {
  const keys: string[] = [];
  for (const item of iterPostItems(content)) {
    if (item.tag === tag) {
      const key = item[keyName];
      if (typeof key === "string" && key.trim()) keys.push(key.trim());
    }
  }
  return keys;
}

const MENTION_ALL_TOKEN = /@_all(?![A-Za-z0-9_])/;

export function hasBroadcastMention(
  messageType: string,
  content: string,
): boolean {
  if (messageType === "text") {
    const text = extractJsonKey(content, "text") ?? "";
    return MENTION_ALL_TOKEN.test(text) || text.includes('<at user_id="all">');
  }
  if (messageType === "post") {
    for (const item of iterPostItems(content)) {
      const tag = item.tag;
      if (tag === "at") {
        const userId = item.user_id;
        if (
          typeof userId === "string" &&
          (userId.trim() === "all" || userId.trim() === "@_all")
        ) {
          return true;
        }
      } else if (tag === "text") {
        const text = item.text;
        if (typeof text === "string" && MENTION_ALL_TOKEN.test(text)) {
          return true;
        }
      }
    }
  }
  return false;
}

export function extractPostImageKeys(
  content: string | null | undefined,
): string[] {
  return extractPostKeys(content, "img", "image_key");
}

export function extractPostMediaFileKeys(
  content: string | null | undefined,
): string[] {
  return extractPostKeys(content, "media", "file_key");
}

const TABLE_SEP_RE = /^\s*\|[\s\-:|]+\|\s*$/;
const EMPHASIS_RE = /[*_]{1,2}(.+?)[*_]{1,2}/g;

function parseMdTable(tableLines: string[]): JsonObj | null {
  const lines = tableLines.filter((ln) => ln.trim());
  if (lines.length < 2) return null;
  let sepIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (TABLE_SEP_RE.test(lines[i] as string)) {
      sepIdx = i;
      break;
    }
  }
  if (sepIdx === -1 || sepIdx === 0) return null;

  const splitRow = (line: string): string[] => {
    let stripped = line.trim();
    if (stripped.startsWith("|")) stripped = stripped.slice(1);
    if (stripped.endsWith("|")) stripped = stripped.slice(0, -1);
    return stripped.split("|").map((c) => c.trim());
  };

  const headers = splitRow(lines[0] as string);
  if (headers.length === 0) return null;
  const colKeys = headers.map((_, i) => `col${i}`);

  const parseAlignment = (sepLine: string): string[] => {
    return splitRow(sepLine).map((cell) => {
      const s = cell.trim();
      if (s.startsWith(":") && s.endsWith(":")) return "center";
      if (s.endsWith(":")) return "right";
      return "left";
    });
  };

  const alignments = parseAlignment(lines[sepIdx] as string);
  const columns = headers.map((h, i) => ({
    name: colKeys[i] as string,
    display_name: h,
    width: "auto",
    horizontal_align:
      i < alignments.length ? (alignments[i] as string) : "left",
  }));
  const rows: JsonObj[] = [];
  for (const line of lines.slice(sepIdx + 1)) {
    const cells = splitRow(line);
    const row: JsonObj = {};
    colKeys.forEach((key, i) => {
      const cellText = (i < cells.length ? (cells[i] as string) : "").replace(
        EMPHASIS_RE,
        "$1",
      );
      row[key] = cellText;
    });
    rows.push(row);
  }
  if (rows.length === 0) return null;
  return {
    tag: "table",
    page_size: Math.min(Math.max(rows.length, 10), 50),
    columns,
    rows,
  };
}

const LINE_ENDING_RE = /(\r\n?|\n)/;
const FENCE_LINE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const LIST_ITEM_RE = /^ {0,3}(?:[-+*]|\d{1,9}[.)]) {1,4}/;
const INLINE_FENCE_RE =
  /(?<![\\`~])(`{3,}|~{3,})(?![`~])[ \t]*[\w.+#-]*[ \t]*$/;
const CODE_SPAN_RE = /(?<![\\`])(`+)(?!`).*?(?<!`)\1(?!`)/g;
const TABLE_ROW_RE = /^\s*\|/;
const HEADING_RE = /^#{1,6}\s+(.+)$/;

type MarkdownLine = [string, string, boolean];

function nextFence(line: string, fence: string): string {
  const match = FENCE_LINE_RE.exec(line);
  if (!match) return fence;
  const run = match[1] as string;
  const rest = match[2] as string;
  if (fence) {
    const closes =
      run[0] === fence[0] && run.length >= fence.length && !rest.trim();
    return closes ? "" : fence;
  }
  if (run[0] === "`" && rest.includes("`")) return "";
  return run;
}

function attachedFence(line: string): RegExpExecArray | null {
  const match = INLINE_FENCE_RE.exec(line);
  if (!match) return null;
  const prefix = line.slice(0, match.index);
  const trimmed = prefix.trimEnd();
  const hasLabel =
    trimmed.endsWith(":") || trimmed.endsWith("：") || trimmed.endsWith("]");
  if (!prefix.trim() || !(hasLabel || prefix.endsWith("  "))) return null;
  // A code span ending exactly at the fence run suppresses the split.
  for (const span of line.matchAll(CODE_SPAN_RE)) {
    if (span.index === undefined) continue;
    if (
      span.index + span[0].length ===
      match.index + (match[1] as string).length
    ) {
      return null;
    }
  }
  return match;
}

function hasAttachedCloser(
  lines: string[],
  marker: string,
  indent: number,
): boolean {
  const margin = " ".repeat(indent);
  for (const line of lines) {
    if (indent && line.trim() && !line.startsWith(margin)) break;
    const content = line.slice(indent);
    if (!nextFence(content, marker)) return true;
    if (nextFence(content, "").startsWith(marker)) break;
  }
  return false;
}

function scanMarkdown(text: string): MarkdownLine[] {
  const parts = text.split(LINE_ENDING_RE);
  const lines = parts.filter((_, i) => i % 2 === 0);
  const endings = parts.filter((_, i) => i % 2 === 1);
  endings.push("");
  const result: MarkdownLine[] = [];
  let fence = "";
  let indent = 0;
  for (let index = 0; index < lines.length; index++) {
    let line = lines[index] as string;
    const ending = endings[index] as string;
    if (indent && line.trim() && !line.startsWith(" ".repeat(indent))) {
      fence = "";
      indent = 0;
    }
    const syntax = line.slice(indent);
    if (!fence && syntax.trimStart().startsWith(">")) {
      result.push([line, ending, true]);
      continue;
    }
    const item = !fence ? LIST_ITEM_RE.exec(syntax) : null;
    const itemIndent = item ? item[0].length : 0;
    const content = syntax.slice(itemIndent);
    let nf = nextFence(content, fence);
    if (!fence && !nf) {
      const attached = attachedFence(content);
      if (
        attached &&
        hasAttachedCloser(
          lines.slice(index + 1),
          attached[1] as string,
          itemIndent,
        )
      ) {
        const offset = itemIndent + (attached.index ?? 0);
        result.push([line.slice(0, offset), ending, false]);
        line = " ".repeat(itemIndent) + line.slice(offset);
        nf = attached[1] as string;
      }
    }
    if (nf && item) indent = itemIndent;
    result.push([line, ending, Boolean(fence || nf)]);
    fence = nf;
    if (!fence) indent = 0;
  }
  return result;
}

export function normalizeFeishuMd(text: string): string {
  const lines = scanMarkdown(text);
  return lines.map(([line, ending]) => `${line}${ending}`).join("");
}

function renderMarkdown(lines: MarkdownLine[], card = false): string {
  let start = 0;
  let end = lines.length;
  while (start < end) {
    const first = lines[start] as MarkdownLine;
    if (first[2] || first[0].trim()) break;
    start++;
  }
  while (start < end) {
    const last = lines[end - 1] as MarkdownLine;
    if (last[2] || last[0].trim()) break;
    end--;
  }
  if (start === end) return "";
  const parts: string[] = [];
  for (const [rawLine, ending, protected_] of lines.slice(start, end)) {
    let line = rawLine;
    if (card && !protected_) {
      line = line.replace(HEADING_RE, "**$1**");
    }
    parts.push(`${line}${ending}`);
  }
  let content = parts.join("");
  const lastEnding = (lines[end - 1] as MarkdownLine)[1];
  if (lastEnding && content.endsWith(lastEnding)) {
    content = content.slice(0, -lastEnding.length);
  }
  if (!(lines[start] as MarkdownLine)[2]) content = content.trimStart();
  if (!(lines[end - 1] as MarkdownLine)[2]) content = content.trimEnd();
  return content;
}

const MAX_TABLES_PER_CARD = 5;

function isTableRow(line: MarkdownLine): boolean {
  return !line[2] && TABLE_ROW_RE.test(line[0]);
}

function cardElements(lines: MarkdownLine[]): JsonObj[] {
  const elements: JsonObj[] = [];
  let i = 0;
  while (i < lines.length) {
    const isTable = isTableRow(lines[i] as MarkdownLine);
    const group: MarkdownLine[] = [];
    while (
      i < lines.length &&
      isTableRow(lines[i] as MarkdownLine) === isTable
    ) {
      group.push(lines[i] as MarkdownLine);
      i++;
    }
    if (isTable) {
      const table = parseMdTable(group.map(([line]) => line));
      if (table) {
        elements.push(table);
        continue;
      }
    }
    const content = renderMarkdown(group, true);
    if (content) elements.push({ tag: "markdown", content });
  }
  return elements;
}

function splitElements(elements: JsonObj[]): JsonObj[][] {
  const chunks: JsonObj[][] = [];
  let current: JsonObj[] = [];
  let pending: JsonObj[] = [];
  let tableCount = 0;
  for (const elem of elements) {
    if (elem.tag === "table") {
      if (tableCount >= MAX_TABLES_PER_CARD) {
        chunks.push(current);
        current = [...pending];
        tableCount = 0;
      } else {
        current.push(...pending);
      }
      pending = [];
      current.push(elem);
      tableCount += 1;
    } else {
      pending.push(elem);
    }
  }
  current.push(...pending);
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function cardChunks(elements: JsonObj[]): string[] {
  return splitElements(elements).map((chunk) =>
    JSON.stringify({ elements: chunk }),
  );
}

export function prepareFeishuText(
  text: string,
  opts: { allowTableCard: boolean },
): { text: string; cards: string[] } {
  const lines = scanMarkdown(text);
  if (opts.allowTableCard && lines.some(isTableRow)) {
    const elements = cardElements(lines);
    if (elements.some((e) => e.tag === "table")) {
      return { text: "", cards: cardChunks(elements) };
    }
  }
  return { text: renderMarkdown(lines), cards: [] };
}
