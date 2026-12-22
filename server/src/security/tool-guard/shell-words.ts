// POSIX shlex.split equivalent (posix mode strips quotes/escapes,
// windows mode keeps them), plus expandvars/expanduser helpers.
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export class ShlexError extends Error {}

export function shlexSplit(text: string, posix = true): string[] {
  const tokens: string[] = [];
  let cur = "";
  let has = false;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (quote !== null) {
      if (posix && quote === '"' && (ch === '"' || ch === "\\")) {
        if (ch === "\\") {
          const nxt = text[i + 1];
          if (
            nxt === '"' ||
            nxt === "\\" ||
            nxt === "$" ||
            nxt === "`" ||
            nxt === "\n"
          ) {
            if (nxt !== "\n") cur += nxt;
            i++;
            continue;
          }
        } else {
          quote = null;
          continue;
        }
      } else if (ch === quote) {
        if (posix) {
          quote = null;
          continue;
        }
      }
      if (posix && quote === "'" && ch !== "'") {
        cur += ch;
        continue;
      }
      if (posix && quote === '"') {
        cur += ch;
        continue;
      }
      cur += ch;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      if (has) {
        tokens.push(cur);
        cur = "";
        has = false;
      }
      continue;
    }
    if (ch === "\\" && posix) {
      const nxt = text[i + 1];
      if (nxt === undefined) throw new ShlexError("No escaped character");
      if (nxt !== "\n") cur += nxt;
      i++;
      has = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      if (!posix) cur += ch;
      has = true;
      continue;
    }
    cur += ch;
    has = true;
  }
  if (quote !== null && posix) throw new ShlexError("No closing quotation");
  if (has) tokens.push(cur);
  return tokens;
}

export function expandVars(text: string): string {
  return text.replace(
    /\$(\w+|\{[^}]*\})|%(\w+)%/g,
    (m, a: string, b: string) => {
      if (b !== undefined) {
        const v = process.env[b];
        return v === undefined ? m : v;
      }
      const name = a.startsWith("{") ? a.slice(1, -1) : a;
      const v = process.env[name];
      return v === undefined ? m : v;
    },
  );
}

function userHome(name: string): string | null {
  if (!name) return homedir();
  try {
    const passwd = readFileSync("/etc/passwd", "utf8");
    for (const line of passwd.split("\n")) {
      const parts = line.split(":");
      if (parts[0] === name && parts[5]) return parts[5] as string;
    }
  } catch {
    return null;
  }
  return null;
}

export function expandUser(text: string): string {
  if (!text.startsWith("~")) return text;
  const slash = text.indexOf("/");
  const head = slash === -1 ? text : text.slice(0, slash);
  const rest = slash === -1 ? "" : text.slice(slash);
  const home = userHome(head.slice(1));
  if (home === null || home === "") return text;
  return home + rest;
}

export function expandPathToken(text: string): string {
  return expandUser(expandVars(text));
}

export function posixNormpath(p: string): string {
  const isAbs = p.startsWith("/");
  const out: string[] = [];
  for (const seg of p.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.length && out[out.length - 1] !== "..") out.pop();
      else if (!isAbs) out.push("..");
      continue;
    }
    out.push(seg);
  }
  const joined = out.join("/");
  if (isAbs) return "/" + joined;
  return joined === "" ? "." : joined;
}

export function resolvePath(p: string): string {
  // Like Path.resolve(strict=False): resolve symlinks where possible.
  const abs = p.startsWith("/")
    ? posixNormpath(p)
    : posixNormpath(join(process.cwd(), p));
  try {
    return realpathSync(abs);
  } catch {
    // Resolve the nearest existing ancestor, re-append the rest.
    let cur = abs;
    const rest: string[] = [];
    for (;;) {
      try {
        const real = realpathSync(cur);
        return rest.length
          ? posixNormpath(real + "/" + rest.reverse().join("/"))
          : real;
      } catch {
        const idx = cur.lastIndexOf("/");
        if (idx <= 0) return abs;
        rest.push(cur.slice(idx + 1));
        cur = cur.slice(0, idx) || "/";
      }
    }
  }
}
