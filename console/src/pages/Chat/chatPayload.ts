import { attachClientMessageId } from "../../utils/clientMessageId";

/** Both foreground SDK sends and host background sends use this pipeline. */
export function applyChatPayloadTransforms(
  payload: Record<string, unknown>,
  _agentId: string,
  clientMessageId?: string,
  transforms: unknown[] = [],
  controls?: Record<string, unknown>,
): Record<string, unknown> {
  void transforms;
  let requestBody = payload;
  // Keep the receipt identity on the last user input record.
  if (clientMessageId && Array.isArray(requestBody.input)) {
    const input = [...requestBody.input] as Array<Record<string, unknown>>;
    for (let i = input.length - 1; i >= 0; i--) {
      if (input[i]?.role !== "user") continue;
      input[i] = attachClientMessageId(input[i], clientMessageId);
      requestBody = { ...requestBody, input };
      break;
    }
  }
  // Host approval/backend controls are frozen when the user submits.
  if (controls && (controls.approval_level || controls.backend_controls)) {
    const existing = requestBody.request_context;
    requestBody = {
      ...requestBody,
      request_context: {
        ...(existing && typeof existing === "object" ? existing : {}),
        ...(controls.approval_level
          ? { approval_level: controls.approval_level }
          : {}),
        ...(controls.backend_controls
          ? { backend_controls: controls.backend_controls }
          : {}),
      },
    };
  }
  return requestBody;
}

export function payloadCompletesResponse(payload: unknown): boolean {
  if (!payload || typeof payload !== "object") return false;
  const record = payload as Record<string, unknown>;
  return record.object === "response" && record.status === "completed";
}

export function payloadResetsContext(
  payload: Record<string, unknown>,
): boolean {
  const output = Array.isArray(payload.output) ? payload.output : [];
  return output.some((item) => {
    if (!item || typeof item !== "object") return false;
    const metadata = (item as Record<string, unknown>).metadata;
    return (
      metadata !== null &&
      typeof metadata === "object" &&
      (metadata as Record<string, unknown>).context_reset === true
    );
  });
}

/**
 * Temporary local session ids (created before the first message is sent) are
 * not real backend sessions and must never be used for URL restore, session
 * preference, or persistence.
 */
export const isLocalTimestampId = (id: string | null | undefined): boolean =>
  !!id && /^\d+-[a-z0-9]+$/.test(id);
