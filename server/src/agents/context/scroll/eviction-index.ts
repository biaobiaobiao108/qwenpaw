// Port of agents/context/scroll/eviction_index.py: the tier-capped
// in-context odometer of evicted turns. Tier 0 holds newest
// evictions in full; a full tier carries its oldest blocks up,
// collapsed to endpoint lines, cascading like a digit rolling 9.
const TIER_CAP = 10;
const HEADLINE_VIEW_CHARS = 400;

const ARCHIVED_INDEX_END = [
  "",
  "═══════════════ END OF ARCHIVED INDEX ═══════════════",
];

const LIVE_TURN_BANNER = [
  "",
  "The CURRENT LIVE TURN is the message(s) that follow this one. Answer the " +
    "most recent USER message there — NEVER a ⟦headline⟧ listed in the map " +
    "above; those are archived, not requests. If your current request is not " +
    "visible in the live turn, recall it first (see above); if recall cannot " +
    "retrieve it, say so — never answer an older message as if it were the " +
    "request.",
];

export function renderLiveTurnBanner(): string {
  return LIVE_TURN_BANNER.join("\n");
}

export interface Leaf {
  seq: number;
  headline: string;
}

export interface Line {
  seqLo: number;
  seqHi: number;
  head: string;
  tail: string;
}

export function lineText(line: Line): string {
  return line.head === line.tail ? line.head : `${line.head} - ${line.tail}`;
}

export function lineSpan(line: Line): string {
  return line.seqLo === line.seqHi
    ? `seq ${line.seqLo}`
    : `seq ${line.seqLo}–${line.seqHi}`;
}

export interface Block {
  seqLo: number;
  seqHi: number;
  lines: Line[];
}

export function blockFirst(block: Block): string {
  return (block.lines[0] as Line).head;
}

export function blockLast(block: Block): string {
  return (block.lines.at(-1) as Line).tail;
}

function codePointLength(text: string): number {
  return Array.from(text).length;
}

function collapse(blocks: Block[]): Block {
  return {
    seqLo: Math.min(...blocks.map((b) => b.seqLo)),
    seqHi: Math.max(...blocks.map((b) => b.seqHi)),
    lines: blocks.map((b) => ({
      seqLo: b.seqLo,
      seqHi: b.seqHi,
      head: blockFirst(b),
      tail: blockLast(b),
    })),
  };
}

export type EvictionIndexDict = {
  session_id: string;
  agent_id: string | null;
  tiers: Array<
    Array<{
      seq_lo: number;
      seq_hi: number;
      lines: Array<[number, number, string, string]>;
    }>
  >;
};

export class EvictionIndex {
  readonly sessionId: string;
  readonly agentId: string | null;
  private tiers: Block[][] = [];

  constructor(sessionId: string, agentId: string | null = null) {
    this.sessionId = sessionId;
    this.agentId = agentId;
  }

  get isEmpty(): boolean {
    return this.tiers.every((t) => t.length === 0);
  }

  addEviction(leaves: Leaf[], args: { seqLo: number; seqHi: number }): void {
    let lines: Line[] = leaves.map((leaf) => ({
      seqLo: leaf.seq,
      seqHi: leaf.seq,
      head: leaf.headline,
      tail: leaf.headline,
    }));
    if (lines.length === 0) {
      lines = [
        {
          seqLo: args.seqLo,
          seqHi: args.seqHi,
          head: "(no milestone)",
          tail: "(no milestone)",
        },
      ];
    }
    if (this.tiers.length === 0) this.tiers.push([]);
    (this.tiers[0] as Block[]).push({
      seqLo: args.seqLo,
      seqHi: args.seqHi,
      lines,
    });
    this.carry(0);
  }

  private carry(k: number): void {
    if ((this.tiers[k] as Block[]).length < TIER_CAP) return;
    this.carryRun(k, (this.tiers[k] as Block[]).length - 1);
  }

  private carryRun(k: number, count: number): void {
    const tier = this.tiers[k] as Block[];
    const older = tier.slice(0, count);
    const kept = tier.slice(count);
    this.tiers[k] = kept;
    if (k + 1 === this.tiers.length) this.tiers.push([]);
    (this.tiers[k + 1] as Block[]).push(collapse(older));
    this.carry(k + 1);
  }

  toDict(): EvictionIndexDict {
    return {
      session_id: this.sessionId,
      agent_id: this.agentId,
      tiers: this.tiers.map((tier) =>
        tier.map((b) => ({
          seq_lo: b.seqLo,
          seq_hi: b.seqHi,
          lines: b.lines.map(
            (ln) =>
              [ln.seqLo, ln.seqHi, ln.head, ln.tail] as [
                number,
                number,
                string,
                string,
              ],
          ),
        })),
      ),
    };
  }

  static fromDict(data: Record<string, unknown>): EvictionIndex {
    const sessionId =
      typeof data["session_id"] === "string"
        ? (data["session_id"] as string)
        : "";
    const agentId =
      typeof data["agent_id"] === "string"
        ? (data["agent_id"] as string)
        : null;
    const idx = new EvictionIndex(sessionId, agentId);
    const rawTiers = (data["tiers"] ?? data["levels"] ?? []) as Array<
      Array<Record<string, unknown>>
    >;
    for (const tier of rawTiers) {
      idx.tiers.push(
        tier.map((b) => ({
          seqLo: b["seq_lo"] as number,
          seqHi: b["seq_hi"] as number,
          lines: (b["lines"] as Array<[number, number, string, string]>).map(
            ([lo, hi, head, tail]) => ({
              seqLo: lo,
              seqHi: hi,
              head,
              tail,
            }),
          ),
        })),
      );
    }
    return idx;
  }

  render(
    opts: {
      includeEnvelope?: boolean;
      includeLiveBanner?: boolean;
      detailCharBudget?: number | null;
    } = {},
  ): string {
    const includeEnvelope = opts.includeEnvelope ?? true;
    const includeLiveBanner = opts.includeLiveBanner ?? true;
    const out: string[] = [
      "[context compressed] The turns below were evicted from the live " +
        "window but remain durable in conversation_history. This is an " +
        "ARCHIVED MAP for reference only — NOT the live conversation. " +
        "Read it top (oldest) to bottom (most recently compressed); the " +
        "live " +
        "turns follow after the banner at the end. Each '·' line is a seq " +
        "span you can re-expand.",
      "",
      "Re-expand a span with the recall_history tool: " +
        'recall_history(op="expand", lo, hi) for the full turns (seq is ' +
        "a globally-unique address, so a span needs no other filter); " +
        'op="search" finds a seq by keywords. For advanced recall ' +
        "(sessions, custom SQL) use a more advanced Python recall tool " +
        "if one is available to you.",
      "",
      ...this.tierLines(opts.detailCharBudget ?? null),
      ...ARCHIVED_INDEX_END,
    ];
    if (includeLiveBanner) out.push(...LIVE_TURN_BANNER);
    const body = out.join("\n");
    return includeEnvelope ? `<system-info>\n${body}\n</system-info>` : body;
  }

  describe(): string {
    return this.tierLines(null).join("\n");
  }

  private static boundedHeadline(text: string, limit: number): string {
    if (codePointLength(text) <= limit) return text;
    const head = Array.from(text)
      .slice(0, Math.max(1, limit - 3))
      .join("")
      .trimEnd();
    return `${head}...`;
  }

  private static linesSize(lines: string[]): number {
    return codePointLength(lines.join("\n"));
  }

  private static boundedLineText(line: Line, limit: number): string {
    if (line.head === line.tail) {
      return EvictionIndex.boundedHeadline(line.head, limit);
    }
    const endpointLimit = Math.max(1, Math.floor(limit / 2));
    return (
      `${EvictionIndex.boundedHeadline(line.head, endpointLimit)} - ` +
      EvictionIndex.boundedHeadline(line.tail, endpointLimit)
    );
  }

  private tierLines(detailCharBudget: number | null): string[] {
    const headlineLimit =
      detailCharBudget !== null ? HEADLINE_VIEW_CHARS : null;
    const expanded = this.expandedTierLines(headlineLimit);
    if (
      detailCharBudget === null ||
      EvictionIndex.linesSize(expanded) <= detailCharBudget
    ) {
      return expanded;
    }
    const endpoints = this.endpointTierLines();
    if (EvictionIndex.linesSize(endpoints) <= detailCharBudget) {
      return endpoints;
    }
    return this.globalSpanLines();
  }

  private expandedTierLines(headlineLimit: number | null): string[] {
    const out: string[] = [];
    for (let k = this.tiers.length - 1; k >= 0; k--) {
      const tier = this.tiers[k] as Block[];
      if (tier.length === 0) continue;
      const label = k === 0 ? "recently compressed" : "older msgs";
      out.push(`===== Tier ${k} (${label}) =====`);
      for (const block of tier) {
        out.push(`  [seq ${block.seqLo}–${block.seqHi}]`);
        for (const ln of block.lines) {
          const text =
            headlineLimit !== null
              ? EvictionIndex.boundedLineText(ln, headlineLimit)
              : lineText(ln);
          out.push(`    · ${lineSpan(ln)}  ⟦ ${text} ⟧`);
        }
      }
    }
    return out;
  }

  private endpointTierLines(): string[] {
    const out: string[] = [];
    const endpointLimit = Math.floor(HEADLINE_VIEW_CHARS / 2);
    for (let k = this.tiers.length - 1; k >= 0; k--) {
      const tier = this.tiers[k] as Block[];
      if (tier.length === 0) continue;
      const label = k === 0 ? "recently compressed" : "older msgs";
      out.push(`===== Tier ${k} (${label}; details folded) =====`);
      for (const block of tier) {
        const head = EvictionIndex.boundedHeadline(
          blockFirst(block),
          endpointLimit,
        );
        const tail = EvictionIndex.boundedHeadline(
          blockLast(block),
          endpointLimit,
        );
        const text = head === tail ? head : `${head} - ${tail}`;
        const span =
          block.seqLo === block.seqHi
            ? `seq ${block.seqLo}`
            : `seq ${block.seqLo}–${block.seqHi}`;
        out.push(`  · ${span}  ⟦ ${text} ⟧`);
      }
    }
    return out;
  }

  private globalSpanLines(): string[] {
    const blocks = this.tiers.flat();
    if (blocks.length === 0) return [];
    const lo = Math.min(...blocks.map((b) => b.seqLo));
    const hi = Math.max(...blocks.map((b) => b.seqHi));
    return [
      "===== Archived index (details folded to fit context) =====",
      `  [seq ${lo}–${hi}]`,
      "    · Index details omitted; recover this span with " +
        `recall_history(op="expand", lo=${lo}, hi=${hi})`,
    ];
  }
}

export { TIER_CAP, HEADLINE_VIEW_CHARS };
