// Port of runtime/commands/control/base.py. Workspace services are
// duck-typed seams matching the Python attribute access.
import type { CheckpointError } from "../../../checkpoints/models.ts";

export interface ControlChatManagerLike {
  getChatIdBySession(
    sessionId: string,
    channelId: string,
    userId: string,
  ): Promise<string | null>;
  setShellBackend(
    sessionId: string,
    userId: string,
    channel: string,
    backend: string | null,
  ): Promise<boolean>;
}

export interface ControlTaskTrackerLike {
  requestStop(chatId: string): Promise<boolean>;
}

export interface ControlChannelManagerLike {
  clearQueue(
    channelId: string,
    sessionId: string,
    limit?: number,
  ): Promise<number>;
}

export interface ControlWorkspaceLike {
  chatManager: ControlChatManagerLike;
  taskTracker: ControlTaskTrackerLike;
  channelManager: ControlChannelManagerLike;
  workspaceDir?: string | null;
  [key: string]: unknown;
}

export interface ControlChannelLike {
  channel: string;
  [key: string]: unknown;
}

export type ApprovalResolutionOutcome =
  "approved" | "denied" | "forbidden" | "unavailable";

export interface ApprovalResolutionParamsLike {
  requestId: string;
  outcome: ApprovalResolutionOutcome;
  actorUserId: string;
  toolName?: string | null;
}

export interface ControlContext {
  workspace: ControlWorkspaceLike;
  payload: unknown;
  channel: ControlChannelLike | null;
  sessionId: string;
  userId: string;
  agentId: string;
  args: Record<string, unknown>;
  approvalResolution?: ApprovalResolutionParamsLike | null;
}

export abstract class BaseControlCommandHandler {
  abstract readonly commandName: string;
  description: string = "";
  abstract handle(context: ControlContext): Promise<string>;
}

export type { CheckpointError };
