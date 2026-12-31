import type { ToolDef } from "../providers/client.ts";
import type { ContentBlock } from "./message.ts";
import type { TokenUsageStore } from "../token-usage/store.ts";
import type { CredentialStore } from "../mcp/stores.ts";
import type { SecretStore } from "../security/secret-store.ts";
import type { BrowserKernel } from "../browser/kernel.ts";

export type ToolSideEffect = "none" | "read" | "write" | "external";
export interface ToolExecutionContract {
  sideEffect: ToolSideEffect;
  concurrencySafe: boolean;
  safeRetry: boolean;
}

// Minimal Toolkit subset: named tools with JSON-schema parameters and
// an executor. Mirrors the registration shape QwenPaw's Python tools
// use (name/description/parameters) without AgentScope's descriptor
// machinery.

export interface SandboxExecutionRequest {
  command: string;
  cwd: string;
  timeoutSeconds: number;
  env: Record<string, string>;
  shellExecutable?: string;
}

export interface SandboxExecutionResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  sandboxViolation?: string | null;
  timedOut?: boolean;
}

export type SandboxExecutor = (
  req: SandboxExecutionRequest,
) => Promise<SandboxExecutionResult>;

export interface AgentContextInfo {
  agentId?: string;
  sessionId?: string;
  rootSessionId?: string;
  rootAgentId?: string;
  channel?: string;
  userId?: string;
  taskId?: string;
  approvalRoute?: Record<string, unknown>;
  projectDirs?: Array<{ path: string; label?: string }>;
}

export interface ToolContext {
  toolCallId?: string;
  executionId?: string;
  turn?: import("./turn-control.ts").TurnControl;
  agentId?: string;
  sessionId?: string;
  workspaceDir?: string;
  projectDirs?: string[];
  workingDir?: string;
  tokenUsageStore?: TokenUsageStore;
  credentialStore?: CredentialStore;
  secretStore?: SecretStore;
  fetchFn?: typeof fetch;
  toolkit?: Toolkit;
  executeChild?: (
    tool: Tool,
    args: Record<string, unknown>,
  ) => Promise<ToolOutput>;
  shellExecutable?: string;
  shellCommandTimeout?: number | null;
  browserKernel?: BrowserKernel;
  browserExecutablePath?: string | null;
  sandboxConfig?: unknown;
  sandboxExecutor?: SandboxExecutor;
  activateF1Exploration?: (sessionId: string) => void;
  multimodalStatus?: (
    mediaType: "image" | "video",
  ) => boolean | null | undefined;
  probeMultimodal?: (mediaType: "image" | "video") => Promise<boolean | null>;
  audioMode?: string;
  transcriptionProviderType?: string;
  transcribeAudio?: (path: string) => Promise<string | null>;
  convertAudioToWav?: (path: string) => Promise<string | null>;
  signal?: AbortSignal;
  agentContext?: AgentContextInfo;
  forkTaskFinalizer?: (
    taskId: string,
    outcome: { completed: boolean; reason?: string },
  ) => Promise<void> | void;
  captureScreenshot?: (
    path: string,
    captureWindow: boolean,
  ) => Promise<string | null>;
}

// Thrown by a tool to produce an ERROR tool result:
// the agent loop turns err.message into the error tool-result text.
export class ToolResultError extends Error {}

// A tool returns plain text, or a block list for multimodal results
// The agent loop turns a block
// list into a ToolResultBlock with list output and DATA_DELTA events.
export type ToolOutput = string | ContentBlock[];

export interface Tool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  searchText?: string;
  execution?: ToolExecutionContract;
  execute: (
    input: Record<string, unknown>,
    ctx: ToolContext,
  ) => Promise<ToolOutput> | ToolOutput;
}

export class Toolkit {
  private tools = new Map<string, Tool>();

  register(tool: Tool): this {
    this.tools.set(tool.name, tool);
    return this;
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  list(): Tool[] {
    return [...this.tools.values()];
  }

  selectForReply?: (text: string) => (name: string) => boolean;
  private visible?: (name: string) => boolean;
  startReply(text: string) {
    if (this.selectForReply) this.visible = this.selectForReply(text);
  }
  isVisible(name: string): boolean {
    return !this.visible || this.visible(name);
  }
  definitions(): ToolDef[] {
    return this.list()
      .filter((t) => !this.visible || this.visible(t.name))
      .map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }));
  }
}
