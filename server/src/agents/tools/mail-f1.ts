// Port of agents/tools/mail_f1_tool.py. Session registration goes
// through the ctx.activateF1Exploration seam (the mail F1 registry
// lands with the mail monitor slice); without a seam the tool returns
// Python's failure text instead of pretending activation happened.
import type { Tool, ToolContext } from "../../agentscope/toolkit.ts";
import { defineToolDescriptor } from "../../runtime/tool-registry.ts";

const FAILURE_TEXT =
  "Failed to activate F1 Exploration Mode: the current " +
  "request has no session_id, so the step-by-step " +
  "approval state could not be registered. Apply the " +
  "strictest safety standard yourself, and do not " +
  "perform any action if uncertain.";

const ACTIVE_TEXT =
  "F1 Exploration Mode is active. Work as follows:\n" +
  "1. Analyze first: read the entire email from the " +
  "recipient's (user's) perspective, determine the email's " +
  "intent and how the user would handle it, and provide a " +
  "brief analysis and handling plan.\n" +
  "2. Then act: before each tool call, state the reason in " +
  "one sentence (for example, \"I want to read the email's " +
  'details more carefully"), then call the tool directly.\n' +
  "The system automatically intercepts every tool call and " +
  "shows your reason and proposed action to the user for " +
  "approval. If approved, the tool executes; if denied, " +
  "try a different approach. Do not ask the user for " +
  "approval yourself in the conversation.";

export async function activateF1ExplorationTool(
  _input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<string> {
  const sessionId = ctx.sessionId;
  if (!sessionId) {
    console.warn(
      "activate_f1_exploration_mode: no session_id in context; F1 mode NOT activated.",
    );
    return FAILURE_TEXT;
  }
  if (!ctx.activateF1Exploration) {
    console.warn(
      "activate_f1_exploration_mode: no F1 registry seam configured; F1 mode NOT activated.",
    );
    return FAILURE_TEXT;
  }
  ctx.activateF1Exploration(sessionId);
  return ACTIVE_TEXT;
}

export const activateF1ExplorationToolDef: Tool = {
  name: "activate_f1_exploration_mode",
  description:
    "Activate F1 exploration mode. Call this when an email cannot be classified by the triage tree (MAIL_TRIAGE.md) and you need to attempt handling it with per-tool user approval.",
  parameters: { type: "object", properties: {} },
  execute: activateF1ExplorationTool,
};

defineToolDescriptor(activateF1ExplorationTool, {
  name: "activate_f1_exploration_mode",
  module: "server/src/agents/tools/mail-f1.ts",
  tool_type: "internal",
  policy_name: "ActivateF1ExplorationMode",
  async_execution: true,
  ui_description: "Activate F1 exploration mode for step-by-step mail approval",
  ui_icon: "🔍",
});
