export interface ErrorDetailObject {
  code?: string;
  reason?: string;
  suggested_name?: string;
  conflicts?: Array<
    Record<string, unknown> & {
      reason?: string;
      skill_name?: string;
      workspace_id?: string;
      workspace_name?: string;
      language?: string;
      status?: string;
      current_version_text?: string;
      source_version_text?: string;
      source_language?: string;
      current_language?: string;
    }
  >;
  locked_paths?: string[];
  skill_name?: string;
  [key: string]: unknown;
}

export type ErrorDetail = string | ErrorDetailObject | null;

export function isErrorDetailObject(
  detail: ErrorDetail,
): detail is ErrorDetailObject {
  return typeof detail === "object" && detail !== null;
}

export function parseErrorDetail(error: unknown): ErrorDetail {
  if (!(error instanceof Error)) return null;
  const msg = error.message;
  // Try " - " separator first (from request.ts formatted errors)
  const idx = msg.indexOf(" - ");
  if (idx !== -1) {
    try {
      const parsed = JSON.parse(msg.slice(idx + 3));
      return parsed?.detail || parsed;
    } catch {
      // fall through to raw JSON attempt
    }
  }
  // Fallback: try parsing the entire message as JSON
  try {
    const parsed = JSON.parse(msg);
    if (typeof parsed === "object" && parsed !== null) {
      return parsed?.detail || parsed;
    }
  } catch {
    // not JSON
  }
  return null;
}
