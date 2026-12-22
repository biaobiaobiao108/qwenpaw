// Port of app/routers/messages.py: POST /api/messages/send.
import {
  jsonResponse as json,
  readJsonBody,
  resolveAgent,
} from "./feature-routes.ts";
import type { ChannelManager } from "../channels/manager.ts";

export interface MessagesRouteDeps {
  workingDir?: string;
  channelManagerFor?: (
    agentId: string,
    workspaceDir: string,
  ) => ChannelManager | null;
  workspaceDirFor?: (agentId: string) => string;
}

function detail(message: string, status: number): Response {
  return json({ detail: message }, status);
}

export async function handleMessagesRoute(
  req: Request,
  deps: MessagesRouteDeps,
  pathname: string,
): Promise<Response | null> {
  if (pathname !== "/api/messages/send") return null;
  if (req.method !== "POST") return null;
  const body = await readJsonBody(req);
  const channel = body["channel"];
  const targetUser = body["target_user"];
  const targetSession = body["target_session"];
  const text = body["text"];
  if (
    typeof channel !== "string" ||
    typeof targetUser !== "string" ||
    typeof targetSession !== "string" ||
    typeof text !== "string"
  ) {
    return detail(
      "channel, target_user, target_session and text are required",
      422,
    );
  }
  const agentIdHeader = req.headers.get("x-agent-id");
  const agentId = agentIdHeader || "default";
  if (!deps.workingDir || !deps.channelManagerFor) {
    return detail("MultiAgentManager not initialized", 500);
  }
  let manager: ChannelManager | null;
  try {
    let workspaceDir = deps.workspaceDirFor?.(agentId);
    if (!workspaceDir) {
      const resolved = await resolveAgent(req, deps.workingDir, agentId);
      if (resolved instanceof Response) {
        return detail(`Agent not found: ${agentId}`, 404);
      }
      workspaceDir = resolved.profile.workspace_dir;
    }
    manager = deps.channelManagerFor(agentId, workspaceDir);
  } catch (exc) {
    console.error(
      `Failed to get agent workspace: ${exc instanceof Error ? exc.message : String(exc)}`,
      exc,
    );
    return detail(
      `Failed to get agent workspace: ${exc instanceof Error ? exc.message : String(exc)}`,
      500,
    );
  }
  if (!manager) {
    return detail(`Channel manager not initialized for agent ${agentId}`, 500);
  }
  const agentInfo = agentIdHeader ? ` (agent: ${agentIdHeader})` : "";
  console.info(
    `API send_message${agentInfo}: channel=${channel} user=${targetUser.slice(0, 40)} session=${targetSession.slice(0, 40)} text_len=${text.length}`,
  );
  const meta: Record<string, unknown> = { _api_send: true };
  if (agentIdHeader) meta["agent_id"] = agentIdHeader;
  try {
    await manager.sendText({
      channel,
      userId: targetUser,
      sessionId: targetSession,
      text,
      meta,
    });
  } catch (exc) {
    const message = exc instanceof Error ? exc.message : String(exc);
    if (message.startsWith("channel not found")) {
      console.warn(`Channel not found: ${channel}`);
      return detail(`Channel not found: ${channel}`, 404);
    }
    console.error(`Failed to send message to ${channel}: ${message}`, exc);
    return detail(`Failed to send message: ${message}`, 500);
  }
  return json({
    success: true,
    message: `Message sent successfully to ${channel}`,
  });
}
