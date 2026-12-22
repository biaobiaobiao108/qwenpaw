// Bounded YAML subset parser covering the shapes QwenPaw parses with
// PyYAML: skill frontmatter, scanner policy and signature rules.
// Supports block mappings/sequences (including sequences of mappings),
// flow collections, plain/single/double-quoted scalars, block scalars,
// comments, and YAML 1.1 scalar resolution (null/bool/int/float) as
// yaml.safe_load does. Anchors, tags, merge keys and multi-document
// streams are not supported; frontmatter/policy files do not use them.

type YamlValue =
  string | number | boolean | null | YamlValue[] | { [k: string]: YamlValue };

interface Line {
  indent: number;
  content: string;
  raw: string;
}

function stripComment(raw: string): string {
  // A '#' starts a comment when preceded by whitespace (or at line start)
  // and not inside quotes.
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i] as string;
    if (inSingle) {
      if (ch === "'") {
        if (raw[i + 1] === "'") i += 1;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === "\\") i += 1;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (
      ch === "#" &&
      (i === 0 || raw[i - 1] === " " || raw[i - 1] === "\t")
    ) {
      return raw.slice(0, i).replace(/[ \t]+$/, "");
    }
  }
  return raw;
}

function splitLines(text: string): Line[] {
  const lines: Line[] = [];
  for (const rawLine of text.split("\n")) {
    const raw = rawLine.replace(/\r$/, "");
    const noComment = stripComment(raw);
    if (noComment.trim() === "") continue;
    const indent = noComment.length - noComment.trimStart().length;
    lines.push({ indent, content: noComment.trim(), raw });
  }
  return lines;
}

const BOOLS: Record<string, boolean> = {
  yes: true,
  Yes: true,
  YES: true,
  no: false,
  No: false,
  NO: false,
  true: true,
  True: true,
  TRUE: true,
  false: false,
  False: false,
  FALSE: false,
  on: true,
  On: true,
  ON: true,
  off: false,
  Off: false,
  OFF: false,
};

export function resolveScalar(token: string): YamlValue {
  if (
    token === "" ||
    token === "~" ||
    token === "null" ||
    token === "Null" ||
    token === "NULL"
  ) {
    return null;
  }
  if (token in BOOLS) return BOOLS[token] as boolean;
  // Integers and floats follow PyYAML 1.1 resolvers exactly: exponent
  // requires a sign, leading-0 is octal, 0b binary, sexagesimal base-60.
  const clean = token.replace(/_/g, "");
  if (/^[-+]?0b[01]+$/.test(clean)) {
    const sign = clean.startsWith("-") ? -1 : 1;
    return sign * parseInt(clean.replace(/^[-+]?0b/, ""), 2);
  }
  if (/^[-+]?0[0-7]+$/.test(clean) && clean.replace(/^[-+]/, "").length > 1) {
    const sign = clean.startsWith("-") ? -1 : 1;
    return sign * parseInt(clean.replace(/^[-+]?0/, ""), 8);
  }
  if (/^[-+]?(?:0|[1-9][0-9]*)$/.test(clean)) return parseInt(clean, 10);
  if (/^[-+]?0x[0-9a-fA-F]+$/.test(clean)) {
    const sign = clean.startsWith("-") ? -1 : 1;
    return sign * parseInt(clean.replace(/^[-+]?0x/, ""), 16);
  }
  const sexagesimalInt = /^([-+]?)([1-9][0-9]*(?::[0-5]?[0-9])+)$/.exec(clean);
  if (sexagesimalInt) {
    const sign = sexagesimalInt[1] === "-" ? -1 : 1;
    let value = 0;
    for (const part of (sexagesimalInt[2] as string).split(":")) {
      value = value * 60 + parseInt(part, 10);
    }
    return sign * value;
  }
  const sexagesimalFloat =
    /^([-+]?)([0-9][0-9]*(?::[0-5]?[0-9])+\.[0-9]*)$/.exec(clean);
  if (sexagesimalFloat) {
    const sign = sexagesimalFloat[1] === "-" ? -1 : 1;
    let value = 0;
    for (const part of (sexagesimalFloat[2] as string).split(":")) {
      value = value * 60 + parseFloat(part);
    }
    return sign * value;
  }
  if (
    /^[-+]?[0-9]\.[0-9]*([eE][- +][0-9]+)?$/.test(clean) ||
    /^\.[0-9]+([eE][- +][0-9]+)?$/.test(clean)
  ) {
    return parseFloat(clean);
  }
  if (
    token === ".inf" ||
    token === ".Inf" ||
    token === ".INF" ||
    token === "+.inf"
  )
    return Infinity;
  if (token === "-.inf") return -Infinity;
  if (token === ".nan" || token === ".NaN" || token === ".NAN") return NaN;
  return token;
}

function parseDoubleQuoted(s: string, start: number): [string, number] {
  let out = "";
  let i = start + 1;
  while (i < s.length) {
    const ch = s[i] as string;
    if (ch === '"') return [out, i + 1];
    if (ch === "\\") {
      const esc = s[i + 1] ?? "";
      i += 2;
      switch (esc) {
        case "n":
          out += "\n";
          break;
        case "t":
          out += "\t";
          break;
        case "r":
          out += "\r";
          break;
        case "0":
          out += "\u0000";
          break;
        case "a":
          out += "\u0007";
          break;
        case "b":
          out += "\b";
          break;
        case "f":
          out += "\f";
          break;
        case "v":
          out += "\v";
          break;
        case "e":
          out += "\u001b";
          break;
        case '"':
          out += '"';
          break;
        case "\\":
          out += "\\";
          break;
        case "/":
          out += "/";
          break;
        case " ":
          out += " ";
          break;
        case "N":
          out += "\u0085";
          break;
        case "_":
          out += "\u00a0";
          break;
        case "L":
          out += "\u2028";
          break;
        case "P":
          out += "\u2029";
          break;
        case "x": {
          out += String.fromCharCode(parseInt(s.slice(i, i + 2), 16) || 0);
          i += 2;
          break;
        }
        case "u": {
          out += String.fromCharCode(parseInt(s.slice(i, i + 4), 16) || 0);
          i += 4;
          break;
        }
        case "U": {
          out += String.fromCodePoint(parseInt(s.slice(i, i + 8), 16) || 0);
          i += 8;
          break;
        }
        default:
          out += esc;
          break;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return [out, i];
}

function parseSingleQuoted(s: string, start: number): [string, number] {
  let out = "";
  let i = start + 1;
  while (i < s.length) {
    const ch = s[i] as string;
    if (ch === "'") {
      if (s[i + 1] === "'") {
        out += "'";
        i += 2;
        continue;
      }
      return [out, i + 1];
    }
    out += ch;
    i += 1;
  }
  return [out, i];
}

// Find the ': ' or trailing ':' separating a mapping key, honoring quotes
// and flow depth. Returns [keyEnd, valueStart] or null for plain scalars.
function findKeyColon(s: string): [number, number] | null {
  let inSingle = false;
  let inDouble = false;
  let depth = 0;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i] as string;
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\") i += 1;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === "[" || ch === "{") depth += 1;
    else if (ch === "]" || ch === "}") depth -= 1;
    else if (ch === ":" && depth === 0) {
      const next = s[i + 1];
      if (next === undefined || next === " " || next === "\t") {
        return [i, i + 1];
      }
    }
  }
  return null;
}

function parseFlowValue(s: string, pos: { i: number }): YamlValue {
  while (s[pos.i] === " " || s[pos.i] === "\t") pos.i += 1;
  const ch = s[pos.i] ?? "";
  if (ch === "[") {
    pos.i += 1;
    const arr: YamlValue[] = [];
    for (;;) {
      while (s[pos.i] === " " || s[pos.i] === "\t" || s[pos.i] === "\n")
        pos.i += 1;
      if (s[pos.i] === "]") {
        pos.i += 1;
        return arr;
      }
      arr.push(parseFlowValue(s, pos));
      while (s[pos.i] === " " || s[pos.i] === "\t" || s[pos.i] === "\n")
        pos.i += 1;
      if (s[pos.i] === ",") pos.i += 1;
    }
  }
  if (ch === "{") {
    pos.i += 1;
    const obj: Record<string, YamlValue> = {};
    for (;;) {
      while (s[pos.i] === " " || s[pos.i] === "\t" || s[pos.i] === "\n")
        pos.i += 1;
      if (s[pos.i] === "}") {
        pos.i += 1;
        return obj;
      }
      const key = parseFlowValue(s, pos);
      while (s[pos.i] === " " || s[pos.i] === "\t") pos.i += 1;
      if (s[pos.i] === ":") pos.i += 1;
      const value = parseFlowValue(s, pos);
      obj[String(key)] = value;
      while (s[pos.i] === " " || s[pos.i] === "\t" || s[pos.i] === "\n")
        pos.i += 1;
      if (s[pos.i] === ",") pos.i += 1;
    }
  }
  if (ch === '"') {
    const [value, next] = parseDoubleQuoted(s, pos.i);
    pos.i = next;
    return value;
  }
  if (ch === "'") {
    const [value, next] = parseSingleQuoted(s, pos.i);
    pos.i = next;
    return value;
  }
  // Plain flow scalar: runs to , ] } or ': ' (handled by caller for maps).
  let end = pos.i;
  while (end < s.length) {
    const c = s[end] as string;
    if (c === "," || c === "]" || c === "}") break;
    if (
      c === ":" &&
      (s[end + 1] === " " ||
        s[end + 1] === "," ||
        s[end + 1] === "}" ||
        s[end + 1] === "]")
    )
      break;
    end += 1;
  }
  const token = s.slice(pos.i, end).trim();
  pos.i = end;
  return resolveScalar(token);
}

function parseInlineValue(s: string): YamlValue {
  const trimmed = s.trim();
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    const pos = { i: 0 };
    return parseFlowValue(trimmed, pos);
  }
  if (trimmed.startsWith('"')) return parseDoubleQuoted(trimmed, 0)[0];
  if (trimmed.startsWith("'")) return parseSingleQuoted(trimmed, 0)[0];
  return resolveScalar(trimmed);
}

function keyString(rawKey: string): string {
  // Keys stay raw tokens (quotes removed): consumers look up known names,
  // and PyYAML would resolve e.g. `y`/`on` keys to booleans nobody reads.
  const trimmed = rawKey.trim();
  if (trimmed.startsWith('"')) return parseDoubleQuoted(trimmed, 0)[0];
  if (trimmed.startsWith("'")) return parseSingleQuoted(trimmed, 0)[0];
  return trimmed;
}

class Parser {
  private lines: Line[];
  private pos = 0;
  constructor(text: string) {
    this.lines = splitLines(text);
  }

  parse(): YamlValue {
    if (this.lines.length === 0) return null;
    const value = this.parseBlock((this.lines[0] as Line).indent);
    return value;
  }

  private peek(): Line | undefined {
    return this.lines[this.pos];
  }

  private parseBlock(indent: number): YamlValue {
    const first = this.peek();
    if (!first || first.indent < indent) return null;
    if (first.content.startsWith("- ") || first.content === "-") {
      return this.parseSequence(indent);
    }
    if (findKeyColon(first.content) !== null) {
      return this.parseMapping(indent);
    }
    // Plain scalar document (single logical line in supported shapes).
    this.pos += 1;
    return parseInlineValue(first.content);
  }

  private parseMapping(indent: number): Record<string, YamlValue> {
    const obj: Record<string, YamlValue> = {};
    for (;;) {
      const line = this.peek();
      if (!line || line.indent !== indent) break;
      const colon = findKeyColon(line.content);
      if (colon === null) break;
      const [keyEnd, valueStart] = colon;
      const key = keyString(line.content.slice(0, keyEnd));
      const rest = line.content.slice(valueStart).trim();
      this.pos += 1;
      if (
        rest === "|" ||
        rest === ">" ||
        rest === "|-" ||
        rest === ">-" ||
        rest === "|+" ||
        rest === ">+"
      ) {
        obj[key] = this.parseBlockScalar(indent, rest);
      } else if (rest !== "") {
        obj[key] = parseInlineValue(rest);
      } else {
        const next = this.peek();
        if (!next || next.indent <= indent) {
          // Nested sequence may sit at the same indent as its parent key.
          if (
            next &&
            next.indent === indent &&
            (next.content.startsWith("- ") || next.content === "-")
          ) {
            obj[key] = this.parseSequence(indent);
          } else {
            obj[key] = null;
          }
        } else {
          obj[key] = this.parseBlock(next.indent);
        }
      }
    }
    return obj;
  }

  private parseSequence(indent: number): YamlValue[] {
    const arr: YamlValue[] = [];
    for (;;) {
      const line = this.peek();
      if (!line || line.indent !== indent) break;
      if (!(line.content.startsWith("- ") || line.content === "-")) break;
      const afterDash = line.content === "-" ? "" : line.content.slice(2);
      const itemColumn =
        indent +
        (line.content.length - line.content.slice(1).trimStart().length) +
        1;
      void itemColumn;
      const contentIndent = indent + 2;
      this.pos += 1;
      if (afterDash.trim() === "") {
        const next = this.peek();
        if (next && next.indent > indent)
          arr.push(this.parseBlock(next.indent));
        else arr.push(null);
        continue;
      }
      if (
        findKeyColon(afterDash) !== null &&
        !afterDash.trimStart().startsWith("[") &&
        !afterDash.trimStart().startsWith("{")
      ) {
        // Mapping whose first key shares the dash line; following keys sit
        // at contentIndent. Rewrite the current line as a mapping line.
        this.lines.splice(this.pos, 0, {
          indent: contentIndent,
          content: afterDash.trim(),
          raw: afterDash,
        });
        arr.push(this.parseMapping(contentIndent));
        continue;
      }
      arr.push(parseInlineValue(afterDash));
    }
    return arr;
  }

  private parseBlockScalar(parentIndent: number, style: string): string {
    const parts: string[] = [];
    let blockIndent: number | null = null;
    while (this.pos < this.lines.length) {
      const line = this.lines[this.pos] as Line;
      if (blockIndent === null) {
        if (line.indent <= parentIndent) break;
        blockIndent = line.indent;
      }
      if (line.indent < (blockIndent as number)) break;
      parts.push(line.raw.slice(blockIndent as number));
      this.pos += 1;
    }
    const folded = style.startsWith(">");
    const body = folded ? parts.join(" ") : parts.join("\n");
    if (style.endsWith("-")) return body;
    return body + "\n";
  }
}

export function parseYaml(text: string): YamlValue {
  return new Parser(text).parse();
}

export type { YamlValue };

// --- PyYAML-compatible scalar emission (for render_skill_md) ---------------
// Mirrors yaml.dump(default_flow_style=False, allow_unicode=True) for a
// single top-level string value: plain style with width-80 space breaks,
// single-quoted when the plain style would resolve as a non-string or
// contains indicators/newlines, double-quoted for control characters.
const DATE_LIKE_RE =
  /^\d{4}-\d{1,2}-\d{1,2}$|^\d{4}-\d{1,2}-\d{1,2}([Tt ]\d{1,2}:\d{2}:\d{2}(\.\d+)?([Zz]|[-+]\d{1,2}(:\d{1,2})?)?)?$/;

function needsSingleQuote(s: string): boolean {
  if (s === "") return true;
  if (s.startsWith(" ") || s.endsWith(" ") || s.endsWith(":")) return true;
  if (/:\s/.test(s) || /\s#/.test(s)) return true;
  if ("-?:,[]{}#&*!|>'\"%@`".includes(s[0] as string)) return true;
  if (DATE_LIKE_RE.test(s)) return true;
  return typeof resolveScalar(s) !== "string";
}

function wrapPlain(s: string, firstCol: number): string {
  let out = "";
  let col = firstCol;
  const tokens = s.split(" ");
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i] as string;
    if (i === 0) {
      out += tok;
      col += [...tok].length;
      continue;
    }
    // PyYAML breaks at a space once the column has passed the width.
    if (col > 80) {
      out += "\n  " + tok;
      col = 2 + [...tok].length;
    } else {
      out += " " + tok;
      col += 1 + [...tok].length;
    }
  }
  return out;
}

function emitSingleQuoted(s: string, firstCol: number): string {
  const src = s.replace(/'/g, "''");
  let out = "'";
  let col = firstCol + 1;
  let prevWasBreak = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i] as string;
    if (ch === "\n") {
      out += "\n";
      if (!prevWasBreak) out += "\n";
      const next = src[i + 1];
      if (next === undefined || next !== "\n") out += "  ";
      col = 2;
      prevWasBreak = true;
      continue;
    }
    if (ch === " " && col > 80) {
      out += "\n  ";
      col = 2;
      prevWasBreak = false;
      continue;
    }
    out += ch;
    col += 1;
    prevWasBreak = false;
  }
  return out + "'";
}

function emitDoubleQuoted(s: string): string {
  let out = '"';
  for (const ch of s) {
    const cp = ch.codePointAt(0) as number;
    switch (ch) {
      case "\u0000":
        out += "\\0";
        break;
      case "\u0007":
        out += "\\a";
        break;
      case "\b":
        out += "\\b";
        break;
      case "\t":
        out += "\\t";
        break;
      case "\n":
        out += "\\n";
        break;
      case "\v":
        out += "\\v";
        break;
      case "\f":
        out += "\\f";
        break;
      case "\r":
        out += "\\r";
        break;
      case "\u001b":
        out += "\\e";
        break;
      case '"':
        out += '\\"';
        break;
      case "\\":
        out += "\\\\";
        break;
      default:
        if (cp < 0x20 || cp === 0x7f) {
          out += `\\x${cp.toString(16).padStart(2, "0")}`;
        } else if (cp < 0xa0 && cp > 0x7e && cp !== 0x85) {
          out += `\\x${cp.toString(16).padStart(2, "0")}`;
        } else {
          out += ch;
        }
    }
  }
  return out + '"';
}

export function yamlEmitScalar(value: string, firstCol: number): string {
  let hasControl = false;
  for (const ch of value) {
    const cp = ch.codePointAt(0) as number;
    if ((cp < 0x20 && ch !== "\n") || cp === 0x7f) {
      hasControl = true;
      break;
    }
  }
  if (hasControl) return emitDoubleQuoted(value);
  if (value.includes("\n") || needsSingleQuote(value)) {
    return emitSingleQuoted(value, firstCol);
  }
  return wrapPlain(value, firstCol);
}
