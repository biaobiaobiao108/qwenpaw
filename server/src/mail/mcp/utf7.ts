// IMAP modified UTF-7 (RFC 3501 section 5.1.3) encode/decode.

export function encodeImapUtf7(name: string): string {
  let out = "";
  let pending: string[] = [];
  const flush = () => {
    if (pending.length === 0) return;
    const bytes = Buffer.from(pending.join(""), "utf16le");
    // Convert UTF-16LE bytes to BE for the modified base64 alphabet.
    const be = Buffer.alloc(bytes.length);
    for (let i = 0; i + 1 < bytes.length; i += 2) {
      be[i] = bytes[i + 1] as number;
      be[i + 1] = bytes[i] as number;
    }
    const encoded = be
      .toString("base64")
      .replace(/=+$/, "")
      .replace(/\//g, ",");
    out += `&${encoded}-`;
    pending = [];
  };
  for (const char of name) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 0x20 && code <= 0x7e) {
      flush();
      out += char === "&" ? "&-" : char;
    } else {
      pending.push(char);
    }
  }
  flush();
  return out;
}

export function decodeImapUtf7(raw: string | Buffer): string {
  const text = typeof raw === "string" ? raw : raw.toString("ascii");
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i] as string;
    if (ch !== "&") {
      out += ch;
      i++;
      continue;
    }
    const end = text.indexOf("-", i);
    if (end === -1) {
      out += text.slice(i);
      break;
    }
    const segment = text.slice(i + 1, end);
    if (segment === "") {
      out += "&";
    } else {
      const b64 = segment.replace(/,/g, "/");
      const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
      const be = Buffer.from(padded, "base64");
      const le = Buffer.alloc(be.length);
      for (let j = 0; j + 1 < be.length; j += 2) {
        le[j] = be[j + 1] as number;
        le[j + 1] = be[j] as number;
      }
      out += le.toString("utf16le");
    }
    i = end + 1;
  }
  return out;
}

/** Quote and modified-UTF-7 encode an IMAP mailbox name. */
export function encodeFolder(name: string): string {
  return `"${encodeImapUtf7(name)}"`;
}
