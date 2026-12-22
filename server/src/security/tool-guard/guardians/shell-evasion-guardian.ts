// Port of guardians/shell_evasion_guardian.py.
import { randomUUID } from "node:crypto";
import {
  GuardFinding as GuardFindingCtor,
  type GuardFinding,
} from "../models.ts";
import { guardianConfig, type GuardianContext } from "./context.ts";

const COMMAND_SUBSTITUTION_PATTERNS: Array<[RegExp, string]> = [
  [/<\(/, "process substitution <()"],
  [/>\(/, "process substitution >()"],
  [/=\(/, "Zsh process substitution =()"],
  [/(?:^|[\s;&|])=[a-zA-Z_]/, "Zsh equals expansion (=cmd)"],
  [/\$\(/, "$() command substitution"],
  [/\$\[/, "$[] legacy arithmetic expansion"],
  [/~\[/, "Zsh-style parameter expansion"],
  [/\(e:/, "Zsh-style glob qualifiers"],
  [/\(\+/, "Zsh glob qualifier with command execution"],
  [/\}\s*always\s*\{/, "Zsh always block (try/always construct)"],
  [/<#/, "PowerShell comment syntax"],
];

const SHELL_OPERATORS = new Set([";", "|", "&", "<", ">"]);
const ANSI_C_QUOTE_RE = /\$'[^']*'/;
const LOCALE_QUOTE_RE = /\$"[^"]*"/;
const EMPTY_SPECIAL_QUOTE_DASH_RE = /\$['"]{2}\s*-/;
const EMPTY_QUOTE_DASH_RE = /(?:^|\s)(?:''|"")+\s*-/;

class QuoteState {
  inSingle = false;
  inDouble = false;
  escaped = false;
  get inAnyQuote(): boolean {
    return this.inSingle || this.inDouble;
  }
  feed(char: string): void {
    if (this.escaped) {
      this.escaped = false;
      return;
    }
    if (char === "\\" && !this.inSingle) {
      this.escaped = true;
      return;
    }
    if (char === "'" && !this.inDouble) {
      this.inSingle = !this.inSingle;
      return;
    }
    if (char === '"' && !this.inSingle) {
      this.inDouble = !this.inDouble;
    }
  }
}

function extractOutsideSingleQuotes(command: string): string {
  const state = new QuoteState();
  let out = "";
  for (const ch of command) {
    const wasSingle = state.inSingle;
    state.feed(ch);
    if (!wasSingle && !state.inSingle) out += ch;
  }
  return out;
}

function finding(
  ruleId: string,
  severity: GuardFinding["severity"],
  description: string,
  command: string,
  opts: {
    riskType?: string | null;
    matched?: string | null;
    pattern?: string | null;
    snippet?: string | null;
  } = {},
): GuardFinding {
  // Constructed lazily to avoid a static circular import in tests
  // that stub models; replaced by makeFinding below.
  return makeFinding(ruleId, severity, description, command, opts);
}

function makeFinding(
  ruleId: string,
  severity: GuardFinding["severity"],
  description: string,
  command: string,
  opts: {
    riskType?: string | null;
    matched?: string | null;
    pattern?: string | null;
    snippet?: string | null;
  },
): GuardFinding {
  const details =
    `ShellEvasionGuardian: ${description}\n` +
    `Risk type: ${opts.riskType ?? "unknown"}\n\n` +
    "This pattern is commonly used to bypass shell command security checks.";
  return new GuardFindingCtor({
    id: `GUARD-${randomUUID().replaceAll("-", "")}`,
    rule_id: ruleId,
    category: "code_execution",
    severity,
    title: `[${severity}] ${description}`,
    description: details,
    tool_name: "execute_shell_command",
    param_name: "command",
    matched_value: opts.matched ?? null,
    matched_pattern: opts.pattern ?? null,
    snippet: opts.snippet ?? command.slice(0, 120),
    remediation:
      "Review the command carefully. If the pattern is intentional, approve manually.",
    guardian: "shell_evasion_guardian",
    metadata: opts.riskType ? { risk_type: opts.riskType } : {},
  });
}

function checkCommandSubstitution(
  command: string,
  unquoted: string,
): GuardFinding | null {
  const state = new QuoteState();
  for (let i = 0; i < command.length; i++) {
    const ch = command[i] as string;
    if (state.escaped) {
      state.feed(ch);
      continue;
    }
    state.feed(ch);
    if (ch === "\u0060" && !state.inSingle && !state.escaped) {
      const start = Math.max(0, i - 20);
      const end = Math.min(command.length, i + 20);
      const snip = command.slice(start, end);
      return finding(
        "SHELL_EVASION_COMMAND_SUBSTITUTION",
        "HIGH",
        "Command contains backtick (`) command substitution",
        command,
        { riskType: "command_substitution", matched: snip, snippet: snip },
      );
    }
  }
  for (const [pattern, label] of COMMAND_SUBSTITUTION_PATTERNS) {
    const m = pattern.exec(unquoted);
    if (m) {
      return finding(
        "SHELL_EVASION_COMMAND_SUBSTITUTION",
        "HIGH",
        `Command contains ${label}`,
        command,
        {
          riskType: "command_substitution",
          matched: m[0],
          pattern: pattern.source,
        },
      );
    }
  }
  return null;
}

function checkObfuscatedFlags(command: string): GuardFinding | null {
  if (ANSI_C_QUOTE_RE.test(command))
    return finding(
      "SHELL_EVASION_OBFUSCATED_FLAGS",
      "HIGH",
      "Command contains ANSI-C quoting ($'...') which can hide characters",
      command,
      { riskType: "obfuscated_flags" },
    );
  if (LOCALE_QUOTE_RE.test(command))
    return finding(
      "SHELL_EVASION_OBFUSCATED_FLAGS",
      "HIGH",
      'Command contains locale quoting ($"...") which can hide characters',
      command,
      { riskType: "obfuscated_flags" },
    );
  if (EMPTY_SPECIAL_QUOTE_DASH_RE.test(command))
    return finding(
      "SHELL_EVASION_OBFUSCATED_FLAGS",
      "HIGH",
      "Command contains empty special quotes before dash (potential bypass)",
      command,
      { riskType: "obfuscated_flags" },
    );
  if (EMPTY_QUOTE_DASH_RE.test(command))
    return finding(
      "SHELL_EVASION_OBFUSCATED_FLAGS",
      "HIGH",
      "Command contains empty quotes before dash (potential flag bypass)",
      command,
      { riskType: "obfuscated_flags" },
    );
  const state = new QuoteState();
  let prevChar = "";
  for (let i = 0; i < command.length; i++) {
    const ch = command[i] as string;
    if (state.escaped) {
      state.feed(ch);
      prevChar = ch;
      continue;
    }
    if (!state.inAnyQuote && (prevChar === " " || prevChar === "\t")) {
      if (ch === "'" || ch === '"') {
        const quoteChar = ch;
        let j = i + 1;
        let inside = "";
        while (j < command.length && command[j] !== quoteChar) {
          inside += command[j];
          j += 1;
        }
        if (/^-+[a-zA-Z0-9$\u0060]/.test(inside)) {
          return finding(
            "SHELL_EVASION_OBFUSCATED_FLAGS",
            "HIGH",
            "Command contains quoted flag name (potential obfuscation)",
            command,
            {
              riskType: "obfuscated_flags",
              matched: command.slice(i, j + 1),
            },
          );
        }
      }
    }
    state.feed(ch);
    prevChar = ch;
  }
  return null;
}

function checkBackslashEscapedWhitespace(command: string): GuardFinding | null {
  const state = new QuoteState();
  for (let i = 0; i < command.length; i++) {
    const ch = command[i] as string;
    if (state.escaped) {
      if (!state.inDouble && (ch === " " || ch === "\t")) {
        return finding(
          "SHELL_EVASION_BACKSLASH_WHITESPACE",
          "HIGH",
          "Command contains backslash-escaped whitespace that could alter command parsing",
          command,
          {
            riskType: "backslash_escaped_whitespace",
            matched: command.slice(Math.max(0, i - 1), i + 1),
          },
        );
      }
      state.feed(ch);
      continue;
    }
    state.feed(ch);
  }
  return null;
}

const FIND_EXEC_TERMINATOR_RE = /-(?:exec|execdir)\b[\s\S]*\{\}\s*\\;$/;

function checkBackslashEscapedOperators(command: string): GuardFinding | null {
  const state = new QuoteState();
  for (let i = 0; i < command.length; i++) {
    const ch = command[i] as string;
    if (state.escaped) {
      if (!state.inDouble && SHELL_OPERATORS.has(ch)) {
        if (ch === ";") {
          const prefix = command.slice(0, i + 1);
          if (FIND_EXEC_TERMINATOR_RE.test(prefix)) {
            state.feed(ch);
            continue;
          }
        }
        return finding(
          "SHELL_EVASION_BACKSLASH_OPERATOR",
          "HIGH",
          `Command contains backslash before shell operator (\\${ch}) which can hide command structure`,
          command,
          {
            riskType: "backslash_escaped_operators",
            matched: command.slice(Math.max(0, i - 1), i + 1),
          },
        );
      }
      state.feed(ch);
      continue;
    }
    state.feed(ch);
  }
  return null;
}

function looksLikeHeredoc(command: string): boolean {
  const openerRe = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/;
  const lines = command.split("\n");
  if (lines.length < 2) return false;
  for (let i = 0; i < lines.length; i++) {
    const m = openerRe.exec(lines[i] as string);
    if (!m) continue;
    const delim = m[2] as string;
    for (const nextLine of lines.slice(i + 1)) {
      if (nextLine.trim() === delim) return true;
    }
  }
  return false;
}

function checkNewlines(command: string): GuardFinding | null {
  if (looksLikeHeredoc(command)) return null;
  let state = new QuoteState();
  for (const ch of command) {
    if (state.escaped) {
      state.feed(ch);
      continue;
    }
    state.feed(ch);
    if (ch === "\r" && !state.inDouble) {
      return finding(
        "SHELL_EVASION_NEWLINE",
        "HIGH",
        "Command contains carriage return (\\r) which shell-quote and bash tokenize differently",
        command,
        { riskType: "newlines" },
      );
    }
  }
  state = new QuoteState();
  for (let i = 0; i < command.length; i++) {
    const ch = command[i] as string;
    if (state.escaped) {
      state.feed(ch);
      continue;
    }
    state.feed(ch);
    if ((ch === "\n" || ch === "\r") && !state.inAnyQuote) {
      const rest = command.slice(i + 1);
      if (rest.trim() !== "") {
        return finding(
          "SHELL_EVASION_NEWLINE",
          "HIGH",
          "Command contains newlines that could separate multiple commands",
          command,
          { riskType: "newlines" },
        );
      }
    }
  }
  return null;
}

function checkCommentQuoteDesync(command: string): GuardFinding | null {
  if (!command.includes("#")) return null;
  const state = new QuoteState();
  for (let i = 0; i < command.length; i++) {
    const ch = command[i] as string;
    if (state.escaped) {
      state.feed(ch);
      continue;
    }
    state.feed(ch);
    if (ch === "#" && !state.inAnyQuote) {
      const nl = command.indexOf("\n", i);
      const comment = command.slice(i + 1, nl === -1 ? undefined : nl);
      if (/['"]/.test(comment)) {
        return finding(
          "SHELL_EVASION_COMMENT_QUOTE_DESYNC",
          "HIGH",
          "Command contains quote characters inside a # comment which can desync quote tracking",
          command,
          {
            riskType: "comment_quote_desync",
            matched: command.slice(i, nl === -1 ? i + 40 : nl),
          },
        );
      }
      if (nl === -1) break;
    }
  }
  return null;
}

function checkQuotedNewline(command: string): GuardFinding | null {
  if (!command.includes("\n") || !command.includes("#")) return null;
  const state = new QuoteState();
  for (let i = 0; i < command.length; i++) {
    const ch = command[i] as string;
    if (state.escaped) {
      state.feed(ch);
      continue;
    }
    state.feed(ch);
    if (ch === "\n" && state.inAnyQuote) {
      const lineStart = i + 1;
      const nl = command.indexOf("\n", lineStart);
      const lineEnd = nl === -1 ? command.length : nl;
      const nextLine = command.slice(lineStart, lineEnd);
      if (nextLine.trim().startsWith("#")) {
        return finding(
          "SHELL_EVASION_QUOTED_NEWLINE",
          "HIGH",
          "Command contains a quoted newline followed by a #-prefixed line, which can hide arguments from line-based permission checks",
          command,
          {
            riskType: "quoted_newline",
            matched: command.slice(
              Math.max(0, i - 10),
              Math.min(command.length, lineEnd + 10),
            ),
          },
        );
      }
    }
  }
  return null;
}

type ShellCheckFn = (command: string) => GuardFinding | null;

const CHECKS: Array<[string, ShellCheckFn]> = [
  [
    "command_substitution",
    (c) => checkCommandSubstitution(c, extractOutsideSingleQuotes(c)),
  ],
  ["obfuscated_flags", checkObfuscatedFlags],
  ["backslash_escaped_whitespace", checkBackslashEscapedWhitespace],
  ["backslash_escaped_operators", checkBackslashEscapedOperators],
  ["newlines", checkNewlines],
  ["comment_quote_desync", checkCommentQuoteDesync],
  ["quoted_newline", checkQuotedNewline],
];
const CHECK_NAMES = new Set(CHECKS.map(([n]) => n));

function loadCheckEnabledMap(
  ctx?: GuardianContext | null,
): Record<string, boolean> {
  const raw = guardianConfig(ctx)?.toolGuard?.shell_evasion_checks;
  if (!raw || typeof raw !== "object") return {};
  const enabled: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (CHECK_NAMES.has(key) && typeof value === "boolean")
      enabled[key] = value;
  }
  return enabled;
}

export class ShellEvasionGuardian {
  readonly name = "shell_evasion_guardian";
  readonly alwaysRun = false;
  private checkEnabled: Record<string, boolean>;
  private readonly ctx: GuardianContext | null;
  constructor(ctx?: GuardianContext | null) {
    this.ctx = ctx ?? null;
    this.checkEnabled = loadCheckEnabledMap(ctx);
  }
  reload(): void {
    this.checkEnabled = loadCheckEnabledMap(this.ctx);
  }
  guard(toolName: string, params: Record<string, unknown>): GuardFinding[] {
    if (toolName !== "execute_shell_command") return [];
    const command = params["command"];
    if (typeof command !== "string" || command.trim() === "") return [];
    const findings: GuardFinding[] = [];
    for (const [checkName, check] of CHECKS) {
      if (!this.checkEnabled[checkName]) continue;
      try {
        const result = check(command);
        if (result !== null) findings.push(result);
      } catch (exc) {
        console.warn(
          `ShellEvasionGuardian check failed: ${checkName}: ${exc instanceof Error ? exc.message : String(exc)}`,
        );
        continue;
      }
    }
    return findings;
  }
}
