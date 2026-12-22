// Port of browser/errors.py + governance/error_codes.py: unified
// browser error contracts and transport-code classification.
// Deployment is headless-only (Docker), so the Chrome-extension
// bridge codes classify but no bridge exists to disconnect.

export const BrowserErrorCode = {
  UNKNOWN: "unknown",
  BRIDGE_DISCONNECTED: "bridge_disconnected",
  BRIDGE_REQUEST_TIMEOUT: "bridge_request_timeout",
  BROWSER_TAB_OCCUPIED: "browser_tab_occupied",
  BROWSER_PROTOCOL_VERSION_MISMATCH: "browser_protocol_version_mismatch",
  BROWSER_COMMAND_TOO_LARGE: "browser_command_too_large",
} as const;
export type BrowserErrorCode =
  (typeof BrowserErrorCode)[keyof typeof BrowserErrorCode];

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

  /** Backward-compatible name for the recovery category. */
  get disposition(): ErrorCategory {
    return this.category;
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

export interface ErrorClassification {
  code: BrowserErrorCode;
  category: ErrorCategory;
  suggestedAction: string;
  cause: ErrorCause | null;
}

const CODE_TO_CATEGORY: Partial<Record<BrowserErrorCode, ErrorCategory>> = {
  [BrowserErrorCode.UNKNOWN]: "FATAL",
  [BrowserErrorCode.BRIDGE_DISCONNECTED]: "REROUTE",
  [BrowserErrorCode.BRIDGE_REQUEST_TIMEOUT]: "RETRYABLE",
  [BrowserErrorCode.BROWSER_TAB_OCCUPIED]: "RETRYABLE",
  [BrowserErrorCode.BROWSER_PROTOCOL_VERSION_MISMATCH]: "FATAL",
};

const CODE_TO_CAUSE: Partial<Record<BrowserErrorCode, ErrorCause | null>> = {
  [BrowserErrorCode.UNKNOWN]: null,
  [BrowserErrorCode.BRIDGE_DISCONNECTED]: "timing",
  [BrowserErrorCode.BRIDGE_REQUEST_TIMEOUT]: "timing",
  [BrowserErrorCode.BROWSER_TAB_OCCUPIED]: "timing",
  [BrowserErrorCode.BROWSER_PROTOCOL_VERSION_MISMATCH]:
    "capability_unsupported",
};

export function classifyBrowserError(
  code: BrowserErrorCode,
): ErrorClassification {
  const category = CODE_TO_CATEGORY[code] ?? "FATAL";
  return {
    code,
    category,
    suggestedAction: category.toLowerCase(),
    cause: CODE_TO_CAUSE[code] ?? null,
  };
}
