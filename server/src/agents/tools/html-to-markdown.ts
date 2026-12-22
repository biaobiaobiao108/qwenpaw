// Port of agents/tools/_html_to_markdown.py. Python uses the stdlib
// HTMLParser; this port scans tags with the same event model (raw-text
// handling for script/style, charref decoding in data and attributes).
// Fidelity is intentionally modest, matching Python: links kept, images
// and non-content elements dropped.

const SKIP = new Set(["script", "style", "title", "iframe"]);
const BLOCK = new Set(
  "p div section article main header footer nav aside form figure figcaption details summary dl dt dd table caption pre blockquote".split(
    " ",
  ),
);
const INLINE: Record<string, string> = {
  strong: "**",
  b: "**",
  em: "*",
  i: "*",
  del: "~~",
  s: "~~",
  strike: "~~",
  code: "`",
};
const MARKUP: Record<string, [string, string]> = {};
for (const t of BLOCK) MARKUP[t] = ["\n\n", "\n\n"];
for (let n = 1; n <= 6; n++)
  MARKUP[`h${n}`] = [`\n\n${"#".repeat(n)} `, "\n\n"];
MARKUP.hr = ["\n\n---\n\n", ""];
MARKUP.tr = ["\n|", ""];
MARKUP.td = [" ", ""];
MARKUP.th = [" ", ""];
MARKUP.option = ["\n", ""];
const CAPTURE = new Set(["a", "pre", "blockquote", ...Object.keys(INLINE)]);
const FAKE_LINK_PREFIXES = ["#", "javascript:", "vbscript:", "data:"];

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  copy: "\u00a9",
  reg: "\u00ae",
  trade: "\u2122",
  hellip: "\u2026",
  mdash: "\u2014",
  ndash: "\u2013",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201c",
  rdquo: "\u201d",
  laquo: "\u00ab",
  raquo: "\u00bb",
  deg: "\u00b0",
  plusmn: "\u00b1",
  times: "\u00d7",
  divide: "\u00f7",
  middot: "\u00b7",
  bull: "\u2022",
  euro: "\u20ac",
  pound: "\u00a3",
  yen: "\u00a5",
  cent: "\u00a2",
  sect: "\u00a7",
  para: "\u00b6",
  micro: "\u00b5",
  sup1: "\u00b9",
  sup2: "\u00b2",
  sup3: "\u00b3",
  frac12: "\u00bd",
  frac14: "\u00bc",
  frac34: "\u00be",
  iexcl: "\u00a1",
  iquest: "\u00bf",
  szlig: "\u00df",
  agrave: "\u00e0",
  aacute: "\u00e1",
  acirc: "\u00e2",
  atilde: "\u00e3",
  auml: "\u00e4",
  aring: "\u00e5",
  aelig: "\u00e6",
  ccedil: "\u00e7",
  egrave: "\u00e8",
  eacute: "\u00e9",
  ecirc: "\u00ea",
  euml: "\u00eb",
  igrave: "\u00ec",
  iacute: "\u00ed",
  icirc: "\u00ee",
  iuml: "\u00ef",
  ntilde: "\u00f1",
  ograve: "\u00f2",
  oacute: "\u00f3",
  ocirc: "\u00f4",
  otilde: "\u00f5",
  ouml: "\u00f6",
  oslash: "\u00f8",
  ugrave: "\u00f9",
  uacute: "\u00fa",
  ucirc: "\u00fb",
  uuml: "\u00fc",
  yacute: "\u00fd",
  yuml: "\u00ff",
  Agrave: "\u00c0",
  Aacute: "\u00c1",
  Acirc: "\u00c2",
  Atilde: "\u00c3",
  Auml: "\u00c4",
  Aring: "\u00c5",
  AElig: "\u00c6",
  Ccedil: "\u00c7",
  Egrave: "\u00c8",
  Eacute: "\u00c9",
  Ecirc: "\u00ca",
  Euml: "\u00cb",
  Igrave: "\u00cc",
  Iacute: "\u00cd",
  Icirc: "\u00ce",
  Iuml: "\u00cf",
  Ntilde: "\u00d1",
  Ograve: "\u00d2",
  Oacute: "\u00d3",
  Ocirc: "\u00d4",
  Otilde: "\u00d5",
  Ouml: "\u00d6",
  Oslash: "\u00d8",
  Ugrave: "\u00d9",
  Uacute: "\u00da",
  Ucirc: "\u00db",
  Uuml: "\u00dc",
  Yacute: "\u00dd",
};

export function decodeEntities(text: string): string {
  return text.replace(
    /&(#(?:[xX][0-9A-Fa-f]+|\d+)|[A-Za-z][A-Za-z0-9]+);?/g,
    (whole, ref: string) => {
      if (ref.startsWith("#x") || ref.startsWith("#X")) {
        const cp = Number.parseInt(ref.slice(2), 16);
        return isValidCodePoint(cp) ? String.fromCodePoint(cp) : whole;
      }
      if (ref.startsWith("#")) {
        const cp = Number.parseInt(ref.slice(1), 10);
        return isValidCodePoint(cp) ? String.fromCodePoint(cp) : whole;
      }
      const named = NAMED_ENTITIES[ref];
      return named ?? whole;
    },
  );
}

function isValidCodePoint(cp: number): boolean {
  return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff;
}

interface Attrs {
  [name: string]: string | null;
}

function fence(code: string, minimum: number): string {
  let longest = 0;
  for (const run of code.match(/`+/g) ?? []) {
    longest = Math.max(longest, run.length);
  }
  return "`".repeat(Math.max(minimum, longest + 1));
}

function wrap(tag: string, href: string | null, text: string): string {
  const core = text.trim();
  if (!core) return text;
  const lead = text.slice(0, text.length - text.trimStart().length);
  const trail = text.slice(text.trimEnd().length);
  let result = core;
  if (tag === "blockquote") {
    result = core
      .split("\n")
      .map((line) => `> ${line}`.trimEnd())
      .join("\n");
  } else if (result.includes("```")) {
    // Don't wrap code blocks in links or emphasis.
  } else if (tag in INLINE) {
    let mark = INLINE[tag] as string;
    if (tag === "code") {
      mark = fence(result, 1);
      if (mark.length > 1) result = ` ${result} `;
    }
    result = `${mark}${result}${mark}`;
  } else if (
    href &&
    !FAKE_LINK_PREFIXES.some((p) => href.trim().toLowerCase().startsWith(p))
  ) {
    let label = result.replace(/^#{1,6} /gm, "");
    label = label.replace(/\s+/g, " ");
    const dest = href
      .trim()
      .replace(/\(/g, "\\(")
      .replace(/\)/g, "\\)")
      .replace(/ /g, "%20");
    result = `[${label}](${dest})`;
  }
  return lead + result + trail;
}

class Converter {
  out: string[] = [];
  skip: string | null = null;
  pre = 0;
  tables: boolean[] = [];
  newlines = 0;
  lists: Array<number | null> = [];
  itemPending = false;
  marks: Array<[string, number, string | null]> = [];

  handleStartTag(tag: string, attrs: Attrs): void {
    if (this.skip) return;
    if (SKIP.has(tag)) {
      this.skip = tag;
      return;
    }
    if (tag === "tr" || tag === "td" || tag === "th") this.endCell();
    const markup = MARKUP[tag];
    if (markup) this.emit(markup[0]);
    if (CAPTURE.has(tag)) {
      if (tag === "pre") this.pre += 1;
      this.marks.push([tag, this.out.length, attrs.href ?? null]);
    } else if (tag === "ul" || tag === "ol") {
      this.newline(this.lists.length > 0 ? 1 : 2);
      this.lists.push(tag === "ol" ? olCounter(attrs) : null);
    } else if (tag === "li") {
      this.newline(1);
      this.itemPending = true;
    } else if (tag === "br") {
      this.newlines = Math.min(this.newlines + 1, 2);
    } else if (tag === "table") {
      this.tables.push(false);
    } else if ((tag === "td" || tag === "th") && this.tables.length > 0) {
      this.tables[this.tables.length - 1] = true;
    }
  }

  handleEndTag(tag: string): void {
    if (this.skip) {
      if (tag === this.skip) this.skip = null;
      return;
    }
    if (this.marks.some((m) => m[0] === tag)) {
      while (this.closeMark() !== tag) {
        // Close anything left open inside it (bad nesting).
      }
    }
    if (tag === "tr" || tag === "td" || tag === "th" || tag === "table") {
      this.endCell();
    }
    if (tag === "table" && this.tables.length > 0) this.tables.pop();
    const markup = MARKUP[tag];
    if (markup) {
      this.emit(markup[1]);
    } else if ((tag === "ul" || tag === "ol") && this.lists.length > 0) {
      this.lists.pop();
      this.newline(this.lists.length > 0 ? 1 : 2);
      this.itemPending = false;
    } else if (tag === "li") {
      this.itemPending = false;
    }
  }

  handleData(rawData: string): void {
    if (this.skip) return;
    let data = rawData;
    if (!this.pre) {
      data = data.replace(/\s+/g, " ");
      const last = this.out[this.out.length - 1];
      const atLineStart =
        this.newlines > 0 ||
        this.itemPending ||
        this.out.length === 0 ||
        (last !== undefined && (last.endsWith(" ") || last.endsWith("\n")));
      if (atLineStart) data = data.trimStart();
    }
    this.write(data);
  }

  newline(count: number): void {
    this.newlines = Math.max(this.newlines, count);
  }

  emit(markup: string): void {
    // Python strip("\n") counts only newline chars, not spaces.
    const leading = /^\n*/.exec(markup)?.[0].length ?? 0;
    const trailing = /\n*$/.exec(markup)?.[0].length ?? 0;
    const text = markup.slice(leading, markup.length - trailing);
    this.newline(leading);
    this.write(text);
    this.newline(trailing);
  }

  write(text: string): void {
    if (!text) return;
    let prefix = "";
    if (this.newlines > 0 && this.out.length > 0) {
      const lastIdx = this.out.length - 1;
      this.out[lastIdx] = (this.out[lastIdx] as string).replace(/ +$/, "");
      if (!this.inCell()) {
        prefix = "\n".repeat(this.newlines);
      } else if (!/^\s/.test(text)) {
        prefix = " ";
      }
    }
    if (this.itemPending) prefix += this.listMarker();
    this.newlines = 0;
    this.itemPending = false;
    if (prefix) {
      const n = this.out.length;
      this.marks = this.marks.map(([t, s, h]) => [t, s + (s === n ? 1 : 0), h]);
      this.out.push(prefix);
    }
    this.out.push(text);
  }

  inCell(): boolean {
    return (
      this.tables.length > 0 && this.tables[this.tables.length - 1] === true
    );
  }

  endCell(): void {
    if (this.inCell()) {
      this.write(" |");
      this.tables[this.tables.length - 1] = false;
    }
  }

  listMarker(): string {
    const indent = "  ".repeat(Math.max(0, this.lists.length - 1));
    const topIdx = this.lists.length - 1;
    const top = this.lists[topIdx];
    if (this.lists.length > 0 && top !== null && top !== undefined) {
      const next = (top as number) + 1;
      this.lists[topIdx] = next;
      return `${indent}${next}. `;
    }
    return `${indent}* `;
  }

  closeMark(): string {
    const mark = this.marks.pop() as [string, number, string | null];
    const [tag, start, href] = mark;
    let text = this.out.slice(start).join("");
    this.out.length = start;
    if (tag === "pre") {
      this.pre -= 1;
      const code = text.replace(/^\n+/, "").replace(/\n+$/, "");
      const f = fence(code, 3);
      text = code ? `${f}\n${code}\n${f}` : "";
    } else if (!this.pre) {
      text = wrap(tag, href, text);
    }
    this.out.push(text);
    return tag;
  }

  result(): string {
    while (this.marks.length > 0) this.closeMark();
    return this.out.join("").trim();
  }
}

function olCounter(attrs: Attrs): number {
  const raw = attrs.start;
  if (raw === null || raw === undefined || raw === "") return 0;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isNaN(n) || !/^[+-]?\d+$/.test(raw.trim()) ? 0 : n - 1;
}

interface TagToken {
  tag: string;
  attrs: Attrs;
  selfClosing: boolean;
  end: number;
}

function parseTag(html: string, lt: number): TagToken | null {
  // html[lt] === "<" and html[lt+1] is a letter.
  let i = lt + 1;
  const nameStart = i;
  while (i < html.length && /[A-Za-z0-9:_-]/.test(html[i] as string)) i++;
  const tag = html.slice(nameStart, i).toLowerCase();
  const attrs: Attrs = {};
  let selfClosing = false;
  while (i < html.length) {
    while (i < html.length && /\s/.test(html[i] as string)) i++;
    if (i >= html.length) break;
    const ch = html[i] as string;
    if (ch === ">") {
      i++;
      break;
    }
    if (ch === "/") {
      if (html[i + 1] === ">") {
        selfClosing = true;
        i += 2;
        break;
      }
      i++;
      continue;
    }
    const attrStart = i;
    while (i < html.length && !/[\s=/>]/.test(html[i] as string)) i++;
    const attrName = html.slice(attrStart, i).toLowerCase();
    while (i < html.length && /\s/.test(html[i] as string)) i++;
    let value: string | null = null;
    if (html[i] === "=") {
      i++;
      while (i < html.length && /\s/.test(html[i] as string)) i++;
      const quote = html[i];
      if (quote === '"' || quote === "'") {
        i++;
        const valueStart = i;
        const close = html.indexOf(quote, i);
        if (close < 0) {
          value = html.slice(valueStart);
          i = html.length;
        } else {
          value = html.slice(valueStart, close);
          i = close + 1;
        }
      } else {
        const valueStart = i;
        while (i < html.length && !/[\s>]/.test(html[i] as string)) i++;
        value = html.slice(valueStart, i);
      }
      value = decodeEntities(value);
    }
    if (attrName && !(attrName in attrs)) attrs[attrName] = value;
  }
  return { tag, attrs, selfClosing, end: i };
}

export function htmlToMarkdown(htmlContent: string): string {
  const converter = new Converter();
  let i = 0;
  const len = htmlContent.length;
  const feedText = (raw: string): void => {
    if (raw) converter.handleData(decodeEntities(raw));
  };
  while (i < len) {
    const lt = htmlContent.indexOf("<", i);
    if (lt < 0) {
      feedText(htmlContent.slice(i));
      break;
    }
    feedText(htmlContent.slice(i, lt));
    if (htmlContent.startsWith("<!--", lt)) {
      const close = htmlContent.indexOf("-->", lt + 4);
      i = close < 0 ? len : close + 3;
      continue;
    }
    const next = htmlContent[lt + 1];
    if (next === "!" || next === "?") {
      const close = htmlContent.indexOf(">", lt + 2);
      i = close < 0 ? len : close + 1;
      continue;
    }
    if (next === "/") {
      const m = /^<\/\s*([A-Za-z][A-Za-z0-9:_-]*)\s*>/.exec(
        htmlContent.slice(lt),
      );
      if (!m) {
        feedText("<");
        i = lt + 1;
        continue;
      }
      converter.handleEndTag((m[1] as string).toLowerCase());
      i = lt + m[0].length;
      continue;
    }
    if (next !== undefined && /[A-Za-z]/.test(next)) {
      const parsed = parseTag(htmlContent, lt);
      if (!parsed) break;
      converter.handleStartTag(parsed.tag, parsed.attrs);
      i = parsed.end;
      if (parsed.selfClosing) {
        converter.handleEndTag(parsed.tag);
      } else if (
        (parsed.tag === "script" || parsed.tag === "style") &&
        !converter.skip
      ) {
        // HTMLParser reads script/style content as raw text.
      } else if (
        (parsed.tag === "script" || parsed.tag === "style") &&
        converter.skip === parsed.tag
      ) {
        const closeRe = new RegExp(`</${parsed.tag}\\s*>`, "i");
        const rest = htmlContent.slice(i);
        const m = closeRe.exec(rest);
        if (!m) {
          feedText(rest);
          i = len;
        } else {
          feedText(rest.slice(0, m.index));
          converter.handleEndTag(parsed.tag);
          i += m.index + m[0].length;
        }
      }
      continue;
    }
    feedText("<");
    i = lt + 1;
  }
  return converter.result();
}
