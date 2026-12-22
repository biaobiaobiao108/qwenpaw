// Port of qq/cards/tool_guard.py: keyboard wire builders, resolved
// text, interaction parsing, and the in-memory card binding cache.
type JsonObj = Record<string, unknown>;

export const TOOL_GUARD_NAME = "tool_guard_approval";
const ACTION_DATA_PREFIX = "tg_";
const APPROVE_KEY = "approve";
const DENY_KEY = "deny";

function buildActionData(
  action: string,
  requestId: string,
  toolName: string,
  severity: string,
  sessionCtx: JsonObj,
): string {
  return JSON.stringify({
    p: ACTION_DATA_PREFIX,
    a: action,
    rid: requestId,
    tool: toolName,
    sev: severity,
    ...sessionCtx,
  });
}

export function buildApprovalKeyboard(opts: {
  request_id: string;
  tool_name: string;
  severity: string;
  session_ctx?: JsonObj | null;
}): JsonObj {
  const severityLower = (opts.severity || "medium").toLowerCase();
  const ctx = opts.session_ctx ?? {};
  const approveData = buildActionData(
    APPROVE_KEY,
    opts.request_id,
    opts.tool_name,
    severityLower,
    ctx,
  );
  const denyData = buildActionData(
    DENY_KEY,
    opts.request_id,
    opts.tool_name,
    severityLower,
    ctx,
  );
  return {
    content: {
      rows: [
        {
          buttons: [
            {
              id: `approve_${opts.request_id.slice(0, 8)}`,
              render_data: {
                label: "✅ Approve",
                visited_label: "Received",
                style: 1,
              },
              action: {
                type: 1,
                permission: { type: 2 },
                data: approveData,
                unsupport_tips: "Please use /approval approve",
              },
            },
            {
              id: `deny_${opts.request_id.slice(0, 8)}`,
              render_data: {
                label: "🚫 Deny",
                visited_label: "Received",
                style: 0,
              },
              action: {
                type: 1,
                permission: { type: 2 },
                data: denyData,
                unsupport_tips: "Please use /approval deny",
              },
            },
          ],
        },
      ],
    },
  };
}

export function buildResolvedText(
  toolName: string,
  action: string,
  operatorDisplay = "",
): string {
  const byText = operatorDisplay ? ` by **${operatorDisplay}**` : "";
  if (action === APPROVE_KEY) {
    return `✅ **Approved**${byText}\nTool: \`${toolName}\``;
  }
  if (action === DENY_KEY) {
    return `🚫 **Denied**${byText}\nTool: \`${toolName}\``;
  }
  return `⌛ **Expired**\nApproval for \`${toolName}\` has expired.`;
}

export interface ParsedInteraction {
  action: string;
  request_id: string;
  tool_name: string;
  severity: string;
  session_ctx: JsonObj;
}

export function parseInteractionEvent(
  eventData: JsonObj,
): ParsedInteraction | null {
  const data = eventData.data;
  const resolved =
    typeof data === "object" && data !== null && !Array.isArray(data)
      ? ((data as JsonObj).resolved as unknown)
      : undefined;
  let dataStr =
    typeof resolved === "object" &&
    resolved !== null &&
    !Array.isArray(resolved)
      ? String((resolved as JsonObj).button_data ?? "")
      : "";
  if (!dataStr) dataStr = String(eventData.button_data ?? "");
  if (!dataStr) return null;
  let ctx: unknown;
  try {
    ctx = JSON.parse(dataStr) as unknown;
  } catch {
    return null;
  }
  if (typeof ctx !== "object" || ctx === null || Array.isArray(ctx)) {
    return null;
  }
  const record = ctx as JsonObj;
  if (String(record.p ?? "") !== ACTION_DATA_PREFIX) return null;
  const action = String(record.a ?? "");
  if (action !== APPROVE_KEY && action !== DENY_KEY) return null;
  const sessionCtx: JsonObj = {};
  for (const [k, v] of Object.entries(record)) {
    if (!["p", "a", "rid", "tool", "sev"].includes(k)) sessionCtx[k] = v;
  }
  return {
    action,
    request_id: String(record.rid ?? ""),
    tool_name: String(record.tool ?? ""),
    severity: String(record.sev ?? "") || "medium",
    session_ctx: sessionCtx,
  };
}

export interface ApprovalCardBinding {
  nonce: string;
  request_id: string;
  tool_name: string;
  message_id: string;
  route: [string, string][];
  source_response_handle: string;
  source_delivery_id: string;
  instance_id: string;
  generation: number;
}

export class CardCache {
  readonly bindings = new Map<string, ApprovalCardBinding>();
  private readonly processedRequests = new Map<string, string>();

  register(binding: ApprovalCardBinding): void {
    this.bindings.set(binding.nonce, binding);
    CardCache.bound(this.bindings);
  }

  /** Returns true when the request was already marked processed. */
  markProcessed(requestId: string, action: string): boolean {
    if (this.processedRequests.has(requestId)) return true;
    this.processedRequests.set(requestId, action);
    CardCache.bound(this.processedRequests);
    return false;
  }

  hasProcessed(requestId: string): boolean {
    return this.processedRequests.has(requestId);
  }

  private static bound(cache: Map<string, unknown>): void {
    if (cache.size > 500) {
      const drop = Math.floor(cache.size / 2);
      let removed = 0;
      for (const key of cache.keys()) {
        if (removed >= drop) break;
        cache.delete(key);
        removed++;
      }
    }
  }
}
