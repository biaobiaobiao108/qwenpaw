// Port of browser/sdk/contracts.py result shapes the model reads:
// Observation, CurrentSurface, PageRef, SessionStatus and the
// action evidence wrapper. Fields mirror the Python dataclasses;
// the observation text is the Playwright ariaSnapshot projection.

export type Coverage = "COMPLETE" | "PARTIAL" | "STALE" | "UNAVAILABLE";

export interface Observation {
  text: string;
  matchCount: number | null;
  coverage: Coverage;
  coverageNote: string;
  contextVersion: string;
}

export interface CurrentSurface {
  url: string;
  title: string;
  loadState: string;
}

export interface PageRef {
  id: string;
  url: string;
  title: string;
  active: boolean;
}

export interface SessionStatus {
  owner: { workspaceId: string; sessionId: string };
  variant: string;
  context: string;
  connected: boolean;
  identity: string;
}

export interface ActionResult {
  evidence: string;
}

/** Wrap one locator action outcome as the SDK evidence line. */
export function actionEvidence(evidence: string): ActionResult {
  return { evidence };
}

export const SNAPSHOT_CAVEAT =
  "Caveat: this snapshot captures the accessibility tree plus visible DOM " +
  "text; visual-only, off-screen, closed-shadow-root, and cross-iframe " +
  "completeness is unverified. Never treat 'not found' as final: " +
  "scroll or try another locator before concluding.";
