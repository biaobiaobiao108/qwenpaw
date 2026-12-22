// Port of the decode ladder in agents/utils/file_handling.py:
// strict utf-8-sig -> utf-8 -> gbk -> cp1252 -> latin-1.
export interface DecodedText {
  text: string;
  encoding: string;
  lossy: boolean;
}

const UTF8_BOM = [0xef, 0xbb, 0xbf];

function startsWithBom(data: Uint8Array): boolean {
  return (
    data.length >= 3 &&
    data[0] === UTF8_BOM[0] &&
    data[1] === UTF8_BOM[1] &&
    data[2] === UTF8_BOM[2]
  );
}

function shouldTryUtf8Sig(data: Uint8Array, truncated: boolean): boolean {
  if (startsWithBom(data)) return true;
  if (!truncated || data.length === 0) return false;
  return UTF8_BOM.slice(0, data.length).every((b, i) => data[i] === b);
}

function decodeStrict(label: string, data: Uint8Array): string | null {
  try {
    return new TextDecoder(
      label as ConstructorParameters<typeof TextDecoder>[0],
      {
        fatal: true,
      },
    ).decode(data);
  } catch {
    return null;
  }
}

function decodeLatin1(data: Uint8Array): string {
  let out = "";
  for (const byte of data) out += String.fromCodePoint(byte);
  return out;
}

function decodePrefix(
  label: string,
  data: Uint8Array,
  encoding: string,
): string | null {
  // Python drops one incomplete trailing character when the snapshot
  // was cut by the byte cap. Trim up to 3 trailing bytes for UTF-8
  // and 1 for a GBK lead byte; invalid bytes elsewhere still reject.
  const maxTrim = encoding === "gbk" ? 1 : 3;
  for (let trim = 0; trim <= maxTrim; trim++) {
    const slice = trim === 0 ? data : data.slice(0, data.length - trim);
    const text = decodeStrict(label, slice);
    if (text !== null) return text;
  }
  return null;
}

function normalizeNewlines(content: string): string {
  return content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

interface Candidate {
  name: string;
  label: string;
}

const LADDER: Candidate[] = [
  { name: "utf-8-sig", label: "utf-8" },
  { name: "utf-8", label: "utf-8" },
  { name: "gbk", label: "gbk" },
  { name: "cp1252", label: "windows-1252" },
];

export function decodeTextBytes(
  data: Uint8Array,
  opts: {
    normalizeNewlines?: boolean;
    truncated?: boolean;
    fileName?: unknown;
  } = {},
): DecodedText {
  const normalize = opts.normalizeNewlines ?? true;
  const truncated = opts.truncated ?? false;
  void opts.fileName;
  const candidates = shouldTryUtf8Sig(data, truncated)
    ? LADDER
    : LADDER.slice(1);
  for (const candidate of candidates) {
    let bytes = data;
    if (candidate.name === "utf-8-sig") {
      if (startsWithBom(data)) bytes = data.slice(3);
      else if (truncated) bytes = data.slice(0, 0);
    }
    let text: string | null;
    if (truncated) {
      text = decodePrefix(candidate.label, bytes, candidate.name);
    } else {
      text = decodeStrict(candidate.label, bytes);
    }
    if (text === null) continue;
    if (normalize) text = normalizeNewlines(text);
    return { text, encoding: candidate.name, lossy: false };
  }
  let text = decodeLatin1(data);
  if (normalize) text = normalizeNewlines(text);
  return { text, encoding: "latin-1", lossy: false };
}

export function decodeTextBytesWithEncodingFallback(data: Uint8Array): string {
  return decodeTextBytes(data, { normalizeNewlines: true }).text;
}
