export type ErrorCategory = "RETRYABLE" | "REROUTE" | "ASK_HUMAN" | "FATAL";

export type ErrorCause =
  | "locate_failed"
  | "out_of_bounds"
  | "capability_unsupported"
  | "approval_denied"
  | "api_misuse"
  | "internal"
  | "state_stale"
  | "timing";

export interface BrowserErrorInit {
  category: ErrorCategory;
  suggestedAction: string;
  reason: string;
  detail?: string;
  cause?: ErrorCause | null;
  example?: string;
}

export class BrowserError extends Error {
  readonly category: ErrorCategory;
  readonly suggestedAction: string;
  readonly reason: string;
  readonly detail: string;
  readonly cause: ErrorCause | null;
  readonly example: string;

  constructor(init: BrowserErrorInit) {
    super(init.reason);
    this.name = "BrowserError";
    this.category = init.category;
    this.suggestedAction = init.suggestedAction;
    this.reason = init.reason;
    this.detail = init.detail ?? "";
    this.cause = init.cause ?? null;
    this.example = init.example ?? "";
  }

  override toString(): string {
    const parts: string[] = [];
    if (this.suggestedAction) parts.push(this.suggestedAction.trim());
    if (this.reason) parts.push(this.reason.trim());
    if (this.example) parts.push(`Example:\n${this.example.trim()}`);
    return parts.length > 0 ? parts.join(" — ") : this.reason;
  }
}

export function fatal(reason: string, detail = ""): BrowserError {
  return new BrowserError({
    category: "FATAL",
    suggestedAction: "fatal",
    reason,
    detail,
  });
}
