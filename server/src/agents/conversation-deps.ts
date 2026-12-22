// Injection seams for the conversation command handler. start.ts
// builds these from the catalog, provider store, and builder; the
// memory manager seam stays null until the ReMe slice (Batch 2
// item 5) lands.
import type { AgentLoop } from "../agentscope/agent-loop.ts";
import type { Msg } from "../agentscope/message.ts";
import type { AgentMode } from "../modes/base.ts";
import type { HookContext } from "../runtime/hooks.ts";
import type { LightContextSettings } from "./context/light-context-config.ts";
import type { QwenPawOffloader } from "./offloader.ts";
import type { MutableSessionState } from "./reme-command.ts";

export interface MemoryManagerSeam {
  enabled: boolean;
  submitAutoMemory(args: {
    messages: Msg[];
    trigger: string;
    sessionId: string;
    replyId?: string;
    replyIds?: string[];
    memoryHint?: string;
  }): void;
  listAutoMemoryTasks(): Array<{
    task_id: string;
    start_time: string;
    trigger: string;
    status: string;
    result?: string | null;
    error?: string | null;
  }>;
  listActions(): Promise<Record<
    string,
    {
      description?: string;
      parameters?: {
        properties?: Record<string, { type?: string }>;
        required?: string[];
      };
    }
  > | null>;
  runAction(
    action: string,
    kwargs: Record<string, unknown>,
  ): Promise<{
    success?: boolean;
    answer?: unknown;
    metadata?: Record<string, unknown>;
  } | null>;
}

export interface ScrollCompactionBuild {
  run(): Promise<void>;
  close(): void;
  updatedScrollState: Record<string, unknown> | null;
  indexText: string;
  summaryText: string;
  stats: Record<string, number>;
}

export interface ConversationDeps {
  profile: Record<string, unknown>;
  light: LightContextSettings;
  workspaceDir: string;
  sessionId: string;
  hookContext: HookContext;
  modesForReset(): AgentMode[];
  clearPendingGateState(): void;
  offloader: QwenPawOffloader | null;
  memoryManager: MemoryManagerSeam | null;
  buildStandaloneCompactor(args: {
    hookContext: HookContext;
    profile: Record<string, unknown>;
    state: MutableSessionState;
  }): Promise<AgentLoop | null>;
  buildScrollCompactor(args: {
    hookContext: HookContext;
    profile: Record<string, unknown>;
    state: MutableSessionState;
    scrollState: Record<string, unknown> | null;
    instructions?: string;
  }): Promise<ScrollCompactionBuild | null>;
  scrollTextsForAgent?: () => { indexText: string; summaryText: string } | null;
  currentSystemPrompt(args: {
    hookContext: HookContext;
    profile: Record<string, unknown>;
    state: MutableSessionState;
  }): Promise<string>;
  modelMaxInputLength(profile: Record<string, unknown>): number;
  parseContinuationSummary(block: Record<string, unknown>): string;
  agentLanguage(): string;
  enableProactive(agentName: string, minutes: number): string;
  disableProactive(agentName: string): Promise<string>;
  remeActionAuthorizer:
    | ((action: string, kwargs: Record<string, unknown>) => Promise<boolean>)
    | null;
}
