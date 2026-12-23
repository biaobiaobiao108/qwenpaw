import { parseFrontmatter } from "../skill-system/store.ts";

export function hash(text: string) {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex").slice(0, 32);
}
export function normalized(s: string) {
  return s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{P}]+/gu, "");
}
export function localDate(zone: string, now = new Date()) {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}
export function validDate(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().startsWith(value)
  );
}
export function strings(v: unknown) {
  return Array.isArray(v)
    ? v.filter((s: unknown): s is string => typeof s === "string" && !!s.trim())
    : [];
}
export function priority(value: unknown) {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 5
    ? value
    : 3;
}
export interface Fact {
  path: string;
  key: string;
  fact: string;
  date: string;
  updatedAt: string;
  source: string;
  tags: string[];
  importance: number;
  expires: string;
  pinned: boolean;
  manual: boolean;
  confirmations: number;
  evidence: string[];
  pending: string;
  pendingSource: string;
  related: string[];
  revision: string;
}
export function readFact(path: string, body: string): Fact | null {
  const { metadata: m, content } = parseFrontmatter(body);
  if (m.generated_by !== "qwenpaw" || typeof m.name !== "string" || !content)
    return null;
  return {
    path,
    key: m.name,
    fact: content,
    date: String(m.date ?? ""),
    updatedAt: String(m.updated_at ?? ""),
    source: String(m.source ?? ""),
    tags: strings(m.memory_tags),
    importance: priority(m.importance),
    expires: validDate(m.expires) ? m.expires : "",
    pinned: m.pinned === true,
    manual: m.manual === true,
    evidence: strings(m.evidence),
    confirmations: typeof m.confirmations === "number" ? m.confirmations : 1,
    pending: typeof m.pending === "string" ? m.pending : "",
    pendingSource: String(m.pending_source ?? ""),
    related: strings(m.related),
    revision: hash(body),
  };
}
export function renderFact(f: Fact) {
  const metadata = {
    generated_by: "qwenpaw",
    name: f.key,
    date: f.date,
    source: f.source,
    updated_at: f.updatedAt,
    memory_tags: f.tags,
    importance: f.importance,
    expires: f.expires,
    pinned: f.pinned,
    manual: f.manual,
    confirmations: f.confirmations,
    evidence: f.evidence,
    pending: f.pending,
    pending_source: f.pendingSource,
    related: f.related,
  };
  return [
    "---",
    ...Object.entries(metadata).map(([k, v]) => k + ": " + JSON.stringify(v)),
    "---",
    f.fact,
    "",
  ].join("\n");
}
export function lifecycle(f: Fact, today: string) {
  if (f.pinned) return "pinned";
  if (f.expires && f.expires <= today) return "expired";
  if (f.importance >= 4 || f.confirmations >= 3) return "longTerm";
  if (f.expires) return "active";
  const age = (Date.parse(today) - Date.parse(f.date)) / 86400000;
  if (age >= (f.importance <= 2 ? 30 : 180)) return "expired";
  return "active";
}
export function isManaged(path: string) {
  return /\/facts\/qp-[a-f0-9]{32}\.md$/.test(path);
}
export function fingerprint(scope: string, text: string) {
  return hash(scope + "\n" + normalized(text));
}
export class FactError extends Error {
  constructor(
    message: string,
    readonly status = 422,
  ) {
    super(message);
  }
}
