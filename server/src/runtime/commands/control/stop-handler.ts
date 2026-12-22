// Port of runtime/commands/control/stop_handler.py.
import { BaseControlCommandHandler, type ControlContext } from "./base.ts";

export class StopCommandHandler extends BaseControlCommandHandler {
  readonly commandName = "/stop";
  override readonly description = "";

  override async handle(context: ControlContext): Promise<string> {
    const targetSessionId = String(
      context.args["session"] ?? context.sessionId,
    );
    console.info(
      `/stop command: current_session=${context.sessionId.slice(0, 30)} target_session=${targetSessionId.slice(0, 30)} user_id=${context.userId}`,
    );
    const workspace = context.workspace;
    const channelId = context.channel?.channel ?? "";
    const chatId = await workspace.chatManager.getChatIdBySession(
      targetSessionId,
      channelId,
      context.userId,
    );
    if (chatId === null || chatId === undefined) {
      console.warn(
        `/stop: No active chat found for session=${targetSessionId.slice(0, 30)} channel=${channelId}`,
      );
      return (
        `**No Active Task**\n\nNo running task found for session ` +
        `\`${targetSessionId.slice(0, 40)}\`.`
      );
    }
    const stopped = await workspace.taskTracker.requestStop(chatId);
    const cleared = await workspace.channelManager.clearQueue(
      channelId,
      targetSessionId,
      20,
    );
    if (stopped || cleared > 0) {
      console.info(
        `/stop: stopped=${stopped} cleared=${cleared} chat_id=${chatId} session=${targetSessionId.slice(0, 30)}`,
      );
      const parts: string[] = [];
      if (stopped) parts.push("running task stopped");
      if (cleared > 0) parts.push(`${cleared} queued message(s) cleared`);
      return `**Task Stopped**\n\nSession \`${targetSessionId.slice(0, 40)}\`: ${parts.join(" and ")}.`;
    }
    console.warn(
      `/stop: Nothing to stop: chat_id=${chatId} session=${targetSessionId.slice(0, 30)}`,
    );
    return (
      `**Task Not Running**\n\nNo active task or queued messages for session ` +
      `\`${targetSessionId.slice(0, 40)}\`.`
    );
  }
}
