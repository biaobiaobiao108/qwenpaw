// Port of feishu/card_templates.py: pure card JSON builders and the
// tool-guard action-value parser.
import {
  FEISHU_REASONING_PANEL_ELEMENT_ID,
  FEISHU_REASONING_PANEL_ICON_TOKEN,
  FEISHU_REASONING_PANEL_TITLE,
  FEISHU_STREAM_ELEMENT_ID,
} from "./constants.ts";

type JsonObj = Record<string, unknown>;

function truncate(text: string, limit: number): string {
  if (!text) return "";
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

export const TOOL_GUARD_ACTION_TYPE = "tool_guard_approval";

const CALLBACK_CONFIG_DOC_URL =
  "https://qwenpaw.agentscope.io/docs/channels#feishu-callback-config";

const SEVERITY_TEMPLATE: Record<string, string> = {
  critical: "red",
  high: "red",
  medium: "orange",
  low: "yellow",
};

function severityTemplate(severity: string): string {
  return SEVERITY_TEMPLATE[(severity ?? "").toLowerCase()] ?? "orange";
}

export function buildToolGuardApprovalCard(opts: {
  request_id: string;
  tool_name: string;
  severity: string;
  body_text: string;
  session_ctx?: JsonObj | null;
}): string {
  const text = opts.body_text || "";
  const markdownContent = truncate(text, 1800);
  const bodySnapshot = truncate(text, 1500);
  const ctxSnapshot: JsonObj = { ...(opts.session_ctx ?? {}) };
  const approveValue: JsonObj = {
    type: TOOL_GUARD_ACTION_TYPE,
    action: "approve",
    request_id: opts.request_id,
    tool_name: opts.tool_name,
    severity: opts.severity || "medium",
    body: bodySnapshot,
    session_ctx: ctxSnapshot,
  };
  const denyValue: JsonObj = { ...approveValue, action: "deny" };
  const card: JsonObj = {
    config: { wide_screen_mode: true },
    header: {
      template: severityTemplate(opts.severity),
      title: {
        tag: "plain_text",
        content: "🛡️ Tool Approval Required",
      },
    },
    elements: [
      { tag: "markdown", content: markdownContent },
      { tag: "hr" },
      {
        tag: "markdown",
        content: `ⓘ <font color='orange'>**[Buttons not working?  Click here](${CALLBACK_CONFIG_DOC_URL})**</font>`,
      },
      {
        tag: "action",
        actions: [
          {
            tag: "button",
            text: { tag: "plain_text", content: "✅ Approve" },
            type: "primary",
            value: approveValue,
          },
          {
            tag: "button",
            text: { tag: "plain_text", content: "❌ Deny" },
            type: "danger",
            value: denyValue,
          },
        ],
      },
    ],
  };
  return JSON.stringify(card);
}

export function buildToolGuardResolvedCard(opts: {
  tool_name: string;
  action: string;
  operator_display?: string;
  body_text?: string;
}): string {
  const by = opts.operator_display ? ` by \`${opts.operator_display}\`` : "";
  let title: string;
  let template: string;
  let statusLine: string;
  if (opts.action === "approve") {
    title = "✅ Approved";
    template = "green";
    statusLine = `Tool \`${opts.tool_name}\` approved${by}.`;
  } else if (opts.action === "deny") {
    title = "🚫 Denied";
    template = "red";
    statusLine = `Tool \`${opts.tool_name}\` denied${by}.`;
  } else {
    title = "⌛ Expired";
    template = "grey";
    statusLine = `Approval for \`${opts.tool_name}\` has expired.`;
  }
  const elements: JsonObj[] = [];
  if (opts.body_text) {
    elements.push({
      tag: "markdown",
      content: truncate(opts.body_text, 1800),
    });
    elements.push({ tag: "hr" });
  }
  elements.push({ tag: "markdown", content: statusLine });
  const card: JsonObj = {
    config: { wide_screen_mode: true },
    header: {
      template,
      title: { tag: "plain_text", content: title },
    },
    elements,
  };
  return JSON.stringify(card);
}

export interface ToolGuardAction {
  action: string;
  request_id: string;
  tool_name: string;
  severity: string;
  body: string;
  session_ctx: JsonObj;
}

export function parseToolGuardActionValue(
  actionValue: unknown,
): ToolGuardAction | null {
  if (
    typeof actionValue !== "object" ||
    actionValue === null ||
    Array.isArray(actionValue)
  ) {
    return null;
  }
  const value = actionValue as JsonObj;
  if (value.type !== TOOL_GUARD_ACTION_TYPE) return null;
  const action = String(value.action ?? "")
    .trim()
    .toLowerCase();
  const requestId = String(value.request_id ?? "").trim();
  if (!requestId || (action !== "approve" && action !== "deny")) return null;
  const rawCtx = value.session_ctx;
  const sessionCtx: JsonObj =
    typeof rawCtx === "object" && rawCtx !== null && !Array.isArray(rawCtx)
      ? (rawCtx as JsonObj)
      : {};
  return {
    action,
    request_id: requestId,
    tool_name: String(value.tool_name ?? ""),
    severity: String(value.severity ?? "") || "medium",
    body: String(value.body ?? ""),
    session_ctx: sessionCtx,
  };
}

export function buildToolGuardToast(action: string, toolName: string): JsonObj {
  if (action === "approve") {
    return { type: "success", content: `Approved tool ${toolName}` };
  }
  if (action === "deny") {
    return { type: "info", content: `Denied tool ${toolName}` };
  }
  return { type: "warning", content: "Approval request has expired" };
}

export function buildStreamingCardJson(
  initialText: string,
  collapsible = false,
): JsonObj {
  const markdownElement: JsonObj = {
    tag: "markdown",
    content: initialText,
    element_id: FEISHU_STREAM_ELEMENT_ID,
  };
  let topElement: JsonObj = markdownElement;
  if (collapsible) {
    topElement = {
      tag: "collapsible_panel",
      element_id: FEISHU_REASONING_PANEL_ELEMENT_ID,
      expanded: true,
      header: {
        title: {
          tag: "plain_text",
          content: FEISHU_REASONING_PANEL_TITLE,
        },
        icon: {
          tag: "standard_icon",
          token: FEISHU_REASONING_PANEL_ICON_TOKEN,
          size: "16px 16px",
        },
        icon_position: "follow_text",
        icon_expanded_angle: 180,
      },
      border: {
        color: "grey",
        corner_radius: "5px",
      },
      elements: [markdownElement],
    };
  }
  return {
    schema: "2.0",
    config: { streaming_mode: true },
    body: { elements: [topElement] },
  };
}
