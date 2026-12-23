// Port of agents/tools/get_token_usage.py.
import type { Tool, ToolContext } from "../../agentscope/toolkit.ts";
import { resolveWorkingDir } from "../../config/root-config.ts";
import { defineToolDescriptor } from "../../runtime/tool-registry.ts";
import {
  shiftIsoDate,
  toLocalIsoDate,
  tokenUsagePath,
  TokenUsageStore,
} from "../../token-usage/store.ts";

function formatCount(n: number): string {
  return n.toLocaleString("en-US");
}

export async function getTokenUsageTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<string> {
  const daysRaw = input.days;
  const days =
    typeof daysRaw === "number" && Number.isFinite(daysRaw)
      ? Math.trunc(daysRaw)
      : 30;
  const clamped = Math.max(1, Math.min(days, 365));
  const modelName =
    typeof input.model_name === "string" && input.model_name
      ? input.model_name
      : null;
  const providerId =
    typeof input.provider_id === "string" && input.provider_id
      ? input.provider_id
      : null;
  const end = toLocalIsoDate(new Date());
  const start = shiftIsoDate(end, -clamped);
  const store =
    ctx.tokenUsageStore ??
    new TokenUsageStore(tokenUsagePath(ctx.workingDir ?? resolveWorkingDir()));
  const summary = store.getSummary({
    start_date: start,
    end_date: end,
    model: modelName,
    provider: providerId,
  });

  const filterDesc: string[] = [];
  if (modelName) filterDesc.push(`model=${modelName}`);
  if (providerId) filterDesc.push(`provider=${providerId}`);
  if (filterDesc.length === 0) filterDesc.push("all models");

  const lines: string[] = [];
  lines.push(`Token usage (${start} ~ ${end}, ${filterDesc.join(", ")}):`);
  lines.push("");
  const totalTokens =
    summary.total_prompt_tokens + summary.total_completion_tokens;
  lines.push(`- Total tokens: ${formatCount(totalTokens)}`);
  lines.push(`- Prompt tokens: ${formatCount(summary.total_prompt_tokens)}`);
  lines.push(
    `- Completion tokens: ${formatCount(summary.total_completion_tokens)}`,
  );
  lines.push(`- Total calls: ${formatCount(summary.total_calls)}`);
  lines.push("");

  const byModel = Object.entries(summary.by_model);
  if (byModel.length > 0) {
    lines.push("By model:");
    for (const [model, stats] of byModel) {
      const tokens = stats.prompt_tokens + stats.completion_tokens;
      lines.push(
        `  - ${model}: ${formatCount(tokens)} tokens (${stats.call_count} calls)`,
      );
    }
    lines.push("");
  }

  const byDate = Object.entries(summary.by_date);
  if (byDate.length > 0 && byDate.length <= 14) {
    lines.push("By date:");
    for (const [dt, stats] of byDate.slice(-7)) {
      const tokens = stats.prompt_tokens + stats.completion_tokens;
      lines.push(
        `  - ${dt}: ${formatCount(tokens)} tokens (${stats.call_count} calls)`,
      );
    }
  } else if (byDate.length > 0) {
    lines.push(
      `By date: ${byDate.length} days with usage (see console for details)`,
    );
  }

  return lines.length > 0
    ? lines.join("\n")
    : "No token usage data in this period.";
}

export const getTokenUsageToolDef: Tool = {
  name: "get_token_usage",
  description:
    "Query LLM token usage over the past N days. Use this when the user asks about token consumption, API usage, or how many tokens have been used.",
  parameters: {
    type: "object",
    properties: {
      days: { type: "integer" },
      model_name: { type: ["string", "null"] },
      provider_id: { type: ["string", "null"] },
    },
  },
  execute: getTokenUsageTool,
};

defineToolDescriptor(getTokenUsageTool, {
  name: "get_token_usage",
  side_effect: "none",
  concurrency_safe: true,
  safe_retry: true,
  module: "server/src/agents/tools/get-token-usage.ts",
  tool_type: "internal",
  policy_name: "GetTokenUsage",
  async_execution: true,
  ui_description: "Get llm token usage",
  ui_icon: "📊",
});
