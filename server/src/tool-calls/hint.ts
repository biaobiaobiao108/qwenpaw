// Port of tool_calls/_hint.py.
import { textMsg, type Msg } from "../agentscope/message.ts";
import type { ToolCallEntry } from "./entry.ts";

export function makeOffloadHintMsg(entry: ToolCallEntry): Msg {
  // Flatten finalized response content blocks directly into the
  // message so providers treat it as an ordinary assistant message.
  const end = entry.endState ?? "unknown";
  const notification = {
    type: "text" as const,
    text:
      "<system-notification>\n" +
      `Background tool call \`${entry.ctx.toolName}\` ` +
      `(id=${entry.ctx.toolCallId}) ` +
      `completed with state=${end}. ` +
      "Result below.\n" +
      "</system-notification>",
  };
  const msg = textMsg("assistant", "", "system");
  msg.content = [notification, ...entry.finalResponse.content];
  return msg;
}
