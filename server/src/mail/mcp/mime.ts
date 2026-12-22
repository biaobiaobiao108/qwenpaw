// Minimal MIME parser/builder covering what the mail client needs:
// header decoding (RFC 2047), multipart walking, text/html extraction,
// attachment payloads, and message construction. Wire shapes match the
// Python email/imap_tools behavior for the fields the tools expose.

export interface MimePart {
  contentType: string;
  params: Record<string, string>;
  disposition: string;
  dispositionParams: Record<string, string>;
  headers: Map<string, string[]>;
  body: Buffer;
  children: MimePart[];
}

export interface ParsedMessage {
  headers: Map<string, string[]>;
  text: string;
  html: string;
  attachments: { filename: string; contentType: string; payload: Buffer }[];
}

function decodeCharsetBytes(bytes: Buffer, charset: string): string {
  const label = charset.toLowerCase().replace(/^"|"$/g, "");
  try {
    return new TextDecoder(label as never).decode(bytes);
  } catch {
    return bytes.toString("utf8");
  }
}

/** Decode an RFC 2047 encoded-word header value to plain text. */
export function decodeMimeHeader(value: string | null | undefined): string {
  if (!value) return "";
  let result = value.replace(
    /=\?([^?\s]+)\?([BbQq])\?([^?]*)\?=/g,
    (_match, charset: string, encoding: string, text: string) => {
      let bytes: Buffer;
      if (encoding.toLowerCase() === "b") {
        bytes = Buffer.from(text, "base64");
      } else {
        const spaced = text.replace(/_/g, " ");
        const octets: number[] = [];
        for (let i = 0; i < spaced.length; i++) {
          if (spaced[i] === "=" && i + 2 < spaced.length) {
            octets.push(Number.parseInt(spaced.slice(i + 1, i + 3), 16));
            i += 2;
          } else {
            octets.push(spaced.charCodeAt(i));
          }
        }
        bytes = Buffer.from(octets);
      }
      return decodeCharsetBytes(bytes, charset);
    },
  );
  // Encoded words separated only by whitespace join without the space.
  result = result.replace(/(\S)\s+(=\?)/g, "$1$2").replace(/\?=\s+/g, "?=");
  // Python's make_header also decodes bare 8-bit bytes as utf-8 with
  // replacement; TextDecoder via Buffer round-trip approximates that.
  return result.trim();
}

export function parseHeaders(raw: Buffer): {
  headers: Map<string, string[]>;
  bodyStart: number;
} {
  const headers = new Map<string, string[]>();
  const text = raw.toString("utf8");
  const headerEnd = text.indexOf("\r\n\r\n");
  const sepLen = 4;
  const blockEnd = headerEnd >= 0 ? headerEnd : text.indexOf("\n\n");
  const block =
    headerEnd >= 0 ? text.slice(0, headerEnd) : text.slice(0, blockEnd);
  const bodyStart =
    headerEnd >= 0
      ? Buffer.byteLength(text.slice(0, headerEnd + sepLen), "utf8")
      : blockEnd >= 0
        ? Buffer.byteLength(text.slice(0, blockEnd + 2), "utf8")
        : raw.length;
  let currentName: string | null = null;
  for (const line of block.split(/\r\n|\n/)) {
    if (/^[ \t]/.test(line) && currentName !== null) {
      const values = headers.get(currentName) as string[];
      values[values.length - 1] = `${values[values.length - 1]} ${line.trim()}`;
      continue;
    }
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    currentName = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    const existing = headers.get(currentName);
    if (existing) existing.push(value);
    else headers.set(currentName, [value]);
  }
  return { headers, bodyStart };
}

function headerGet(headers: Map<string, string[]>, name: string): string {
  return headers.get(name)?.[0] ?? "";
}

function parseParams(value: string): {
  main: string;
  params: Record<string, string>;
} {
  const pieces: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i] as string;
    if (ch === '"' && value[i - 1] !== "\\") inQuotes = !inQuotes;
    if (ch === ";" && !inQuotes) {
      pieces.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  pieces.push(current);
  const main = (pieces[0] ?? "").trim().toLowerCase();
  const params: Record<string, string> = {};
  for (const piece of pieces.slice(1)) {
    const eq = piece.indexOf("=");
    if (eq === -1) continue;
    const key = piece.slice(0, eq).trim().toLowerCase();
    let val = piece.slice(eq + 1).trim();
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
      val = val.slice(1, -1).replace(/\\(.)/g, "$1");
    }
    params[key] = val;
  }
  return { main, params };
}

function decodeTransferBody(body: Buffer, encoding: string): Buffer {
  const enc = encoding.trim().toLowerCase();
  if (enc === "base64") {
    return Buffer.from(body.toString("ascii").replace(/\s+/g, ""), "base64");
  }
  if (enc === "quoted-printable") {
    const text = body.toString("latin1");
    const bytes: number[] = [];
    for (let i = 0; i < text.length; i++) {
      const ch = text[i] as string;
      if (ch === "=" && text[i + 1] === "\r" && text[i + 2] === "\n") {
        i += 2;
      } else if (ch === "=" && text[i + 1] === "\n") {
        i += 1;
      } else if (ch === "=" && i + 2 < text.length) {
        bytes.push(Number.parseInt(text.slice(i + 1, i + 3), 16));
        i += 2;
      } else {
        bytes.push(ch.charCodeAt(0));
      }
    }
    return Buffer.from(bytes);
  }
  return body;
}

export function parseMimePart(raw: Buffer): MimePart {
  const { headers, bodyStart } = parseHeaders(raw);
  const bodyBytes = raw.subarray(bodyStart);
  const typeHeader = headerGet(headers, "content-type") || "text/plain";
  const { main: contentType, params } = parseParams(typeHeader);
  const dispHeader = headerGet(headers, "content-disposition");
  const { main: disposition, params: dispositionParams } = dispHeader
    ? parseParams(dispHeader)
    : { main: "", params: {} };
  const encoding = headerGet(headers, "content-transfer-encoding");
  const children: MimePart[] = [];
  let body: Buffer;
  if (contentType.startsWith("multipart/") && params.boundary) {
    body = bodyBytes;
    const boundary = params.boundary;
    const text = bodyBytes.toString("latin1");
    const marker = `--${boundary}`;
    const segments = text.split(marker);
    for (const segment of segments.slice(1)) {
      let part = segment;
      if (part.startsWith("--")) continue;
      if (part.startsWith("\r\n")) part = part.slice(2);
      else if (part.startsWith("\n")) part = part.slice(1);
      // Strip the CRLF that precedes the next boundary.
      if (part.endsWith("\r\n")) part = part.slice(0, -2);
      else if (part.endsWith("\n")) part = part.slice(0, -1);
      children.push(parseMimePart(Buffer.from(part, "latin1")));
    }
  } else {
    body = decodeTransferBody(bodyBytes, encoding);
  }
  return {
    contentType: contentType || "text/plain",
    params,
    disposition,
    dispositionParams,
    headers,
    body,
    children,
  };
}

function partFilename(part: MimePart): string {
  const raw =
    part.dispositionParams.filename ??
    part.params.name ??
    part.params.filename ??
    "";
  return decodeMimeHeader(raw);
}

function decodeTextBody(part: MimePart): string {
  const charset = part.params.charset || "utf-8";
  return decodeCharsetBytes(part.body, charset);
}

export function parseMessage(raw: Buffer): ParsedMessage {
  const root = parseMimePart(raw);
  let text = "";
  let html = "";
  const attachments: ParsedMessage["attachments"] = [];
  const walk = (part: MimePart): void => {
    if (part.children.length > 0) {
      for (const child of part.children) walk(child);
      return;
    }
    const filename = partFilename(part);
    const isAttachment = part.disposition === "attachment" || filename !== "";
    if (isAttachment && part.contentType !== "message/rfc822") {
      attachments.push({
        filename: filename || "attachment",
        contentType: part.contentType,
        payload: part.body,
      });
      return;
    }
    if (part.contentType === "text/plain" && text === "") {
      text = decodeTextBody(part);
    } else if (part.contentType === "text/html" && html === "") {
      html = decodeTextBody(part);
    }
  };
  walk(root);
  return { headers: root.headers, text, html, attachments };
}

/** Parse an address header value into (name, address) pairs. */
export function parseAddressList(
  value: string,
): { name: string; address: string }[] {
  if (!value) return [];
  const out: { name: string; address: string }[] = [];
  // Split on commas outside quotes and angle brackets.
  const pieces: string[] = [];
  let current = "";
  let inQuotes = false;
  let depth = 0;
  for (const ch of value) {
    if (ch === '"') inQuotes = !inQuotes;
    if (!inQuotes && ch === "<") depth++;
    if (!inQuotes && ch === ">") depth = Math.max(0, depth - 1);
    if (ch === "," && !inQuotes && depth === 0) {
      pieces.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) pieces.push(current);
  for (const piece of pieces) {
    const trimmed = piece.trim();
    const lt = trimmed.indexOf("<");
    const gt = trimmed.lastIndexOf(">");
    if (lt >= 0 && gt > lt) {
      const name = decodeMimeHeader(
        trimmed.slice(0, lt).trim().replace(/^"|"$/g, ""),
      );
      const address = trimmed.slice(lt + 1, gt).trim();
      out.push({ name, address });
    } else if (trimmed.includes("@")) {
      out.push({ name: "", address: trimmed });
    } else if (trimmed) {
      out.push({ name: decodeMimeHeader(trimmed), address: "" });
    }
  }
  return out;
}

/** First (name, address) pair, mirroring email.utils.parseaddr. */
export function parseAddress(value: string): { name: string; address: string } {
  const list = parseAddressList(value);
  return list[0] ?? { name: "", address: "" };
}

/** Extract lowercase email addresses from From/To style header values. */
export function extractAddresses(
  ...values: (string | null | undefined)[]
): string[] {
  const out: string[] = [];
  for (const value of values) {
    if (!value) continue;
    for (const { address } of parseAddressList(value)) {
      if (address && address.includes("@")) out.push(address.toLowerCase());
    }
  }
  return out;
}

function encodeHeaderValue(value: string): string {
  if (/^[\x20-\x7e]*$/.test(value)) return value;
  const b64 = Buffer.from(value, "utf8").toString("base64");
  return `=?utf-8?B?${b64}?=`;
}

function formatDate(date: Date): string {
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const months = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  const pad = (n: number) => String(n).padStart(2, "0");
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);
  const zone = `${sign}${pad(Math.floor(abs / 60))}${pad(abs % 60)}`;
  return (
    `${days[date.getDay()]}, ${pad(date.getDate())} ${months[date.getMonth()]} ` +
    `${date.getFullYear()} ${pad(date.getHours())}:${pad(date.getMinutes())}:` +
    `${pad(date.getSeconds())} ${zone}`
  );
}

export function makeMessageId(domain: string): string {
  const rand = Buffer.from(crypto.getRandomValues(new Uint8Array(12))).toString(
    "hex",
  );
  const ts = Date.now().toString(36);
  return `<${ts}.${rand}@${domain}>`;
}

export interface BuildMessageOpts {
  from: string;
  to: string[];
  cc?: string[];
  subject: string;
  body: string;
  extraHeaders?: Record<string, string>;
  attachmentRaw?: Buffer;
  date?: Date;
  messageId?: string;
}

/** Build a plain-text (optionally multipart with one .eml attachment) message. */
export function buildMessage(opts: BuildMessageOpts): string {
  const domain = opts.from.slice(opts.from.lastIndexOf("@") + 1);
  const messageId = opts.messageId ?? makeMessageId(domain);
  const lines: string[] = [`From: ${opts.from}`, `To: ${opts.to.join(", ")}`];
  if (opts.cc && opts.cc.length > 0) lines.push(`Cc: ${opts.cc.join(", ")}`);
  lines.push(`Subject: ${encodeHeaderValue(opts.subject)}`);
  lines.push(`Date: ${formatDate(opts.date ?? new Date())}`);
  lines.push(`Message-ID: ${messageId}`);
  for (const [key, value] of Object.entries(opts.extraHeaders ?? {})) {
    lines.push(`${key}: ${value}`);
  }
  lines.push("MIME-Version: 1.0");
  const bodyB64 = Buffer.from(opts.body, "utf8").toString("base64");
  const wrappedBody = bodyB64.replace(/.{76}/g, "$&\r\n");
  if (!opts.attachmentRaw) {
    lines.push('Content-Type: text/plain; charset="utf-8"');
    lines.push("Content-Transfer-Encoding: base64");
    lines.push("");
    lines.push(wrappedBody);
    return lines.join("\r\n") + "\r\n";
  }
  const boundary = `===============${crypto.randomUUID().replace(/-/g, "")}==`;
  lines.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);
  lines.push("");
  lines.push(`--${boundary}`);
  lines.push('Content-Type: text/plain; charset="utf-8"');
  lines.push("Content-Transfer-Encoding: base64");
  lines.push("");
  lines.push(wrappedBody);
  lines.push(`--${boundary}`);
  lines.push("Content-Type: message/rfc822");
  lines.push(
    'Content-Disposition: attachment; filename="forwarded-message.eml"',
  );
  lines.push("Content-Transfer-Encoding: base64");
  lines.push("");
  lines.push(opts.attachmentRaw.toString("base64").replace(/.{76}/g, "$&\r\n"));
  lines.push(`--${boundary}--`);
  return lines.join("\r\n") + "\r\n";
}

export { parseParams as _parseParams, headerGet as _headerGet };
