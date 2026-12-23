// Lifetime-scoped per-session token counters. recordSessionTokens
// must be called for every model response before transport
// consumes usage.
const counters = new Map<string, { tokens: number }>();

export interface TokenCounter {
  tokens: number;
}

export function trackSessionTokens(sessionId: string): TokenCounter {
  const counter: TokenCounter = { tokens: 0 };
  counters.set(sessionId, counter);
  return counter;
}

export function recordSessionTokens(sessionId: string, tokens: number): void {
  const counter = counters.get(sessionId);
  if (counter !== undefined) counter.tokens += tokens;
}
