import { request } from "../request";
type Source = { id: string; name: string } | null;
export interface MemoryFact {
  id: string;
  key: string;
  fact: string;
  date: string;
  revision: string;
  source: Source;
  channel: boolean;
  tags: string[];
  importance: number;
  expires: string;
  pinned: boolean;
  manual: boolean;
  review: boolean;
  confirmations: number;
  status: "active" | "expired" | "longTerm" | "pinned";
  pending: string;
  pendingSource: Source;
  related: string[];
  recalls: {
    at: string;
    source: Source;
    reason: string;
    score: number;
    turn: string;
  }[];
}
export type Change =
  | { action: "forget" | "keep" | "accept" }
  | ({ action: "edit" } & Pick<
      MemoryFact,
      "fact" | "importance" | "pinned" | "expires"
    >);
const path = (agent: string) =>
  `/agents/${encodeURIComponent(agent)}/memory/facts`;
export const memoryFacts = {
  list: (agent: string, signal: AbortSignal) =>
    request<MemoryFact[]>(path(agent), { signal }),
  change: (agent: string, item: MemoryFact, change: Change) =>
    request<MemoryFact[]>(path(agent), {
      method: "POST",
      body: JSON.stringify({ id: item.id, revision: item.revision, ...change }),
    }),
};

export interface Retention {
  enabled: boolean;
  graceDays: number;
  journalDays: number;
  digestDays: number;
  reviewDays: number;
  warningMiB: number;
}
export interface StorageStats {
  policy: Retention;
  bytes: number;
  warning: boolean;
  expired: number;
  total: number;
  reviewed: string;
  review: number;
  token: string;
  count: number;
  reclaim: number;
  removed: number;
}
export function memoryStorage(
  agent: string,
  update?:
    ({ action: "save" } & Retention) | { action: "clean"; token: string },
  signal?: AbortSignal,
) {
  return request<StorageStats>(
    "/agents/" + encodeURIComponent(agent) + "/memory/storage",
    update ? { method: "POST", body: JSON.stringify(update) } : { signal },
  );
}
