// Port of browser/tool_entrypoint.py run_browser_tool +
// agents/tools/browser.py binding, JS dialect: the model
// writes async JavaScript against the pre-bound Browser SDK.
// Error rendering, overflow relocation and handoff signaling
// mirror Python; the Chrome bridge self-test repair text is
// not ported (no bridge in the headless deployment).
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
import { setPending } from "./handoff-signal.ts";

export const BROWSER_TOOL_DESCRIPTION = [
  "Drive a live headless browser by writing async JavaScript against QwenPaw's built-in",
  "Browser SDK. Your code runs in a per-session worker process and the SDK is already",
  "in scope as Browser. Begin every session with:",
  "    const browser = await Browser.connect()",
  "    const page = await browser.open('https://example.com')",
  "",
  "The complete, authoritative reference ships with the browser skill. ",
  "The API surface is closed: anything not listed does not exist. Re-load ",
  "the browser skill (Skill tool) after context compaction.",
  "",
  "Work in a loop: read page state with await page.snapshot(), act ",
  "through semantic locators, and re-snapshot to confirm. Variables you ",
  "assign without declaration (browser = ..., page = ...) persist across ",
  "calls in the same session; const/let assignments do not.",
  "",
  "Arg: code — module-level async JavaScript (await; return a value or print()).",
].join("\n");

const LEGACY_PARAMS_TEXT =
  "These parameters belong to the stable-track browser tool. This is the unified browser: pass `code=` with module-level async JavaScript.";

export async function runBrowserTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<string> {
  const code =
    typeof input["code"] === "string" ? (input["code"] as string) : "";
  const legacyKeys = Object.keys(input).filter((k) => k !== "code");
  if (legacyKeys.length > 0) {
    if (code === "" || legacyKeys.includes("action")) {
      throw new ToolResultError(LEGACY_PARAMS_TEXT);
    }
  }
  if (code === "") {
    throw new ToolResultError(LEGACY_PARAMS_TEXT);
  }
  const sessionId = ctx.sessionId ?? "default";
  const workspaceDir = ctx.workspaceDir ?? ctx.workingDir ?? process.cwd();
  const workspaceId = deriveWorkspaceId(workspaceDir);
  const kernel = ctx.browserKernel ?? getDefaultKernel();
  const outcome = await kernel.execute({
    requestId: randomUUID().replace(/-/g, ""),
    code,
    ownerWorkspaceId: workspaceId,
    ownerSessionId: sessionId,
    workspaceDir,
    ...(ctx.browserExecutablePath !== undefined
      ? { executablePath: ctx.browserExecutablePath }
      : {}),
  });

  if (outcome.error !== null && typeof outcome.error === "object") {
    const error = relocateOverflowOutput(
      outcome.error as Record<string, unknown>,
      workspaceDir,
    );
    throw new ToolResultError(renderErrorText(error, outcome.stdout || ""));
  }

  const stdout = outcome.stdout || "";
  if (outcome.handoff !== null && typeof outcome.handoff === "object") {
    const handoff = outcome.handoff as Record<string, unknown>;
    const reason = String(handoff["reason"] ?? "");
    const instructions = String(handoff["instructions"] ?? "");
    setPending(sessionId, { reason, instructions });
    kernel.pin(workspaceId, sessionId);
    let text = `Handoff requested: ${reason}\n${instructions}\nStopping so a human can take over.`;
    if (stdout) text = `${text}\n\n[stdout]\n${stdout}`;
    return text;
  }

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
