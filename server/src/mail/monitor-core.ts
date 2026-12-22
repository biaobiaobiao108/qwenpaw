// Pure-logic port of the helper layer of app/mail/monitor.py:
// idle timeouts, authenticated-sender resolution, push rules,
// wake prompt/trace building, and body preview extraction.
// Header parsing reuses the qwenpawmail-mcp package (same wire
// behavior as Python email/lib for the fields used here).
import { parseMessage, decodeMimeHeader } from "qwenpawmail-mcp/src/mime.ts";
import {
  ENTERPRISE_PROVIDERS,
  PROVIDERS,
  type ProviderCapabilities,
} from "qwenpawmail-mcp/src/providers.ts";
import { validateAclAddress } from "./mail-access-control-store.ts";
import { WAKE_PROMPT_TEMPLATE } from "./wake-prompt.ts";

export const BODY_PREVIEW_MAX_CHARS = 2000;
export const BODY_FETCH_MAX_BYTES = 64 * 1024;
export const WAKE_BODY_MAX_CHARS = 500;
export const TRACE_SUMMARY_MAX_CHARS = 200;
export const TRACE_MAX_ENTRIES = 50;
export const MAIL_SOURCE_ID = "_mail_monitor";

export interface PushRule {
  field: string;
  contains: string;
  action: string;
  param: string;
}

export interface PushConfig {
  mode: string;
  rules: PushRule[];
  pollIntervalSeconds: number;
  accessControlEnabled: boolean;
}

export function parsePushConfig(raw: unknown): PushConfig {
  const rec =
    typeof raw === "object" && raw !== null
      ? (raw as Record<string, unknown>)
      : {};
  const rulesRaw = Array.isArray(rec["rules"]) ? rec["rules"] : [];
  const rules: PushRule[] = [];
  for (const r of rulesRaw) {
    if (typeof r !== "object" || r === null) continue;
    const rule = r as Record<string, unknown>;
    rules.push({
      field: typeof rule["field"] === "string" ? rule["field"] : "from",
      contains: typeof rule["contains"] === "string" ? rule["contains"] : "",
      action: typeof rule["action"] === "string" ? rule["action"] : "notify",
      param: typeof rule["param"] === "string" ? rule["param"] : "",
    });
  }
  return {
    mode: typeof rec["mode"] === "string" ? rec["mode"] : "off",
    rules,
    pollIntervalSeconds:
      typeof rec["poll_interval_seconds"] === "number"
        ? rec["poll_interval_seconds"]
        : 120,
    accessControlEnabled: rec["access_control_enabled"] === true,
  };
}

export interface MailCredential {
  name: string;
  domain: string;
  provider: string;
  authCode: string;
}

export const NETEASE_DOMAINS = new Set([
  "163.com",
  "126.com",
  "yeah.net",
  "qiye.163.com",
]);
export const NETEASE_PROVIDERS = new Set(["netease_qiye"]);

const IDLE_TIMEOUT_SECONDS = 25 * 60;
const IDLE_TIMEOUT_BY_DOMAIN: Record<string, number> = {
  "qq.com": 2 * 60,
  "foxmail.com": 2 * 60,
  "exmail.qq.com": 2 * 60,
};
const IDLE_TIMEOUT_BY_PROVIDER: Record<string, number> = {
  tencent_exmail: 2 * 60,
};

export function resolveIdleTimeout(domain: string, provider = ""): number {
  const providerKey = provider.trim().toLowerCase();
  if (providerKey in IDLE_TIMEOUT_BY_PROVIDER) {
    return IDLE_TIMEOUT_BY_PROVIDER[providerKey]!;
  }
  const key = domain.trim().toLowerCase();
  return IDLE_TIMEOUT_BY_DOMAIN[key] ?? IDLE_TIMEOUT_SECONDS;
}

export function resolveImapHost(domain: string, provider = ""): string | null {
  const providerKey = provider.trim().toLowerCase();
  const profile = providerKey
    ? ENTERPRISE_PROVIDERS[providerKey]
    : PROVIDERS[domain.trim().toLowerCase()];
  return profile?.imapHost ?? null;
}

export function mailLoginAddress(name: string, domain: string): string {
  if (name.includes("@")) return name;
  return `${name}@${domain}`;
}

const AUTH_SERVICE_SUFFIXES_BY_IMAP_HOST: Record<string, string[]> = {
  "imap.163.com": ["163.com"],
  "imap.126.com": ["126.com", "163.com"],
  "imap.yeah.net": ["yeah.net", "163.com"],
  "imap.qq.com": ["qq.com"],
  "imap.sina.com": ["sina.com"],
  "imap.sina.cn": ["sina.cn", "sina.com"],
  "imap.aliyun.com": ["aliyun.com"],
  "imap.gmail.com": ["google.com", "gmail.com"],
  "imap.exmail.qq.com": ["qq.com"],
  "imap.qiye.aliyun.com": ["aliyun.com"],
  "imap.qiye.163.com": ["163.com"],
};

export function parseAclAddress(value: string): string {
  const lt = value.lastIndexOf("<");
  const gt = value.indexOf(">", lt + 1);
  let address: string;
  if (lt >= 0 && gt > lt) address = value.slice(lt + 1, gt);
  else {
    const at = value.indexOf("@");
    if (at >= 0) {
      const start =
        Math.max(
          value.lastIndexOf(" ", at),
          value.lastIndexOf("<", at),
          value.lastIndexOf("(", at),
        ) + 1;
      const rel = value.slice(at).search(/[\s>)]/);
      const end = rel === -1 ? -1 : at + rel;
      address = value.slice(start, end === -1 ? undefined : end);
    } else {
      address = value;
    }
  }
  address = address.trim().toLowerCase();
  try {
    validateAclAddress(address);
  } catch {
    return "";
  }
  return address;
}

function domainMatches(value: string, expected: string): boolean {
  const left = value
    .toLowerCase()
    .trim()
    .replace(/^\.+|\.+$/g, "");
  const right = expected
    .toLowerCase()
    .trim()
    .replace(/^\.+|\.+$/g, "");
  return Boolean(
    left &&
    right &&
    (left === right ||
      left.endsWith(`.${right}`) ||
      right.endsWith(`.${left}`)),
  );
}

function resultParameter(value: string, name: string): string {
  const match = new RegExp(
    `(?:^|[;\\s])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*=\\s*([^;]+)`,
    "i",
  ).exec(value);
  return match ? match[1]!.trim() : "";
}

function resultAddress(value: string, ...names: string[]): string {
  for (const name of names) {
    const raw = resultParameter(value, name).replace(/\r?\n[ \t]+/g, "");
    const address = parseAclAddress(raw);
    if (address) return address;
    const match = /[^\s<>;]+@[^\s<>;]+/.exec(raw);
    if (match) {
      const found = parseAclAddress(match[0]);
      if (found) return found;
    }
  }
  return "";
}

function resultDomain(value: string, ...names: string[]): string {
  for (const name of names) {
    let raw = resultParameter(value, name)
      .replace(/\r?\n[ \t]+/g, "")
      .replace(/^["<> ]+|["<> ]+$/g, "");
    if (!raw) continue;
    const address = parseAclAddress(raw);
    if (address) return address.slice(address.lastIndexOf("@") + 1);
    if (raw.includes("@")) raw = raw.slice(raw.lastIndexOf("@") + 1);
    const domain = (raw.split(/\s+/)[0] ?? "").replace(
      /^["<>., ]+|["<>., ]+$/g,
      "",
    );
    if (domain && /^[a-zA-Z0-9.-]+$/.test(domain)) return domain.toLowerCase();
  }
  return "";
}

function receivedBy(value: string): string {
  const match = /\bby\s+([^\s;()]+)/i.exec(value || "");
  return match ? match[1]!.toLowerCase().replace(/\.+$/, "") : "";
}

function receivedTransactionId(value: string): string {
  const match = /\bwith\s+\S+\s+id\s+([^\s;]+)/i.exec(value || "");
  return match ? match[1]! : "";
}

function trustedAuthserv(
  value: string,
  trustedSuffixes: string[],
  receivedByValue: string,
  allowExactAuthserv: boolean,
): boolean {
  const authservId = value.split(";")[0]!.trim().split(/\s+/)[0] ?? "";
  if (!authservId || !receivedByValue) return false;
  const domain = authservId.toLowerCase().replace(/^\.+|\.+$/g, "");
  if (allowExactAuthserv && domain === receivedByValue) return true;
  return trustedSuffixes.some(
    (suffix) =>
      domainMatches(domain, suffix) && domainMatches(receivedByValue, suffix),
  );
}

function senderFromAuthHeaders(args: {
  sender: string;
  authenticationResults: string[];
  receivedSpf: string[];
  trustedSuffixes: string[];
  receivedBy: string;
  allowExactAuthserv?: boolean;
}): string {
  const claimed = parseAclAddress(args.sender);
  const claimedDomain = claimed
    ? claimed.slice(claimed.lastIndexOf("@") + 1)
    : "";
  for (const result of args.authenticationResults) {
    if (
      !trustedAuthserv(
        result,
        args.trustedSuffixes,
        args.receivedBy,
        args.allowExactAuthserv ?? false,
      )
    ) {
      continue;
    }
    if (/\bdmarc\s*=\s*pass\b/i.test(result)) {
      const domain = resultDomain(result, "header.from");
      if (claimed && domainMatches(claimedDomain, domain)) return claimed;
    }
    if (/\bdkim\s*=\s*pass\b/i.test(result)) {
      const domain = resultDomain(result, "header.d", "header.i");
      if (claimed && domainMatches(claimedDomain, domain)) return claimed;
    }
    if (/\bspf\s*=\s*pass\b/i.test(result)) {
      const authenticated = resultAddress(
        result,
        "smtp.mailfrom",
        "smtp.mail",
        "envelope-from",
      );
      if (authenticated) return authenticated;
    }
  }
  for (const result of args.receivedSpf) {
    if (!/^\s*pass(?:\s|\()/i.test(result)) continue;
    const receiver = resultDomain(result, "receiver");
    if (
      !args.trustedSuffixes.some(
        (suffix) =>
          domainMatches(receiver, suffix) &&
          domainMatches(args.receivedBy, suffix),
      )
    ) {
      continue;
    }
    const authenticated = resultAddress(result, "envelope-from", "sender");
    if (authenticated) return authenticated;
  }
  return "";
}

function qqInternalSender(args: {
  sender: string;
  messageId: string;
  xQqMid: string;
  imapHost: string;
  hasAuthenticationHeaders: boolean;
}): string {
  if (args.imapHost !== "imap.qq.com" || args.hasAuthenticationHeaders) {
    return "";
  }
  const claimed = parseAclAddress(args.sender);
  const claimedDomain = claimed
    ? claimed.slice(claimed.lastIndexOf("@") + 1)
    : "";
  const messageIdentity = parseAclAddress(args.messageId);
  const messageDomain = messageIdentity
    ? messageIdentity.slice(messageIdentity.lastIndexOf("@") + 1)
    : "";
  const qqMid = (args.xQqMid || "").trim().toLowerCase();
  const validQqMid = /^(?:xmap[a-z]{2}\d+-\d|xmsmtpt)[a-z0-9]{15,80}$/.test(
    qqMid,
  );
  if (
    (claimedDomain === "qq.com" || claimedDomain === "foxmail.com") &&
    messageDomain === "qq.com" &&
    validQqMid
  ) {
    return claimed;
  }
  return "";
}

export interface EnvelopeHeaders {
  get(name: string): string;
  getAll(name: string): string[];
}

export function headersFromRaw(raw: Buffer): EnvelopeHeaders {
  // Python email.message_from_bytes keeps folded continuation lines
  // (CRLF + WSP) inside the raw header value; the auth-result
  // parsers below strip them. The mail package's parseHeaders joins
  // continuations with a plain space, which breaks wrapped addresses
  // (smtp.mail=alice-\r\n\ttest@…), so parse the header block here.
  const text = raw.toString("utf8");
  const headerEnd = text.indexOf("\r\n\r\n");
  const block =
    headerEnd >= 0
      ? text.slice(0, headerEnd)
      : text.slice(
          0,
          text.indexOf("\n\n") >= 0 ? text.indexOf("\n\n") : text.length,
        );
  const map = new Map<string, string[]>();
  let currentName: string | null = null;
  for (const line of block.split(/\r\n|\n/)) {
    if (/^[ \t]/.test(line) && currentName !== null) {
      const values = map.get(currentName)!;
      values[values.length - 1] = `${values[values.length - 1]}\r\n${line}`;
      continue;
    }
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    currentName = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    const existing = map.get(currentName);
    if (existing) existing.push(value);
    else map.set(currentName, [value]);
  }
  const getAll = (name: string): string[] =>
    (map.get(name.toLowerCase()) ?? []).map((v) => decodeMimeHeader(v));
  return {
    get: (name) => getAll(name)[0] ?? "",
    getAll,
  };
}

export function authenticatedSenderFromHeaders(args: {
  headers: EnvelopeHeaders;
  sender: string;
  imapHost: string;
  domain: string;
  provider: string;
}): string {
  const authenticationResults = args.headers.getAll("Authentication-Results");
  let receivedSpf = args.headers.getAll("Received-SPF");
  const receivedHeaders = args.headers.getAll("Received");
  const topReceived = receivedHeaders[0] ?? "";
  let receivedByValue = receivedBy(topReceived);
  let trustedSuffixes = AUTH_SERVICE_SUFFIXES_BY_IMAP_HOST[args.imapHost] ?? [];
  let allowExactAuthserv = false;
  let authResults = authenticationResults;
  if (
    NETEASE_DOMAINS.has(args.domain) ||
    NETEASE_PROVIDERS.has(args.provider)
  ) {
    const transactionId = receivedTransactionId(topReceived);
    const coremailIds = args.headers.getAll("X-CM-TRANSID");
    const coremailTransactionId = coremailIds[coremailIds.length - 1] ?? "";
    if (!transactionId || transactionId !== coremailTransactionId) {
      receivedByValue = "";
      trustedSuffixes = [];
    } else if (authenticationResults.length > 0) {
      authResults = authenticationResults.slice(-1);
      allowExactAuthserv = true;
    }
  } else {
    authResults = authenticationResults.slice(0, 1);
    receivedSpf = receivedSpf.slice(0, 1);
  }
  let authenticated = senderFromAuthHeaders({
    sender: args.sender,
    authenticationResults: authResults,
    receivedSpf,
    trustedSuffixes,
    receivedBy: receivedByValue,
    allowExactAuthserv,
  });
  if (!authenticated && !args.headers.get("Return-Path")) {
    authenticated = qqInternalSender({
      sender: args.sender,
      messageId: args.headers.get("Message-ID"),
      xQqMid: args.headers.get("X-QQ-MID"),
      imapHost: args.imapHost,
      hasAuthenticationHeaders:
        authResults.length > 0 || receivedSpf.length > 0,
    });
  }
  return authenticated;
}

export function resolveAclSender(
  sender: string,
  authenticatedSender: string,
): { senderEmail: string; transportBacked: boolean } {
  const claimed = parseAclAddress(sender);
  const authenticated = parseAclAddress(authenticatedSender);
  if (!authenticated) return { senderEmail: claimed, transportBacked: false };
  return { senderEmail: authenticated, transportBacked: true };
}

export function ruleMatches(
  rule: PushRule,
  sender: string,
  subject: string,
  body = "",
): boolean {
  const needle = (rule.contains || "").trim().toLowerCase();
  if (!needle) return false;
  const senderL = (sender || "").toLowerCase();
  const subjectL = (subject || "").toLowerCase();
  const bodyL = (body || "").toLowerCase();
  if (rule.field === "from") return senderL.includes(needle);
  if (rule.field === "subject" || rule.field === "content") {
    return subjectL.includes(needle) || bodyL.includes(needle);
  }
  return (
    subjectL.includes(needle) ||
    senderL.includes(needle) ||
    bodyL.includes(needle)
  );
}

export function matchRules(
  rules: PushRule[],
  sender: string,
  subject: string,
  body = "",
): PushRule[] {
  return rules.filter((rule) => ruleMatches(rule, sender, subject, body));
}

export function shouldWakeAgent(mode: string, matched: PushRule[]): boolean {
  if (mode === "agent_all") return true;
  if (mode === "rules_then_agent") {
    if (matched.some((rule) => rule.action === "wake_agent")) return true;
    return matched.length === 0;
  }
  return false;
}

export function stripHtml(markup: string): string {
  const text = markup
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<[^>]+>/g, " ");
  return unescapeHtml(text).replace(/\s+/g, " ").trim();
}

function unescapeHtml(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, n) =>
      String.fromCodePoint(Number.parseInt(n, 16)),
    )
    .replace(/&amp;/g, "&");
}

export function extractBodyPreview(
  raw: Buffer,
  limit = BODY_PREVIEW_MAX_CHARS,
): string {
  try {
    const parsed = parseMessage(raw);
    const plain = parsed.text.trim();
    const text = plain || (parsed.html ? stripHtml(parsed.html) : "");
    return text.slice(0, limit);
  } catch {
    return "";
  }
}

export function truncateText(text: string, limit: number): string {
  const stripped = (text || "").trim();
  return stripped.length <= limit ? stripped : stripped.slice(0, limit);
}

function toolInputSummary(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function toolResultText(block: Record<string, unknown>): string {
  const output = block["output"];
  const parts: string[] = [];
  if (Array.isArray(output)) {
    for (const item of output) {
      if (
        typeof item === "object" &&
        item !== null &&
        (item as Record<string, unknown>)["type"] === "text" &&
        typeof (item as Record<string, unknown>)["text"] === "string"
      ) {
        parts.push((item as Record<string, unknown>)["text"] as string);
      }
    }
  } else if (typeof output === "string") {
    parts.push(output);
  }
  return parts
    .map((p) => p.trim())
    .filter(Boolean)
    .join("\n")
    .trim();
}

export type WakeDeltaMessage = Record<string, unknown>;

export function finalTextFromDelta(delta: WakeDeltaMessage[]): string | null {
  for (let i = delta.length - 1; i >= 0; i--) {
    const msg = delta[i]!;
    if (msg["role"] !== "assistant") continue;
    const content = msg["content"];
    if (!Array.isArray(content)) continue;
    const parts = content
      .filter(
        (b): b is Record<string, unknown> =>
          typeof b === "object" &&
          b !== null &&
          (b as Record<string, unknown>)["type"] === "text" &&
          typeof (b as Record<string, unknown>)["text"] === "string" &&
          ((b as Record<string, unknown>)["text"] as string).trim() !== "",
      )
      .map((b) => (b["text"] as string).trim());
    if (parts.length > 0) return parts.join("\n");
  }
  for (let i = delta.length - 1; i >= 0; i--) {
    const msg = delta[i]!;
    const content = msg["content"];
    if (!Array.isArray(content)) continue;
    for (let j = content.length - 1; j >= 0; j--) {
      const block = content[j] as Record<string, unknown>;
      if (typeof block !== "object" || block === null) continue;
      if (block["type"] === "tool_result") {
        const text = toolResultText(block);
        if (text) return text;
      }
    }
  }
  return null;
}

export interface WakeTraceEntry {
  type: string;
  name?: string;
  summary: string;
}

export function buildWakeTrace(
  delta: WakeDeltaMessage[],
  maxEntries = TRACE_MAX_ENTRIES,
): WakeTraceEntry[] {
  const entries: WakeTraceEntry[] = [];
  const indexById = new Map<string, number>();
  let lastAnonIndex: number | null = null;
  const mergeResult = (index: number, snippet: string) => {
    const target = entries[index]!;
    target.summary = target.summary
      ? `${target.summary} => ${snippet}`
      : snippet;
  };
  for (const msg of delta) {
    const content = msg["content"];
    if (!Array.isArray(content)) continue;
    const role = msg["role"];
    for (const rawBlock of content) {
      if (typeof rawBlock !== "object" || rawBlock === null) continue;
      const block = rawBlock as Record<string, unknown>;
      const btype = block["type"];
      const full = entries.length >= maxEntries;
      if (btype === "tool_use" || btype === "tool_call") {
        if (full) continue;
        const entry: WakeTraceEntry = {
          type: "tool_call",
          summary: truncateText(
            toolInputSummary(block["input"]),
            TRACE_SUMMARY_MAX_CHARS,
          ),
        };
        if (typeof block["name"] === "string" && block["name"]) {
          entry.name = block["name"];
        }
        entries.push(entry);
        const blockId = block["id"];
        if (typeof blockId === "string" && blockId) {
          indexById.set(blockId, entries.length - 1);
        } else {
          lastAnonIndex = entries.length - 1;
        }
      } else if (btype === "tool_result") {
        const text = toolResultText(block);
        if (!text) continue;
        const snippet = truncateText(text, TRACE_SUMMARY_MAX_CHARS);
        const resultId = block["id"] ?? block["tool_use_id"];
        if (typeof resultId === "string" && indexById.has(resultId)) {
          mergeResult(indexById.get(resultId)!, snippet);
          indexById.delete(resultId);
        } else if (!resultId && lastAnonIndex !== null) {
          mergeResult(lastAnonIndex, snippet);
          lastAnonIndex = null;
        } else if (!full) {
          entries.push({ type: "text", summary: snippet });
        }
      } else if (btype === "text" && role !== "user") {
        if (full) continue;
        const text = block["text"];
        if (typeof text === "string" && text.trim()) {
          entries.push({
            type: "text",
            summary: truncateText(text, TRACE_SUMMARY_MAX_CHARS),
          });
        }
      }
    }
  }
  return entries;
}

export function buildWakePrompt(args: {
  sender: string;
  subject: string;
  date: string;
  uid: number;
  folder?: string;
  param?: string;
}): string {
  const values: Record<string, string> = {
    "{sender}": args.sender || "(unknown)",
    "{subject}": args.subject || "(no subject)",
    "{date}": args.date || "(unknown)",
    "{uid}": String(args.uid),
    "{folder}": args.folder ?? "INBOX",
  };
  const prompt = WAKE_PROMPT_TEMPLATE.replace(
    /\{(sender|subject|date|uid|folder)\}/g,
    (_m, key: string) => values[`{${key}}`] ?? "",
  );
  const param = (args.param ?? "").trim();
  return param ? `${prompt}\nAdditional rule instruction: ${param}.` : prompt;
}

export function replayUid(
  message: Record<string, unknown> | null | undefined,
): number {
  if (message === null || message === undefined) return 0;
  const raw = message["uid"];
  const n = typeof raw === "number" ? raw : Number(raw ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

export type { ProviderCapabilities };
