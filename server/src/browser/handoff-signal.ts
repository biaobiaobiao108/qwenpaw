// Port of browser/handoff_signal.py: process-local browser
// handoff signals consumed by the loop gates. The pending entry
// is set by the browser tool on a handoff outcome and taken by
// checkPendingGates through its takeBrowserHandoff seam.

const pending = new Map<string, { reason?: string; instructions?: string }>();

export function setPending(
  sessionId: string,
  info: { reason?: string; instructions?: string },
): void {
  pending.set(sessionId, info);
}

export function takePending(
  sessionId: string,
): { reason?: string; instructions?: string } | null {
  const info = pending.get(sessionId) ?? null;
  pending.delete(sessionId);
  return info;
}

export function hasPending(sessionId: string): boolean {
  return pending.has(sessionId);
}
