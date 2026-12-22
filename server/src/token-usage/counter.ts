// Port of token_usage/counter.py: lifetime-scoped per-session token
// counters. recordSessionTokens is called by the agent loop for
// every model response before transport consumes usage.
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

export function peekSessionTokens(sessionId: string): number {
  return counters.get(sessionId)?.tokens ?? 0;
}
