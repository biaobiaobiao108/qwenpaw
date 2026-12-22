// Port of _control_state.py: host-created control provenance.
import type { ApprovalResolutionParamsLike } from "./commands/control/base.ts";

export interface ControlRequestBinding {
  commandRequestId: string;
  channelKey: string;
  instanceId: string;
  generation: number;
  responseHandle: string;
  sessionId: string;
  rootSessionId: string;
  userId: string;
  agentId: string;
  sourceRequestId: string;
}

const MAX_BYTES = 16384;

export function validateControlBinding(binding: ControlRequestBinding): void {
  if (!Number.isInteger(binding.generation) || binding.generation < 1) {
    throw new Error("CONTROL_BINDING_INVALID");
  }
  for (const [name, value] of Object.entries(binding)) {
    if (name === "generation") continue;
    if (typeof value !== "string" || (name !== "sourceRequestId" && !value)) {
      throw new Error("CONTROL_BINDING_INVALID");
    }
  }
  if (
    Buffer.byteLength(JSON.stringify(bindingToMapping(binding)), "utf8") >
    MAX_BYTES
  ) {
    throw new Error("CONTROL_BINDING_TOO_LARGE");
  }
}

export function bindingToMapping(
  b: ControlRequestBinding,
): Record<string, unknown> {
  return {
    command_request_id: b.commandRequestId,
    channel_key: b.channelKey,
    instance_id: b.instanceId,
    generation: b.generation,
    response_handle: b.responseHandle,
    session_id: b.sessionId,
    root_session_id: b.rootSessionId,
    user_id: b.userId,
    agent_id: b.agentId,
    source_request_id: b.sourceRequestId,
  };
}

export function resolutionToMapping(
  r: ApprovalResolutionParamsLike,
): Record<string, unknown> {
  return {
    request_id: r.requestId,
    outcome: r.outcome,
    actor_user_id: r.actorUserId,
    tool_name: r.toolName ?? null,
  };
}

export class ControlCommandState {
  readonly binding: ControlRequestBinding;
  resolution: ApprovalResolutionParamsLike | null = null;
  constructor(binding: ControlRequestBinding) {
    validateControlBinding(binding);
    this.binding = binding;
  }
  setResolution(result: ApprovalResolutionParamsLike): void {
    const encoded = [
      bindingToMapping(this.binding),
      resolutionToMapping(result),
    ];
    if (Buffer.byteLength(JSON.stringify(encoded), "utf8") > MAX_BYTES) {
      throw new Error("CONTROL_RESULT_TOO_LARGE");
    }
    this.resolution = result;
  }
}
