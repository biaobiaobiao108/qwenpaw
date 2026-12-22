// Port of runtime/commands/control/shell_handler.py.
import { BaseControlCommandHandler, type ControlContext } from "./base.ts";

function payloadChannel(payload: unknown): string {
  if (payload !== null && typeof payload === "object") {
    const ch = (payload as Record<string, unknown>)["channel"];
    if (typeof ch === "string") return ch;
  }
  return "";
}

export class ShellLocalCommandHandler extends BaseControlCommandHandler {
  readonly commandName = "/shell-local";
  override readonly description = "Use the local shell for this conversation";

  override async handle(context: ControlContext): Promise<string> {
    const channel = payloadChannel(context.payload);
    if (!context.sessionId || !context.userId || !channel) {
      return "Local shell selection requires an identified conversation.";
    }
    const cleared = await context.workspace.chatManager.setShellBackend(
      context.sessionId,
      context.userId,
      channel,
      null,
    );
    if (!cleared) return "Conversation not found.";
    return "This conversation now uses the local shell.";
  }
}
