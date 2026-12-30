// The model writes async JavaScript against the pre-bound Browser SDK.
import { randomUUID } from "node:crypto";
import {
  ToolResultError,
  type Tool,
  type ToolContext,
} from "../agentscope/toolkit.ts";
import { defineToolDescriptor } from "../runtime/tool-registry.ts";
import {
  deriveWorkspaceId,
  getDefaultKernel,
  relocateOverflowOutput,
  renderErrorText,
} from "./kernel.ts";
import type { SandboxConfig } from "../sandbox/config.ts";

export const BROWSER_TOOL_DESCRIPTION = [
  "Drive a headless Chromium browser by writing async JavaScript against QwenPaw's built-in Browser SDK.",
  "The SDK is in scope as Browser. Start with: const browser = await Browser.connect(); const page = await browser.open('https://example.com');",
  "Perceive with await page.snapshot(), act through semantic locators (getByRole, getByText, ...), and snapshot again to verify.",
  'Undeclared assignments persist across calls in the same session. The complete reference ships with the browser skill; reload it with load_skill(name="browser") after context compaction.',
  'For pages needing credentials, pass { headerRefs: { Authorization: "<ref>" } } to Browser.connect(); the operator-configured secret never enters model code.',
].join("\n");

export async function runBrowserTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<string> {
  const code =
    typeof input["code"] === "string" ? (input["code"] as string) : "";
  if (code === "") {
    const extra = Object.keys(input).filter((key) => key !== "code");
    throw new ToolResultError(
      extra.length > 0
        ? "The browser tool only accepts `code`, a module-level async JavaScript program using the Browser SDK."
        : "Missing `code`: pass module-level async JavaScript using the Browser SDK.",
    );
  }
  const sessionId = ctx.sessionId ?? "default";
  const workspaceDir = ctx.workspaceDir ?? ctx.workingDir ?? process.cwd();
  const workspaceId = deriveWorkspaceId(workspaceDir);
  const kernel = ctx.browserKernel ?? getDefaultKernel();
  const sandbox =
    ctx.sandboxConfig !== undefined && ctx.sandboxConfig !== null
      ? (ctx.sandboxConfig as SandboxConfig)
      : null;
  const outcome = await kernel.execute({
    requestId: randomUUID().replace(/-/g, ""),
    code,
    ownerWorkspaceId: workspaceId,
    ownerSessionId: sessionId,
    workspaceDir,
    ...(ctx.browserExecutablePath !== undefined
      ? { executablePath: ctx.browserExecutablePath }
      : {}),
    ...(sandbox !== null ? { sandbox } : {}),
  });

  if (outcome.error !== null && typeof outcome.error === "object") {
    const error = relocateOverflowOutput(
      outcome.error as Record<string, unknown>,
      workspaceDir,
    );
    throw new ToolResultError(renderErrorText(error, outcome.stdout || ""));
  }

  const stdout = outcome.stdout || "";
  const value =
    typeof outcome.value === "string"
      ? outcome.value
      : outcome.value === null || outcome.value === undefined
        ? ""
        : (JSON.stringify(outcome.value) ?? String(outcome.value));
  return stdout ? `${value}\n\n[stdout]\n${stdout}` : value;
}

export const browserToolDef: Tool = {
  name: "browser",
  description: BROWSER_TOOL_DESCRIPTION,
  parameters: {
    type: "object",
    properties: {
      code: { type: "string" },
    },
    required: ["code"],
  },
  execute: (input, ctx) => runBrowserTool(input, ctx),
};

defineToolDescriptor(browserToolDef.execute, {
  name: "browser",
  module: "server/src/agents/tools/browser.ts",
  tool_type: "network",
  target_param: "code",
  policy_name: "Browser",
  default_policy: "allow",
  policy_reason: "Allow all browser access",
  requires_skills: ["browser"],
  async_execution: true,
  ui_description: "Browser automation and web interaction",
  ui_icon: "🌐",
});
