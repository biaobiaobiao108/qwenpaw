// Port of utils/markdown_cjk.py. Works on code-point arrays so
// indices match Python string indexing.
const CORE_PUNCTUATION = new Set([..."。！？；：，、…"]);
const TRAILING_CLOSERS = new Set([..."”’」』】》〉）〕］"]);
const CJK_RANGES: Array<[number, number]> = [
  [0x2e80, 0x2eff],
  [0x3005, 0x3005],
  [0x3007, 0x3007],
  [0x3021, 0x3029],
  [0x3038, 0x303b],
  [0x3041, 0x3096],
  [0x309d, 0x309f],
  [0x30a1, 0x30fa],
  [0x30fd, 0x30ff],
  [0x31f0, 0x31ff],
  [0xff66, 0xff9d],
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xf900, 0xfaff],
  [0x1100, 0x11ff],
  [0x3130, 0x318f],
  [0xa960, 0xa97f],
  [0xac00, 0xd7a3],
  [0xd7b0, 0xd7ff],
  [0x20000, 0x2a6df],
  [0x2a700, 0x2ebef],
  [0x2f800, 0x2fa1f],
];
function isCjk(ch: string): boolean {
  const point = ch.codePointAt(0) ?? 0;
  return CJK_RANGES.some(([lo, hi]) => point >= lo && point <= hi);
}
const OPENING_FENCE_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const LEADING_SPACE_RE = /^ {0,3}/;
const INDENT_RE = /^(?: {4}|\t)/;
const BLANK_RE = /^[ \t]*$/;
const PUNCT_OR_SYMBOL_RE = /^[\p{P}\p{S}]$/u;

function isEscaped(chars: string[], index: number): boolean {
  let backslashes = 0;
  for (let cursor = index - 1; cursor >= 0 && chars[cursor] === "\\"; cursor--)
    backslashes++;
  return backslashes % 2 === 1;
}
function countRunBounded(
  chars: string[],
  protectedMask: boolean[],
  start: number,
  character: string,
): number {
  let end = start;
  while (end < chars.length && !protectedMask[end] && chars[end] === character)
    end++;
  return end - start;
}
function countCharRun(
  chars: string[],
  start: number,
  character: string,
): number {
  let end = start;
  while (end < chars.length && chars[end] === character) end++;
  return end - start;
}
function getOpeningFence(line: string): [string, number] | null {
  const match = OPENING_FENCE_RE.exec(line);
  if (!match) return null;
  const run = match[2]!;
  if (run.startsWith("`") && match[3]!.includes("`")) return null;
  return [run.charAt(0), run.length];
}
function isClosingFence(line: string, fence: [string, number]): boolean {
  const offset = LEADING_SPACE_RE.exec(line)?.[0].length ?? 0;
  let end = offset;
  while (end < line.length && line[end] === fence[0]) end++;
  return end - offset >= fence[1] && BLANK_RE.test(line.slice(end));
}
interface Masks {
  block: boolean[];
  protectedMask: boolean[];
  paragraphReset: boolean[];
}
function buildProtectionMasks(chars: string[]): Masks {
  const length = chars.length;
  const block = new Array<boolean>(length).fill(false);
  const paragraphReset = new Array<boolean>(length + 1).fill(false);
  let fence: [string, number] | null = null;
  let lineStart = 0;
  while (lineStart < length) {
    let newline = -1;
    for (let i = lineStart; i < length; i++) {
      if (chars[i] === "\n") {
        newline = i;
        break;
      }
    }
    const lineEndWithNewline = newline < 0 ? length : newline + 1;
    let contentEnd = newline < 0 ? length : newline;
    if (contentEnd > lineStart && chars[contentEnd - 1] === "\r") contentEnd--;
    const line = chars.slice(lineStart, contentEnd).join("");
    if (fence !== null) {
      for (let i = lineStart; i < lineEndWithNewline; i++) block[i] = true;
      if (isClosingFence(line, fence)) fence = null;
    } else {
      const opening = getOpeningFence(line);
      if (opening !== null) {
        fence = opening;
        for (let i = lineStart; i < lineEndWithNewline; i++) block[i] = true;
      } else if (INDENT_RE.test(line)) {
        for (let i = lineStart; i < lineEndWithNewline; i++) block[i] = true;
      } else if (BLANK_RE.test(line)) {
        paragraphReset[lineStart] = true;
        paragraphReset[lineEndWithNewline] = true;
      }
    }
    lineStart = lineEndWithNewline;
  }
  const protectedMask = [...block];
  markInlineCode(chars, block, protectedMask);
  return { block, protectedMask, paragraphReset };
}
function markInlineCode(
  chars: string[],
  block: boolean[],
  protectedMask: boolean[],
): void {
  const length = chars.length;
  let index = 0;
  while (index < length) {
    if (block[index] || chars[index] !== "`" || isEscaped(chars, index)) {
      index++;
      continue;
    }
    const openingLength = countCharRun(chars, index, "`");
    let closingStart = -1;
    let cursor = index + openingLength;
    while (cursor < length) {
      if (block[cursor]) break;
      if (chars[cursor] !== "`" || isEscaped(chars, cursor)) {
        cursor++;
        continue;
      }
      const closingLength = countCharRun(chars, cursor, "`");
      if (closingLength === openingLength) {
        closingStart = cursor;
        break;
      }
      cursor += closingLength;
    }
    if (closingStart < 0) {
      for (let i = index; i < length; i++) protectedMask[i] = true;
      return;
    }
    const end = closingStart + openingLength;
    for (let i = index; i < end; i++) protectedMask[i] = true;
    index = end;
  }
}
function findTrailingPunctuationStart(chars: string[], end: number): number {
  let cursor = end;
  while (cursor > 0 && TRAILING_CLOSERS.has(chars[cursor - 1]!)) cursor--;
  const beforeCore = cursor;
  while (cursor > 0 && CORE_PUNCTUATION.has(chars[cursor - 1]!)) cursor--;
  return cursor < beforeCore ? cursor : -1;
}
function isPunctuationOrSymbol(ch: string): boolean {
  return PUNCT_OR_SYMBOL_RE.test(ch);
}
function delimiterFlanking(
  chars: string[],
  start: number,
  length: number,
): [boolean, boolean] {
  const previous = start > 0 ? chars[start - 1]! : null;
  const following =
    start + length < chars.length ? chars[start + length]! : null;
  const previousWhitespace = previous === null || /\s/.test(previous);
  const nextWhitespace = following === null || /\s/.test(following);
  const previousPunctuation =
    previous !== null && isPunctuationOrSymbol(previous);
  const nextPunctuation =
    following !== null && isPunctuationOrSymbol(following);
  const leftFlanking =
    !nextWhitespace &&
    (!nextPunctuation || previousWhitespace || previousPunctuation);
  const rightFlanking =
    !previousWhitespace &&
    (!previousPunctuation || nextWhitespace || nextPunctuation);
  if (chars[start] === "*") return [leftFlanking, rightFlanking];
  return [
    leftFlanking && (!rightFlanking || previousPunctuation),
    rightFlanking && (!leftFlanking || nextPunctuation),
  ];
}
export function normalizeCjkEmphasis(text: string): string {
  if (!text) return text;
  const chars = Array.from(text);
  const { block, protectedMask, paragraphReset } = buildProtectionMasks(chars);
  const replacements: Array<[number, number, number]> = [];
  const delimiters: Array<[string, number]> = [];
  let wasBlock = false;
  const length = chars.length;
  let index = 0;
  while (index < length) {
    if (paragraphReset[index]) delimiters.length = 0;
    if (block[index]) {
      if (!wasBlock) delimiters.length = 0;
      wasBlock = true;
      index++;
      continue;
    }
    if (wasBlock) {
      delimiters.length = 0;
      wasBlock = false;
    }
    if (protectedMask[index]) {
      index++;
      continue;
    }
    const character = chars[index]!;
    if (character !== "*" && character !== "_") {
      index++;
      continue;
    }
    const runLength = countRunBounded(chars, protectedMask, index, character);
    if (runLength !== 1 && runLength !== 2 && runLength !== 3) {
      index += runLength;
      continue;
    }
    if (isEscaped(chars, index)) {
      index += runLength;
      continue;
    }
    const punctuationStart = findTrailingPunctuationStart(chars, index);
    const top = delimiters[delimiters.length - 1];
    const matchingTop =
      top !== undefined && top[0] === character && top[1] === runLength;
    let rangeUnprotected = true;
    for (let i = punctuationStart; i < index + runLength; i++) {
      if (punctuationStart >= 0 && protectedMask[i]) rangeUnprotected = false;
    }
    const isRepairCandidate =
      punctuationStart >= 0 &&
      index + runLength < length &&
      isCjk(chars[index + runLength]!) &&
      rangeUnprotected;
    if (isRepairCandidate && matchingTop) {
      delimiters.pop();
      replacements.push([punctuationStart, index, index + runLength]);
      index += runLength;
      continue;
    }
    const [canOpen, canClose] = delimiterFlanking(chars, index, runLength);
    if (canClose && matchingTop) delimiters.pop();
    else if (canOpen) delimiters.push([character, runLength]);
    index += runLength;
  }
  if (replacements.length === 0) return text;
  const output: string[] = [];
  let copiedThrough = 0;
  for (const [punctStart, delimStart, delimEnd] of replacements) {
    output.push(chars.slice(copiedThrough, punctStart).join(""));
    output.push(chars.slice(delimStart, delimEnd).join(""));
    output.push(chars.slice(punctStart, delimStart).join(""));
    copiedThrough = delimEnd;
  }
  output.push(chars.slice(copiedThrough).join(""));
  return output.join("");
}
