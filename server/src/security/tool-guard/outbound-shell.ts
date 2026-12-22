// Port of security/tool_guard/outbound_shell.py with one deliberate
// divergence: tree-sitter-bash parsing is replaced by a quote-aware
// tokenizer (segments -> pipeline stages -> tokens with source
// ranges). Command-index, wrapper, shell-script and send-detection
// logic follow the Python. Findings still report source ranges in
// the original command text.
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { normalizePosixLineContinuations } from "../../utils/shell-normalization.ts";
import { expandUser, shlexSplit } from "./shell-words.ts";

const SHELL_RE = /\b(?:bash|sh|zsh|dash|ksh)\b/i;
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS", "TRACE"]);

function methodNeedsApproval(method: string): boolean {
  return !READ_METHODS.has(method);
}

const SHORT_VALUES = new Set("AbcCdDeEFHhKmoPQrTtuUwXxyYz".split(""));
const SHORT_OPTIONS: Record<string, string> = {
  d: "data",
  F: "form",
  G: "get",
  K: "config",
  T: "upload-file",
  X: "request",
  ":": "next",
};
const DATA = new Set([
  "data",
  "data-ascii",
  "data-binary",
  "data-raw",
  "data-urlencode",
]);
const UPLOAD = new Set(["form", "form-string", "upload-file", "json"]);
const LONG_VALUES = new Set([
  ..."abstract-unix-socket alt-svc aws-sigv4 cacert capath cert cert-type ciphers config connect-timeout connect-to continue-at cookie cookie-jar create-file-mode crlfile curves delegation dns-interface dns-ipv6-addr dns-servers doh-url dump-header ech egd-file engine etag-compare etag-save expect100-timeout ftp-account ftp-alternative-to-user ftp-method ftp-port ftp-ssl-ccc-mode happy-eyeballs-timeout-ms haproxy-clientip header hostpubmd5 hostpubsha256 hsts interface ipfs-gateway keepalive-cnt keepalive-time key key-type krb libcurl limit-rate local-port login-options mail-auth mail-from mail-rcpt max-filesize max-redirs max-time netrc-file noproxy oauth2-bearer output output-dir parallel-max pass pinnedpubkey proto proto-default proto-redir proxy proxy-cacert proxy-cert proxy-ciphers proxy-crlfile proxy-header proxy-key proxy-key-type proxy-pass proxy-pinnedpubkey proxy-service-name proxy-tls13-ciphers tlsauthtype proxy-tlspassword proxy-tlsuser proxy-user proxy1.0 pubkey quote random-file range rate referer request request-target resolve retry retry-delay retry-max-time sasl-authzid service-name socks4 socks5 socks5-gssapi-service socks5-hostname speed-limit speed-time stderr telnet-option tftp-blksize time-cond tls-max tls13-ciphers tlsauthtype tlsuser trace trace-ascii trace-config unix-socket url url-query user user-agent variable write-out".split(
    " ",
  ),
  ...DATA,
  ...UPLOAD,
]);

function curlOptions(args: string[]): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const it = args[Symbol.iterator]();
  let step = it.next();
  while (!step.done) {
    const word = step.value as string;
    if (word === "--") break;
    if (word.startsWith("--")) {
      const eq = word.indexOf("=");
      const name = eq === -1 ? word.slice(2) : word.slice(2, eq);
      let value = eq === -1 ? "" : word.slice(eq + 1);
      if (eq === -1 && LONG_VALUES.has(name)) {
        const n = it.next();
        value = n.done ? "" : (n.value as string);
      }
      out.push([name, value]);
    } else if (word.startsWith("-")) {
      const chars = word.slice(1);
      for (let idx = 0; idx < chars.length; idx++) {
        const flag = chars[idx] as string;
        const name = SHORT_OPTIONS[flag] ?? flag;
        if (SHORT_VALUES.has(flag)) {
          const rest = chars.slice(idx + 1);
          if (rest !== "") {
            out.push([name, rest]);
          } else {
            const n = it.next();
            out.push([name, n.done ? "" : (n.value as string)]);
          }
          break;
        }
        out.push([name, ""]);
      }
    }
    step = it.next();
  }
  return out;
}

function curlSends(args: string[]): boolean {
  let get = false;
  let data = false;
  let method = "";
  const seq: Array<[string, string]> = [...curlOptions(args), ["next", ""]];
  for (const [name, value] of seq) {
    if (name === "next") {
      if ((data && !get) || (method !== "" && methodNeedsApproval(method)))
        return true;
      get = false;
      data = false;
      method = "";
    } else if (name === "get" || name === "no-get") {
      get = name === "get";
    } else if (name === "request") {
      method = value.toUpperCase();
    } else if (name === "config" || UPLOAD.has(name)) {
      return true;
    } else if (name === "data-urlencode" || name === "url-query") {
      if (name === "url-query" && value.startsWith("+")) continue;
      if (value.includes("@") && !value.includes("=")) return true;
      if (name === "data-urlencode") data = true;
    } else if (DATA.has(name)) {
      data = true;
      if (name !== "data-raw" && value.startsWith("@")) return true;
    }
  }
  return false;
}

function wgetSends(args: string[]): boolean {
  const it = args[Symbol.iterator]();
  let step = it.next();
  while (!step.done) {
    const word = step.value as string;
    if (word === "--") break;
    const eq = word.indexOf("=");
    const option = eq === -1 ? word : word.slice(0, eq);
    if (
      option === "--post-data" ||
      option === "--post-file" ||
      option === "--body-data" ||
      option === "--body-file"
    )
      return true;
    if (option === "--method") {
      let method = eq === -1 ? "" : word.slice(eq + 1);
      if (eq === -1) {
        const n = it.next();
        method = n.done ? "" : (n.value as string);
      }
      if (methodNeedsApproval(method.toUpperCase())) return true;
    }
    step = it.next();
  }
  return false;
}

const HTTPIE_VALUE_OPTIONS = new Set(
  "--auth --auth-type --boundary --cert --cert-key --cert-key-pass --ciphers --default-scheme --format-options --history-print --max-headers --max-redirects --output --pretty --print --proxy --raw --response-charset --response-mime --session --session-read-only --ssl --ssl-ciphers --style --timeout --verify".split(
    " ",
  ),
);

function iteratorRest(it: Iterator<string>): string[] {
  const out: string[] = [];
  let s = it.next();
  while (!s.done) {
    out.push(s.value as string);
    s = it.next();
  }
  return out;
}

function httpieSends(args: string[], stdin: boolean): boolean {
  const options = new Set<string>();
  const positional: string[] = [];
  const it = args[Symbol.iterator]();
  let step = it.next();
  while (!step.done) {
    const word = step.value as string;
    if (word === "--") {
      positional.push(...iteratorRest(it));
      break;
    }
    if (word.startsWith("--")) {
      const eq = word.indexOf("=");
      const option = eq === -1 ? word : word.slice(0, eq);
      options.add(option);
      if (eq === -1 && HTTPIE_VALUE_OPTIONS.has(option)) it.next();
    } else if (word.startsWith("-") && word !== "-") {
      const chars = word.slice(1);
      for (let idx = 0; idx < chars.length; idx++) {
        const flag = chars[idx] as string;
        options.add("-" + flag);
        if ("aAopPs".includes(flag)) {
          if (idx + 1 === chars.length) it.next();
          break;
        }
      }
    } else {
      positional.push(word);
    }
    step = it.next();
  }
  if (options.has("--offline") && !options.has("--no-offline")) return false;
  const ignoreStdin = options.has("-I") || options.has("--ignore-stdin");
  if (stdin && (!ignoreStdin || options.has("--no-ignore-stdin"))) return true;
  if (
    options.has("-f") ||
    options.has("--form") ||
    options.has("--multipart") ||
    options.has("--raw")
  )
    return true;
  let fields = positional.slice(1);
  if (positional.length >= 2 && /^[A-Za-z]+$/.test(positional[0] as string)) {
    if (methodNeedsApproval((positional[0] as string).toUpperCase()))
      return true;
    fields = positional.slice(2);
  }
  for (const item of fields) {
    const sep = /^(?:\\.|[^\\:=@;])*(==@|==|:=|:@|[:=@;])/.exec(item);
    if (sep && sep[1] !== ":" && sep[1] !== ";" && sep[1] !== "==") return true;
  }
  return false;
}

const WRAPPER_VALUES: Record<string, Set<string>> = {
  command: new Set(),
  env: new Set(["-u", "--unset", "-C", "--chdir"]),
  exec: new Set(["-a"]),
  sudo: new Set(["-u", "--user", "-g", "--group", "-D", "--chdir"]),
  timeout: new Set(["-k", "--kill-after", "-s", "--signal"]),
  xargs: new Set(["-a", "-d", "-E", "-I", "-L", "-n", "-P", "-s"]),
};

function basenameOf(word: string): string {
  const parts = word.split("/");
  return parts[parts.length - 1] as string;
}

function commandIndex(args: string[]): number {
  let index = 0;
  while (index < args.length) {
    const wrapper = basenameOf(args[index] as string);
    if (!(wrapper in WRAPPER_VALUES)) break;
    index += 1;
    while (index < args.length && (args[index] as string).startsWith("-")) {
      const flag = args[index] as string;
      if (wrapper === "command" && (flag.includes("v") || flag.includes("V")))
        return args.length;
      index += 1;
      if (flag === "--") break;
      const vals = WRAPPER_VALUES[wrapper] as Set<string>;
      if (vals.has(flag)) index += 1;
    }
    if (wrapper === "env") {
      while (index < args.length && (args[index] as string).includes("="))
        index += 1;
    }
    if (wrapper === "timeout") index += 1;
  }
  return index;
}

function shellScript(args: string[]): [number, boolean] | null {
  let commandString = false;
  let stdin = false;
  let index = 0;
  while (index < args.length) {
    const flag = args[index] as string;
    if (flag === "--" || flag === "-") {
      index += 1;
      break;
    }
    if (flag === "--rcfile" || flag === "--init-file") {
      index += 2;
      continue;
    }
    if (flag.startsWith("--")) {
      index += 1;
      continue;
    }
    if (flag.length < 2 || (flag[0] !== "-" && flag[0] !== "+")) break;
    if (flag.startsWith("-") && flag.slice(1).includes("c"))
      commandString = true;
    if (flag.slice(1).includes("s")) stdin = flag.startsWith("-");
    index += flag.slice(1).includes("o") || flag.slice(1).includes("O") ? 2 : 1;
  }
  if (index >= args.length || (stdin && !commandString)) return null;
  return [index, commandString];
}

class ScanLimit extends Error {}

interface ScriptScanState {
  remaining: number;
  seen: Set<string>;
}

export interface OutboundSearchOptions {
  depth?: number;
  inheritedStdin?: boolean;
  cwd?: string | null | undefined;
  workspaceRoot?: string | null | undefined;
  _scan?: ScriptScanState;
}

function scriptPath(
  operand: string,
  cwd: string | null | undefined,
  workspaceRoot: string | null | undefined,
): string {
  const expanded = expandUser(operand);
  if (isAbsolute(expanded)) return expanded;
  if (cwd === null || cwd === undefined) {
    return join(workspaceRoot ?? process.cwd(), expanded);
  }
  const baseExpanded = expandUser(cwd);
  if (isAbsolute(baseExpanded)) return join(baseExpanded, expanded);
  const root = workspaceRoot ?? process.cwd();
  return join(join(root, baseExpanded), expanded);
}

function scanRead(
  operand: string,
  stdin: boolean,
  cwd: string | null | undefined,
  workspaceRoot: string | null | undefined,
  scan: ScriptScanState,
): string | null {
  try {
    const path = scriptPath(operand, cwd, workspaceRoot);
    const key = path + "\0" + String(stdin);
    if (scan.seen.has(key)) return null;
    if (scan.seen.size >= 32) throw new ScanLimit();
    scan.seen.add(key);
    if (!statSync(path).isFile()) return null;
    const fd = openSync(path, "r");
    try {
      if (!fstatSync(fd).isFile()) return null;
      const buf = Buffer.alloc(scan.remaining + 1);
      const n = readSync(fd, buf, 0, buf.length, 0);
      const data = buf.subarray(0, n);
      if (data.length > scan.remaining) {
        scan.remaining = 0;
        throw new ScanLimit();
      }
      scan.remaining -= data.length;
      return normalizePosixLineContinuations(data.toString("utf8"));
    } finally {
      closeSync(fd);
    }
  } catch (e) {
    if (e instanceof ScanLimit) throw e;
    return null;
  }
}

interface Token {
  text: string;
  start: number;
  end: number;
}

interface Stage {
  tokens: Token[];
  stdinFromPipe: boolean;
}

// Tokenize respecting quotes, split into pipeline stages. Separators
// ; & and newlines end a pipeline; | (not ||) continues it.
function tokenizeStages(value: string): Stage[][] {
  const pipelines: Stage[][] = [];
  let stages: Stage[] = [];
  let cur: Token[] = [];
  let i = 0;
  const flushStage = () => {
    stages.push({ tokens: cur, stdinFromPipe: false });
    cur = [];
  };
  const flushPipeline = () => {
    if (cur.length || stages.length) flushStage();
    if (stages.length) pipelines.push(stages);
    stages = [];
  };
  while (i < value.length) {
    const ch = value[i] as string;
    if (ch === " " || ch === "\t" || ch === "\r") {
      i++;
      continue;
    }
    if (ch === "\n" || ch === ";") {
      flushPipeline();
      i++;
      continue;
    }
    if (ch === "&") {
      if (value[i + 1] === "&") {
        flushPipeline();
        i += 2;
      } else {
        flushPipeline();
        i++;
      }
      continue;
    }
    if (ch === "|") {
      if (value[i + 1] === "|") {
        flushPipeline();
        i += 2;
      } else {
        flushStage();
        i++;
      }
      continue;
    }
    // One token: consume until whitespace/separator outside quotes.
    const start = i;
    let raw = "";
    while (i < value.length) {
      const c = value[i] as string;
      if (c === "'") {
        raw += c;
        i++;
        while (i < value.length && value[i] !== "'") {
          raw += value[i] as string;
          i++;
        }
        if (i < value.length) {
          raw += value[i] as string;
          i++;
        }
        continue;
      }
      if (c === '"') {
        raw += c;
        i++;
        while (i < value.length && value[i] !== '"') {
          if (value[i] === "\\" && i + 1 < value.length) {
            raw += (value[i] as string) + (value[i + 1] as string);
            i += 2;
            continue;
          }
          raw += value[i] as string;
          i++;
        }
        if (i < value.length) {
          raw += value[i] as string;
          i++;
        }
        continue;
      }
      if (c === "\\" && i + 1 < value.length) {
        raw += c + value[i + 1];
        i += 2;
        continue;
      }
      if (
        c === " " ||
        c === "\t" ||
        c === "\n" ||
        c === "\r" ||
        c === ";" ||
        c === "&" ||
        c === "|"
      )
        break;
      raw += c;
      i++;
    }
    let text = raw;
    try {
      const parts = shlexSplit(raw, true);
      if (parts.length === 1) text = parts[0] as string;
    } catch {
      text = raw;
    }
    cur.push({ text, start, end: i });
  }
  flushPipeline();
  return pipelines;
}

function cloneSearch(pattern: RegExp): RegExp {
  // Like Python pattern.search(value, start, end): search forward
  // from start (exec with lastIndex), not anchored at start.
  return new RegExp(pattern.source, pattern.flags.replace("y", ""));
}

function execInRange(
  pattern: RegExp,
  value: string,
  start: number,
  end: number,
): RegExpExecArray | null {
  const re = cloneSearch(pattern);
  re.lastIndex = start;
  const m = re.exec(value);
  if (!m) return null;
  if (m.index < start || m.index + m[0].length > end) return null;
  return m;
}

function operandMatch(
  value: string,
  start: number,
  end: number,
): RegExpExecArray | null {
  if (end <= start) return null;
  const re = /./gs;
  re.lastIndex = start;
  const m = re.exec(value);
  return m && m.index + m[0].length <= end ? m : null;
}

function stageHasStdin(stage: Stage, inherited: boolean): boolean {
  // Last fd-0 redirection wins (<&- closes stdin, other < forms feed it).
  for (let i = stage.tokens.length - 1; i >= 0; i--) {
    const text = (stage.tokens[i] as Token).text;
    const m = /^(\d*)(<<<?|<&-|<)(.*)$/.exec(text);
    if (!m) continue;
    const fd = m[1] === "" ? "0" : (m[1] as string);
    if (fd !== "0") continue;
    if (m[2] === "<&-") return false;
    return true;
  }
  if (stage.stdinFromPipe) return true;
  return inherited;
}

// Drop redirection operators and their destinations so wrapper and
// executable resolution see only words, like tree-sitter command names.
function wordTokens(stage: Stage): Token[] {
  const out: Token[] = [];
  const tokens = stage.tokens;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i] as Token;
    const text = tok.text;
    const sep = /^(\d*)(<<<|>>|<<|<&|>&|<>|>|<|&>>|&>)$/.exec(text);
    if (sep) {
      i += 1; // skip destination word
      continue;
    }
    const attached = /^(\d*)(<<<|>>|<<|<>|>|<|&>>|&>).+/.exec(text);
    if (attached && !text.startsWith("<(") && !text.startsWith(">(")) continue;
    out.push(tok);
  }
  return out;
}

function patternFullMatch(pattern: RegExp, text: string): boolean {
  const re = new RegExp(
    `^(?:${pattern.source})$`,
    pattern.flags.replace(/[gy]/g, ""),
  );
  return re.test(text);
}

function matchingStage(
  pattern: RegExp,
  stage: Stage,
  value: string,
  depth: number,
  inheritedStdin: boolean,
  cwd: string | null | undefined,
  workspaceRoot: string | null | undefined,
  scan: ScriptScanState,
): RegExpExecArray | null {
  const words = wordTokens(stage);
  const args = words.map((t) => t.text);
  const index = commandIndex(args);
  if (index >= args.length) return null;
  const node = words[index] as Token;
  let executable = basenameOf(args[index] as string).toLowerCase();
  if (executable.endsWith(".exe")) executable = executable.slice(0, -4);
  const rest = args.slice(index + 1);
  const stdin = stageHasStdin(stage, inheritedStdin);

  if (SHELL_RE.test(executable) && basenameOf(executable) === executable) {
    const operand = shellScript(rest);
    if (!operand) return null;
    const [position, inline] = operand;
    const operandNode = words[index + 1 + position] as Token;
    if (depth < 8) {
      try {
        let script: string | null;
        if (inline) {
          script = rest[position] ?? null;
        } else {
          script = scanRead(
            rest[position] as string,
            stdin,
            cwd,
            workspaceRoot,
            scan,
          );
        }
        if (
          !script ||
          !searchRulePattern(pattern, script, {
            depth: depth + 1,
            inheritedStdin: stdin,
            cwd,
            workspaceRoot,
            _scan: scan,
          })
        )
          return null;
      } catch (e) {
        if (!(e instanceof ScanLimit)) throw e;
        // Fail closed: scan limit falls through to a finding.
      }
    }
    if (inline) {
      return (
        execInRange(pattern, value, operandNode.start, operandNode.end) ??
        operandMatch(value, operandNode.start, operandNode.end)
      );
    }
    return operandMatch(value, operandNode.start, operandNode.end);
  }

  if (!patternFullMatch(pattern, executable)) return null;
  if (executable === "curl" && !curlSends(rest)) return null;
  if (executable === "wget" && !wgetSends(rest)) return null;
  if (
    (executable === "http" || executable === "https") &&
    !httpieSends(rest, stdin)
  )
    return null;
  if (
    executable === "himalaya" &&
    !rest.some((w, idx) => w === "message" && rest[idx + 1] === "send")
  )
    return null;
  return execInRange(pattern, value, node.start, node.end);
}

// Argument-aware matching for outbound shell signatures. Patterns
// carrying an outbound_executable group only fire when the effective
// command (through wrappers and nested shells) actually sends.
export function searchRulePattern(
  pattern: RegExp,
  value: string,
  opts: OutboundSearchOptions = {},
): RegExpExecArray | null {
  const depth = opts.depth ?? 0;
  const inheritedStdin = opts.inheritedStdin ?? false;
  // Plain search first, exactly like Python: no group, no context.
  pattern.lastIndex = 0;
  const direct = pattern.exec(value);
  pattern.lastIndex = 0;
  if (!pattern.source.includes("outbound_executable")) return direct;
  if (!direct && !SHELL_RE.test(value)) return null;
  const scan: ScriptScanState = opts._scan ?? {
    remaining: 256 * 1024,
    seen: new Set(),
  };
  const pipelines = tokenizeStages(value);
  for (const stages of pipelines) {
    let pipeStdin = inheritedStdin;
    for (const stage of stages) {
      const hit = matchingStage(
        pattern,
        stage,
        value,
        depth,
        pipeStdin,
        opts.cwd,
        opts.workspaceRoot,
        scan,
      );
      if (hit) return hit;
      pipeStdin = true;
    }
  }
  return null;
}
